-- Run in a disposable migrated database with ON_ERROR_STOP enabled.
begin;
insert into finzo.tenants values ('t1'),('t2');
insert into finzo.books values ('smoke','USD',2,'t1'),('read','USD',2,'t1'),('other','USD',2,'t2');
insert into finzo.tenant_members values ('t1','tester',false),('t2','tester',false);
insert into finzo.book_grants values ('t1','smoke','tester','poster'),('t1','read','tester','reader');
insert into finzo.tenant_members values ('t1','calendar-admin',true);
select set_config('finzo.tenant','t1',true),set_config('finzo.principal','calendar-admin',true);
select finzo.define_fiscal_year('smoke','FY26','2025-07-01',
  array['2026-01-27','2026-01-28','2026-06-30']::date[]);
insert into finzo.accounts values ('smoke','accounts_receivable'),('smoke','service_revenue');
set local role finzo_runtime;
select set_config('finzo.tenant','t1',true),set_config('finzo.principal','tester',true);
do $$
declare
  invoice jsonb := '{"date":"2026-01-28","actor":"tester","source":"INV-101","lines":[{"account":"accounts_receivable","side":"debit","amount":"100000"},{"account":"service_revenue","side":"credit","amount":"100000"}]}';
  first_id bigint;
begin
  if (select count(*) from finzo.books) <> 2 then raise exception 'Incorrect visible books'; end if;
  begin
    perform finzo.post('read','invoice/101',invoice);
    raise exception 'Reader posted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform finzo.post('other','invoice/101',invoice);
    raise exception 'Foreign book accepted';
  exception when insufficient_privilege then null;
  end;
  begin
    perform finzo.post('smoke','invoice/101',invoice || '{"actor":"other"}'::jsonb);
    raise exception 'Wrong actor accepted';
  exception when insufficient_privilege then null;
  end;
  first_id := finzo.post('smoke','invoice/101',invoice);
  if (select (fiscal_year,period_no) is distinct from ('FY26'::text,2) from finzo.entries where id=first_id) then
    raise exception 'Wrong period for one-day period';
  end if;
  perform finzo.post('smoke','first',invoice || '{"date":"2025-07-01"}');
  perform finzo.post('smoke','last',invoice || '{"date":"2026-06-30"}');
  if not exists(select from finzo.entries where book_id='smoke' and request_key='first' and period_no=1)
    or not exists(select from finzo.entries where book_id='smoke' and request_key='last' and period_no=3) then
    raise exception 'Fiscal year boundary mapped incorrectly';
  end if;
  begin
    perform finzo.post('smoke','outside',invoice || '{"date":"2026-07-01"}');
    raise exception 'Accepted uncovered posting';
  exception when raise_exception then
    if sqlerrm not like 'No fiscal period covers posting date %' then raise; end if;
  end;
  if first_id <> finzo.post('smoke','invoice/101',invoice) then raise exception 'Duplicate posting'; end if;
  if (select sum(debit) from finzo.activity where book_id='smoke' and entry_id=first_id) is distinct from 100000::numeric then
    raise exception 'Incorrect posted total';
  end if;
  begin
    perform finzo.post('smoke','bad',jsonb_set(invoice,'{lines,0,amount}','"1"'));
    raise exception 'Unbalanced entry accepted';
  exception when raise_exception then
    if sqlerrm <> 'Entry must balance' then raise; end if;
  end;
end $$;
rollback;
begin;
set local role finzo_runtime;
do $$ begin
  if nullif(current_setting('finzo.principal', true),'') is not null or nullif(current_setting('finzo.tenant', true),'') is not null then raise exception 'Identity survived transaction'; end if;
end $$;
rollback;



-- Currency precision acceptance cases. Each posting represents one major unit.
begin;
insert into finzo.tenants values ('precision-tenant');
insert into finzo.tenant_members values ('precision-tenant','tester',false);
insert into finzo.books (id,currency,minor_scale,tenant_id) values
  ('precision-jpy','JPY',0,'precision-tenant'),
  ('precision-usd','USD',2,'precision-tenant'),
  ('precision-kwd','KWD',3,'precision-tenant');
do $$
declare bad_scale integer;
begin
  foreach bad_scale in array array[-1,7] loop
    begin
      insert into finzo.books values ('precision-invalid','USD',bad_scale,'precision-tenant');
      raise exception 'Accepted invalid book scale %', bad_scale;
    exception when check_violation then null;
    end;
  end loop;
end $$;
insert into finzo.accounts
select id,code from finzo.books cross join (values ('cash'),('sales')) as accounts(code)
where tenant_id='precision-tenant';
insert into finzo.tenant_members values ('precision-tenant','calendar-admin',true);
select set_config('finzo.tenant','precision-tenant',true),set_config('finzo.principal','calendar-admin',true);
select finzo.define_fiscal_year(id,'FY26','2026-01-01',array[date '2026-12-31'])
from finzo.books where tenant_id='precision-tenant';
insert into finzo.book_grants
select tenant_id,id,'tester','poster' from finzo.books where tenant_id='precision-tenant';
set local role finzo_runtime;
select set_config('finzo.tenant','precision-tenant',true),set_config('finzo.principal','tester',true);
do $$
declare
  fixture record;
  body jsonb;
  fractional jsonb;
  debit_total numeric;
  credit_total numeric;
begin
  for fixture in select * from (values
    ('precision-jpy','1'), ('precision-usd','100'), ('precision-kwd','1000')
  ) as cases(book,units) loop
    body := jsonb_build_object('actor','tester','source','sale','date','2026-01-01',
      'lines',jsonb_build_array(
        jsonb_build_object('account','cash','side','debit','amount',fixture.units),
        jsonb_build_object('account','sales','side','credit','amount',fixture.units)));
    -- Both sides match, so failure must come from precision validation.
    fractional := jsonb_set(jsonb_set(body,'{lines,0,amount}','"0.1"'),'{lines,1,amount}','"0.1"');
    begin
      perform finzo.post(fixture.book,'fractional',fractional);
      raise exception 'Accepted fractional minor units for %',fixture.book;
    exception when raise_exception then
      if sqlerrm <> 'Invalid account, amount or side' then raise; end if;
    end;
    if exists(select from finzo.entries where book_id=fixture.book and request_key='fractional') then
      raise exception 'Rejected entry persisted for %',fixture.book;
    end if;
    perform finzo.post(fixture.book,'one-major-unit',body);
    select sum(debit),sum(credit) into debit_total,credit_total
      from finzo.activity where book_id=fixture.book;
    if debit_total is distinct from fixture.units::numeric or credit_total is distinct from fixture.units::numeric then
      raise exception 'Incorrect minor-unit totals for %',fixture.book;
    end if;
    if (select debit_total / power(10::numeric,minor_scale) from finzo.books where id=fixture.book)
      is distinct from 1::numeric then raise exception 'Incorrect book scale for %',fixture.book; end if;
  end loop;
end $$;
rollback;

