import { test } from "node:test";
import assert from "node:assert/strict";
import { planReply, safeFilename, splitMessage, toSignal } from "../render.ts";

test("toSignal keeps Signal markdown: bold becomes a heading, code stays fenced", () => {
  const md = [
    "## Summary",
    "",
    "The **notice** says `rent` went up. See [the letter](https://example.test/x).",
    "",
    "---",
    "",
    "> quoted",
  ].join("\n");
  assert.equal(
    toSignal(md),
    ["**Summary**", "", "The **notice** says `rent` went up. See the letter (https://example.test/x).", "", "───", "", "quoted"].join(
      "\n",
    ),
  );
});

test("toSignal keeps fenced code blocks and their content untouched", () => {
  const md = ["Here:", "", "```ts", "let **x** = 1;", "```"].join("\n");
  assert.equal(toSignal(md), ["Here:", "", "```", "let **x** = 1;", "```"].join("\n"));
});

test("splitMessage leaves a short message alone", () => {
  assert.deepEqual(splitMessage("hello", 100), ["hello"]);
});

test("splitMessage splits on paragraphs and numbers the parts", () => {
  const text = ["a".repeat(60), "b".repeat(60), "c".repeat(60)].join("\n\n");
  const parts = splitMessage(text, 100);
  assert.equal(parts.length, 3);
  assert.match(parts[0], /^\(1\/3\)\n/);
  for (const part of parts) assert.ok(part.length <= 100 + "(1/3)\n".length);
});

test("splitMessage breaks an oversized paragraph at lines then spaces", () => {
  const lines = Array.from({ length: 10 }, (_, i) => `line ${i} ${"x".repeat(30)}`).join("\n");
  const parts = splitMessage(lines, 80);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(part.split("\n").every((line) => line.length <= 80));

  const single = "word ".repeat(40).trim();
  const wordParts = splitMessage(single, 50);
  assert.ok(wordParts.length > 1);
  for (const part of wordParts) assert.ok(part.split("\n").every((line) => line.length <= 50));
});

test("safeFilename removes paths, control characters and leading dots", () => {
  assert.equal(safeFilename("../../etc/passwd"), "passwd");
  assert.equal(safeFilename("Rechnung\n2026.pdf"), "Rechnung2026.pdf");
  assert.equal(safeFilename(".hidden"), "hidden");
  assert.equal(safeFilename(""), "attachment");
  assert.equal(safeFilename("a/b:c*d?.txt"), "b_c_d_.txt");
});

test("planReply keeps a short code block inline and fenced", () => {
  const md = "Answer:\n\n```py\nprint(1)\n```\n\nDone.";
  assert.deepEqual(planReply(md), [{ kind: "text", text: "Answer:\n\n```\nprint(1)\n```\n\nDone." }]);
});

test("planReply turns a wide code block into a named attachment", () => {
  const wide = "+".padEnd(60, "a");
  const md = `Before:\n\n\`\`\`diff\n${wide}\n\`\`\`\n\nAfter.`;
  const parts = planReply(md);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts[0], { kind: "text", text: "Before:" });
  assert.deepEqual(parts[1], { kind: "file", name: "code-1.diff", content: `${wide}\n` });
  assert.deepEqual(parts[2], { kind: "text", text: "After." });
});

test("planReply turns a long code block into an attachment and maps unknown languages to .txt", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  const parts = planReply(`\`\`\`wat\n${lines}\n\`\`\``);
  assert.deepEqual(parts, [{ kind: "file", name: "code-1.txt", content: `${lines}\n` }]);
});
