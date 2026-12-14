# Finzo Framework

An embeddable TypeScript accounting package for Node applications using PostgreSQL. This first slice posts a balanced journal, links it to a business document, and reads account balances as of a date.

## Install and upgrade

Use Node 22+, PostgreSQL 15+, and psql. Run `npm install` and `npm test`. As a DBA, create the group once with `CREATE ROLE finzo_runtime NOLOGIN;` and grant it to your trusted application login. Use a separate migration login that owns the schema. The application login must have only the runtime group’s Finzo privileges, with no ownership, privileged role memberships, schema creation rights, or RLS bypass. Review existing custom grants when upgrading.

Run `node bin/finzo.js migrate` as the migration owner using standard PG connection settings. Existing installations must supply an explicit ownership map before migrating, for example in PowerShell:

```powershell
$env:FINZO_BOOK_OWNERS = '{"existing-book":"firm-a"}'
node bin/finzo.js migrate
```

Missing ownership causes migration 002 to roll back. The migration preserves existing book and journal IDs and creates no implicit memberships or grants. Provision initial memberships and account seeds as the owner. For a new demo:

```sql
begin;
insert into finzo.tenants values ('firm-a');
insert into finzo.tenant_members values ('firm-a','manager',true), ('firm-a','user-42',false);
insert into finzo.books (id,currency,minor_scale,tenant_id) values ('demo','USD',2,'firm-a');
insert into finzo.accounts values ('demo','accounts_receivable'),('demo','service_revenue');
insert into finzo.book_grants values ('firm-a','demo','user-42','poster');
select set_config('finzo.tenant','firm-a',true),set_config('finzo.principal','manager',true);
select finzo.define_fiscal_year('demo','FY26','2026-01-01',
  array(select (date '2026-01-01' + make_interval(months=>m))::date - 1 from generate_series(1,12) m order by m));
commit;
```

## Host integration

Install a local tarball from `npm pack` into the host app. Supply a node-postgres pool connected as the application login. Obtain tenant and principal IDs from the verified server-side session. The database trusts the host to set these identities. Keep the SQL connection under server control.

```ts
import { invoiceIssued, withBook } from "@finzo/core";

const entryId = await post(client, {
  bookId: "demo",
  key: "invoice-issued:101",
  source: "INV-101",
  actor: "user-42",
  effectiveDate: "2026-01-28",
  lines: invoiceIssued(100000n), // USD 1,000.00
});
const balances = await trialBalance(client, "demo", "2026-01-31");
```

A positive net balance represents a debit. A negative balance represents a credit. Keep each request key and its payload stable across retries. The database stores the source, actor and recording time with each posting. The scaffold assumes a trusted host and a development database. Tenant authorization, database role provisioning, chart migrations, reversals and fiscal-period controls are upcoming work in [the roadmap](Finzo-Roadmap.md).


## Fiscal calendars

