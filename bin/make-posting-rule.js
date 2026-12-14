import { existsSync, lstatSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export function makePostingRule(name) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) || name.length > 80 ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) {
    throw new Error("Use a lowercase, dash-separated rule name such as payment-received.");
  }
  const root = path.resolve("posting-rules");
  mkdirSync(root, { recursive: true });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("posting-rules must be a local directory.");
  const dir = path.join(root, name);
  if (existsSync(dir)) throw new Error(`Rule destination already exists: posting-rules/${name}`);
  // Creating the directory exclusively reserves the entire rule/test pair.
  mkdirSync(dir);
  const created = [];
  const receipt = name === "payment-received";
  const debit = receipt ? "cash" : "accounts_receivable";
  const credit = receipt ? "accounts_receivable" : "service_revenue";
  const files = {
    "rule.mts": `import type { JournalLine } from "@finzo/core";

export function buildLines(amountMinor: bigint): JournalLine[] {
  if (typeof amountMinor !== "bigint" || amountMinor <= 0n) throw new Error("Expected positive minor units");
  return [
    { account: "${debit}", side: "debit", amountMinor },
    { account: "${credit}", side: "credit", amountMinor },
  ];
}
`,
    "rule.test.mjs": `import test from "node:test";
import assert from "node:assert/strict";
import { prepareEntry } from "@finzo/core";
import { buildLines } from "./rule.mts";

test("${name} produces the expected journal", () => {
  const lines = buildLines(12345n);
  const journal = prepareEntry({ bookId: "demo", key: "example/1", actor: "tester",
    effectiveDate: "2026-01-28", source: "DOC-1", lines });
  assert.deepEqual(journal.lines, [
    { account: "${debit}", side: "debit", amount: "12345" },
    { account: "${credit}", side: "credit", amount: "12345" },
  ]);
  assert.throws(() => buildLines(0n), /positive minor units/);
});
`,
  };
  try {
    for (const [file, contents] of Object.entries(files)) {
      const target = path.join(dir, file);
      writeFileSync(target, contents, { flag: "wx" });
      created.push(target);
    }
  } catch (error) {
    for (const target of created) unlinkSync(target);
    rmdirSync(dir);
    throw error;
  }
  console.log(`Created posting-rules/${name}/rule.mts and rule.test.mjs\nRun: node --experimental-strip-types --test posting-rules/${name}/rule.test.mjs`);
}
