-- Luck detail: what the per-player 6-hour totals need so the luck chart's long periods can filter by row count,
-- show the biggest single win, and count only play after a player was found.
--
-- 1. monitor_rows.post_found: the row is from more than 30 minutes after the player's discovery (the same anchor as
--    near: the newest row read as history, else the first new one). Players are found right after a big win, so
--    their play before it is picked for being lucky; their play after it is not. monitor_derive() fills it with
--    phase and near. Null counts as false.
-- 2. monitor_6h_u gets n (rows), ymax (biggest single return) and an, ax, ay, aymax (the same for rows with
--    post_found). The trigger fills them for new rows. ymax only grows: a row taken out of the totals later (it turned
--    out to be next to a discovery) does not lower it, which is rare and only ever overstates the biggest win.
-- 3. Backfill: post_found is set on the stored raw rows, and the new columns are filled from the raw rows for every
--    6-hour slot they fully cover (since the oldest kept raw row; older slots keep n = 0 and are "not detailed").
--    Writes to monitor_rows are held off meanwhile, and the update trigger is off for the backfill, which fills the
--    totals itself.

alter table public.monitor_rows add column if not exists post_found boolean;
alter table public.monitor_6h_u
  add column if not exists n bigint not null default 0,
  add column if not exists ymax double precision not null default 0,
  add column if not exists an bigint not null default 0,
  add column if not exists ax double precision not null default 0,
  add column if not exists ay double precision not null default 0,
  add column if not exists aymax double precision not null default 0;

create or replace function public.monitor_hourly_apply()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  src text := case when tg_op = 'INSERT' then 'select 1 as sg, t.* from nt t'
                   else 'select -1 as sg, t.* from ot t union all select 1 as sg, t.* from nt t' end;
