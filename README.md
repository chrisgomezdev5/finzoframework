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
