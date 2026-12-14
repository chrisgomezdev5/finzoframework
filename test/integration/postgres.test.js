import { assertJournalBalanced, assertJournalLines, assertAccountBalance, assertTrialBalanceTotals } from "@finzo/core/testing";
import { journalWithDocument } from "../../examples/source-drill-down.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import pg from "pg";
import { reverseEntry, closePeriod, fiscalPeriodForDate, invoiceIssued, post, setTransactionIdentity, trialBalance, withBook } from "@finzo/core";

test("Finzo posting through two PostgreSQL sessions", async t => {
  const server = {
    host: process.env.PGHOST ?? "127.0.0.1",
    port: Number(process.env.PGPORT ?? 5433),
    user: process.env.PGUSER ?? "finzo_owner",
    password: process.env.PGPASSWORD ?? process.env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5000,
  };
  const database = "finzo_it_" + randomUUID().replaceAll("-", "");
  const control = new pg.Client({ ...server, database: "postgres" });
  await control.connect();
  let created = false;
  let pool;
  let writer;
  let observer;
  try {
    const template = process.env.FINZO_TEST_TEMPLATE;
    if (template && !/^finzo_test_[a-z0-9_]+$/.test(template)) throw new Error("Expected a finzo_test_* template");
    await control.query(`create database ${database} template ${template ?? "template0"}`);
    created = true;
    if (!template) {
      execFileSync(process.execPath, [fileURLToPath(new URL("../../bin/finzo.js", import.meta.url)), "migrate"], {
        stdio: "inherit",
        env: { ...process.env, PGHOST: server.host, PGPORT: String(server.port), PGUSER: server.user,
          PGPASSWORD: server.password, PGDATABASE: database },
      });
    }
    pool = new pg.Pool({ ...server, database, max: 2, statement_timeout: 10000 });
    await pool.query(`insert into finzo.tenants values ('integration');
      insert into finzo.tenant_members values ('integration','tester',true);
      alter table finzo.journal_events add constraint injected_failure check (request_key <> 'fail-audit');
      create table public.test_invoices (id text primary key);
      grant select, insert on public.test_invoices to finzo_runtime`);
    writer = await pool.connect();
    observer = await pool.connect();
    for (const client of [writer, observer]) {
      await client.query("set role finzo_runtime");
      assert.equal((await client.query("select current_user")).rows[0].current_user, "finzo_runtime");
    }
    assert.notEqual(writer.processID, observer.processID);
    const scope = { tenantId: "integration", principalId: "tester", bookId: "book" };
    async function begin(client) {
      await client.query("begin isolation level read committed");
      await setTransactionIdentity(client, scope);
    }
    await begin(writer);
    await writer.query("select finzo.initialize_book('book','USD',2)");
    await writer.query("select finzo.set_book_role('book','tester','poster')");
    await writer.query("select finzo.define_fiscal_year('book','FY26','2026-01-01',array[date '2026-01-31',date '2026-12-31'])");
    await writer.query("commit");
    const invoice = { bookId: "book", actor: "tester", source: "INV-1", key: "issue-1",
      effectiveDate: "2026-01-28", lines: invoiceIssued(100000n) };

    async function counts(client) {
      const { rows } = await client.query(`select
        (select count(*)::int from public.test_invoices) as invoices,
        (select count(*)::int from finzo.entries where book_id='book') as entries,
        (select count(*)::int from finzo.entry_accounts where book_id='book') as links`);
      return rows[0];
    }
    await begin(observer);
    await t.test("host rollback removes the invoice, entry and links", async () => {
      await begin(writer);
      await writer.query("insert into public.test_invoices values ('INV-1')");
      await post(writer, invoice);
      assert.deepEqual(await counts(writer), { invoices: 1, entries: 1, links: 2 });
      assert.deepEqual(await counts(observer), { invoices: 0, entries: 0, links: 0 });
      await writer.query("rollback");
      assert.deepEqual(await counts(observer), { invoices: 0, entries: 0, links: 0 });
    });
    await t.test("a rejected second line leaves no partial posting", async () => {
      await begin(writer);
      await assert.rejects(post(writer, { ...invoice, lines: [invoice.lines[0],
        { ...invoice.lines[1], account: "revenue" }] }), /Cannot post to summary account/);
      await writer.query("rollback");
      assert.deepEqual(await counts(observer), { invoices: 0, entries: 0, links: 0 });
    });
    await t.test("independent reader sees a committed invoice and its exact trial balance", async () => {
      await begin(writer);
      await writer.query("insert into public.test_invoices values ('INV-1')");
      const id = await post(writer, invoice);
      await writer.query("commit");
      assert.deepEqual(await counts(observer), { invoices: 1, entries: 1, links: 2 });
      assert.deepEqual(await trialBalance(observer, "book", invoice.effectiveDate), [
        { account: "accounts_receivable", netMinor: 100000n },
        { account: "service_revenue", netMinor: -100000n },
      ]);
      await observer.query("commit");
      writer.release();
      writer = undefined;
      assert.equal(await withBook(pool, scope, book => book.post(invoice)), id);
      await begin(observer);
      assert.deepEqual(await counts(observer), { invoices: 1, entries: 1, links: 2 });
      await observer.query("commit");
    });
    writer = await pool.connect();
    async function assertBlockedBy(waiter, blocker) {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const result = await control.query("select $1::int = any(pg_blocking_pids($2)) as blocked",
          [blocker.processID, waiter.processID]);
        if (result.rows[0].blocked) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail("Expected PostgreSQL to report a blocking transaction lock");
    }
    await t.test("posting first commits before close; an authorized retry still succeeds", async () => {
      await begin(writer);
      const entry = { ...invoice, key: "before-close" };
      const id = await post(writer, entry);
      await begin(observer);
      const closing = closePeriod(observer, "book", "FY26", 1);
      try {
        await assertBlockedBy(observer, writer);
      } finally {
        await writer.query("commit");
        await closing;
      }
      await observer.query("commit");
      await begin(writer);
      assert.equal(await post(writer, entry), id);
      assert.equal((await fiscalPeriodForDate(writer, "book", entry.effectiveDate)).isOpen, false);
      await writer.query("commit");
    });
    await t.test("closing first rejects a waiting post and rolls back the host invoice", async () => {
      await begin(observer);
      await closePeriod(observer, "book", "FY26", 2);
      await begin(writer);
      await writer.query("insert into public.test_invoices values ('closed-invoice')");
      const rejected = assert.rejects(post(writer, { ...invoice, key: "after-close", effectiveDate: "2026-02-01" }),
        { code: "FZ001" });
      try {
        await assertBlockedBy(writer, observer);
      } finally {
        await observer.query("commit");
        await rejected;
        await writer.query("rollback");
      }
      await begin(observer);
      assert.deepEqual(await counts(observer), { invoices: 1, entries: 2, links: 4 });
      await observer.query("commit");
    });

    await begin(writer);
    await writer.query("select finzo.define_fiscal_year('book','FY27','2027-01-01',array[date '2027-12-31'])");
    await writer.query("commit");
    const request = { ...invoice, effectiveDate: "2027-01-28" };

    async function assertSinglePosting(client, key, id) {
      const result = await client.query(
        `select e.id::text, count(a.line_no)::int as links,
          (select count(*)::int from finzo.journal_events j where j.entry_id=e.id) as events from finzo.entries e
         left join finzo.entry_accounts a on a.entry_id=e.id
         where e.book_id=$1 and e.request_key=$2 group by e.id`, [request.bookId, key]);
      assert.deepEqual(result.rows, [{ id, links: 2, events: 1 }]);
    }

    for (const scenario of ["identical", "different", "rollback"]) {
      await t.test(`overlapping submissions: ${scenario}`, async () => {
        const entry = { ...request, key: "overlap-" + scenario };
        await begin(writer);
        const first = await post(writer, entry);
        await begin(observer);
        const pending = post(observer, scenario === "different" ? { ...entry, source: "INV-2" } : entry);
        const checked = scenario === "different" ? assert.rejects(pending, { code: "FZ002" }) : pending;
        try {
          await assertBlockedBy(observer, writer);
        } finally {
          await writer.query(scenario === "rollback" ? "rollback" : "commit");
        }
        const second = await checked;
        if (scenario === "identical") assert.equal(second, first);
        await observer.query(scenario === "different" ? "rollback" : "commit");
        await begin(writer);
        await assertSinglePosting(writer, entry.key, scenario === "rollback" ? second : first);
        await writer.query("commit");
      });
    }

    await t.test("fresh connection recovers a committed request after its response is discarded", async () => {
      const entry = { ...request, key: "lost-response" };
      await begin(writer);
      await post(writer, entry); // The application never retains the response.
      await writer.query("commit");
      writer.release(true);
      writer = await pool.connect();
      await writer.query("set role finzo_runtime");
      await begin(observer);
      const committed = await observer.query("select id::text from finzo.entries where book_id=$1 and request_key=$2",
        [entry.bookId, entry.key]);
      assert.equal(committed.rowCount, 1);
      await begin(writer);
      const recovered = await post(writer, entry);
      await writer.query("commit");
      assert.equal(recovered, committed.rows[0].id);
      await assertSinglePosting(observer, entry.key, recovered);
      await observer.query("commit");
    });

    await t.test("audit failure rolls back journal, account links and host write", async () => {
      await begin(observer);
      const before = await counts(observer);
      await begin(writer);
      await writer.query("insert into public.test_invoices values ('audit-failure')");
      await assert.rejects(post(writer, { ...request, key: "fail-audit" }),
        { code: "23514", constraint: "injected_failure" });
      await writer.query("rollback");
      assert.deepEqual(await counts(observer), before);
      assert.equal((await observer.query("select * from finzo.journal_events where request_key='fail-audit'")).rowCount, 0);
      await observer.query("commit");
    });
    await t.test("live posting evidence matches the journal and respects book access", async () => {
      await begin(observer);
      const evidence = await observer.query(`select j.origin,j.event_kind,j.actor,j.source,j.request_key,
        j.recorded_at=e.recorded_at as same_time,j.effective_date=e.effective_date as same_date
        from finzo.journal_events j join finzo.entries e on e.id=j.entry_id where j.request_key=$1`, [invoice.key]);
      assert.deepEqual(evidence.rows, [{ origin: "live", event_kind: "posted", actor: invoice.actor,
        source: invoice.source, request_key: invoice.key, same_time: true, same_date: true }]);
      await setTransactionIdentity(observer, { tenantId: "integration", principalId: "unassigned" });
      assert.equal((await observer.query("select event_id from finzo.journal_events")).rowCount, 0);
      await observer.query("commit");
    });

    await t.test("February reversal preserves January, survives code reuse and has one concurrent winner", async () => {
      const book = "corrections";
      await begin(writer);
      await writer.query("select finzo.initialize_book($1,'USD',2)", [book]);
      await writer.query("select finzo.set_book_role($1,'tester','poster')", [book]);
      await writer.query("select finzo.define_fiscal_year($1,'FY26','2026-01-01',array[date '2026-01-31', date '2026-02-28'])", [book]);
      const originalEntryId = await post(writer, { ...invoice, bookId: book });
      const { id, parent_id } = (await writer.query(
        "select id,parent_id from finzo.accounts where book_id=$1 and code='accounts_receivable'", [book])).rows[0];
      await writer.query("select finzo.save_account($1,$2,'1100','asset',null,$3,false)", [book,id,parent_id]);
      await writer.query("select finzo.save_account($1,null,'accounts_receivable','asset',null,$2,false)", [book,parent_id]);
      await closePeriod(writer, book, "FY26", 1);
      await writer.query("commit");
      const correction = { originalEntryId, key: "void-invoice", effectiveDate: "2026-02-01", reason: "Duplicate invoice" };

      await begin(writer);
      await assert.rejects(reverseEntry(writer, book, { ...correction, effectiveDate: "2026-01-31" }), { code: "FZ001" });
      await writer.query("rollback");
      await begin(writer);
      const reversalId = await reverseEntry(writer, book, correction);
      await begin(observer);
      const competing = assert.rejects(reverseEntry(observer, book, { ...correction, key: "second-reversal" }), { code: "FZ003" });
      try {
        await assertBlockedBy(observer, writer);
      } finally {
        await writer.query("commit");
        await competing;
        await observer.query("rollback");
      }
      await begin(observer);
      assert.deepEqual(await trialBalance(observer, book, "2026-01-31"), [
        { account: "1100", netMinor: 100000n }, { account: "service_revenue", netMinor: -100000n }]);
      assert.deepEqual(await trialBalance(observer, book, "2026-02-28"), [
        { account: "1100", netMinor: 0n }, { account: "service_revenue", netMinor: 0n }]);
      const evidence = await observer.query(
        `select e.id::text,e.reversal_reason,j.actor,j.event_kind from finzo.entries e
         join finzo.journal_events j on j.entry_id=e.id where e.book_id=$1 and e.reverses_entry_id=$2`, [book,originalEntryId]);
      assert.deepEqual(evidence.rows, [{ id: reversalId, reversal_reason: correction.reason, actor: "tester", event_kind: "reversal" }]);
      await closePeriod(observer, book, "FY26", 2);
      assert.equal(await reverseEntry(observer, book, correction), reversalId);
      await observer.query("commit");
    });

    await t.test("account activity reconciles fiscal-period pages, quiet dates and renamed accounts", async () => {
      const bookId = "activity";
      await begin(writer);
      await writer.query("select finzo.initialize_book($1,'USD',2)", [bookId]);
      await writer.query("select finzo.set_book_role($1,'tester','poster')", [bookId]);
      await writer.query("select finzo.define_fiscal_year($1,'custom','2026-01-01',array[date '2026-01-30',date '2026-02-27'])", [bookId]);
      const { id, parent_id } = (await writer.query(
        "select id,parent_id from finzo.accounts where book_id=$1 and code='accounts_receivable'", [bookId])).rows[0];
      await post(writer, { ...invoice, bookId });
      const receipt = await post(writer, { ...invoice, source: "RCPT-201", key: "receipt", bookId,
        effectiveDate: "2026-02-03", lines: [
          { account: "cash", side: "debit", amountMinor: 60000n },
          { account: "accounts_receivable", side: "credit", amountMinor: 40000n },
          { account: "accounts_receivable", side: "credit", amountMinor: 20000n },
        ] });
      await writer.query("select finzo.save_account($1,$2,'1100','asset',null,$3,false)", [bookId,id,parent_id]);
      const replacement = (await writer.query("select finzo.save_account($1,null,'accounts_receivable','asset',null,$2,false) as id",
        [bookId,parent_id])).rows[0].id;
      await writer.query("commit");
      writer.release();
      writer = undefined;
      await withBook(pool, { ...scope, bookId }, async book => {
        const period = { fiscalYear: "custom", period: 2, limit: 1 };
        const first = await book.accountActivity(id, period);
        assert.deepEqual([first.code,first.from,first.through], ["1100","2026-01-31","2026-02-27"]);
        assert.deepEqual(first.lines, [{ effectiveDate: "2026-02-03", entryId: receipt, lineNo: 2, source: "RCPT-201",
          debitMinor: 0n, creditMinor: 40000n, runningMinor: 60000n }]);
        const second = await book.accountActivity(id, { ...period, cursor: first.nextCursor });
        for (const page of [first,second]) {
          assert.deepEqual([page.openingMinor,page.debitMinor,page.creditMinor,page.endingMinor],
            [100000n,0n,60000n,40000n]);
        }
        assert.equal(second.lines[0].lineNo, 3);
        assert.equal(second.lines[0].runningMinor, 40000n);
        assert.equal(second.nextCursor, null);
        const quiet = await book.accountActivity(id, { from: "2026-02-04", through: "2026-02-04" });
        assert.deepEqual([quiet.openingMinor,quiet.endingMinor,quiet.lines], [40000n,40000n,[]]);
        assert.equal((await book.accountActivity(replacement,period)).endingMinor, 0n);
        await assert.rejects(book.accountActivity(parent_id,period), /posting account/);
      });
      await withBook(pool, scope, async book => {
        await assert.rejects(book.accountActivity(id,{ from:"2026-01-01", through:"2026-02-28" }), /unavailable/);
      });
    });

    await t.test("period trial balance reconciles every account and separates movement from ending balances", async () => {
      await withBook(pool, { ...scope, bookId: "activity" }, async book => {
        const period = { fiscalYear: "custom", period: 2 };
        const report = await book.trialBalanceForPeriod(period);
        assert.deepEqual([report.from, report.through, report.currency, report.minorScale],
          ["2026-01-31","2026-02-27","USD",2]);
        assert.deepEqual(report.rows.map(r => [r.code,r.openingMinor,r.debitMinor,r.creditMinor,r.endingDebitMinor,r.endingCreditMinor]), [
          ["1100",100000n,0n,60000n,40000n,0n], ["cash",0n,60000n,0n,60000n,0n],
          ["service_revenue",-100000n,0n,0n,0n,100000n],
        ]);
        assert.deepEqual(report.totals, { openingMinor: 0n, debitMinor: 60000n, creditMinor: 60000n,
          endingDebitMinor: 100000n, endingCreditMinor: 100000n });
        for (const row of report.rows) {
          const activity = await book.accountActivity(row.accountId, period);
          assert.deepEqual([row.openingMinor,row.debitMinor,row.creditMinor,row.endingDebitMinor-row.endingCreditMinor],
            [activity.openingMinor,activity.debitMinor,activity.creditMinor,activity.endingMinor]);
        }
        const before = { from: "2025-12-01", through: "2025-12-31" };
        assert.deepEqual((await book.trialBalanceForPeriod(before)).rows, []);
        const zero = await book.trialBalanceForPeriod({ ...before, includeZero: true });
        assert.equal(zero.rows.length, 8);
        assert.ok(zero.rows.every(r => r.openingMinor===0n && r.endingDebitMinor===0n && r.endingCreditMinor===0n));
        const large = 9007199254740993n;
        await book.post({ key: "abnormal", source: "payment", effectiveDate: "2026-02-25", lines: [
          { account: "cash", side: "credit", amountMinor: large }, { account: "operating_expense", side: "debit", amountMinor: large },
        ] });
        const abnormal = await book.trialBalanceForPeriod({ from:"2026-02-25", through:"2026-02-25" });
        assert.equal(abnormal.rows.find(r => r.code==="cash").endingCreditMinor, large-60000n);
        assert.equal(abnormal.totals.debitMinor, large);
      });
      await withBook(pool, { ...scope, bookId: "corrections" }, async book => {
        const january = await book.trialBalanceForPeriod({ fiscalYear:"FY26", period:1 });
        const february = await book.trialBalanceForPeriod({ fiscalYear:"FY26", period:2 });
        assert.equal(january.totals.endingDebitMinor,100000n);
        assert.equal(february.rows.length,2);
        assert.equal(february.totals.creditMinor,100000n);
        assert.equal(february.totals.endingDebitMinor,0n);
        assert.equal(february.totals.endingCreditMinor,0n);
      });
    });

    await t.test("drill down from a report to journal evidence and an authorized host document", async () => {
      let invoiceId;
      await withBook(pool, { ...scope, bookId: "activity" }, async book => {
        const range = { from: "2026-01-01", through: "2026-02-28" };
        const ar = (await book.trialBalanceForPeriod(range)).rows.find(r => r.code === "1100");
        const activity = await book.accountActivity(ar.accountId, range);
        const documents = {
          async findReadable(user, bookId, source) {
            if (user !== "reader" || bookId !== "activity") return null;
            return new Map([[invoice.source, { type: "invoice", id: "101" }],
              ["RCPT-201", { type: "receipt", id: "201" }]]).get(source);
          },
        };
        for (const line of activity.lines) {
          const summary = await book.entriesForSource(line.source);
          assert.deepEqual(summary.map(row => row.entryId), [line.entryId]);
          const {journal, href} = await journalWithDocument(book, line.entryId, "reader", documents);
          assert.equal(journal.source, line.source);
          assert.equal(journal.actor, "tester");
          assert.equal(journal.effectiveDate, line.effectiveDate);
          const detail = journal.lines[line.lineNo-1];
          assert.equal(detail.accountId, ar.accountId);
          assert.equal(detail.submittedCode, "accounts_receivable");
          assert.equal(detail.currentCode, "1100");
          assert.equal(detail.amountMinor, line.debitMinor + line.creditMinor);
          if (journal.source === invoice.source) {
            invoiceId = journal.entryId;
            assert.equal(href, "/books/activity/invoices/101");
            assert.deepEqual(journal.lines.map(l => l.side), ["debit","credit"]);
          } else {
            assert.equal(href, "/books/activity/receipts/201");
            assert.deepEqual(journal.lines.map(l => l.side), ["debit","credit","credit"]);
          }
          assert.deepEqual(await journalWithDocument(book, line.entryId, "restricted", documents), {journal, href:null});
        }
      });
      await withBook(pool, { ...scope, bookId: "corrections" }, async book => {
        assert.equal(await book.entry(invoiceId), null);
        assert.deepEqual(await book.entriesForSource("missing"), []);
        const related = await book.entriesForSource(invoice.source);
        assert.equal(related.length, 2);
        const [original, reversal] = related;
        assert.equal(original.reversedByEntryId, reversal.entryId);
        assert.equal(reversal.reversesEntryId, original.entryId);
        assert.equal((await book.entry(reversal.entryId)).reversalReason, "Duplicate invoice");
      });
    });

    await t.test("accounting assertions verify invoice and receipt amounts and reject incorrect expectations", async () => {
      await begin(observer);
      const book = "assertions";
      await observer.query("select finzo.initialize_book($1,'USD',2)", [book]);
      await observer.query("select finzo.set_book_role($1,'tester','poster')", [book]);
      await observer.query("select finzo.define_fiscal_year($1,'FY26','2026-01-01',array[date '2026-01-31',date '2026-02-28'])", [book]);
      const accounts = await observer.query("select code,id from finzo.accounts where book_id=$1", [book]);
      const ids = Object.fromEntries(accounts.rows.map(r => [r.code,r.id]));
      const invoiceId = await post(observer, { ...invoice, bookId: book });
      const receiptId = await post(observer, { ...invoice, bookId: book, source:"RCPT-201", key:"receipt",
        effectiveDate:"2026-02-03", lines:[
          { account:"cash", side:"debit", amountMinor:60000n },
          { account:"accounts_receivable", side:"credit", amountMinor:30000n },
          { account:"accounts_receivable", side:"credit", amountMinor:30000n },
        ] });
      await assertJournalBalanced(observer, book, invoiceId);
      await assertJournalBalanced(observer, book, receiptId);
      const credit = { accountId:ids.accounts_receivable, side:"credit", amountMinor:30000n };
      const debit = { accountId:ids.cash, side:"debit", amountMinor:60000n };
      await assertJournalLines(observer, book, receiptId, [credit, debit, credit]);
      await assert.rejects(assertJournalLines(observer, book, receiptId, [debit, credit]), /expected 1, actual 2/);
      await assert.rejects(assertJournalLines(observer, book, receiptId, [{ ...debit, accountId:ids.equity }, credit, credit]),
        /expected 1, actual 0/);
      await assertAccountBalance(observer, book, ids.accounts_receivable, "2026-02-28", 40000n);
      await assertAccountBalance(observer, book, ids.service_revenue, "2026-02-28", -100000n);
      await assert.rejects(assertAccountBalance(observer, book, ids.accounts_receivable, "2026-01-31", 40000n),
        /2026-01-31.*expected 40000, actual 100000/);
      const totals = { debitMinor:60000n, creditMinor:60000n, endingDebitMinor:100000n, endingCreditMinor:100000n };
      await assertTrialBalanceTotals(observer, book, { fiscalYear:"FY26", period:2 }, totals);
      await assert.rejects(assertTrialBalanceTotals(observer, book, { from:"2026-02-01", through:"2026-02-28" },
        { ...totals, endingCreditMinor:60000n }), /endingCreditMinor: expected 60000, actual 100000/);
      await observer.query("rollback");
    });
  } finally {
    writer?.release(true);
    observer?.release(true);
    try {
      await pool?.end();
      if (created) await control.query(`drop database ${database}`);
    } finally {
      await control.end();
    }
  }
});
