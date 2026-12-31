/** A small line diff in Pi's display format: a sign, the line number and the text. */

const MAX_CELLS = 4_000_000;

/** Longest common subsequence of two line lists, as [sign, text] rows. */
function diffMiddle(a, b) {
  if (a.length * b.length > MAX_CELLS) return [...a.map((t) => ["-", t]), ...b.map((t) => ["+", t])];
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  const rows = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { rows.push([" ", a[i]]); i++; j++; }
    else if (i < a.length && (j >= b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) rows.push(["-", a[i++]]);
    else rows.push(["+", b[j++]]);
  }
  return rows;
}

const splitLines = (text) => {
  if (!text) return [];
  const lines = String(text).replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/** @returns {{ diff: string, firstChangedLine: number | null, added: number, removed: number }} */
export function lineDiff(oldText, newText, context = 3) {
  const a = splitLines(oldText), b = splitLines(newText);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const rows = [
    ...a.slice(0, head).map((t) => [" ", t]),
    ...diffMiddle(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((t) => [" ", t]),
  ];
  const changed = rows.flatMap(([sign], index) => (sign === " " ? [] : [index]));
  if (changed.length === 0) return { diff: "", firstChangedLine: null, added: 0, removed: 0 };
  const pad = String(Math.max(a.length, b.length)).length;
  const out = [];
  let oldLine = 1, newLine = 1, first = null, added = 0, removed = 0, next = 0, last = -1;
  rows.forEach(([sign, text], index) => {
    while (next < changed.length && changed[next] < index) last = changed[next++];
    const near = (next < changed.length && changed[next] - index <= context) || (last >= 0 && index - last <= context);
    const number = sign === "+" ? newLine : oldLine;
    if (sign !== " ") first ??= newLine;
    if (sign !== "+") oldLine++;
    if (sign !== "-") newLine++;
    if (sign === "+") added++;
    if (sign === "-") removed++;
    if (near) out.push(`${sign}${String(number).padStart(pad)} ${text}`);
    else if (out.length > 0 && !out.at(-1).endsWith(" ...")) out.push(` ${" ".repeat(pad)} ...`);
  });
  if (out.at(-1)?.endsWith(" ...")) out.pop();
  return { diff: out.join("\n"), firstChangedLine: first, added, removed };
}
