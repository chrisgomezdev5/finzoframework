-- Run in a disposable migrated database with ON_ERROR_STOP enabled.
begin;
insert into finzo.books values ('smoke','USD',2);
insert into finzo.accounts values ('smoke','accounts_receivable'),('smoke','service_revenue');
do $$
declare
  invoice jsonb := '{"date":"2026-01-28","actor":"tester","source":"INV-101","lines":[{"account":"accounts_receivable","side":"debit","amount":"100000"},{"account":"service_revenue","side":"credit","amount":"100000"}]}';
  first_id bigint;
begin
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
