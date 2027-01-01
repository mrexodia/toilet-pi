import { marked } from 'marked';
import DOMPurify from 'dompurify';

// Add trusted navigation attributes only after the link's URL has been sanitized.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
	if (node.nodeName === 'A' && node.hasAttribute('href')) {
		node.setAttribute('target', '_blank');
		node.setAttribute('rel', 'noopener noreferrer');
	}
});

export function renderMarkdown(text) {
	return DOMPurify.sanitize(marked.parse(text, { gfm: true, async: false }), {
		ALLOWED_TAGS: ['p', 'br', 'hr', 'strong', 'em', 'del', 'a', 'code', 'pre',
			'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
			'table', 'thead', 'tbody', 'tr', 'th', 'td'],
		ALLOWED_ATTR: ['href', 'title', 'start', 'align'],
		ALLOWED_URI_REGEXP: /^https?:\/\//i,
		// Not URLs; without this the pattern above strips them.
		ADD_URI_SAFE_ATTR: ['start', 'align'],
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
	});
}

/** The HTML form of a question: only its text and its controls. The `<form>` itself goes, so no control name can hide a property of it. */
export function sanitizeForm(html) {
	return DOMPurify.sanitize(html, {
		ALLOWED_TAGS: ['p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'del', 'a', 'code', 'pre', 'div', 'span',
			'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
			'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'booldeck', 'card',
			'fieldset', 'legend', 'label', 'input', 'select', 'optgroup', 'option', 'textarea'],
		ALLOWED_ATTR: ['href', 'title', 'start', 'align', 'alt', 'id', 'for', 'name', 'type', 'value', 'checked', 'selected', 'disabled',
			'multiple', 'size', 'label', 'placeholder', 'min', 'max', 'step', 'rows', 'yes', 'no'],
		ADD_URI_SAFE_ATTR: ['yes', 'no', 'min', 'max', 'start', 'align'],
		// Otherwise names such as "title" or "action" are dropped.
		SANITIZE_DOM: false,
		ALLOW_DATA_ATTR: false,
		ALLOW_ARIA_ATTR: false,
		RETURN_DOM_FRAGMENT: true,
	});
}

/** The Markdown inside every quote, without the ">" marks, in the order the quotes are rendered. */
export function quoteSources(text) {
	const sources = [];
	marked.walkTokens(marked.lexer(text, { gfm: true }), (token) => {
		if (token.type === 'blockquote') sources.push(token.text.trim());
	});
	return sources;
}
