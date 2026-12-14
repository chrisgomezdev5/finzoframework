begin;
select pg_advisory_xact_lock(728491005);
select not exists(select from finzo.migrations where version=7) as pending \gset
\if :pending
create or replace function finzo_private.post(book text,key text,body jsonb)
returns bigint language plpgsql as $$
declare posted finzo.entries%rowtype;
begin
  select * into posted from finzo.entries where book_id=book and request_key=key;
  if not found then
    -- Wait for an in-flight writer before validating against mutable ledger state.
    -- A hash collision only serializes unrelated requests; equality uses the full key.
    perform pg_advisory_xact_lock(hashtext(book),hashtext(key));
    select * into posted from finzo.entries where book_id=book and request_key=key;
    if not found then
      insert into finzo.entries(book_id,request_key,payload) values(book,key,body)
        on conflict(book_id,request_key) do nothing returning * into posted;
      if not found then
        select * into strict posted from finzo.entries where book_id=book and request_key=key;
      end if;
    end if;
  end if;
  if posted.payload is distinct from body then
    raise exception 'Request key already used for a different entry' using errcode='FZ002';
  end if;
  return posted.id;
end $$;
insert into finzo.migrations values(7);
\endif
commit;
