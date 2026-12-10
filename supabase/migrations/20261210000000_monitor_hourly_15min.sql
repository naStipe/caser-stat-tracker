-- Pulse monitor: keep the running totals in 15-minute slots, so 15-minute windows (the 24 hour default before this)
-- come from them like the half-hour ones, instead of from a day of raw rows (about 1 million, 6 to 20 s).
--
-- monitor_hourly and monitor_hourly_near were kept per half hour. Their slots are now 15 minutes wide from
-- monitor_fine.since on, the first half hour fully covered by the raw rows that are still kept (monitor_prune keeps
-- 9 days). Slots before it stay half-hour wide, so only reports that start at or after it may use 15-minute windows.
-- The trigger writes 15-minute slots for new and changed rows. Half-hour and wider windows read the same sums as before.
-- monitor_report and monitor_window_sums choose by the window: whole 15 minutes inside the fine range, whole half
-- hours anywhere, else the raw rows.
-- Writes to monitor_rows wait while this runs (the totals are rebuilt from the raw rows).

lock table public.monitor_rows in share row exclusive mode;

create table if not exists public.monitor_fine (
  id integer primary key default 1 check (id = 1),
  since bigint not null
);
alter table public.monitor_fine enable row level security;
revoke all on public.monitor_fine from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.monitor_hourly_apply()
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
      select d.sg, (d.ts / 900000) * 900000 as slot, d.kind, d.u,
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
    select (d.ts / 900000) * 900000, d.kind, sum(d.sg)
    from (%1$s) d
    where d.stake > 0 and coalesce(d.near, false)
    group by 1, 2 order by 1, 2
    on conflict (slot, kind) do update set n = m.n + excluded.n
  $q$, src);
  return null;
end
$function$;
revoke all on function public.monitor_hourly_apply() from public, anon, authenticated;

-- Rebuild the totals from since on out of the raw rows, the way the trigger writes them (same conditions).
insert into public.monitor_fine (id, since)
select 1, ((min(r.ts) + 1800000 - 1) / 1800000) * 1800000 from public.monitor_rows r
on conflict (id) do nothing;

alter table public.monitor_rows disable trigger monitor_hourly_upd;
alter table public.monitor_rows disable trigger monitor_hourly_ins;

delete from public.monitor_hourly where slot >= (select f.since from public.monitor_fine f where f.id = 1);
delete from public.monitor_hourly_near where slot >= (select f.since from public.monitor_fine f where f.id = 1);

insert into public.monitor_hourly (slot, kind, u, band, phase, sb, slug, n, x, y, smax, nw, w, pe, pe2, hits)
select k.slot, k.kind, k.u, k.band, k.phase, k.sb, k.slug,
       count(*), sum(k.stake), sum(k.returned), max(k.stake),
       sum(k.valid), sum(k.win), sum(k.p), sum(k.p * k.p), sum(k.hit)
from (
  select (d.ts / 900000) * 900000 as slot, d.kind, d.u,
    case when d.kind = 'upgrade' then coalesce(public.monitor_band(d.chance), '') else '' end as band,
    (case when d.kind = 'upgrade' then coalesce(d.phase, -1) else -1 end)::smallint as phase,
    (case when d.stake < 100 then 1 when d.stake < 1000 then 2 when d.stake < 10000 then 3 else 4 end)::smallint as sb,
    case when d.kind = 'case' then coalesce(d.slug, '') else '' end as slug,
    d.stake, d.returned,
    coalesce(d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100, false)::int as valid,
    case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then coalesce(d.won, d.returned > 0)::int else 0 end as win,
    case when d.kind = 'upgrade' and d.chance > 0 and d.chance <= 100 then d.chance / 100.0 else 0 end as p,
    coalesce(d.kind = 'case' and d.returned >= d.stake, false)::int as hit
  from public.monitor_rows d
  where d.stake > 0 and not coalesce(d.near, false) and d.ts >= (select f.since from public.monitor_fine f where f.id = 1)
) k
group by 1, 2, 3, 4, 5, 6, 7;

insert into public.monitor_hourly_near (slot, kind, n)
select (d.ts / 900000) * 900000, d.kind, count(*)
from public.monitor_rows d
where d.stake > 0 and coalesce(d.near, false) and d.ts >= (select f.since from public.monitor_fine f where f.id = 1)
group by 1, 2;

alter table public.monitor_rows enable trigger monitor_hourly_ins;
alter table public.monitor_rows enable trigger monitor_hourly_upd;

create or replace function public.monitor_report(from_ms bigint, to_ms bigint, bucket_ms bigint, tz_offset_min integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if to_ms - from_ms > 8::bigint * 86400000 and bucket_ms % 21600000 = 0 and from_ms % 21600000 = 0 and to_ms % 21600000 = 0 then
    return public.monitor_report_long(from_ms, to_ms, bucket_ms, tz_offset_min);
  end if;
  if bucket_ms % 1800000 = 0 and from_ms % 1800000 = 0 and to_ms % 1800000 = 0 then
    return public.monitor_report_rolled(from_ms, to_ms, bucket_ms, tz_offset_min);
  end if;
  -- Whole 15 minutes: only where every slot is 15 minutes wide.
  if bucket_ms % 900000 = 0 and from_ms % 900000 = 0 and to_ms % 900000 = 0
     and from_ms >= (select f.since from public.monitor_fine f where f.id = 1) then
    return public.monitor_report_rolled(from_ms, to_ms, bucket_ms, tz_offset_min);
  end if;
  return public.monitor_report_raw(from_ms, to_ms, bucket_ms, tz_offset_min);
end
$function$;

create or replace function public.monitor_window_sums(from_ms bigint, to_ms bigint, bucket_ms bigint)
 RETURNS TABLE(bucket bigint, kind text, n bigint, obs bigint, exp double precision, v double precision)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if (bucket_ms % 1800000 = 0 and from_ms % 1800000 = 0 and to_ms % 1800000 = 0)
     or (bucket_ms % 900000 = 0 and from_ms % 900000 = 0 and to_ms % 900000 = 0
         and from_ms >= (select f.since from public.monitor_fine f where f.id = 1)) then
    return query select * from public.monitor_window_sums_rolled(from_ms, to_ms, bucket_ms);
  else
    return query select * from public.monitor_window_sums_raw(from_ms, to_ms, bucket_ms);
  end if;
end
$function$;
