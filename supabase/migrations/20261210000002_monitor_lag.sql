-- Pulse monitor: measure how late rows arrive once every 5 minutes instead of in every report.
--
-- Every report computed the arrival lag (p50, p80, p90 of added - ts) over about 500k raw rows from the day before
-- its end, 1 to 1.5 s each. The lag hardly changes from minute to minute, so monitor_lag_refresh() measures it
-- from now (same rows, same cap) and keeps it in monitor_lag. A report that ends within the last hour takes it
-- from there while it is under 15 minutes old; any other report (a past range, or the job is late) measures it itself as before.

create table if not exists public.monitor_lag (
  id integer primary key default 1 check (id = 1),
  at timestamptz not null,
  v jsonb not null
);
alter table public.monitor_lag enable row level security;
revoke all on public.monitor_lag from public, anon, authenticated;

create or replace function public.monitor_lag_refresh() returns void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  out jsonb;
begin
  select jsonb_build_object('rows', count(*),
    'p50', percentile_cont(0.5) within group (order by l.lag),
    'p80', percentile_cont(0.8) within group (order by l.lag),
    'p90', percentile_cont(0.9) within group (order by l.lag))
  into out
  from (
    select least(greatest(0, m.added - m.ts), 3::bigint * 3600000) as lag
    from public.monitor_rows m
    where m.added is not null and m.ts >= greatest(now_ms - 24::bigint * 3600000, 1794701049000)
      and m.ts < now_ms - 3::bigint * 3600000 and not coalesce(m.near, false)
  ) l;
  insert into public.monitor_lag (id, at, v) values (1, now(), out)
  on conflict (id) do update set at = excluded.at, v = excluded.v;
