begin;
select set_config('finzo.tenant', :'tenant', true), set_config('finzo.principal', :'principal', true);
select finzo.initialize_book(:'book', :'currency', :'scale'::integer);
commit;
