-- Move one key's history into another. When the owner enters the owner password in a browser, the
-- browser joins the owner's history (src/store/owner-key.js): it calls sync_merge_batch with its old key
-- as from_key and the owner's key in the "x-sync-key" header, until done. Knowing from_key is the proof
-- of owning it, as for every other sync call.
--
-- Each call moves at most 1000 rows, as many as sync_push takes, so it stays well inside the anon statement
-- timeout. Rows move by the same rule as sync_push: the higher rank wins, and a deleted event stays deleted
-- (a delete under either key wins). The moved rows are removed from from_key, so a
-- call that fails part way can simply be repeated. The last call ("done") also joins the "history read
-- to the end" flags and the account names (the target's names win), and drops from_key's account row
-- and its cached statistics.

create or replace function public.sync_merge_batch(from_key text) returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  k text := public.sync_key();
  picked tid[];
  n integer;
  done boolean;
  src public.sync_accounts%rowtype;
begin
  if k is null then raise exception 'missing or short sync key'; end if;
  if from_key is null or from_key !~ '^[A-Za-z0-9_-]{32,128}$' then raise exception 'bad source key'; end if;
  if from_key = k then raise exception 'source and target are the same key'; end if;

  -- Row addresses are collected once, as in sync_clear_batch.
  picked := array(select ctid from public.sync_events where account = from_key limit 1000);
  n := coalesce(array_length(picked, 1), 0);

  insert into public.sync_events as e (account, id, rank, deleted, data)
  select k, s.id, s.rank, s.deleted, case when s.deleted then null else s.data end
  from public.sync_events s
  where s.ctid = any(picked)
  on conflict (account, id) do update set
    deleted    = e.deleted or excluded.deleted,
    rank       = greatest(e.rank, excluded.rank),
    data       = case when e.deleted or excluded.deleted then null
                      when excluded.rank > e.rank then excluded.data else e.data end,
    updated_at = clock_timestamp()
  where (excluded.deleted and not e.deleted) or (excluded.rank > e.rank and not e.deleted);

  delete from public.sync_events where ctid = any(picked);

  done := n < 1000;
  if done then
    select * into src from public.sync_accounts where account = from_key;
    if found then
      insert into public.sync_accounts as a (account, history_complete, account_names)
      values (k, src.history_complete, src.account_names)
      on conflict (account) do update set
        history_complete = array(select distinct f from unnest(a.history_complete || excluded.history_complete) f order by f),
        account_names    = excluded.account_names || a.account_names;
      delete from public.sync_accounts where account = from_key;
    end if;
    delete from public.stats_cache where account = from_key;
  end if;

  return jsonb_build_object('moved', n, 'done', done);
end
$$;

revoke all on function public.sync_merge_batch(text) from public;
grant execute on function public.sync_merge_batch(text) to anon;
