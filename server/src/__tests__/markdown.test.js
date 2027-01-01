// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { quoteSources, renderMarkdown } from '../client/markdown.js';
import { groupCollapsedHistory, openTurnStart } from '../../public/history-grouping.js';
import { createModelPicker } from '../../public/model-picker.js';

const renderMarkdownSpy = vi.fn(renderMarkdown);
let renderMessage, renderAssistantStream, renderToolMessage, renderHistoryFragments, setCollapseLiveTurnDetails;
beforeAll(() => {
	document.body.innerHTML = readFileSync('public/index.html', 'utf8');
	vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
	vi.stubGlobal('fetch', async () => ({ ok: true, text: async () => '{"authenticated":false}' }));
	vi.stubGlobal('requestAnimationFrame', () => 0);
	const source = readFileSync('public/app.js', 'utf8')
		.replace(/^import .*;\n/gm, '');
	({ renderMessage, renderAssistantStream, renderToolMessage, renderHistoryFragments, setCollapseLiveTurnDetails } = new Function(
		'renderMarkdown', 'quoteSources', 'groupCollapsedHistory', 'openTurnStart', 'createModelPicker',
		`${source}\nreturn { renderMessage, renderAssistantStream, renderToolMessage, renderHistoryFragments, setCollapseLiveTurnDetails };`,
	)(renderMarkdownSpy, quoteSources, groupCollapsedHistory, openTurnStart, createModelPicker));
});

const markdown = '**Bold**\n\n| Name | Value |\n| --- | --- |\n| Test | 42 |\n\n## Heading\n\n- Item\n\n`code`\n\n```js\nconst x = "<tag>";\n```';

