begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=5) as pending \gset
\if :pending
create table finzo.chart_versions (
  book_id text references finzo.books,
  version integer not null,
  applied_at timestamptz not null default now(),
  primary key(book_id,version)
);
-- Stable template keys keep future chart revisions independent of editable codes.
create table finzo.starter_accounts (
  book_id text, template_key text, account_id uuid not null,
  primary key(book_id,template_key),
  unique(book_id,account_id),
  foreign key(book_id,account_id) references finzo.accounts(book_id,id)
);
alter table finzo.chart_versions enable row level security;
alter table finzo.starter_accounts enable row level security;
create policy version_read on finzo.chart_versions for select using (finzo.can_access(book_id,false));
create policy starter_read on finzo.starter_accounts for select using (finzo.can_access(book_id,false));
grant select on finzo.chart_versions,finzo.starter_accounts to finzo_runtime;

create function finzo.initialize_book(book text, requested_currency text, requested_scale integer)
returns text language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  tenant text := finzo.admin_tenant();
  existing finzo.books%rowtype;
  spec record;
  parent uuid;
  saved uuid;
begin
  if nullif(btrim(book),'') is null then raise exception 'Book ID required'; end if;
  insert into finzo.books(id,currency,minor_scale,tenant_id)
    values(book,requested_currency,requested_scale,tenant) on conflict(id) do nothing;
  select * into strict existing from finzo.books where id=book for update;
  if existing.tenant_id <> tenant then raise exception 'Book access denied' using errcode='42501'; end if;
  if (existing.currency,existing.minor_scale) is distinct from (requested_currency,requested_scale) then
    raise exception 'Existing book currency or scale differs';
  end if;
  if exists(select from finzo.chart_versions where book_id=book and version=1) then
    return 'Starter chart v1 already applied';
  end if;

  for spec in select * from (values
    (1,'assets','asset',null), (2,'liabilities','liability',null),
    (3,'equity','equity',null), (4,'revenue','revenue',null), (5,'expenses','expense',null),
    (6,'cash','asset','assets'), (7,'accounts_receivable','asset','assets'),
    (8,'accounts_payable','liability','liabilities'), (9,'owners_capital','equity','equity'),
    (10,'retained_earnings','equity','equity'), (11,'service_revenue','revenue','revenue'),
    (12,'operating_expense','expense','expenses')
  ) as rows(seq,code,kind,parent_key) order by seq loop
    if exists(select from finzo.accounts where book_id=book and code=spec.code) then
      raise exception 'Starter chart conflicts with existing account code %',spec.code;
    end if;
    select account_id into parent from finzo.starter_accounts
      where book_id=book and template_key=spec.parent_key;
    saved := finzo.save_account(book,null,spec.code,spec.kind::finzo.account_type,null,parent,spec.parent_key is null);
    insert into finzo.starter_accounts values(book,spec.code,saved);
  end loop;
  insert into finzo.chart_versions(book_id,version) values(book,1);
  return 'Applied starter chart v1';
end $$;
revoke all on function finzo.initialize_book(text,text,integer) from public;
grant execute on function finzo.initialize_book(text,text,integer) to finzo_runtime;
insert into finzo.migrations values(5);
\endif
commit;
