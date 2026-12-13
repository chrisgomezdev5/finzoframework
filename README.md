# Finzo Framework

An embeddable TypeScript accounting package for Node applications using PostgreSQL. This first slice posts a balanced journal, links it to a business document, and reads account balances as of a date.

## Run PostgreSQL with Docker Compose

On a fresh checkout, copy `.env.example` to `.env` next to `compose.yaml` and set `POSTGRES_PASSWORD` to a unique password. Git ignores `.env`. Run `docker compose up -d --wait` from the project folder. If you previously set the variable in PowerShell, clear that override with `Remove-Item Env:POSTGRES_PASSWORD -ErrorAction SilentlyContinue` to use the file.

For an existing database volume, use the database owner's current password. Editing the file alone does not rotate the password stored in PostgreSQL.

## Run locally

Use Node 22+, npm, and a disposable PostgreSQL database with the psql client on PATH.

1. Run `npm install` and `npm test`.
2. Set standard PostgreSQL connection settings such as `PGHOST`, `PGDATABASE`, and `PGUSER` for your development database.
3. Run `node bin/finzo.js migrate` to create the schema. Run `psql -X -v ON_ERROR_STOP=1 -f test/ledger.sql` for a database smoke test. Its fixture rolls back.
4. For the example below, initialize the starter book in psql:

```sql
begin;
insert into finzo.books values ('demo', 'USD', 2);
insert into finzo.accounts values
  ('demo', 'accounts_receivable'), ('demo', 'service_revenue'), ('demo', 'cash');
commit;
```

## Use from another project

Run `npm pack` here, then install the resulting tarball in your host project. The installed package exposes the `finzo migrate` CLI. Supply a PostgreSQL client from the host app. A checked-out pg client lets invoice issuance and posting share one transaction.

```ts
import { invoiceIssued, post, trialBalance } from "@finzo/core";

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