end
$function$;
revoke all on function public.monitor_lag_refresh() from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.monitor_report_rolled(from_ms bigint, to_ms bigint, bucket_ms bigint, tz_offset_min integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  base_from bigint := least(from_ms, to_ms - 7::bigint * 86400000);
  off_ms bigint := tz_offset_min::bigint * 60000;
  out jsonb;
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if bucket_ms < 60000 or to_ms - from_ms > 400::bigint * 86400000 or (to_ms - from_ms) / bucket_ms > 6000 or abs(tz_offset_min) > 900 then
    raise exception 'range or bucket out of bounds';
  end if;

  with cb as (
    select h.slug, sum(h.n) as n, sum(h.hits) as h
    from public.monitor_hourly h
    where h.kind = 'case' and h.slug <> '' and h.slot >= base_from and h.slot < to_ms
    group by h.slug
  ), g as (
    select coalesce(sum(cb.h)::double precision / nullif(sum(cb.n), 0), 0.35) as rate from cb
  ), q as (
    select cb.slug, (cb.h + 20 * g.rate) / (cb.n + 20) as q from cb, g
  ), cal as (
    select c.band, c.phase, (c.w + 10)::double precision / (c.ew + 10) as f from public.monitor_cal c
  ), r as (
    select
      from_ms + ((h.slot - from_ms) / bucket_ms) * bucket_ms as b,
      h.kind, h.u, nullif(h.slug, '') as slug, nullif(h.band, '') as band,
      case when h.kind = 'upgrade' and h.phase >= 0 then h.phase end as phase, h.sb,
      h.n as cnt, h.x, h.y, h.smax, h.nw, h.w, h.pe, h.pe2,
      coalesce(c.f, 1) * h.pe as ea,
      coalesce(c.f, 1) * h.pe - coalesce(c.f, 1) * coalesce(c.f, 1) * h.pe2 as va,
      case when q.q is not null then h.n else 0 end as nh,
      case when q.q is not null then h.hits else 0 end as hit,
      coalesce(q.q * h.n, 0) as eh,
      coalesce(q.q * (1 - q.q) * h.n, 0) as vh,
      ((h.slot + off_ms) / 86400000) * 86400000 - off_ms as day,
      (((h.slot + off_ms) / 86400000 + 3) % 7 + 1)::int as dow,
      (((h.slot + off_ms) % 86400000) / 3600000)::int as hr,
      case when h.band in ('a', 'b') then 1 when h.band in ('c', 'd') then 2 when h.band in ('e', 'f', 'g') then 3 end as cg
    from public.monitor_hourly h
    left join q on h.kind = 'case' and q.slug = h.slug
    left join cal c on h.kind = 'upgrade' and c.band = h.band and c.phase = h.phase
    where h.slot >= from_ms and h.slot < to_ms and h.n > 0
  ), pb as (
    select r.b, r.kind, r.u, sum(r.x) as x, sum(r.y) as y from r group by r.b, r.kind, r.u
  ), series as (
    select r.b, r.kind, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
           sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
           sum(r.ea) as ea, sum(r.va) as va,
           sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
    from r group by r.b, r.kind
  ), pbs as (
    select pb.b, pb.kind, count(*) as players, sum((pb.y > pb.x)::int) as up,
           sum(pb.x * pb.x) as gxx, sum(pb.y * pb.y) as gyy, sum(pb.x * pb.y) as gxy
    from pb group by pb.b, pb.kind
  ), pu as (
    -- Distinct players per group, counted by hashing (player, group) pairs: much faster than count(distinct).
    select r.kind, r.u, r.band, r.phase, r.cg, r.slug, r.sb, sum(r.nw) as nw from r group by r.kind, r.u, r.band, r.phase, r.cg, r.slug, r.sb
  ), p_band as (
    select x.band, count(*) as players from (select distinct pu.band, pu.u from pu where pu.band is not null) x group by x.band
  ), p_phase as (
    select x.phase, x.cg, count(*) as players from (select distinct pu.phase, pu.cg, pu.u from pu where pu.nw > 0 and pu.phase is not null and pu.cg is not null) x group by x.phase, x.cg
  ), p_case as (
    select x.slug, count(*) as players from (select distinct pu.slug, pu.u from pu where pu.kind = 'case' and pu.slug is not null) x group by x.slug
  ), p_stake as (
    select x.kind, x.sb, count(*) as players from (select distinct pu.kind, pu.sb, pu.u from pu) x group by x.kind, x.sb
  )
  select jsonb_build_object(
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'bucket', s.b, 'kind', s.kind, 'n', s.n, 'players', t.players, 'up', t.up,
        'sx', s.sx, 'sy', s.sy, 'gxx', t.gxx, 'gyy', t.gyy, 'gxy', t.gxy,
        'nw', s.nw, 'w', s.w, 'ew', s.ew, 'vw', s.vw, 'ea', s.ea, 'va', s.va,
        'nh', s.nh, 'h', s.h, 'eh', s.eh, 'vh', s.vh
      ) order by s.b, s.kind)
      from series s join pbs t on t.b = s.b and t.kind = s.kind), '[]'::jsonb),
    'heat', coalesce((
      select jsonb_agg(jsonb_build_object(
        'dow', h.dow, 'hour', h.hr, 'kind', h.kind, 'n', h.n, 'sx', h.sx, 'sy', h.sy,
        'nw', h.nw, 'w', h.w, 'ew', h.ew, 'vw', h.vw, 'ea', h.ea, 'va', h.va, 'nh', h.nh, 'h', h.h, 'eh', h.eh, 'vh', h.vh))
      from (
        select r.dow, r.hr, r.kind, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
               sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
               sum(r.ea) as ea, sum(r.va) as va,
               sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
        from r group by r.dow, r.hr, r.kind
      ) h), '[]'::jsonb),
    'bands', coalesce((
      select jsonb_agg(jsonb_build_object(
        'band', d.band, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy, 'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'va', d.va) order by d.band)
      from (
        select a.*, pp.players from (
          select r.band, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea, sum(r.va) as va
          from r where r.band is not null group by r.band
        ) a join p_band pp on pp.band = a.band
      ) d), '[]'::jsonb),
    'phases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'phase', d.phase, 'cg', d.cg, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy,
        'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'va', d.va) order by d.phase, d.cg)
      from (
        select a.*, pp.players from (
          select r.phase, r.cg, sum(r.nw) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea, sum(r.va) as va
          from r where r.nw > 0 and r.phase is not null and r.cg is not null group by r.phase, r.cg
        ) a join p_phase pp on pp.phase = a.phase and pp.cg = a.cg
      ) d), '[]'::jsonb),
    'phases_norm', coalesce((
      select jsonb_agg(jsonb_build_object('phase', d.phase, 'cg', d.cg, 'n', d.n, 'w', d.w, 'ew', d.ew) order by d.phase, d.cg)
      from (
        select c.phase, case when c.band in ('a', 'b') then 1 when c.band in ('c', 'd') then 2 else 3 end as cg,
               sum(c.n) as n, sum(c.w) as w, sum(c.ew) as ew
        from public.monitor_cal c group by 1, 2
      ) d), '[]'::jsonb),
    'situations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'band', d.band, 'phase', d.phase, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy,
        'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'gxx', d.gxx, 'gyy', d.gyy, 'gxy', d.gxy) order by d.band, d.phase)
      from (
        select pc.band, pc.phase, sum(pc.n) as n, count(*) as players, sum(pc.x) as sx, sum(pc.y) as sy,
               sum(pc.w) as w, sum(pc.ew) as ew, sum(pc.vw) as vw, sum(pc.ea) as ea,
               sum(pc.x * pc.x) as gxx, sum(pc.y * pc.y) as gyy, sum(pc.x * pc.y) as gxy
        from (
          select r.band, r.phase, r.u, sum(r.nw) as n, sum(r.x) as x, sum(r.y) as y,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea
          from r where r.nw > 0 and r.phase is not null group by r.band, r.phase, r.u
        ) pc
        group by pc.band, pc.phase
      ) d), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', d.day, 'phase', d.phase, 'cg', d.cg, 'n', d.n, 'w', d.w, 'ew', d.ew, 'vw', d.vw, 'sx', d.sx, 'sy', d.sy) order by d.day, d.phase, d.cg)
      from (
        select r.day, r.phase, r.cg, sum(r.nw) as n, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.x) as sx, sum(r.y) as sy
        from r where r.nw > 0 and r.phase is not null and r.cg is not null group by r.day, r.phase, r.cg
      ) d), '[]'::jsonb),
    'cases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'slug', c.slug, 'n', c.n, 'players', c.players, 'sx', c.sx, 'sy', c.sy, 'h', c.h, 'eh', c.eh, 'vh', c.vh, 'price', c.price) order by c.n desc)
      from (
        select a.*, pp.players from (
          select r.slug, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh, max(r.smax) as price
          from r where r.kind = 'case' and r.slug is not null group by r.slug
          order by sum(r.cnt) desc limit 60
        ) a join p_case pp on pp.slug = a.slug
      ) c), '[]'::jsonb),
    'stakes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', k.kind, 'sb', k.sb, 'n', k.n, 'players', k.players, 'sx', k.sx, 'sy', k.sy,
        'nw', k.nw, 'w', k.w, 'ew', k.ew, 'vw', k.vw, 'ea', k.ea, 'va', k.va, 'nh', k.nh, 'h', k.h, 'eh', k.eh, 'vh', k.vh) order by k.kind, k.sb)
      from (
        select a.*, pp.players from (
          select r.kind, r.sb, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
                 sum(r.ea) as ea, sum(r.va) as va,
                 sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
          from r group by r.kind, r.sb
        ) a join p_stake pp on pp.kind = a.kind and pp.sb = a.sb
      ) k), '[]'::jsonb),
    'totals', coalesce((
      select jsonb_agg(jsonb_build_object('kind', z.kind, 'players', z.players, 'up', z.up) order by z.kind)
      from (
        select pt.kind, count(*) as players, sum((pt.y > pt.x)::int) as up
        from (select r.kind, r.u, sum(r.x) as x, sum(r.y) as y from r group by r.kind, r.u) pt
        group by pt.kind
      ) z), '[]'::jsonb),
    'excluded', coalesce((
      select jsonb_agg(jsonb_build_object('kind', e.kind, 'n', e.n))
      from (
        select h.kind, sum(h.n) as n from public.monitor_hourly_near h
        where h.slot >= from_ms and h.slot < to_ms group by h.kind
      ) e), '[]'::jsonb),
    -- Arrival lag from the raw rows, as in monitor_report_raw.
    'lag', coalesce((
      select l.v from public.monitor_lag l
      where l.id = 1 and l.at > now() - interval '15 minutes' and to_ms >= (extract(epoch from now()) * 1000)::bigint - 3600000
    ), (
      select jsonb_build_object('rows', count(*),
        'p50', percentile_cont(0.5) within group (order by l.lag),
        'p80', percentile_cont(0.8) within group (order by l.lag),
        'p90', percentile_cont(0.9) within group (order by l.lag))
      from (
        select least(greatest(0, m.added - m.ts), 3::bigint * 3600000) as lag
        from public.monitor_rows m
        where m.added is not null and m.ts >= greatest(to_ms - 24::bigint * 3600000, 1794701049000)
          and m.ts < to_ms - 3::bigint * 3600000 and not coalesce(m.near, false)
      ) l))
  ) into out;
  return out;
