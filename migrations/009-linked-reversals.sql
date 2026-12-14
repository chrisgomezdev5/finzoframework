begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=9) as pending \gset
\if :pending
alter table finzo.entries
  add column reverses_entry_id bigint,
  add column reversal_reason text,
  add foreign key(book_id,reverses_entry_id) references finzo.entries(book_id,id),
  add check ((reverses_entry_id is null and reversal_reason is null) or
             (reverses_entry_id is not null and nullif(btrim(reversal_reason),'') is not null));
create unique index one_full_reversal on finzo.entries(reverses_entry_id) where reverses_entry_id is not null;
alter table finzo.journal_events drop constraint journal_events_event_kind_check,
  add check(event_kind in ('posted','reversal'));

create or replace function finzo_private.record_posting() returns trigger language plpgsql as $$
begin
  insert into finzo.journal_events(entry_id,book_id,event_kind,origin,actor,source,request_key,effective_date,recorded_at)
  values(new.id,new.book_id,case when new.reverses_entry_id is null then 'posted' else 'reversal' end,
    'live',new.payload->>'actor',new.payload->>'source',new.request_key,new.effective_date,new.recorded_at);
  return new;
end $$;

create function finzo.reverse_entry(book text, original_id bigint, key text, effective date, reason text)
returns bigint language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare
  actor text := current_setting('finzo.principal',true);
  original finzo.entries%rowtype;
  prior finzo.entries%rowtype;
  lines jsonb;
  reversal_id bigint;
begin
  if not finzo.can_access(book,true) then raise exception 'Book access denied' using errcode='42501'; end if;
  if nullif(btrim(key),'') is null or nullif(btrim(reason),'') is null or effective is null then
    raise exception 'A reversal requires a request key, date and reason';
  end if;
  perform pg_advisory_xact_lock(hashtext(book),hashtext(key));
  select * into prior from finzo.entries where book_id=book and request_key=key;
  if found then
    if (prior.reverses_entry_id,prior.effective_date,prior.reversal_reason,prior.payload->>'actor')
      is distinct from (original_id,effective,reason,actor) or prior.reverses_entry_id is null then
      raise exception 'Request key already used for a different entry' using errcode='FZ002';
    end if;
    return prior.id;
  end if;

  select * into strict original from finzo.entries where book_id=book and id=original_id for no key update;
  if original.reverses_entry_id is not null then raise exception 'Cannot reverse a reversal'; end if;
  if exists(select from finzo.entries where reverses_entry_id=original_id) then
    raise exception 'Entry already reversed' using errcode='FZ003';
  end if;
  if effective < original.effective_date then raise exception 'Reversal predates original entry'; end if;

  -- Pin the current codes for these exact account IDs until the journal triggers finish.
  perform a.id from finzo.entry_accounts ea join finzo.accounts a on a.id=ea.account_id
    where ea.entry_id=original_id order by a.id for share of a;
  select jsonb_agg(jsonb_build_object('account',a.code,'amount',l.item->>'amount',
    'side',case l.item->>'side' when 'debit' then 'credit' else 'debit' end) order by l.n)
    into lines from jsonb_array_elements(original.payload->'lines') with ordinality l(item,n)
    join finzo.entry_accounts ea on ea.entry_id=original_id and ea.line_no=l.n
    join finzo.accounts a on a.id=ea.account_id;
  insert into finzo.entries(book_id,request_key,payload,reverses_entry_id,reversal_reason)
    values(book,key,jsonb_build_object('source',original.payload->>'source','actor',actor,
      'date',to_char(effective,'YYYY-MM-DD'),'lines',lines),original_id,reason) returning id into reversal_id;
  return reversal_id;
end $$;
revoke all on function finzo.reverse_entry(text,bigint,text,date,text) from public;
grant execute on function finzo.reverse_entry(text,bigint,text,date,text) to finzo_runtime;
-- Posting and reversing share a request-key namespace, even for identical generated lines.
create or replace function finzo.post(book text,key text,body jsonb) returns bigint
language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare posted_id bigint;
begin
  if not finzo.can_access(book,true) then raise exception 'Book access denied' using errcode='42501'; end if;
  if body->>'actor' is distinct from current_setting('finzo.principal',true) then
    raise exception 'Posting actor differs from authenticated principal' using errcode='42501';
  end if;
  posted_id := finzo_private.post(book,key,body);
  if exists(select from finzo.entries where id=posted_id and reverses_entry_id is not null) then
    raise exception 'Request key already used for a reversal' using errcode='FZ002';
  end if;
  return posted_id;
end $$;
insert into finzo.migrations values(9);
\endif
commit;
