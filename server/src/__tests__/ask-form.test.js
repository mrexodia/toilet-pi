// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { sanitizeForm } from '../client/markdown.js';
import { createAskForm } from '../../public/ask-form.js';

const open = (html) => {
	const sent = [];
	const form = createAskForm(sanitizeForm(html), (text) => { sent.push(text); return true; });
	if (form) document.body.replaceChildren(form);
	return { form, $: (selector) => form.querySelector(selector), submit: () => { form.dispatchEvent(new Event('submit', { cancelable: true })); return sent[0]; } };
};
const type = (input, value) => { input.value = value; input.dispatchEvent(new Event('input')); };

describe('questions of OMP agents', () => {
	it('start with what the agent recommends and allow own words', () => {
		const html = `<form><p>I checked it.</p>
			<fieldset><legend>Which steps for <code>llvm</code>?</legend>
			<label><input type="checkbox" name="steps" value="approval" checked> Require approval</label>
			<label><input type="checkbox" name="steps" value="push" checked> Push <code>ci.yml</code> to master</label></fieldset>
			<p>When?</p><label><input type="radio" name="when" value="now" checked> Now</label><label><input type="radio" name="when" value="later"> Later</label></form>`;
		expect(open(html).submit()).toBe('Answers to your questions:\n\nWhich steps for llvm?\n→ Require approval\n→ Push ci.yml to master\n\nWhen?\n→ Now');
		const { $, form, submit } = open(html);
		$('[value=push]').checked = false;
		const [steps, when] = form.querySelectorAll('.ask-other');
		type(steps, 'tell the others');
		type(when, 'on Monday');
		expect($('[value=now]').checked).toBe(false);
		expect(submit()).toBe('Answers to your questions:\n\nWhich steps for llvm?\n→ Require approval\n→ tell the others\n\nWhen?\n→ on Monday');
	});

	it('read text, lists, lone checkboxes, and labels elsewhere', () => {
		const { $, submit } = open(`<label>Branch <input name="title" value="main"></label><label for="n">Count</label><input id="n" type="number" name="action" value="3">
			<label>Where <select name="where"><option value="a">Here</option><option value="b" selected>There</option></select></label>
			<label><input type="checkbox" name="force"> Force it</label><label>Notes <textarea name="notes"></textarea></label><input type="hidden" name="secret" value="x"><input name="">`);
		expect($('label[for]').htmlFor).toBe($('[type=number]').id);
		expect($('[type=number]').id).toBe('ask-n');
		expect(submit()).toBe('Answers to your questions:\n\nBranch\n→ main\n\nCount\n→ 3\n\nWhere\n→ There\n\nForce it\n→ No\n\nNotes\n→ (no answer)');
	});

	it('turn cards into yes or no', () => {
		const { form, submit } = open('<form><p>Which should I fix?</p><booldeck yes="Fix" no="Ignore"><card name="a"><p>Slow query</p><pre>select 1</pre></card><card name="b"><img src="x.png" alt="Badge"><p>Old badge</p></card></booldeck></form>');
		expect(form.querySelectorAll('.ask-other')).toHaveLength(0);
		expect(form.textContent).toContain('[image: Badge]');
		form.querySelector('[name=a]').checked = true;
		expect(submit()).toBe('Answers to your questions:\n\nSlow query\n→ Fix\n\nOld badge\n→ (no answer)');
	});

	it('cannot bring code, styles, or requests to other servers', () => {
		const { form } = open('<form action="https://evil.example" onsubmit="x()"><style>*{}</style><script>x()</script><img src="https://evil.example/x.png" onerror="x()"><iframe src="https://evil.example"></iframe><p style="position:fixed" onclick="x()">Hi <a href="javascript:x()">a</a></p><button formaction="https://evil.example">Go</button><input name="a" onfocus="x()" autofocus></form>');
		expect(form.querySelector('style,script,img,iframe,[style],[onclick],[onfocus],[autofocus],[href],[formaction],form')).toBeNull();
		expect(form.hasAttribute('action')).toBe(false);
		expect(form.querySelectorAll('button')).toHaveLength(1);
	});

	it('are left to the normal view without anything to fill in', () => {
		for (const html of ['', '<p>Hm?</p>', '<input type="submit">']) expect(open(html).form).toBeNull();
	});
});
