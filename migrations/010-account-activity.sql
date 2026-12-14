begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=10) as pending \gset
\if :pending
create or replace view finzo.activity with (security_invoker=true) as
select e.book_id,e.id as entry_id,e.effective_date,e.payload->>'source' as source,
  a.code as account,
  case line->>'side' when 'debit' then (line->>'amount')::numeric else 0 end as debit,
  case line->>'side' when 'credit' then (line->>'amount')::numeric else 0 end as credit,
  a.id as account_id, ea.line_no
from finzo.entries e
cross join lateral jsonb_array_elements(e.payload->'lines') with ordinality l(line,n)
join finzo.entry_accounts ea on ea.entry_id=e.id and ea.line_no=l.n
join finzo.accounts a on a.id=ea.account_id;

insert into finzo.migrations values(10);
\endif
commit;