describe('assistant Markdown', () => {
	for (const mode of ['history', 'stream']) {
		it(`renders formatting in ${mode}`, () => {
			const row = mode === 'history'
				? renderMessage({ role: 'assistant', text: markdown })
				: renderAssistantStream(markdown);
			expect(row.querySelector('strong').textContent).toBe('Bold');
			expect(row.querySelector('td').textContent).toBe('Test');
			expect(row.querySelector('h2').textContent).toBe('Heading');
			expect(row.querySelector('li').textContent).toBe('Item');
			expect(row.querySelector('pre code').textContent).toContain('<tag>');
		});
	}
	it('handles every partial streaming prefix and the completed message', () => {
		for (let i = 1; i <= markdown.length; i++) {
			expect(() => renderAssistantStream(markdown.slice(0, i))).not.toThrow();
		}
		expect(renderAssistantStream(markdown).querySelector('.message-text').innerHTML)
			.toBe(renderMessage({ role: 'assistant', text: markdown }).querySelector('.message-text').innerHTML);
	});
	describe('copying a block', () => {
		const copies = async (text, render = renderMessage) => {
			const writeText = vi.fn(async () => {});
			vi.stubGlobal('navigator', { clipboard: { writeText } });
			const row = render === renderMessage ? renderMessage({ role: 'assistant', text }) : render(text);
			for (const button of row.querySelectorAll('.copy-block > button')) button.click();
			await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(row.querySelectorAll('.copy-block').length));
			return writeText.mock.calls.map(([value]) => value);
		};
		it('leaves out the quote marks but keeps the formatting', async () => {
			const text = 'Send this:\n\n> Hello **you**,\n>\n> - a\n>   - b\n>\n> > nested\n\n- item\n  > in a list\n\n```js\nconst x = 1;\n\n  y();\n```\n\n> ```\n> quoted code\n> ```';
			const expected = ['Hello **you**,\n\n- a\n  - b\n\n> nested', 'in a list', 'const x = 1;\n\n  y();', '```\nquoted code\n```'];
			expect(await copies(text)).toEqual(expected);
			expect(await copies(text, renderAssistantStream)).toEqual(expected);
		});
		it('copies the plain text when HTML adds quotes of its own', async () => {
			expect(await copies('<blockquote>html</blockquote>\n\n> some **bold**')).toEqual(['html', 'some bold']);
		});
		it('has no button for an empty quote or what users type', () => {
			expect(renderMessage({ role: 'assistant', text: '>' }).querySelector('.copy-block')).toBeNull();
			expect(renderMessage({ role: 'user', text: '> hi' }).querySelector('.copy-block')).toBeNull();
		});
	});
	it('removes executable HTML, styling, and unsafe URLs but retains safe links', () => {
		const row = renderAssistantStream('<script>alert(1)</script><img src=x onerror=alert(1)><svg onload=alert(1)></svg><iframe src=x></iframe><p style="position:fixed" onclick="alert(1)">Hi</p>\n\n[bad](javascript:alert%281%29) [good](https://example.com)');
		expect(row.querySelector('script,img,svg,iframe,[style],[onclick],[onerror]')).toBeNull();
		expect(row.querySelector('a').hasAttribute('href')).toBe(false);
		expect(row.querySelector('a[href]').getAttribute('href')).toBe('https://example.com');
	});
	for (const mode of ['history', 'stream']) {
		it(`opens safe Markdown and HTML links separately in ${mode}`, () => {
			const text = '[Markdown](https://example.com) <https://example.com/auto> <a href="http://example.com/raw" target="_self" rel="opener" onclick="alert(1)">HTML</a> [bad](javascript:alert%281%29)';
			const row = mode === 'history'
				? renderMessage({ role: 'assistant', text })
				: renderAssistantStream(text);
			const safeLinks = row.querySelectorAll('a[href]');
			expect(safeLinks).toHaveLength(3);
			for (const link of safeLinks) {
				expect(link.getAttribute('target')).toBe('_blank');
				expect(link.getAttribute('rel')).toBe('noopener noreferrer');
				expect(link.hasAttribute('onclick')).toBe(false);
			}
			const unsafeLink = row.querySelector('a:not([href])');
			expect(unsafeLink.hasAttribute('target')).toBe(false);
			expect(unsafeLink.hasAttribute('rel')).toBe(false);
		});
	}
	it('keeps table alignment and ordered-list start numbers', () => {
		const row = renderAssistantStream('| A | B |\n| --- | ---: |\n| x | 1 |\n\n3. third');
		expect(row.querySelectorAll('td')[1].getAttribute('align')).toBe('right');
		expect(row.querySelector('ol').getAttribute('start')).toBe('3');
	});
	it('only makes full HTTP URLs clickable', () => {
		const row = renderAssistantStream('[relative](./docs/cli.md) [root](/docs/cli.md) [fragment](#usage) [protocol-relative](//example.com/docs) [http](http://example.com/docs) [https](https://example.com/docs)');
		const links = Object.fromEntries([...row.querySelectorAll('a')]
			.map((link) => [link.textContent, link.getAttribute('href')]));
		expect(links).toEqual({
			relative: null,
			root: null,
			fragment: null,
			'protocol-relative': null,
			http: 'http://example.com/docs',
			https: 'https://example.com/docs',
		});
	});
	it('reuses completed Markdown while streaming instead of reparsing history', () => {
		const session = { history: Array.from({ length: 200 }, (_, i) => ({
			role: 'assistant', text: `**Reply ${i}**`,
		})) };
		renderMarkdownSpy.mockClear();
		renderHistoryFragments(session);
		expect(renderMarkdownSpy).toHaveBeenCalledTimes(200);
		for (const text of ['**Live', '**Live reply**']) {
			renderHistoryFragments(session);
			renderAssistantStream(text);
		}
		expect(renderMarkdownSpy).toHaveBeenCalledTimes(202);
	});
	it('shows the final answer in collapsed history even with a trailing manual shell result', () => {
		const session = { history: [
			{ role: 'user', text: 'Check the gesture' },
			{ role: 'assistant', stopReason: 'toolUse', thinkingText: 'Inspecting' },
			{ role: 'toolResult', toolName: 'bash', text: 'tests passed' },
			{ role: 'assistant', stopReason: 'stop', text: 'Found the cause: **15-bit values**.' },
			{ role: 'toolResult', toolName: 'bash', text: '' },
			{ role: 'user', text: 'Check other functions' },
		] };
		setCollapseLiveTurnDetails(true);
		try {
			const { fragments } = renderHistoryFragments(session);
			const answers = fragments.filter((row) => row.classList.contains('assistant'));
			expect(answers).toHaveLength(1);
			expect(answers[0].textContent).toContain('Found the cause:');
			expect(answers[0].querySelector('strong').textContent).toBe('15-bit values');
			expect(fragments).toHaveLength(5);
		} finally {
			setCollapseLiveTurnDetails(false);
		}
	});
	it('renders the OpenCode shell command, output and elapsed time together', () => {
		const output = 'added 5 packages, and changed 1 package in 8s';
		const row = renderMessage({ role: 'toolResult', toolName: 'shell', args: { command: 'npm install' },
			text: output, durationMs: 8700 });
		expect(row.querySelector('.tool-header').textContent).toBe('$ npm install');
		expect(row.querySelector('.tool-body').textContent).toBe(output);
		expect(row.querySelector('.tool-footer').textContent).toContain('Took 8.7s');
	});
	it('shows background completion output literally even when tool details are collapsed', () => {
		const launch = { role: 'toolResult', toolName: 'bash', args: { command: 'build', background: true }, text: 'started' };
		const notice = { role: 'toolResult', toolName: 'pi-background-bash', isNotification: true, isError: true,
			text: '[Background process exited with code 1]\n**failed** <img src=x>' };
		expect(renderMessage(launch).querySelector('.tool-header').textContent).toBe('$ build [background]');
		setCollapseLiveTurnDetails(true);
		try {
			for (const summary of [undefined, { runnerStatus: 'starting' }]) {
				const { fragments } = renderHistoryFragments({ liveTurnStartHistoryIndex: 0, history: [launch, notice] }, summary);
				const row = fragments.at(-1);
				expect(row.querySelector('.tool.error .tool-body').textContent).toBe(notice.text);
				expect(row.querySelector('img,strong')).toBeNull();
			}
		} finally { setCollapseLiveTurnDetails(false); }
	});
	it('keeps delivered steering messages visible during a collapsed live turn', () => {
		setCollapseLiveTurnDetails(true);
		try {
			const session = { liveTurnStartHistoryIndex: 1, history: [
				{ role: 'user', text: 'initial prompt' }, { role: 'toolResult', toolName: 'shell', text: 'working' },
				{ role: 'user', text: 'from the phone' },
			] };
			const { fragments } = renderHistoryFragments(session, { runnerStatus: 'starting' });
			expect(fragments.map(row => row.querySelector('.message-text').textContent)).toEqual(['initial prompt', 'from the phone']);
		} finally { setCollapseLiveTurnDetails(false); }
	});
	it('invalidates cached Markdown when message text changes', () => {
		const message = { role: 'assistant', text: '**Before**' };
		renderMessage(message);
		message.text = '**After**';
		renderMarkdownSpy.mockClear();
		const row = renderMessage(message);
		expect(row.querySelector('strong').textContent).toBe('After');
		expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);
	});
	it('keeps cached HTML sanitized and distinct messages independent', () => {
		const message = { role: 'assistant', timestamp: 1, text: '**Safe**<img src=x onerror=alert(1)>' };
		renderMessage(message);
		renderMarkdownSpy.mockClear();
		const cached = renderMessage(message);
		expect(cached.querySelector('strong').textContent).toBe('Safe');
		expect(cached.querySelector('img,[onerror]')).toBeNull();
		expect(renderMarkdownSpy).not.toHaveBeenCalled();
		const other = renderMessage({ ...message, text: '**Other**' });
		expect(other.querySelector('strong').textContent).toBe('Other');
		expect(renderMarkdownSpy).toHaveBeenCalledTimes(1);
	});
	it('keeps user messages, thinking, and tool output literal', () => {
		expect(renderMessage({ role: 'user', text: markdown }).querySelector('strong,table')).toBeNull();
		const thinking = renderMessage({ role: 'assistant', thinkingText: '**thinking**' });
		expect(thinking.querySelector('.thinking-text').textContent).toBe('**thinking**');
		const tool = renderToolMessage({ toolName: 'bash', text: '**output**' });
		expect(tool.querySelector('.tool-body').textContent).toBe('**output**');
	});
});
