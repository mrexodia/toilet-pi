/**
 * Questions an agent asks with ACP's `elicitation/create`, as a list of fields, and what people answer to them.
 *
 * An answer is `{ picked, text }`: the chosen options, and the person's own words. Fields without options only have
 * `text`. `null` leaves a question out.
 */

import { clean, oneLine } from "./tools.js";

/** Tells the agent that it can ask. Without it, agents print their questions as text and end the turn. */
export const ASKS = { elicitation: { form: {} } };

const option = (value, label, description = "") => ({ value, label: oneLine(label) || String(value), description: oneLine(description) });

function readOptions(schema) {
  if (schema.type === "boolean") return [option(true, "Yes"), option(false, "No")];
  const from = schema.type === "array" ? schema.items : schema;
  const titled = from?.oneOf ?? from?.anyOf;
  if (Array.isArray(titled)) return titled.map((entry) => option(entry.const, entry.title, entry.description));
  return Array.isArray(from?.enum) ? from.enum.map((value) => option(value, value)) : [];
}

/** @returns the questions of a form, or null if it has something we cannot ask. */
export function readForm({ message, requestedSchema }) {
  const schemas = Object.entries(requestedSchema?.properties ?? {});
  if (schemas.length === 0) return null;
  const required = Array.isArray(requestedSchema.required) ? requestedSchema.required : [];
  const fields = [];
  for (const [id, schema] of schemas) {
    if (!["string", "number", "integer", "boolean", "array"].includes(schema?.type)) return null;
    const options = readOptions(schema);
    if (schema.type === "array" && options.length === 0) return null;
    // agy has a second field for an answer in your own words.
    const base = id.endsWith("_other") && schema.type === "string" && options.length === 0 && fields.find((field) => field.id === id.slice(0, -6) && field.options.length > 0);
    if (base) { base.other = id; continue; }
    fields.push({
      id, schema, options, many: schema.type === "array", required: required.includes(id), other: null,
      title: clean(schema.title ?? "").trim() || (schemas.length === 1 && oneLine(message) ? "" : oneLine(id)), description: clean(schema.description ?? "").trim(),
    });
  }
  // A lone question may only be in the message.
  const title = clean(message ?? "").trim();
  if (fields.length === 1 && !fields[0].title) return { message: "", fields: [{ ...fields[0], title }] };
  return { message: title, fields };
}

/** What is wrong with an answer, or null. */
export function problemWith({ schema, options, many, required }, answer) {
  if (answer === null) return required ? "This question needs an answer" : null;
  const { picked, text } = answer;
  if (options.length > 0) {
    if (picked.length === 0 && (required || !text)) return "Choose one of the options";
    if (many && picked.length > 0 && picked.length < (schema.minItems ?? 0)) return `Choose at least ${schema.minItems}`;
    if (many && picked.length > (schema.maxItems ?? Infinity)) return `Choose at most ${schema.maxItems}`;
    return null;
  }
  if (schema.type === "string") {
    if (text.length < (schema.minLength ?? 0)) return `Use at least ${schema.minLength} characters`;
    if (text.length > (schema.maxLength ?? Infinity)) return `Use at most ${schema.maxLength} characters`;
    try { if (schema.pattern && !new RegExp(schema.pattern, "u").test(text)) return `This must match ${oneLine(schema.pattern)}`; } catch { /* Not a pattern we can check. */ }
    return null;
  }
  const number = Number(text);
  if (!text.trim() || !Number.isFinite(number) || (schema.type === "integer" && !Number.isInteger(number))) return schema.type === "integer" ? "This must be a whole number" : "This must be a number";
  if (number < (schema.minimum ?? -Infinity)) return `This must be at least ${schema.minimum}`;
  if (number > (schema.maximum ?? Infinity)) return `This must be at most ${schema.maximum}`;
  return null;
}

/** The answers as the agent wants them. @param {Map<string, object | null>} answers by field ID */
export function formContent(fields, answers) {
  const content = {};
  for (const { id, schema, options, many, other } of fields) {
    const answer = answers.get(id);
    if (!answer) continue;
    if (options.length === 0) content[id] = schema.type === "string" ? answer.text : Number(answer.text);
    else {
      if (answer.picked.length > 0) content[id] = many ? answer.picked.map((each) => each.value) : answer.picked[0].value;
      if (other && answer.text) content[other] = answer.text;
    }
  }
  return content;
}

export const answerText = (answer) => (answer ? [...answer.picked.map((each) => each.label), oneLine(answer.text)].filter(Boolean).join(", ") : "skipped");

/** One answer in text: option numbers or names, or your own words. Throws what to say when it is none of these. */
function readAnswer(field, text) {
  const { options, many, other } = field;
  const skips = /^skip$/i.test(text);
  let answer;
  if (options.length === 0) answer = skips ? null : { picked: [], text };
  else {
    const parts = (many ? text.split(/^[\d\s,]+$/.test(text) ? /[\s,]+/ : /\s*,\s*/) : [text]).filter(Boolean);
    const picked = [], rest = [];
    for (const part of parts) {
      const byName = options.find((each) => each.label.toLowerCase() === part.toLowerCase());
      const found = byName ?? (/^\d+$/.test(part) ? options[Number(part) - 1] : null);
      if (found === undefined) throw new Error(`there is no option ${part}`);
      if (found === null) rest.push(part); else if (!picked.includes(found)) picked.push(found);
    }
    if (skips && picked.length === 0) answer = null;
    else if (rest.length > 0 && !other) throw new Error("answer with the number of an option");
    else answer = { picked, text: rest.join(", ") };
  }
  const problem = problemWith(field, answer);
  if (problem) throw new Error(problem[0].toLowerCase() + problem.slice(1));
  return answer;
}

/**
 * Answers in a chat message: the whole text for a single question, otherwise `1: 2, 2: own words`, or just one number
 * for every question. @returns {Map<string, object | null>} what was answered, by field ID
 */
export function readReply(fields, text) {
  const reply = text.trim();
  const answers = new Map();
  const read = (index, part) => {
    try { answers.set(fields[index].id, readAnswer(fields[index], part.trim())); } catch (error) { throw new Error(fields.length > 1 ? `Question ${index + 1}: ${error.message}.` : `${error.message[0].toUpperCase()}${error.message.slice(1)}.`); }
  };
  if (fields.length === 1) { read(0, reply); return answers; }
  const numbers = /^\d+(?:[\s,]+\d+)+$/.test(reply) ? reply.split(/[\s,]+/) : [];
  if (numbers.length === fields.length && !fields.some((field) => field.many)) {
    numbers.forEach((number, index) => read(index, number));
    return answers;
  }
  const marks = [...reply.matchAll(/(?:^|[,;\n])\s*(\d{1,2})\s*(?:[:=)]|\.\s)\s*/g)].filter((mark) => fields[Number(mark[1]) - 1]);
  if (marks[0]?.index !== 0) throw new Error("I can't tell which question that answers.");
  marks.forEach((mark, index) => read(Number(mark[1]) - 1, reply.slice(mark.index + mark[0].length, marks[index + 1]?.index)));
  return answers;
}
