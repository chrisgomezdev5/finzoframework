import assert from "node:assert/strict";
import test from "node:test";
import { withBook, invoiceIssued } from "@finzo/core";

const scope = { tenantId: "firm", principalId: "user", bookId: "client" };

function fixture(allowed) {
  const calls = [];
  const db = {
    async query(sql, args) {
      calls.push([sql, args]);
      return { rows: [{ allowed, id: "42" }] };
    },
    release(discard) { calls.push(["release", discard]); }
  };
  return { calls, pool: { async connect() { return db; } } };
}

test("scoped post binds verified identity and closes its handle", async () => {
  const { pool, calls } = fixture(true);
  let handle;
  await withBook(pool, scope, async book => {
    handle = book;
    await book.post({ bookId: "wrong", actor: "wrong", key: "inv-1", source: "1",
      effectiveDate: "2026-01-01", lines: invoiceIssued(100n) });
  });
  assert.deepEqual(calls[1][1], ["firm","user"]);
  assert.equal(calls[3][1][0], "client");
  assert.equal(JSON.parse(calls[3][1][2]).actor, "user");
  assert.equal(calls.at(-2)[0], "commit");
  assert.throws(() => handle.trialBalance("2026-01-01"), /ended/);
});

test("denied scope rolls back before invoking application logic", async () => {
  const { pool, calls } = fixture(false);
  await assert.rejects(withBook(pool, scope, async () => assert.fail()), /denied/);
  assert.equal(calls.at(-2)[0], "rollback");
  assert.deepEqual(calls.at(-1), ["release", false]);
});