begin
  execute format($q$
    insert into public.monitor_hourly as m (slot, kind, u, band, phase, sb, slug, n, x, y, smax, nw, w, pe, pe2, hits)
    select k.slot, k.kind, k.u, k.band, k.phase, k.sb, k.slug,
           sum(k.sg), sum(k.sg * k.stake), sum(k.sg * k.returned), max(k.stake),
           sum(k.sg * k.valid), sum(k.sg * k.win), sum(k.sg * k.p), sum(k.sg * k.p * k.p), sum(k.sg * k.hit)
    from (
      select d.sg, (d.ts / 1800000) * 1800000 as slot, d.kind, d.u,
        case when d.kind = 'upgrade' then coalesce(public.monitor_band(d.chance), '') else '' end as band,
        (case when d.kind = 'upgrade' then coalesce(d.phase, -1) else -1 end)::smallint as phase,
        (case when d.stake < 100 then 1 when d.stake < 1000 then 2 when d.stake < 10000 then 3 else 4 end)::smallint as sb,
        case when d.kind = 'case' then coalesce(d.slug, '') else '' end as slug,
        d.stake, d.returned,
        coalesce(d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100, false)::int as valid,
        case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then coalesce(d.won, d.returned > 0)::int else 0 end as win,
        case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then d.chance / 100.0 else 0 end as p,
        coalesce(d.kind = 'case' and d.returned >= d.stake, false)::int as hit
      from (%1$s) d
      where d.stake > 0 and not coalesce(d.near, false)
    ) k
    group by 1, 2, 3, 4, 5, 6, 7
    order by 1, 2, 3, 4, 5, 6, 7
    on conflict (slot, kind, u, band, phase, sb, slug) do update set
      n = m.n + excluded.n, x = m.x + excluded.x, y = m.y + excluded.y, smax = greatest(m.smax, excluded.smax),
      nw = m.nw + excluded.nw, w = m.w + excluded.w, pe = m.pe + excluded.pe, pe2 = m.pe2 + excluded.pe2, hits = m.hits + excluded.hits
  $q$, src);

  execute format($q$
    insert into public.monitor_6h as m (slot, kind, band, phase, sb, slug, n, x, y, smax, nw, w, pe, pe2, hits)
    select k.slot, k.kind, k.band, k.phase, k.sb, k.slug,
           sum(k.sg), sum(k.sg * k.stake), sum(k.sg * k.returned), max(k.stake),
           sum(k.sg * k.valid), sum(k.sg * k.win), sum(k.sg * k.p), sum(k.sg * k.p * k.p), sum(k.sg * k.hit)
    from (
      select d.sg, (d.ts / 21600000) * 21600000 as slot, d.kind,
        case when d.kind = 'upgrade' then coalesce(public.monitor_band(d.chance), '') else '' end as band,
        (case when d.kind = 'upgrade' then coalesce(d.phase, -1) else -1 end)::smallint as phase,
        (case when d.stake < 100 then 1 when d.stake < 1000 then 2 when d.stake < 10000 then 3 else 4 end)::smallint as sb,
        case when d.kind = 'case' then coalesce(d.slug, '') else '' end as slug,
        d.stake, d.returned,
        coalesce(d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100, false)::int as valid,
        case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then coalesce(d.won, d.returned > 0)::int else 0 end as win,
        case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then d.chance / 100.0 else 0 end as p,
        coalesce(d.kind = 'case' and d.returned >= d.stake, false)::int as hit
      from (%1$s) d
      where d.stake > 0 and not coalesce(d.near, false)
    ) k
    group by 1, 2, 3, 4, 5, 6
    order by 1, 2, 3, 4, 5, 6
    on conflict (slot, kind, band, phase, sb, slug) do update set
      n = m.n + excluded.n, x = m.x + excluded.x, y = m.y + excluded.y, smax = greatest(m.smax, excluded.smax),
      nw = m.nw + excluded.nw, w = m.w + excluded.w, pe = m.pe + excluded.pe, pe2 = m.pe2 + excluded.pe2, hits = m.hits + excluded.hits
  $q$, src);

  execute format($q$
    insert into public.monitor_6h_u as m (slot, kind, u, x, y, n, ymax, an, ax, ay, aymax)
    select (d.ts / 21600000) * 21600000, d.kind, d.u, sum(d.sg * d.stake), sum(d.sg * d.returned),
           sum(d.sg), coalesce(max(d.returned) filter (where d.sg > 0), 0),
           coalesce(sum(d.sg) filter (where d.post_found), 0), coalesce(sum(d.sg * d.stake) filter (where d.post_found), 0),
           coalesce(sum(d.sg * d.returned) filter (where d.post_found), 0), coalesce(max(d.returned) filter (where d.sg > 0 and d.post_found), 0)
    from (%1$s) d
    where d.stake > 0 and not coalesce(d.near, false)
    group by 1, 2, 3 order by 1, 2, 3
    on conflict (slot, kind, u) do update set x = m.x + excluded.x, y = m.y + excluded.y,
      n = m.n + excluded.n, ymax = greatest(m.ymax, excluded.ymax),
      an = m.an + excluded.an, ax = m.ax + excluded.ax, ay = m.ay + excluded.ay, aymax = greatest(m.aymax, excluded.aymax)
  $q$, src);

  execute format($q$
    insert into public.monitor_hourly_near as m (slot, kind, n)
    select (d.ts / 1800000) * 1800000, d.kind, sum(d.sg)
    from (%1$s) d
    where d.stake > 0 and coalesce(d.near, false)
    group by 1, 2 order by 1, 2
    on conflict (slot, kind) do update set n = m.n + excluded.n
  $q$, src);
  return null;
end
$function$;
revoke all on function public.monitor_hourly_apply() from public, anon, authenticated;

create or replace function public.monitor_derive(force_cal boolean DEFAULT false)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  near_before constant bigint := 2::bigint * 3600000;
  near_after constant bigint := 30::bigint * 60000;
  session_gap constant bigint := 20::bigint * 60000;
  -- Rows this long before the first underived row are read too, for the gaps and session starts.
  lead_in constant bigint := 3::bigint * 3600000;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  done integer;
