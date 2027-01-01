/**
 * The question an OMP agent has open, as a form. Its `ask` tool gets one HTML form, which the web receives with the
 * tool's arguments. OMP has no way to fill in that form from outside, but a message closes it and goes to the agent
 * instead, so the answers are sent as one.
 */

const CONTROLS = "input, select, textarea";
const plain = (text) => String(text || "").replace(/\s+/g, " ").trim();

function make(tag, className, text) {
	const el = document.createElement(tag);
	if (className) el.className = className;
	if (text) el.textContent = text;
	return el;
}

/** The text that belongs to a control, without what is in the control. */
function labelText(control, root) {
	const label = control.closest("label") || (control.id && [...root.querySelectorAll("label")].find((el) => el.htmlFor === control.id));
	if (!label) return "";
	const copy = label.cloneNode(true);
	for (const el of copy.querySelectorAll(CONTROLS)) el.remove();
	return plain(copy.textContent);
}

/** What a group of options is about: the title of its fieldset, or the text before it. */
function groupQuestion(control, root) {
	const legend = plain(control.closest("fieldset")?.querySelector("legend")?.textContent);
	if (legend) return legend;
	for (let el = control; el && el !== root; el = el.parentElement) {
		for (let before = el.previousElementSibling; before; before = before.previousElementSibling) {
			if (!before.matches(`label, ${CONTROLS}`) && !before.querySelector(CONTROLS) && plain(before.textContent)) return plain(before.textContent);
		}
	}
	return "";
}

/** Cards that are swiped to yes or no in the terminal become a choice. */
function replaceCards(root) {
	for (const card of root.querySelectorAll("card")) {
		const deck = card.closest("booldeck");
		const fieldset = make("fieldset");
		const title = card.querySelector("p, h1, h2, h3, h4, h5, h6");
		fieldset.append(make("legend", "", plain((title || card).textContent)));
		if (title) {
			title.remove();
			fieldset.append(...card.childNodes);
		}
		for (const [value, text] of [["yes", deck?.getAttribute("yes") || "Yes"], ["no", deck?.getAttribute("no") || "No"]]) {
			const label = make("label");
			const input = make("input");
			input.type = "radio";
			input.name = card.getAttribute("name") || "";
			input.value = value;
			input.dataset.card = "true";
			label.append(input, ` ${text}`);
			fieldset.append(label);
		}
		card.replaceWith(fieldset);
	}
}

/** OMP adds "Other" to every group of options, so agents leave it out of the form. */
function addOther(options) {
	const label = make("label", "ask-option");
	const choice = make("input");
	choice.type = options[0].type;
	choice.name = options[0].name;
	choice.setAttribute("aria-label", "Other");
	const text = make("input", "ask-other");
	text.type = "text";
	text.placeholder = "Other…";
	text.setAttribute("aria-label", "Other answer");
	text.addEventListener("input", () => { choice.checked = text.value.trim() !== ""; });
	label.append(choice, text);
	const last = options.at(-1);
	(last.closest("label") || last).after(label);
	return { choice, text };
}

function readQuestions(root) {
	const groups = new Map();
	for (const control of root.querySelectorAll(CONTROLS)) {
		if (["hidden", "submit", "reset", "button", "image", "file"].includes(control.type)) {
			control.remove();
			continue;
		}
		const grouped = control.type === "radio" || control.type === "checkbox";
		// Without a name it is not part of the answers.
		if (!control.name) control.disabled = true;
		else if (grouped && groups.has(control.name)) groups.get(control.name).push(control);
		else groups.set(grouped ? control.name : control, [control]);
	}
	return [...groups.values()].map((controls) => {
		const [first] = controls;
		if (first.type !== "radio" && first.type !== "checkbox") {
			const answers = () => (first.matches("select") ? [...first.selectedOptions].map((option) => plain(option.textContent)) : [first.value.trim()]);
			return { name: first.name, question: labelText(first, root) || groupQuestion(first, root) || first.placeholder, answers };
		}
		for (const control of controls) control.closest("label")?.classList.add("ask-option");
		const text = (control) => labelText(control, root) || control.value;
		if (first.type === "checkbox" && controls.length === 1) {
			return { name: first.name, question: text(first), answers: () => [first.checked ? "Yes" : "No"] };
		}
		const other = first.dataset.card ? null : addOther(controls);
		return {
			name: first.name,
			question: groupQuestion(first, root),
			answers: () => [...controls.filter((control) => control.checked).map(text), other?.choice.checked ? other.text.value.trim() : ""],
		};
	});
}

/**
 * @param {DocumentFragment} content the agent's form, sanitized
 * @param {(text: string) => boolean} onAnswer sends the message; false if that is not possible now
 * @returns {HTMLFormElement | null} null if there is nothing to fill in
 */
export function createAskForm(content, onAnswer) {
	const body = make("div", "ask-body markdown");
	body.append(content);
	// IDs are only for labels here and must not meet those of the page.
	for (const el of body.querySelectorAll("[id]")) el.id = `ask-${el.id}`;
	for (const el of body.querySelectorAll("label[for]")) el.htmlFor = `ask-${el.htmlFor}`;
	for (const image of body.querySelectorAll("img")) image.replaceWith(`[image${image.alt ? `: ${image.alt}` : ""}]`);
	replaceCards(body);
	const questions = readQuestions(body);
	if (questions.length === 0) return null;

	const form = make("form", "ask-form");
	const controls = make("fieldset", "ask-controls");
	const button = make("button", "primary", questions.length > 1 ? "Send answers" : "Send answer");
	button.type = "submit";
	const footer = make("div", "ask-footer");
	footer.append(make("span", "", "Or write a message instead."), button);
	controls.append(body, footer);
	form.append(make("div", "ask-title", "The agent is asking"), controls);
	form.noValidate = true;
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (controls.disabled) return;
		const seen = new Set();
		const answers = questions.map(({ name, question, answers }) => {
			const title = question && !seen.has(question) ? question : [question, `(${name})`].filter(Boolean).join(" ");
			seen.add(question);
			const given = answers().filter(Boolean);
			return [title, ...(given.length > 0 ? given : ["(no answer)"]).map((answer) => `→ ${answer}`)].join("\n");
		});
		if (!onAnswer(`${questions.length > 1 ? "Answers to your questions" : "Answer to your question"}:\n\n${answers.join("\n\n")}`)) return;
		controls.disabled = true;
		button.textContent = "Sent";
	});
	return form;
}
