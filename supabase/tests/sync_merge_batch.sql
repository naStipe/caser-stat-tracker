-- Check of public.sync_merge_batch (migration 20261204000000_sync_merge.sql). Changes nothing: it runs in a
-- transaction that is rolled back. Run on the server after applying the migration:
--   docker exec -i supabase-db psql -U postgres -d postgres -v ON_ERROR_STOP=1 < supabase/tests/sync_merge_batch.sql
-- It prints "sync_merge_batch: all checks passed" or stops with the first failed check.

begin;

do $$
declare
  tgt text := 'merge-test-target-0000000000000000';
  src text := 'merge-test-source-0000000000000000';
  r jsonb;
  failed boolean;
begin
  perform set_config('request.headers', json_build_object('x-sync-key', tgt)::text, true);

  insert into public.sync_events (account, id, rank, deleted, data) values
    (src, 'only-src',    1, false, '{"id":"only-src","v":"src"}'),
    (src, 'src-better',  9, false, '{"id":"src-better","v":"src"}'),
    (tgt, 'src-better',  1, false, '{"id":"src-better","v":"tgt"}'),
    (src, 'tgt-better',  1, false, '{"id":"tgt-better","v":"src"}'),
    (tgt, 'tgt-better',  9, false, '{"id":"tgt-better","v":"tgt"}'),
    (src, 'src-deleted', 0, true,  null),
    (tgt, 'src-deleted', 3, false, '{"id":"src-deleted","v":"tgt"}'),
    (src, 'tgt-deleted', 9, false, '{"id":"tgt-deleted","v":"src"}'),
    (tgt, 'tgt-deleted', 0, true,  null);
  insert into public.sync_accounts (account, history_complete, account_names) values
    (src, array['cases:1', 'upgrades:1'], '{"1": "src-name", "2": "only-src-name"}'),
    (tgt, array['upgrades:1', 'cases:3'], '{"1": "tgt-name"}');
  insert into public.stats_cache (account, query_hash, version, result) values (src, 'h', 'v', '{}');

  r := public.sync_merge_batch(src);

  if not (r->>'done')::boolean or (r->>'moved')::int <> 5 then raise exception 'answer: %', r; end if;
  if exists (select 1 from public.sync_events where account = src) then raise exception 'source rows left'; end if;
  if (select data->>'v' from public.sync_events where account = tgt and id = 'only-src') is distinct from 'src' then raise exception 'only-src not moved'; end if;
  if (select data->>'v' from public.sync_events where account = tgt and id = 'src-better') is distinct from 'src' then raise exception 'higher source rank lost'; end if;
  if (select rank from public.sync_events where account = tgt and id = 'src-better') <> 9 then raise exception 'rank not raised'; end if;
  if (select data->>'v' from public.sync_events where account = tgt and id = 'tgt-better') is distinct from 'tgt' then raise exception 'higher target rank lost'; end if;
  if not (select deleted and data is null from public.sync_events where account = tgt and id = 'src-deleted') then raise exception 'source delete not kept'; end if;
  if not (select deleted and data is null from public.sync_events where account = tgt and id = 'tgt-deleted') then raise exception 'target delete undone'; end if;
  if (select array(select unnest(history_complete) order by 1) from public.sync_accounts where account = tgt)
     <> array['cases:1', 'cases:3', 'upgrades:1'] then raise exception 'flags not joined'; end if;
  if (select account_names from public.sync_accounts where account = tgt) <> '{"1": "tgt-name", "2": "only-src-name"}'::jsonb then raise exception 'names not joined'; end if;
  if exists (select 1 from public.sync_accounts where account = src) then raise exception 'source account row left'; end if;
  if exists (select 1 from public.stats_cache where account = src) then raise exception 'source cache left'; end if;

  -- A second call has nothing left to move.
  r := public.sync_merge_batch(src);
  if (r->>'moved')::int <> 0 or not (r->>'done')::boolean then raise exception 'second call: %', r; end if;

  -- A big history moves in batches of 1000; the account row stays until the last one.
  insert into public.sync_events (account, id, rank, data)
  select src, 'big-' || i, 0, jsonb_build_object('id', 'big-' || i) from generate_series(1, 2001) i;
  insert into public.sync_accounts (account, history_complete) values (src, array['cases:9']);
  r := public.sync_merge_batch(src);
  if (r->>'moved')::int <> 1000 or (r->>'done')::boolean then raise exception 'first batch: %', r; end if;
  if not exists (select 1 from public.sync_accounts where account = src) then raise exception 'account row dropped too early'; end if;
  r := public.sync_merge_batch(src);
  if (r->>'moved')::int <> 1000 or (r->>'done')::boolean then raise exception 'second batch: %', r; end if;
  r := public.sync_merge_batch(src);
  if (r->>'moved')::int <> 1 or not (r->>'done')::boolean then raise exception 'last batch: %', r; end if;
  if (select count(*) from public.sync_events where account = tgt and id like 'big-%') <> 2001 then raise exception 'big history not all moved'; end if;
  if not (select 'cases:9' = any(history_complete) from public.sync_accounts where account = tgt) then raise exception 'flags of the big history lost'; end if;

  -- Bad source keys are refused.
  failed := false;
  begin perform public.sync_merge_batch(tgt); exception when others then failed := true; end;
  if not failed then raise exception 'merging a key into itself was allowed'; end if;
  failed := false;
  begin perform public.sync_merge_batch('short'); exception when others then failed := true; end;
  if not failed then raise exception 'a short source key was allowed'; end if;

  raise notice 'sync_merge_batch: all checks passed';
end
$$;

rollback;
