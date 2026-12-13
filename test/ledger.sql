-- Run in a disposable migrated database with ON_ERROR_STOP enabled.
begin;
insert into finzo.tenants values ('t1'),('t2');
insert into finzo.books values ('smoke','USD',2,'t1'),('read','USD',2,'t1'),('other','USD',2,'t2');
insert into finzo.tenant_members values ('t1','tester',false),('t2','tester',false);
insert into finzo.book_grants values ('t1','smoke','tester','poster'),('t1','read','tester','reader');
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
  if first_id <> finzo.post('smoke','invoice/101',invoice) then raise exception 'Duplicate posting'; end if;
  if (select sum(debit) from finzo.activity where book_id='smoke') is distinct from 100000::numeric then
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


