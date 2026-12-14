import pg from "pg";
import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTransactionIdentity, withBook, defineFiscalYear } from "@finzo/core";
import { journalWithDocument } from "./source-drill-down.js";

const loadRule = name => import(pathToFileURL(path.resolve("posting-rules", name, "rule.mts")).href);
const invoice = await loadRule("invoice-issued");
const receipt = await loadRule("payment-received");
const pool = new pg.Pool();
const scope = { tenantId: "preview", principalId: "developer", bookId: "preview-service" };
try {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await setTransactionIdentity(client, scope);
    await client.query("select finzo.initialize_book($1,'USD',2)", [scope.bookId]);
    await client.query("select finzo.set_book_role($1,$2,'poster')", [scope.bookId,scope.principalId]);
    const year = await client.query("select 1 from finzo.fiscal_years where book_id=$1 and label='FY26'", [scope.bookId]);
    if (!year.rowCount) await defineFiscalYear(client, scope.bookId, "FY26", "2026-01-01", ["2026-01-31","2026-02-28"]);
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  } finally {
    client.release();
  }
  const records = [
    { id: "INV-101", type: "invoice", date: "2026-01-28", lines: invoice.buildLines(100000n) },
    { id: "RCPT-201", type: "receipt", invoiceId: "INV-101", date: "2026-02-03", lines: receipt.buildLines(60000n) },
  ];
  const documents = {
    async findReadable(user, bookId, source) {
      if (user !== scope.principalId || bookId !== scope.bookId) return null;
      return records.find(record => record.id === source);
    },
  };
  await withBook(pool, scope, async book => {
    for (const record of records) {
      const entryId = await book.post({ key: record.type + "/" + record.id, source: record.id,
        effectiveDate: record.date, lines: record.lines });
      const result = await journalWithDocument(book, entryId, scope.principalId, documents);
      assert.ok(result.href);
      console.log(record.id, result.href);
    }
    const report = await book.trialBalanceForPeriod({ fiscalYear: "FY26", period: 2 });
    console.table(report.rows);
    const ar = report.rows.find(row => row.code === "accounts_receivable");
    const activity = await book.accountActivity(ar.accountId, { fiscalYear: "FY26", period: 2 });
    assert.deepEqual([activity.openingMinor, activity.creditMinor, activity.endingMinor], [100000n,60000n,40000n]);
    assert.deepEqual([report.totals.debitMinor, report.totals.creditMinor, report.totals.endingDebitMinor,
      report.totals.endingCreditMinor], [60000n,60000n,100000n,100000n]);
  });
} finally {
  await pool.end();
}