Apply migration 003 with the migration owner (PostgreSQL's btree_gist extension is required). Each book with historical postings receives January–December fiscal years with monthly periods for the calendar years represented in its journal. Review this convention before upgrading books with non-calendar reporting histories.

A tenant admin defines each new year in an authenticated transaction using `defineFiscalYear(client, bookId, label, startsOn, periodEnds)`. Supply ordered, inclusive end dates. The first period starts on the year start, each following period starts the next day, and the final period ends the year. This supports monthly, irregular and 4-4-5 calendars. Overlapping years are rejected per book. Unconfigured dates block posting. Use `book.fiscalPeriodForDate("2026-01-28")` inside withBook to preview the assignment or receive null for an uncovered date. Each posted entry stores its fiscal year label and period number. Period close workflows remain a separate roadmap item.

## Chart of accounts

Migration 004 assigns a permanent UUID to each account and links every historical journal line to its account. On upgrade, existing codes remain posting accounts with unclassified type and normal balance until a tenant admin classifies them. The earlier schema stored codes only, so historical lines sharing a book and code receive the same ID.

Use `saveAccount(client, bookId, definition)` in an authenticated admin transaction. Omit the ID to create an account. Supply the ID and the **complete** definition to rename, classify or move one. The function returns its ID.

```ts
const assets = await saveAccount(client, bookId, { code: "1000", type: "asset", isSummary: true });
const cash = await saveAccount(client, bookId, { code: "1010", type: "asset", parentId: assets });
await saveAccount(client, bookId, { id: cash, code: "1011", type: "asset", parentId: assets });
```

Assets and expenses default to debit. Liabilities, equity and revenue default to credit. Set `normalBalance` explicitly for a contra account. Either side may appear on journal lines. A parent must be a summary account in the same book. Post using the current code of a posting account. Activity exposes the permanent `account_id` and current code, while the journal payload preserves the code submitted at posting.

## Initialize a book with the service-business starter chart

After `finzo migrate`, run the following with psql on PATH and the usual PostgreSQL connection settings. Use an existing tenant and its authenticated admin principal from a trusted host:

```powershell
node bin/finzo.js book:init firm-a manager consulting USD 2
```

Installed packages expose the same command as `finzo book:init`. It creates the book and applies starter chart v1 in one transaction. Five summary accounts group seven posting accounts, including cash, accounts receivable, accounts payable and service revenue. Repeating the command preserves renamed accounts, custom accounts, and journal balances. The book retains its original currency and scale. On first application to an existing book, a conflicting code rolls back the entire initialization. Review the existing chart before resolving a collision.

Book access and calendars are explicit: grant a poster access with `finzo.set_book_role` and define the first fiscal year before posting. Each book tracks applied chart versions in `finzo.chart_versions` and stable template-key-to-UUID mappings in `finzo.starter_accounts`.

## Real PostgreSQL integration test

Run `npm run test:integration` against the local Compose PostgreSQL instance. The suite uses node-postgres and the compiled Finzo API. It creates a uniquely named disposable database, applies the repository migrations with psql on PATH, and drops that database after testing. The owner connection needs database creation and migration privileges. The two application connections execute as `finzo_runtime`. Host, port, user and password default to the Compose settings and local .env password. Override with PGHOST, PGPORT, PGUSER and PGPASSWORD as needed.

If psql is unavailable on the test host, set FINZO_TEST_TEMPLATE to an existing, fully migrated, fixture-free test database named finzo_test_* with no active connections. The test clones that database and leaves the template intact. The fast unit suite remains available through `npm test`.


## Atomic posting and period close

Migration 006 opens all existing fiscal periods. New periods also start open. A tenant admin can call `closePeriod(client, bookId, fiscalYear, periodNumber)` inside an authenticated transaction. The change takes effect on commit. Repeated closes are safe. Period lookup now returns `isOpen`. PostgreSQL enforces this status even if a caller previously read an open period.

Use `post` on the host transaction's checked-out client for imports and jobs. For a single journal file, a trusted CLI caller can run `finzo post firm-a user-42 demo invoice-101 journal.json`. The file uses the SQL journal format, for example:

```json
{"source":"INV-101","date":"2026-01-28","lines":[{"account":"accounts_receivable","side":"debit","amount":"100000"},{"account":"service_revenue","side":"credit","amount":"100000"}]}
```

The CLI records the authenticated principal supplied by the trusted caller. Each new entry and its account links commit together. A concurrent close waits for an earlier posting transaction. If the close commits first, PostgreSQL rejects the new posting with SQLSTATE `FZ001`. An authorized, identical retry of an already committed entry still returns its original ID. Use the existing rollback path for host invoice writes on any posting failure.

### Retrying a journal request

Keep the request key and original payload together until the outcome is known. At READ COMMITTED, simultaneous submissions for the same book and key wait for the first transaction. If it commits, an identical retry returns its entry ID. If it rolls back, the waiting caller can post. A changed payload under a committed key raises SQLSTATE `FZ002`. The comparison includes actor, source, effective date and ordered lines. If the connection is lost around commit, reconnect and resubmit with the original key. At stronger isolation levels, retry a serialization failure at the enclosing transaction boundary.

## Posting audit records

Migration 008 creates one append-only `finzo.journal_events` row per journal entry. Users with book read access can query it by book and entry ID under their transaction identity. Each event records the actor, source, request key, effective date and original journal recording timestamp. Events created at posting have origin `live`; events reconstructed during upgrade have origin `backfilled`. The backfill briefly blocks posting while it copies history and installs the trigger. Allow for the size of the existing journal when scheduling the migration.

## Full journal reversals

Within withBook, call `book.reverse({ originalEntryId, key, effectiveDate, reason })`. This creates a linked opposite entry in the selected open period using the original line account IDs. Query `entries.reverses_entry_id` to trace either direction and `reversal_reason` for the explanation. The original keeps its effective date and audit event. The correction receives its own reversal audit event. Identical authorized retries return the reversal ID, even after close. A different key for an already reversed entry raises FZ003. Changing the command under an existing key raises FZ002. Only ordinary entries can be reversed, on or after their original effective date.

## Account activity

After migration 010, read a posting account by its permanent UUID inside `withBook`:

```ts
const page = await book.accountActivity(receivableId, {
  from: "2026-02-01", through: "2026-02-28", limit: 50,
});
```

Alternatively pass `{ fiscalYear: "FY26", period: 2 }` to resolve the book’s configured period boundaries. Dates are inclusive. Opening and ending balances are debit minus credit, in bigint minor units. The report returns interval debits and credits, each journal line’s entry ID, source, line number and running balance, plus a nextCursor. Pass that cursor with the same account and interval for the next page. Totals always cover the full interval, including when the page has no lines. Each call uses one SQL snapshot. For a multi-page export during concurrent posting, use the standalone accountActivity function on the same checked-out client inside a repeatable-read transaction with transaction identity set.

## Period trial balance

Inside `withBook`, call `book.trialBalanceForPeriod({ fiscalYear: "FY26", period: 2 })` or pass an inclusive `{ from, through }` date range. Each row includes the posting account UUID and current code, signed opening balance, debit and credit movements, and separate ending debit and credit columns. A negative opening balance is a credit. Values are bigint minor units in the returned book currency and scale. Use each row’s accountId with accountActivity to inspect its lines for the same interval.

Accounts with an opening balance or any period movement appear by default, including accounts that ended at zero. Pass includeZero: true to include inactive posting accounts. Summary accounts are excluded to prevent double counting. The totals cover the entire book; the existing trialBalance(asOf) method continues to return its original signed balances.

## Source drill-down

From a trial balance row, pass its accountId to book.accountActivity. Pass any resulting line’s entryId to `await book.entry(entryId)` to load the full posting. Journal lines retain their original order, submitted account codes, stable account IDs, current codes, and exact bigint amounts. Follow reversesEntryId or reversedByEntryId to inspect a correction. An unavailable entry returns null.

Use `await book.entriesForSource("INV-101")` to list all journal headers for that exact reference in this book, ordered by effective date and entry ID. Existing source strings work directly. The [host resolver example](examples/source-drill-down.js) uses the authenticated session, book ID and source to look up a readable invoice or receipt and provide its route. The host must enforce access again when serving the document. A missing, restricted or archived document leaves the journal evidence available with a null document link.

## Accounting assertions for host tests

Import the asynchronous helpers from `@finzo/core/testing`. Pass a checked-out database client with transaction identity set, the book ID, and expected values in bigint minor units. A mismatch rejects the promise, so await each assertion in your test.

```ts
import { assertJournalBalanced, assertJournalLines, assertAccountBalance, assertTrialBalanceTotals } from "@finzo/core/testing";

await assertJournalBalanced(client, bookId, invoiceId);
await assertJournalLines(client, bookId, invoiceId, [
  { accountId: receivableId, side: "debit", amountMinor: 100000n },
  { accountId: revenueId, side: "credit", amountMinor: 100000n },
]);
await assertAccountBalance(client, bookId, receivableId, "2026-02-28", 40000n);
await assertTrialBalanceTotals(client, bookId, { from: "2026-02-01", through: "2026-02-28" }, {
  debitMinor: 60000n, creditMinor: 60000n, endingDebitMinor: 100000n, endingCreditMinor: 100000n,
});
```

Line expectations use permanent account IDs. Order is ignored and every occurrence must match. Account balances are signed (debit positive). Trial balance totals can also be checked with a fiscal year and period number.

## Scaffold posting rules in a host project

From the host project root with @finzo/core installed, run:

```sh
npx finzo make:posting-rule invoice-issued
npx finzo make:posting-rule payment-received
node --experimental-strip-types --test posting-rules/invoice-issued/rule.test.mjs posting-rules/payment-received/rule.test.mjs
```

Each command creates an editable rule.mts and a matching rule.test.mjs in its own posting-rules subdirectory. Running the generated TypeScript directly requires Node 22.6+ with type stripping. The invoice template debits receivables and credits service revenue. The payment-received template debits cash and credits receivables. Other names start with the invoice mapping; edit the accounts and expected lines together. Existing destinations are rejected.

**Database preview.** Use an isolated migrated database with a tenant named preview and tenant admin developer. Install pg in the host, configure the standard PG connection variables for the trusted runtime login, then run the packaged example from the host root:

```sh
node --experimental-strip-types node_modules/@finzo/core/examples/posting-preview.mjs
```

The preview uses both generated rules, initializes a dedicated book and its posting grant and fiscal periods, and prints the invoice and receipt routes plus the February trial balance. Running it again reuses the same document keys and checks the same $400 receivable.
