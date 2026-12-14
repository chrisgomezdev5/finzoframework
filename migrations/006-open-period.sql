begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=6) as pending \gset
\if :pending
alter table finzo.fiscal_periods add column is_open boolean not null default true;

create or replace function finzo.assign_fiscal_period() returns trigger language plpgsql as $$
declare
  period_open boolean;
begin
  -- Concurrent postings can share the lock. Closing this row waits until
  -- all earlier posting transactions finish, including journal line inserts.
  select year_label,period_no,is_open into new.fiscal_year,new.period_no,period_open
    from finzo.fiscal_periods where book_id=new.book_id
    and new.effective_date between starts_on and ends_on for share;
  if not found then raise exception 'No fiscal period covers posting date %',new.effective_date; end if;
  if not period_open then
    raise exception 'Fiscal period is closed for posting date %',new.effective_date using errcode='FZ001';
  end if;
  return new;
end $$;

create function finzo.close_period(book text, fiscal_year text, period integer)
returns void language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare tenant text := finzo.admin_tenant();
begin
  if not exists(select from finzo.books where id=book and tenant_id=tenant) then
    raise exception 'Book access denied' using errcode='42501';
  end if;
  update finzo.fiscal_periods set is_open=false
    where book_id=book and year_label=fiscal_year and period_no=period;
  if not found then raise exception 'Fiscal period does not exist'; end if;
end $$;
revoke all on function finzo.close_period(text,text,integer) from public;
grant execute on function finzo.close_period(text,text,integer) to finzo_runtime;
insert into finzo.migrations values(6);
\endif
commit;
