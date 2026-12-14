import assert from "node:assert/strict";
import test from "node:test";
import { invoiceIssued, post, prepareEntry } from "@finzo/core";

const invoice = { bookId: "demo", key: "invoice/101", source: "INV-101", actor: "chris",
  effectiveDate: "2026-01-28", lines: invoiceIssued(100000n) };

test("invoice posts exact amounts with its source and idempotency key", async () => {
  const db = { async query(sql, [book, key, json]) {
    assert.match(sql, /finzo\.post/);
    assert.equal(book, "demo");
    assert.equal(key, invoice.key);
    const payload = JSON.parse(json);
    assert.equal(payload.source, "INV-101");
    assert.deepEqual(payload.lines.map(line => line.amount), ["100000", "100000"]);
    return { rows: [{ id: "1" }] };
  }};
  assert.equal(await post(db, invoice), "1");
});

test("rejects unbalanced postings and nonpositive amounts", () => {
  const lines = invoiceIssued(100n);
  lines[1].amountMinor = 99n;
  assert.throws(() => prepareEntry({ ...invoice, lines }), /balance/);
  assert.throws(() => prepareEntry({ ...invoice, lines: invoiceIssued(0n) }), /positive/);
});

test("posting rejects fractional minor units before executing SQL", async () => {
  const db = { query() { assert.fail("Invalid precision reached the database"); } };
  for (const amount of [0.1, "0.1"]) {
    await assert.rejects(post(db, { ...invoice, lines: invoiceIssued(amount) }), /positive minor units/);
  }
});
