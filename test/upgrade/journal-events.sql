-- Run only in an empty disposable database: psql -X -f test/upgrade/journal-events.sql
\set ON_ERROR_STOP on
\ir ../../migrations/001-ledger.sql
\ir ../../migrations/002-ownership.sql
\ir ../../migrations/003-fiscal-calendar.sql
\ir ../../migrations/004-chart.sql
\ir ../../migrations/005-starter-chart.sql
\ir ../../migrations/006-open-period.sql
\ir ../../migrations/007-request-conflict.sql
begin;
insert into finzo.tenants values ('upgrade');
insert into finzo.tenant_members values ('upgrade','admin',true);
set local role finzo_runtime;
select set_config('finzo.tenant','upgrade',true),set_config('finzo.principal','admin',true);
select finzo.initialize_book('legacy','USD',2);
select finzo.set_book_role('legacy','admin','poster');
select finzo.define_fiscal_year('legacy','FY26','2026-01-01',array[date '2026-12-31']);
select finzo.post('legacy','old-request','{"source":"invoice","actor":"admin","date":"2026-01-05",
  "lines":[{"account":"cash","amount":"100","side":"debit"},{"account":"service_revenue","amount":"100","side":"credit"}]}');
commit;
\ir ../../migrations/008-journal-events.sql
\ir ../../migrations/008-journal-events.sql
do $$ begin
  if (select count(*) from finzo.journal_events) <> 1 or not exists (
    select from finzo.journal_events j join finzo.entries e on e.id=j.entry_id and e.book_id=j.book_id
    where j.origin='backfilled' and j.event_kind='posted' and j.recorded_at=e.recorded_at
    and j.actor='admin' and j.source='invoice' and j.request_key='old-request'
    and j.effective_date=date '2026-01-05'
  ) then raise exception 'Legacy posting audit evidence mismatch'; end if;
end $$;
