begin;
select set_config('finzo.tenant', :'tenant', true), set_config('finzo.principal', :'principal', true);
\getenv journal FINZO_POST_BODY
select finzo.post(:'book', :'request_key', :'journal'::jsonb) as entry_id;
commit;
