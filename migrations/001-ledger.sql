-- Run with psql. The lock and migration marker make parallel init safe.
begin;
select pg_advisory_xact_lock(728491005);
create schema if not exists finzo;
create table if not exists finzo.migrations (version integer primary key);
select not exists(select from finzo.migrations where version = 1) as pending \gset
\if :pending
create table finzo.books (
  id text primary key,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  minor_scale integer not null check (minor_scale between 0 and 6)
);
create table finzo.accounts (
  book_id text references finzo.books,
  code text,
  primary key (book_id, code)
);
create table finzo.entries (
  id bigint generated always as identity primary key,
  book_id text not null references finzo.books,
  request_key text not null check (trim(request_key) <> ''),
  payload jsonb not null,
  effective_date date not null,
  recorded_at timestamptz not null default now(),
  unique (book_id, request_key)
);
create function finzo.validate_entry() returns trigger language plpgsql as $$
declare
  item jsonb;
  net numeric := 0;
begin
  if tg_op <> 'INSERT' then raise exception 'Posted entries are immutable'; end if;
  if jsonb_typeof(new.payload->'lines') is distinct from 'array'
    or jsonb_array_length(new.payload->'lines') < 2
    or coalesce(trim(new.payload->>'source'), '') = ''
    or coalesce(trim(new.payload->>'actor'), '') = ''
    or coalesce(new.payload->>'date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
  then raise exception 'Invalid posting'; end if;
  new.effective_date := (new.payload->>'date')::date;
  for item in select value from jsonb_array_elements(new.payload->'lines') loop
    if coalesce(item->>'amount','') !~ '^[1-9][0-9]*$'
      or coalesce(item->>'side','') not in ('debit','credit')
      or not exists (select from finzo.accounts where book_id = new.book_id and code = item->>'account')
    then raise exception 'Invalid account, amount or side'; end if;
    net := net + (item->>'amount')::numeric * case item->>'side' when 'debit' then 1 else -1 end;
  end loop;
  if net <> 0 then raise exception 'Entry must balance'; end if;
  return new;
end $$;
create trigger validate_entry before insert or update or delete on finzo.entries
for each row execute function finzo.validate_entry();

create function finzo.post(book text, key text, body jsonb) returns bigint language plpgsql as $$
declare
  posted finzo.entries%rowtype;
begin
  insert into finzo.entries(book_id, request_key, payload) values(book,key,body)
    on conflict (book_id,request_key) do nothing returning * into posted;
  if not found then
    select * into strict posted from finzo.entries where book_id = book and request_key = key;
    if posted.payload <> body then raise exception 'Request key already used for a different entry'; end if;
  end if;
  return posted.id;
end $$;
create view finzo.activity as
select e.book_id, e.id as entry_id, e.effective_date, e.payload->>'source' as source,
  line->>'account' as account,
  case line->>'side' when 'debit' then (line->>'amount')::numeric else 0 end as debit,
  case line->>'side' when 'credit' then (line->>'amount')::numeric else 0 end as credit
from finzo.entries e cross join lateral jsonb_array_elements(e.payload->'lines') as lines(line);
insert into finzo.migrations values (1);
\endif
commit;
