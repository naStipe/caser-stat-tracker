-- How lucky players were: each player's return per 1 over a range (everything they got back against everything
-- they staked), counted into bins, for the dashboard's Players tab. Per bin it also says how much those players
-- staked and how big their biggest single return was, so the page can show whether the lucky ones are small
-- players with one hit or big spenders.
--
-- Reads the raw rows (kept 9 days), so ranges are at most 8 days. Rows next to a player's discovery are left out,
-- as everywhere else. Players with fewer than min_rows rows of a kind in the range are not binned (one open says
-- little about luck) and are only counted in 'few'.
--
-- Answer: {"min_rows": n, "kinds": [{kind: 'all' | 'upgrade' | 'case', players, few, bins: [
--   {bin, players, n, x, y, up, sg: [5 counts], wg: [5 counts]}]}]}
-- bin: 0 to 19 are return per 1 in steps of 0.1 (0 is 0 to 0.1), 20 is 2 to 3, 21 is 3 to 5, 22 is 5 and up.
-- sg: players by total staked in the range (under 100, 100-1k, 1k-10k, 10k-100k, 100k and up).
-- wg: players by their biggest single return (the same groups).
create or replace function public.monitor_luck(from_ms bigint, to_ms bigint, min_rows integer default 10)
returns jsonb
language plpgsql stable security definer
set search_path = ''
set work_mem to '64MB'
as $$
declare
  out jsonb;
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if to_ms <= from_ms or to_ms - from_ms > 8::bigint * 86400000 or min_rows < 1 or min_rows > 1000 then
    raise exception 'range out of bounds';
  end if;

  with p as (
    select coalesce(r.kind, 'all') as kind, r.u, count(*) as n, sum(r.stake) as x, sum(r.returned) as y, max(r.returned) as ymax
    from public.monitor_rows r
    where r.ts >= from_ms and r.ts < to_ms and r.stake > 0 and not coalesce(r.near, false)
    group by grouping sets ((r.kind, r.u), (r.u))
  ), g as (
    select p.kind, p.n, p.x, p.y,
      case when p.y / p.x < 2 then floor(p.y / p.x * 10)::int when p.y / p.x < 3 then 20 when p.y / p.x < 5 then 21 else 22 end as bin,
      case when p.x < 100 then 1 when p.x < 1000 then 2 when p.x < 10000 then 3 when p.x < 100000 then 4 else 5 end as sg,
      case when p.ymax < 100 then 1 when p.ymax < 1000 then 2 when p.ymax < 10000 then 3 when p.ymax < 100000 then 4 else 5 end as wg
    from p where p.n >= min_rows
  ), b as (
    select g.kind, g.bin, count(*) as players, sum(g.n) as n, sum(g.x) as x, sum(g.y) as y,
      count(*) filter (where g.y > g.x) as up,
      jsonb_build_array(count(*) filter (where g.sg = 1), count(*) filter (where g.sg = 2), count(*) filter (where g.sg = 3),
                        count(*) filter (where g.sg = 4), count(*) filter (where g.sg = 5)) as sg,
      jsonb_build_array(count(*) filter (where g.wg = 1), count(*) filter (where g.wg = 2), count(*) filter (where g.wg = 3),
                        count(*) filter (where g.wg = 4), count(*) filter (where g.wg = 5)) as wg
    from g group by g.kind, g.bin
  ), k as (
    select p.kind, count(*) filter (where p.n >= min_rows) as players, count(*) filter (where p.n < min_rows) as few
    from p group by p.kind
  )
  select jsonb_build_object('min_rows', min_rows, 'kinds', coalesce(jsonb_agg(jsonb_build_object(
    'kind', k.kind, 'players', k.players, 'few', k.few,
    'bins', coalesce((select jsonb_agg(jsonb_build_object('bin', b.bin, 'players', b.players, 'n', b.n, 'x', b.x, 'y', b.y, 'up', b.up, 'sg', b.sg, 'wg', b.wg) order by b.bin)
                      from b where b.kind = k.kind), '[]'::jsonb)
  ) order by k.kind), '[]'::jsonb))
  into out from k;
  return out;
end
$$;

revoke all on function public.monitor_luck(bigint, bigint, integer) from public, anon;
grant execute on function public.monitor_luck(bigint, bigint, integer) to authenticated;
