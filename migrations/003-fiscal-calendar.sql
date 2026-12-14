begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=3) as pending \gset
\if :pending
create extension if not exists btree_gist;
lock table finzo.entries in access exclusive mode;

create table finzo.fiscal_years (
  book_id text references finzo.books,
  label text check (btrim(label) <> ''),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  primary key (book_id,label),
  exclude using gist (book_id with =, daterange(starts_on,ends_on,'[]') with &&)
);
create table finzo.fiscal_periods (
  book_id text,
  year_label text,
  period_no integer check (period_no > 0),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  primary key (book_id,year_label,period_no),
  foreign key (book_id,year_label) references finzo.fiscal_years,
  exclude using gist (book_id with =, daterange(starts_on,ends_on,'[]') with &&)
);

-- Ordered inclusive period ends partition the year without overlaps or gaps.
create function finzo.define_fiscal_year(book text, label text, first_day date, period_ends date[])
returns void language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  tenant text := finzo.admin_tenant();
  start_day date := first_day;
  end_day date;
  n integer := 0;
begin
  if not exists(select from finzo.books where id=book and tenant_id=tenant) then
    raise exception 'Book access denied' using errcode='42501';
  end if;
  if first_day is null or not isfinite(first_day) or coalesce(array_ndims(period_ends),0) <> 1 then
    raise exception 'Supply a start date and ordered period ends';
  end if;
  insert into finzo.fiscal_years values(book,label,first_day,period_ends[array_upper(period_ends,1)]);
  foreach end_day in array period_ends loop
    if end_day is null or not isfinite(end_day) or end_day < start_day then
      raise exception 'Invalid fiscal period end';
    end if;
    n := n + 1;
    insert into finzo.fiscal_periods values(book,label,n,start_day,end_day);
    start_day := end_day + 1;
  end loop;
end $$;
revoke all on function finzo.define_fiscal_year(text,text,date,date[]) from public;
grant execute on function finzo.define_fiscal_year(text,text,date,date[]) to finzo_runtime;
alter table finzo.fiscal_years enable row level security;
alter table finzo.fiscal_periods enable row level security;
create policy year_read on finzo.fiscal_years for select using (finzo.can_access(book_id,false));
create policy period_read on finzo.fiscal_periods for select using (finzo.can_access(book_id,false));
grant select on finzo.fiscal_years,finzo.fiscal_periods to finzo_runtime;

-- The original ledger carried no calendar. Preserve dates using calendar months
-- for each book/year already represented in the journal.
insert into finzo.fiscal_years
select distinct book_id,extract(year from effective_date)::text,
  make_date(extract(year from effective_date)::integer,1,1),
  make_date(extract(year from effective_date)::integer,12,31)
from finzo.entries;
insert into finzo.fiscal_periods
select y.book_id,y.label,m+1,(y.starts_on+make_interval(months=>m))::date,
  (y.starts_on+make_interval(months=>m+1))::date-1
from finzo.fiscal_years y cross join generate_series(0,11) m;

alter table finzo.entries add column fiscal_year text, add column period_no integer;
alter table finzo.entries disable trigger validate_entry;
update finzo.entries e set fiscal_year=p.year_label, period_no=p.period_no
from finzo.fiscal_periods p where e.book_id=p.book_id and e.effective_date between p.starts_on and p.ends_on;
alter table finzo.entries enable trigger validate_entry;
alter table finzo.entries alter column fiscal_year set not null, alter column period_no set not null,
  add foreign key(book_id,fiscal_year,period_no) references finzo.fiscal_periods;

create function finzo.assign_fiscal_period() returns trigger language plpgsql as $$
begin
  select year_label,period_no into new.fiscal_year,new.period_no from finzo.fiscal_periods
  where book_id=new.book_id and new.effective_date between starts_on and ends_on;
  if not found then raise exception 'No fiscal period covers posting date %',new.effective_date; end if;
  return new;
end $$;
-- PostgreSQL runs same-event triggers alphabetically: validate_entry sets effective_date first.
create trigger validate_fiscal_period before insert on finzo.entries
for each row execute function finzo.assign_fiscal_period();
insert into finzo.migrations values(3);
\endif
commit;
