-- The luck histogram for periods longer than the raw rows' 9 days (30 days, or everything since the monitor
-- started), from the per-player 6-hour totals (monitor_6h_u), which are kept. Those hold only what each player
-- staked and got back, so there is no row count and no biggest single return: players are placed once they
-- staked at least min_staked in the period (one big open says little about luck), and the answer has no 'wg'.
-- Rows next to a player's discovery are not in those totals, as everywhere else.
--
-- from_ms may be 0 for "since the start". Slots are 6 hours, so the period starts at a slot boundary.
-- Answer: the same shape as monitor_luck, with 'min_staked' instead of 'min_rows', 'since' (the first slot with
-- data in the period) and bins without 'n' or 'wg'.
create or replace function public.monitor_luck_long(from_ms bigint, to_ms bigint, min_staked double precision default 1000)
returns jsonb
language plpgsql stable security definer
set search_path = ''
set work_mem to '64MB'
as $$
declare
  out jsonb;
  since bigint;
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if to_ms <= from_ms or from_ms < 0 or min_staked < 0 or min_staked > 1e9 then raise exception 'range out of bounds'; end if;

  select min(m.slot) into since from public.monitor_6h_u m where m.slot >= from_ms and m.slot < to_ms;

  with p as (
    select coalesce(m.kind, 'all') as kind, m.u, sum(m.x) as x, greatest(0, sum(m.y)) as y
    from public.monitor_6h_u m
    where m.slot >= from_ms and m.slot < to_ms
    group by grouping sets ((m.kind, m.u), (m.u))
    having sum(m.x) > 0.000001
  ), g as (
    select p.kind, p.x, p.y,
      case when p.y / p.x < 2 then floor(p.y / p.x * 10)::int when p.y / p.x < 3 then 20 when p.y / p.x < 5 then 21 else 22 end as bin,
      case when p.x < 100 then 1 when p.x < 1000 then 2 when p.x < 10000 then 3 when p.x < 100000 then 4 else 5 end as sg
    from p where p.x >= min_staked
  ), b as (
    select g.kind, g.bin, count(*) as players, sum(g.x) as x, sum(g.y) as y,
      count(*) filter (where g.y > g.x) as up,
      jsonb_build_array(count(*) filter (where g.sg = 1), count(*) filter (where g.sg = 2), count(*) filter (where g.sg = 3),
                        count(*) filter (where g.sg = 4), count(*) filter (where g.sg = 5)) as sg
    from g group by g.kind, g.bin
  ), k as (
    select p.kind, count(*) filter (where p.x >= min_staked) as players, count(*) filter (where p.x < min_staked) as few
    from p group by p.kind
  )
  select jsonb_build_object('min_staked', min_staked, 'since', since, 'kinds', coalesce(jsonb_agg(jsonb_build_object(
    'kind', k.kind, 'players', k.players, 'few', k.few,
    'bins', coalesce((select jsonb_agg(jsonb_build_object('bin', b.bin, 'players', b.players, 'x', b.x, 'y', b.y, 'up', b.up, 'sg', b.sg) order by b.bin)
                      from b where b.kind = k.kind), '[]'::jsonb)
  ) order by k.kind), '[]'::jsonb))
  into out from k;
  return out;
end
$$;

revoke all on function public.monitor_luck_long(bigint, bigint, double precision) from public, anon;
grant execute on function public.monitor_luck_long(bigint, bigint, double precision) to authenticated;