begin
  with t as (
    select p.u, min(p.ts) as from_ts from public.monitor_rows p where p.phase is null group by p.u order by min(p.ts) limit 500
  ), pl as (
    select t.u, t.from_ts,
      (select min(m.ts) from public.monitor_rows m where m.u = t.u) as first_ts,
      -- The discovery: the newest row read as history, else the first new one.
      coalesce((select max(m.ts) from public.monitor_rows m where m.u = t.u and m.back),
               (select min(m.ts) from public.monitor_rows m where m.u = t.u and not m.back)) as anchor
    from t
  ), w as (
    select p.id, p.u, p.ts, pl.from_ts, pl.first_ts, pl.anchor,
      p.ts - lag(p.ts) over (partition by p.u order by p.ts, p.id) as gap
    from public.monitor_rows p join pl on pl.u = p.u
    where p.ts >= pl.from_ts - lead_in
  ), s as (
    select w.*, sum(case when w.gap is null or w.gap > session_gap then 1 else 0 end) over (partition by w.u order by w.ts, w.id) as sid
    from w
  ), f as (
    -- A session that starts inside the lead-in but before an updated row is either its real start (the gap
    -- before it is over 20 minutes) or more than an hour before that row, so the phase comes out right.
    select s.id, s.ts, s.from_ts, s.anchor,
      case when bool_or(s.ts = s.first_ts) over (partition by s.u, s.sid) then 0
           else case when s.ts - min(s.ts) over (partition by s.u, s.sid) < 300000 then 1
                     when s.ts - min(s.ts) over (partition by s.u, s.sid) < 900000 then 2
                     when s.ts - min(s.ts) over (partition by s.u, s.sid) < 3600000 then 3
                     else 4 end end as phase
    from s
  )
  update public.monitor_rows m
  set phase = f.phase,
      near = (f.anchor is not null and f.ts >= f.anchor - near_before and f.ts < f.anchor + near_after),
      post_found = (f.anchor is not null and f.ts >= f.anchor + near_after)
  from f
  where m.id = f.id and f.ts >= f.from_ts
    -- Rows after a late one are read again but mostly keep their values; only changes are written.
    and (m.phase is null or m.phase is distinct from f.phase
         or m.near is distinct from (f.anchor is not null and f.ts >= f.anchor - near_before and f.ts < f.anchor + near_after)
         or coalesce(m.post_found, false) is distinct from (f.anchor is not null and f.ts >= f.anchor + near_after));
  get diagnostics done = row_count;

  if force_cal or not exists (select 1 from public.monitor_derive_state d where d.cal_at > now() - interval '30 minutes') then
    delete from public.monitor_cal;
    -- From the half-hour totals: nw counts upgrades with a shown chance in (0, 100], phase -1 is not derived yet.
    insert into public.monitor_cal (band, phase, n, w, ew)
    select h.band, h.phase, sum(h.nw), sum(h.w), sum(h.pe)
    from public.monitor_hourly h
    where h.kind = 'upgrade' and h.band <> '' and h.phase >= 0 and h.slot >= now_ms - 7::bigint * 86400000
    group by 1, 2
    having sum(h.nw) > 0;
    insert into public.monitor_derive_state (id, cal_at) values (1, now()) on conflict (id) do update set cal_at = excluded.cal_at;
  end if;
  return done;
end
$function$;
revoke all on function public.monitor_derive(boolean) from public, anon, authenticated;


lock table public.monitor_rows in share row exclusive mode;
alter table public.monitor_rows disable trigger monitor_hourly_upd;

with a as (
  select m.u, coalesce(max(m.ts) filter (where m.back), min(m.ts) filter (where not m.back)) as anchor
  from public.monitor_rows m group by m.u
)
update public.monitor_rows m set post_found = true
from a
where a.u = m.u and a.anchor is not null and m.ts >= a.anchor + 30::bigint * 60000 and m.post_found is distinct from true;

alter table public.monitor_rows enable trigger monitor_hourly_upd;

with lo as (
  select ((min(r.ts) + 21600000 - 1) / 21600000) * 21600000 as slot from public.monitor_rows r
), s as (
  select (d.ts / 21600000) * 21600000 as slot, d.kind, d.u, count(*) as n, max(d.returned) as ymax,
         count(*) filter (where d.post_found) as an, coalesce(sum(d.stake) filter (where d.post_found), 0) as ax,
         coalesce(sum(d.returned) filter (where d.post_found), 0) as ay, coalesce(max(d.returned) filter (where d.post_found), 0) as aymax
  from public.monitor_rows d, lo
  where d.stake > 0 and not coalesce(d.near, false) and d.ts >= lo.slot
  group by 1, 2, 3
)
update public.monitor_6h_u m set n = s.n, ymax = s.ymax, an = s.an, ax = s.ax, ay = s.ay, aymax = s.aymax
from s where m.slot = s.slot and m.kind = s.kind and m.u = s.u;
