begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=2) as pending \gset
\if :pending
\if :{?book_owners}
\else
\set book_owners '{}'
\endif
create temp table finzo_owner_map on commit drop as
  select key as book, value as tenant from jsonb_each_text(:'book_owners'::jsonb);
lock table finzo.books in access exclusive mode;
create table finzo.tenants (id text primary key check (trim(id) <> ''));
insert into finzo.tenants select distinct tenant from finzo_owner_map;
alter table finzo.books add column tenant_id text references finzo.tenants;
update finzo.books b set tenant_id=m.tenant from finzo_owner_map m where b.id=m.book;
-- An incomplete ownership map aborts the entire migration.
alter table finzo.books alter column tenant_id set not null;
alter table finzo.books add unique (tenant_id,id);
create table finzo.tenant_members (
  tenant_id text references finzo.tenants,
  principal_id text check (trim(principal_id) <> ''),
  is_admin boolean not null default false,
  primary key (tenant_id,principal_id)
);
create table finzo.book_grants (
  tenant_id text, book_id text, principal_id text,
  role text not null check (role in ('reader','poster')),
  primary key (tenant_id,book_id,principal_id),
  foreign key (tenant_id,book_id) references finzo.books(tenant_id,id),
  foreign key (tenant_id,principal_id) references finzo.tenant_members on delete cascade
);
create function finzo.can_access(book text, writing boolean) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists(select from finzo.book_grants g
    where g.tenant_id=nullif(current_setting('finzo.tenant',true),'')
    and g.principal_id=nullif(current_setting('finzo.principal',true),'')
    and g.book_id=book and (not writing or g.role='poster'))
$$;
alter table finzo.books enable row level security;
alter table finzo.accounts enable row level security;
alter table finzo.entries enable row level security;
create policy book_read on finzo.books for select using (finzo.can_access(id,false));
create policy account_read on finzo.accounts for select using (finzo.can_access(book_id,false));
create policy entry_read on finzo.entries for select using (finzo.can_access(book_id,false));
alter view finzo.activity set (security_invoker=true);

create schema finzo_private;
revoke all on schema finzo_private from public;
alter function finzo.post(text,text,jsonb) set schema finzo_private;
revoke all on function finzo_private.post(text,text,jsonb) from public;
create function finzo.post(book text, key text, body jsonb) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not finzo.can_access(book,true) then
    raise exception 'Book access denied' using errcode='42501';
  end if;
  if body->>'actor' is distinct from current_setting('finzo.principal',true) then
    raise exception 'Posting actor differs from authenticated principal' using errcode='42501';
  end if;
  return finzo_private.post(book,key,body);
end $$;

-- Admin operations derive ownership from the authenticated tenant.
create function finzo.admin_tenant() returns text language plpgsql stable security definer
set search_path = pg_catalog, pg_temp as $$
declare tenant text := current_setting('finzo.tenant',true);
begin
  if not exists(select from finzo.tenant_members where tenant_id=tenant
    and principal_id=current_setting('finzo.principal',true) and is_admin) then
    raise exception 'Tenant administration denied' using errcode='42501';
  end if;
  return tenant;
end $$;
create function finzo.create_book(book text,currency text,scale integer) returns void
language sql security definer set search_path = pg_catalog, pg_temp as $$
  insert into finzo.books(id,currency,minor_scale,tenant_id)
  values(book,currency,scale,finzo.admin_tenant())
$$;
create function finzo.set_book_role(book text, member text, new_role text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare tenant text := finzo.admin_tenant();
begin
  if new_role is null then
    delete from finzo.book_grants where tenant_id=tenant and book_id=book and principal_id=member;
  else
    insert into finzo.book_grants values(tenant,book,member,new_role)
    on conflict (tenant_id,book_id,principal_id) do update set role=excluded.role;
  end if;
end $$;
revoke all on all functions in schema finzo from public;
revoke all on all tables in schema finzo from public;
-- Reuse a DBA-provisioned role, or bootstrap it on a new local cluster.
do $$
begin
  if not exists (select from pg_catalog.pg_roles where rolname = 'finzo_runtime') then
    create role finzo_runtime nologin;
  end if;
end $$;
grant usage on schema finzo to finzo_runtime;
grant select on finzo.books,finzo.accounts,finzo.entries,finzo.activity to finzo_runtime;
grant execute on function finzo.can_access(text,boolean),finzo.post(text,text,jsonb),
  finzo.create_book(text,text,integer),finzo.set_book_role(text,text,text) to finzo_runtime;
insert into finzo.migrations values(2);
\endif
commit;
