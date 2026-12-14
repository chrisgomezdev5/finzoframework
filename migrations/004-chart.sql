begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=4) as pending \gset
\if :pending
lock table finzo.accounts, finzo.entries in access exclusive mode;

create type finzo.account_type as enum ('asset','liability','equity','revenue','expense');
create type finzo.balance_side as enum ('debit','credit');
alter table finzo.accounts
  add column id uuid not null default gen_random_uuid(),
  add column account_type finzo.account_type,
  add column normal_balance finzo.balance_side,
  add column parent_id uuid,
  add column is_summary boolean not null default false,
  add constraint classified_together check ((account_type is null) = (normal_balance is null)),
  drop constraint accounts_pkey,
  add primary key(id), add unique(book_id,id), add unique(book_id,code),
  add foreign key(book_id,parent_id) references finzo.accounts(book_id,id);
alter table finzo.accounts alter column book_id set not null, alter column code set not null;

-- Earlier ledgers stored the code only. Recover historical codes even if a
-- privileged operator removed them from the original chart.
insert into finzo.accounts(book_id,code)
select distinct book_id,line->>'account' from finzo.entries
cross join lateral jsonb_array_elements(payload->'lines') line
on conflict(book_id,code) do nothing;
alter table finzo.entries add unique(book_id,id);
create table finzo.entry_accounts (
  book_id text not null, entry_id bigint not null, line_no bigint not null, account_id uuid not null,
  primary key(entry_id,line_no),
  foreign key(book_id,entry_id) references finzo.entries(book_id,id),
  foreign key(book_id,account_id) references finzo.accounts(book_id,id)
);
create index entry_accounts_by_account on finzo.entry_accounts(account_id);
insert into finzo.entry_accounts
select e.book_id,e.id,l.n,a.id from finzo.entries e
cross join lateral jsonb_array_elements(e.payload->'lines') with ordinality l(item,n)
join finzo.accounts a on a.book_id=e.book_id and a.code=l.item->>'account';

create function finzo.link_entry_accounts() returns trigger language plpgsql as $$
declare
  l record;
  account finzo.accounts%rowtype;
begin
  for l in select * from jsonb_array_elements(new.payload->'lines') with ordinality as lines(item,n) loop
    select * into strict account from finzo.accounts
      where book_id=new.book_id and code=l.item->>'account' for share;
    if account.is_summary then raise exception 'Cannot post to summary account %',account.code; end if;
    insert into finzo.entry_accounts values(new.book_id,new.id,l.n,account.id);
  end loop;
  return new;
end $$;
create trigger link_entry_accounts after insert on finzo.entries
for each row execute function finzo.link_entry_accounts();

alter table finzo.entry_accounts enable row level security;
create policy entry_account_read on finzo.entry_accounts for select using (finzo.can_access(book_id,false));
grant select on finzo.entry_accounts to finzo_runtime;
create or replace view finzo.activity with (security_invoker=true) as
select e.book_id,e.id as entry_id,e.effective_date,e.payload->>'source' as source,
  a.code as account,
  case line->>'side' when 'debit' then (line->>'amount')::numeric else 0 end as debit,
  case line->>'side' when 'credit' then (line->>'amount')::numeric else 0 end as credit,
  a.id as account_id
from finzo.entries e
cross join lateral jsonb_array_elements(e.payload->'lines') with ordinality l(line,n)
join finzo.entry_accounts ea on ea.entry_id=e.id and ea.line_no=l.n
join finzo.accounts a on a.id=ea.account_id;

-- Resolve a completed retry before validating codes which may have changed.
create or replace function finzo_private.post(book text,key text,body jsonb) returns bigint language plpgsql as $$
declare posted finzo.entries%rowtype;
begin
  select * into posted from finzo.entries where book_id=book and request_key=key;
  if not found then
    insert into finzo.entries(book_id,request_key,payload) values(book,key,body)
      on conflict(book_id,request_key) do nothing returning * into posted;
    if not found then
      select * into strict posted from finzo.entries where book_id=book and request_key=key;
    end if;
  end if;
  if posted.payload <> body then raise exception 'Request key already used for a different entry'; end if;
  return posted.id;
end $$;

create function finzo.validate_account() returns trigger language plpgsql as $$
begin
  if tg_op='UPDATE' and (new.id,new.book_id) is distinct from (old.id,old.book_id) then
    raise exception 'Account identity is immutable';
  end if;
  -- Serialize structural changes for this book.
  perform 1 from finzo.books where id=new.book_id for update;
  if new.parent_id is not null then
    if not exists(select from finzo.accounts where book_id=new.book_id and id=new.parent_id and is_summary) then
      raise exception 'Parent must be a summary account in the same book';
    end if;
    if exists(with recursive ancestors as (
      select id,parent_id from finzo.accounts where id=new.parent_id
      union all select a.id,a.parent_id from finzo.accounts a join ancestors p on a.id=p.parent_id
    ) select from ancestors where id=new.id) then raise exception 'Account hierarchy cycle'; end if;
  end if;
  if not new.is_summary and exists(select from finzo.accounts where parent_id=new.id) then
    raise exception 'Account with children must remain a summary';
  end if;
  if new.is_summary and exists(select from finzo.entry_accounts where account_id=new.id) then
    raise exception 'Posted account must remain a posting account';
  end if;
  return new;
end $$;
create trigger validate_account before insert or update on finzo.accounts
for each row execute function finzo.validate_account();

-- A null target creates a new account; an existing ID replaces its definition.
create function finzo.save_account(book text,target uuid,new_code text,kind finzo.account_type,
  normal finzo.balance_side,parent uuid,summary boolean) returns uuid language plpgsql security definer
set search_path=pg_catalog,pg_temp as $$
declare saved uuid;
begin
  perform 1 from finzo.books where id=book and tenant_id=finzo.admin_tenant() for update;
  if not found then raise exception 'Book access denied' using errcode='42501'; end if;
  if nullif(trim(new_code),'') is null or kind is null then raise exception 'Account code and type required'; end if;
  normal := coalesce(normal,(case when kind in ('asset','expense') then 'debit' else 'credit' end)::finzo.balance_side);
  if target is null then
    insert into finzo.accounts(book_id,code,account_type,normal_balance,parent_id,is_summary)
      values(book,new_code,kind,normal,parent,summary) returning id into saved;
  else
    update finzo.accounts set code=new_code,account_type=kind,normal_balance=normal,parent_id=parent,is_summary=summary
      where book_id=book and id=target returning id into strict saved;
  end if;
  return saved;
end $$;
revoke all on function finzo.save_account(text,uuid,text,finzo.account_type,finzo.balance_side,uuid,boolean) from public;
grant execute on function finzo.save_account(text,uuid,text,finzo.account_type,finzo.balance_side,uuid,boolean) to finzo_runtime;
insert into finzo.migrations values(4);
\endif
commit;
