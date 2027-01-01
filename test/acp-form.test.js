import assert from "node:assert/strict";
import test from "node:test";
import { answerText, formContent, problemWith, readForm, readReply } from "../acp/form.js";

const titled = (...titles) => titles.map((title, index) => ({ const: String(index + 1), title }));
const other = { type: "string", title: "Other" };
const form = (properties, required) => readForm({ message: "Some questions", requestedSchema: { type: "object", properties, required } });
const agy = form({
  q1: { type: "array", title: "Colours?", items: { anyOf: titled("red", "blue", "yellow") } }, q1_other: other,
  q2: { type: "string", title: "Pet?", oneOf: titled("cat", "dog") }, q2_other: other,
});
const sent = ({ fields }, text) => formContent(fields, readReply(fields, text));

test("agy's extra field for your own words belongs to its question", () => {
  assert.deepEqual(agy.fields.map((field) => [field.id, field.other, field.many, field.options.length]), [["q1", "q1_other", true, 3], ["q2", "q2_other", false, 2]]);
  // Not without a question that has options.
  assert.deepEqual(form({ q_other: other, text: { type: "string" }, text_other: other }).fields.map((field) => field.id), ["q_other", "text", "text_other"]);
});

test("a chat message answers by number, by name or in your own words", () => {
  assert.deepEqual(sent(agy, "1: 1, 3, 2: 2"), { q1: ["1", "3"], q2: "2" });
  assert.deepEqual(sent(agy, "1: red, dark green\n2: a hamster, or two"), { q1: ["1"], q1_other: "dark green", q2_other: "a hamster, or two" });
  assert.deepEqual(sent(agy, "2) DOG; 1) skip"), { q2: "2" });
  assert.deepEqual([...readReply(agy.fields, "2: 1").keys()], ["q2"]);
  const pets = form({ a: { type: "string", oneOf: titled("cat", "dog") }, b: { type: "string", oneOf: titled("cat", "dog") } });
  for (const text of ["2 1", "2, 1", "1. 2\n2. 1"]) assert.deepEqual(sent(pets, text), { a: "2", b: "1" }, text);
  const one = form({ q1: { type: "string", title: "Pet?", oneOf: titled("cat", "dog") }, q1_other: other });
  assert.deepEqual(sent(one, "2"), { q1: "2" });
  assert.deepEqual(sent(one, "something at 10: 30, 1: really"), { q1_other: "something at 10: 30, 1: really" });
});

test("what cannot be an answer is explained", () => {
  assert.throws(() => readReply(agy.fields, "1: 9"), /Question 1: there is no option 9\./);
  assert.throws(() => readReply(agy.fields, "whatever you think"), /can't tell which question/);
  // One number each, but the first question takes several: too easy to misread.
  assert.throws(() => readReply(agy.fields, "1 2"), /can't tell which question/);
  const strict = form({ size: { type: "integer", minimum: 1, maximum: 5 }, kind: { type: "string", enum: ["a", "b"] }, ok: { type: "boolean" } }, ["kind"]);
  assert.deepEqual(sent(strict, "1: 3, 2: b, 3: yes"), { size: 3, kind: "b", ok: true });
  for (const [text, problem] of [["1: 2.5", /whole number/], ["1: 6", /at most 5/], ["2: c", /number of an option/], ["2: skip", /needs an answer/]]) assert.throws(() => readReply(strict.fields, text), problem);
});

test("limits of a question are checked", () => {
  const [name, several] = form({ name: { type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" }, several: { type: "array", items: { enum: ["a", "b", "c"] }, minItems: 2, maxItems: 2 } }).fields;
  const text = (value) => problemWith(name, { picked: [], text: value });
  assert.deepEqual([text("a"), text("abcde"), text("AB"), text("abc")], ["Use at least 2 characters", "Use at most 4 characters", "This must match ^[a-z]+$", null]);
  const pick = (count) => problemWith(several, { picked: several.options.slice(0, count), text: "" });
  assert.deepEqual([pick(1), pick(2), pick(3)], ["Choose at least 2", null, "Choose at most 2"]);
  assert.equal(answerText({ picked: several.options.slice(0, 2), text: "more" }), "a, b, more");
});

test("forms we cannot show are left to the agent, and a lone question may be in the message", () => {
  for (const properties of [{}, { a: { type: "object" } }, { a: { type: "array", items: {} } }]) assert.equal(form(properties), null);
  const { message, fields } = readForm({ message: "How?", requestedSchema: { properties: { strategy: { type: "string", enum: ["careful"] } } } });
  assert.deepEqual([message, fields[0].title], ["", "How?"]);
});