end
$function$;

CREATE OR REPLACE FUNCTION public.monitor_report_5m(from_ms bigint, to_ms bigint, bucket_ms bigint, tz_offset_min integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  base_from bigint := least(from_ms, to_ms - 7::bigint * 86400000);
  off_ms bigint := tz_offset_min::bigint * 60000;
  out jsonb;
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if bucket_ms < 60000 or to_ms - from_ms > 4::bigint * 86400000 or (to_ms - from_ms) / bucket_ms > 6000 or abs(tz_offset_min) > 900 then
    raise exception 'range or bucket out of bounds';
  end if;

  with cb as (
    select h.slug, sum(h.n) as n, sum(h.hits) as h
    from public.monitor_hourly h
    where h.kind = 'case' and h.slug <> '' and h.slot >= base_from and h.slot < to_ms
    group by h.slug
  ), g as (
    select coalesce(sum(cb.h)::double precision / nullif(sum(cb.n), 0), 0.35) as rate from cb
  ), q as (
    select cb.slug, (cb.h + 20 * g.rate) / (cb.n + 20) as q from cb, g
  ), cal as (
    select c.band, c.phase, (c.w + 10)::double precision / (c.ew + 10) as f from public.monitor_cal c
  ), r as (
    select
      from_ms + ((h.slot - from_ms) / bucket_ms) * bucket_ms as b,
      h.kind, h.u, nullif(h.slug, '') as slug, nullif(h.band, '') as band,
      case when h.kind = 'upgrade' and h.phase >= 0 then h.phase end as phase, h.sb,
      h.n as cnt, h.x, h.y, h.smax, h.nw, h.w, h.pe, h.pe2,
      coalesce(c.f, 1) * h.pe as ea,
      coalesce(c.f, 1) * h.pe - coalesce(c.f, 1) * coalesce(c.f, 1) * h.pe2 as va,
      case when q.q is not null then h.n else 0 end as nh,
      case when q.q is not null then h.hits else 0 end as hit,
      coalesce(q.q * h.n, 0) as eh,
      coalesce(q.q * (1 - q.q) * h.n, 0) as vh,
      ((h.slot + off_ms) / 86400000) * 86400000 - off_ms as day,
      (((h.slot + off_ms) / 86400000 + 3) % 7 + 1)::int as dow,
      (((h.slot + off_ms) % 86400000) / 3600000)::int as hr,
      case when h.band in ('a', 'b') then 1 when h.band in ('c', 'd') then 2 when h.band in ('e', 'f', 'g') then 3 end as cg
    from public.monitor_5m h
    left join q on h.kind = 'case' and q.slug = h.slug
    left join cal c on h.kind = 'upgrade' and c.band = h.band and c.phase = h.phase
    where h.slot >= from_ms and h.slot < to_ms and h.n > 0
  ), pb as (
    select r.b, r.kind, r.u, sum(r.x) as x, sum(r.y) as y from r group by r.b, r.kind, r.u
  ), series as (
    select r.b, r.kind, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
           sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
           sum(r.ea) as ea, sum(r.va) as va,
           sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
    from r group by r.b, r.kind
  ), plb as (
    -- per player per window: rows with a known chance or case rate, wins or hits and their expected count
    select r.b, (r.kind = 'case')::int as k, left(r.u, 8) as u,
           sum(case when r.kind = 'case' then r.nh else r.nw end) as n,
           sum(case when r.kind = 'case' then r.hit else r.w end) as obs,
           sum(case when r.kind = 'case' then r.eh else r.ea end) as exp
    from r
    where bucket_ms = 300000 and to_ms - from_ms <= 8::bigint * 3600000 and (case when r.kind = 'case' then r.nh else r.nw end) > 0
    group by r.b, r.kind, left(r.u, 8)
  ), pbs as (
    select pb.b, pb.kind, count(*) as players, sum((pb.y > pb.x)::int) as up,
           sum(pb.x * pb.x) as gxx, sum(pb.y * pb.y) as gyy, sum(pb.x * pb.y) as gxy
    from pb group by pb.b, pb.kind
  ), pu as (
    -- Distinct players per group, counted by hashing (player, group) pairs: much faster than count(distinct).
    select r.kind, r.u, r.band, r.phase, r.cg, r.slug, r.sb, sum(r.nw) as nw from r group by r.kind, r.u, r.band, r.phase, r.cg, r.slug, r.sb
  ), p_band as (
    select x.band, count(*) as players from (select distinct pu.band, pu.u from pu where pu.band is not null) x group by x.band
  ), p_phase as (
    select x.phase, x.cg, count(*) as players from (select distinct pu.phase, pu.cg, pu.u from pu where pu.nw > 0 and pu.phase is not null and pu.cg is not null) x group by x.phase, x.cg
  ), p_case as (
    select x.slug, count(*) as players from (select distinct pu.slug, pu.u from pu where pu.kind = 'case' and pu.slug is not null) x group by x.slug
  ), p_stake as (
    select x.kind, x.sb, count(*) as players from (select distinct pu.kind, pu.sb, pu.u from pu) x group by x.kind, x.sb
  )
  select jsonb_build_object(
    'series', coalesce((
      select jsonb_agg(jsonb_build_object(
        'bucket', s.b, 'kind', s.kind, 'n', s.n, 'players', t.players, 'up', t.up,
        'sx', s.sx, 'sy', s.sy, 'gxx', t.gxx, 'gyy', t.gyy, 'gxy', t.gxy,
        'nw', s.nw, 'w', s.w, 'ew', s.ew, 'vw', s.vw, 'ea', s.ea, 'va', s.va,
        'nh', s.nh, 'h', s.h, 'eh', s.eh, 'vh', s.vh
      ) order by s.b, s.kind)
      from series s join pbs t on t.b = s.b and t.kind = s.kind), '[]'::jsonb),
    'pl', coalesce((select jsonb_agg(jsonb_build_array(l.b, l.k, l.u, l.n, l.obs, l.exp)) from plb l), '[]'::jsonb),
    'heat', coalesce((
      select jsonb_agg(jsonb_build_object(
        'dow', h.dow, 'hour', h.hr, 'kind', h.kind, 'n', h.n, 'sx', h.sx, 'sy', h.sy,
        'nw', h.nw, 'w', h.w, 'ew', h.ew, 'vw', h.vw, 'ea', h.ea, 'va', h.va, 'nh', h.nh, 'h', h.h, 'eh', h.eh, 'vh', h.vh))
      from (
        select r.dow, r.hr, r.kind, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
               sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
               sum(r.ea) as ea, sum(r.va) as va,
               sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
        from r group by r.dow, r.hr, r.kind
      ) h), '[]'::jsonb),
    'bands', coalesce((
      select jsonb_agg(jsonb_build_object(
        'band', d.band, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy, 'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'va', d.va) order by d.band)
      from (
        select a.*, pp.players from (
          select r.band, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea, sum(r.va) as va
          from r where r.band is not null group by r.band
        ) a join p_band pp on pp.band = a.band
      ) d), '[]'::jsonb),
    'phases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'phase', d.phase, 'cg', d.cg, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy,
        'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'va', d.va) order by d.phase, d.cg)
      from (
        select a.*, pp.players from (
          select r.phase, r.cg, sum(r.nw) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea, sum(r.va) as va
          from r where r.nw > 0 and r.phase is not null and r.cg is not null group by r.phase, r.cg
        ) a join p_phase pp on pp.phase = a.phase and pp.cg = a.cg
      ) d), '[]'::jsonb),
    'phases_norm', coalesce((
      select jsonb_agg(jsonb_build_object('phase', d.phase, 'cg', d.cg, 'n', d.n, 'w', d.w, 'ew', d.ew) order by d.phase, d.cg)
      from (
        select c.phase, case when c.band in ('a', 'b') then 1 when c.band in ('c', 'd') then 2 else 3 end as cg,
               sum(c.n) as n, sum(c.w) as w, sum(c.ew) as ew
        from public.monitor_cal c group by 1, 2
      ) d), '[]'::jsonb),
    'situations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'band', d.band, 'phase', d.phase, 'n', d.n, 'players', d.players, 'sx', d.sx, 'sy', d.sy,
        'w', d.w, 'ew', d.ew, 'vw', d.vw, 'ea', d.ea, 'gxx', d.gxx, 'gyy', d.gyy, 'gxy', d.gxy) order by d.band, d.phase)
      from (
        select pc.band, pc.phase, sum(pc.n) as n, count(*) as players, sum(pc.x) as sx, sum(pc.y) as sy,
               sum(pc.w) as w, sum(pc.ew) as ew, sum(pc.vw) as vw, sum(pc.ea) as ea,
               sum(pc.x * pc.x) as gxx, sum(pc.y * pc.y) as gyy, sum(pc.x * pc.y) as gxy
        from (
          select r.band, r.phase, r.u, sum(r.nw) as n, sum(r.x) as x, sum(r.y) as y,
                 sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.ea) as ea
          from r where r.nw > 0 and r.phase is not null group by r.band, r.phase, r.u
        ) pc
        group by pc.band, pc.phase
      ) d), '[]'::jsonb),
    'daily', coalesce((
      select jsonb_agg(jsonb_build_object('day', d.day, 'phase', d.phase, 'cg', d.cg, 'n', d.n, 'w', d.w, 'ew', d.ew, 'vw', d.vw, 'sx', d.sx, 'sy', d.sy) order by d.day, d.phase, d.cg)
      from (
        select r.day, r.phase, r.cg, sum(r.nw) as n, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw, sum(r.x) as sx, sum(r.y) as sy
        from r where r.nw > 0 and r.phase is not null and r.cg is not null group by r.day, r.phase, r.cg
      ) d), '[]'::jsonb),
    'cases', coalesce((
      select jsonb_agg(jsonb_build_object(
        'slug', c.slug, 'n', c.n, 'players', c.players, 'sx', c.sx, 'sy', c.sy, 'h', c.h, 'eh', c.eh, 'vh', c.vh, 'price', c.price) order by c.n desc)
      from (
        select a.*, pp.players from (
          select r.slug, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh, max(r.smax) as price
          from r where r.kind = 'case' and r.slug is not null group by r.slug
          order by sum(r.cnt) desc limit 60
        ) a join p_case pp on pp.slug = a.slug
      ) c), '[]'::jsonb),
    'stakes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'kind', k.kind, 'sb', k.sb, 'n', k.n, 'players', k.players, 'sx', k.sx, 'sy', k.sy,
        'nw', k.nw, 'w', k.w, 'ew', k.ew, 'vw', k.vw, 'ea', k.ea, 'va', k.va, 'nh', k.nh, 'h', k.h, 'eh', k.eh, 'vh', k.vh) order by k.kind, k.sb)
      from (
        select a.*, pp.players from (
          select r.kind, r.sb, sum(r.cnt) as n, sum(r.x) as sx, sum(r.y) as sy,
                 sum(r.nw) as nw, sum(r.w) as w, sum(r.pe) as ew, sum(r.pe) - sum(r.pe2) as vw,
                 sum(r.ea) as ea, sum(r.va) as va,
                 sum(r.nh) as nh, sum(r.hit) as h, sum(r.eh) as eh, sum(r.vh) as vh
          from r group by r.kind, r.sb
        ) a join p_stake pp on pp.kind = a.kind and pp.sb = a.sb
      ) k), '[]'::jsonb),
    'totals', coalesce((
      select jsonb_agg(jsonb_build_object('kind', z.kind, 'players', z.players, 'up', z.up) order by z.kind)
      from (
        select pt.kind, count(*) as players, sum((pt.y > pt.x)::int) as up
        from (select r.kind, r.u, sum(r.x) as x, sum(r.y) as y from r group by r.kind, r.u) pt
        group by pt.kind
      ) z), '[]'::jsonb),
    'excluded', coalesce((
      select jsonb_agg(jsonb_build_object('kind', e.kind, 'n', e.n))
      from (
        select h.kind, sum(h.n) as n from public.monitor_hourly_near h
        where h.slot >= from_ms and h.slot < to_ms group by h.kind
      ) e), '[]'::jsonb),
    -- Arrival lag from the raw rows, as in monitor_report_raw.
    'lag', coalesce((
      select l.v from public.monitor_lag l
      where l.id = 1 and l.at > now() - interval '15 minutes' and to_ms >= (extract(epoch from now()) * 1000)::bigint - 3600000
    ), (
      select jsonb_build_object('rows', count(*),
        'p50', percentile_cont(0.5) within group (order by l.lag),
        'p80', percentile_cont(0.8) within group (order by l.lag),
        'p90', percentile_cont(0.9) within group (order by l.lag))
      from (
        select least(greatest(0, m.added - m.ts), 3::bigint * 3600000) as lag
        from public.monitor_rows m
        where m.added is not null and m.ts >= greatest(to_ms - 24::bigint * 3600000, 1794701049000)
          and m.ts < to_ms - 3::bigint * 3600000 and not coalesce(m.near, false)
      ) l))
  ) into out;
  return out;
end
$function$;

select public.monitor_lag_refresh();
select cron.unschedule(jobid) from cron.job where jobname = 'monitor-lag';
select cron.schedule('monitor-lag', '*/5 * * * *', 'select public.monitor_lag_refresh()');
