# Finzo Framework

Finzo embeds a PostgreSQL journal and trial balance in a Node application. Each book belongs to one tenant. Each reader or poster needs a grant for the specific book. Tenant admins can create books and assign or revoke book roles for existing tenant members.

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

const balances = await withBook(pool, {
  tenantId: session.tenantId, principalId: session.userId, bookId: "demo"
}, async book => {
  await book.post({ key: "invoice:101", source: "INV-101",
    effectiveDate: "2026-01-28", lines: invoiceIssued(100000n) });
  return book.trialBalance("2026-01-31");
});
```

Use one identity per transaction. To participate in an existing transaction, call `setTransactionIdentity(client, identity)` after BEGIN on the checked-out client, then use `post` or `trialBalance` on that client. Pass the verified principal as the posting actor. Await all scoped operations before the callback returns.

For administration, set transaction identity the same way and call `finzo.create_book(book, currency, scale)` or `finzo.set_book_role(book, principal, role)` via parameterized SQL. Pass NULL as the role to revoke access. Admins require a separate grant to read or post. Readers can query journal activity and reports. Posters can also record entries.

Run `psql -X -v ON_ERROR_STOP=1 -f test/ledger.sql` in a disposable migrated database as an owner able to SET ROLE finzo_runtime. The smoke test checks the runtime permissions and rolls back its fixture.
