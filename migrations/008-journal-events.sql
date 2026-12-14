begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=8) as pending \gset
\if :pending
-- Block new postings until both the backfill and the insert trigger are visible.
lock table finzo.entries in share row exclusive mode;
create table finzo.journal_events (
  event_id bigint generated always as identity primary key,
  entry_id bigint not null unique,
  book_id text not null,
  event_kind text not null check (event_kind = 'posted'),
  origin text not null check (origin in ('live','backfilled')),
  actor text not null,
  source text not null,
  request_key text not null,
  effective_date date not null,
  recorded_at timestamptz not null,
  foreign key(book_id,entry_id) references finzo.entries(book_id,id)
);
create index journal_events_by_book on finzo.journal_events(book_id,entry_id);

insert into finzo.journal_events(entry_id,book_id,event_kind,origin,actor,source,request_key,effective_date,recorded_at)
select id,book_id,'posted','backfilled',payload->>'actor',payload->>'source',request_key,effective_date,recorded_at
from finzo.entries;

create function finzo_private.record_posting() returns trigger language plpgsql as $$
begin
  insert into finzo.journal_events(entry_id,book_id,event_kind,origin,actor,source,request_key,effective_date,recorded_at)
  values(new.id,new.book_id,'posted','live',new.payload->>'actor',new.payload->>'source',
    new.request_key,new.effective_date,new.recorded_at);
  return new;
end $$;
create trigger record_posting after insert on finzo.entries
for each row execute function finzo_private.record_posting();

-- The deferred reverse reference makes a missing event a commit-time error.
alter table finzo.entries add constraint journal_event_required
  foreign key(id) references finzo.journal_events(entry_id) deferrable initially deferred;
create function finzo_private.reject_event_change() returns trigger language plpgsql as $$
begin
  raise exception 'Journal events are append-only';
end $$;
create trigger journal_events_immutable before update or delete or truncate on finzo.journal_events
for each statement execute function finzo_private.reject_event_change();
alter table finzo.journal_events enable row level security;
create policy journal_event_read on finzo.journal_events for select using (finzo.can_access(book_id,false));
revoke all on finzo.journal_events from public, finzo_runtime;
grant select on finzo.journal_events to finzo_runtime;
insert into finzo.migrations values(8);
\endif
commit;
