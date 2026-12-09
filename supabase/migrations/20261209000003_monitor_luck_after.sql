-- The luck functions get an "only play after they were found" choice (after_only: rows with post_found, from more
-- than 30 minutes after the player's discovery), and the long one uses the row counts and biggest single returns
-- the 6-hour totals now keep.
--
-- monitor_luck_long: a period that starts at or after the first 6-hour slot with those details ('detail_since')
-- filters by row count and sends 'wg', like monitor_luck; an older start still filters by stake and sends no 'wg'.
-- With after_only the period starts no earlier than detail_since (older slots do not know which rows came after
-- the discovery); 'since' says where it really starts.

drop function if exists public.monitor_luck(bigint, bigint, integer);
drop function if exists public.monitor_luck_long(bigint, bigint, double precision);

create or replace function public.monitor_luck(from_ms bigint, to_ms bigint, min_rows integer default 10, after_only boolean default false)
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
      and (not after_only or coalesce(r.post_found, false))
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
  select jsonb_build_object('min_rows', min_rows, 'after_only', after_only, 'kinds', coalesce(jsonb_agg(jsonb_build_object(
    'kind', k.kind, 'players', k.players, 'few', k.few,
    'bins', coalesce((select jsonb_agg(jsonb_build_object('bin', b.bin, 'players', b.players, 'n', b.n, 'x', b.x, 'y', b.y, 'up', b.up, 'sg', b.sg, 'wg', b.wg) order by b.bin)
                      from b where b.kind = k.kind), '[]'::jsonb)
  ) order by k.kind), '[]'::jsonb))
  into out from k;
  return out;
end
$$;

create or replace function public.monitor_luck_long(from_ms bigint, to_ms bigint, min_staked double precision default 1000,
                                                    min_rows integer default 10, after_only boolean default false)
returns jsonb
language plpgsql stable security definer
set search_path = ''
set work_mem to '64MB'
as $$
declare
  out jsonb;
  since bigint;
  detail_since bigint;
  detailed boolean;
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if to_ms <= from_ms or from_ms < 0 or min_staked < 0 or min_staked > 1e9 or min_rows < 1 or min_rows > 1000 then
    raise exception 'range out of bounds';
  end if;

  select min(m.slot) into detail_since from public.monitor_6h_u m where m.n > 0;
  if after_only then from_ms := greatest(from_ms, coalesce(detail_since, to_ms)); end if;
  detailed := detail_since is not null and from_ms >= detail_since;
  select min(m.slot) into since from public.monitor_6h_u m where m.slot >= from_ms and m.slot < to_ms;

  with p as (
    select coalesce(m.kind, 'all') as kind, m.u,
      sum(case when after_only then m.an else m.n end) as n,
      sum(case when after_only then m.ax else m.x end) as x,
      greatest(0, sum(case when after_only then m.ay else m.y end)) as y,
      max(case when after_only then m.aymax else m.ymax end) as ymax
    from public.monitor_6h_u m
    where m.slot >= from_ms and m.slot < to_ms
    group by grouping sets ((m.kind, m.u), (m.u))
    having sum(case when after_only then m.ax else m.x end) > 0.000001
  ), q as (
    select p.*, case when detailed then p.n >= min_rows else p.x >= min_staked end as placed from p
  ), g as (
    select q.kind, q.n, q.x, q.y,
      case when q.y / q.x < 2 then floor(q.y / q.x * 10)::int when q.y / q.x < 3 then 20 when q.y / q.x < 5 then 21 else 22 end as bin,
      case when q.x < 100 then 1 when q.x < 1000 then 2 when q.x < 10000 then 3 when q.x < 100000 then 4 else 5 end as sg,
      case when q.ymax < 100 then 1 when q.ymax < 1000 then 2 when q.ymax < 10000 then 3 when q.ymax < 100000 then 4 else 5 end as wg
    from q where q.placed
  ), b as (
    select g.kind, g.bin, count(*) as players, sum(g.n) as n, sum(g.x) as x, sum(g.y) as y,
      count(*) filter (where g.y > g.x) as up,
      jsonb_build_array(count(*) filter (where g.sg = 1), count(*) filter (where g.sg = 2), count(*) filter (where g.sg = 3),
                        count(*) filter (where g.sg = 4), count(*) filter (where g.sg = 5)) as sg,
      jsonb_build_array(count(*) filter (where g.wg = 1), count(*) filter (where g.wg = 2), count(*) filter (where g.wg = 3),
                        count(*) filter (where g.wg = 4), count(*) filter (where g.wg = 5)) as wg
    from g group by g.kind, g.bin
  ), k as (
    select q.kind, count(*) filter (where q.placed) as players, count(*) filter (where not q.placed) as few
    from q group by q.kind
  )
  select jsonb_build_object(
    'min_rows', case when detailed then min_rows end, 'min_staked', case when detailed then null else min_staked end,
    'since', since, 'detail_since', detail_since, 'after_only', after_only,
    'kinds', coalesce(jsonb_agg(jsonb_build_object(
      'kind', k.kind, 'players', k.players, 'few', k.few,
      'bins', coalesce((select jsonb_agg(case when detailed
                          then jsonb_build_object('bin', b.bin, 'players', b.players, 'n', b.n, 'x', b.x, 'y', b.y, 'up', b.up, 'sg', b.sg, 'wg', b.wg)
                          else jsonb_build_object('bin', b.bin, 'players', b.players, 'x', b.x, 'y', b.y, 'up', b.up, 'sg', b.sg) end order by b.bin)
                        from b where b.kind = k.kind), '[]'::jsonb)
    ) order by k.kind), '[]'::jsonb))
  into out from k;
  return out;
end
$$;

revoke all on function public.monitor_luck(bigint, bigint, integer, boolean) from public, anon;
grant execute on function public.monitor_luck(bigint, bigint, integer, boolean) to authenticated;
revoke all on function public.monitor_luck_long(bigint, bigint, double precision, integer, boolean) from public, anon;
grant execute on function public.monitor_luck_long(bigint, bigint, double precision, integer, boolean) to authenticated;
