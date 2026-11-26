-- Users online on the site per time bucket, from the counter samples (monitor_volume), for the dashboard's
-- online chart: average, lowest and highest sample, and how many sample steps the site's upgrade counter did
-- not move (the site was down or stalled; on 2026-11-25 it stood still for 35 minutes).
create or replace function public.monitor_online_agg(from_ms bigint, to_ms bigint, bucket_ms bigint)
returns table (bucket bigint, samples bigint, online double precision, online_min integer, online_max integer, stalled bigint)
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not public.monitor_is_viewer() then raise exception 'not allowed' using errcode = '42501'; end if;
  if bucket_ms < 60000 or to_ms - from_ms > 92::bigint * 86400000 or (to_ms - from_ms) / bucket_ms > 5000 then
    raise exception 'range or bucket out of bounds';
  end if;
  return query
  with v as (
    select from_ms + ((m.ts - from_ms) / bucket_ms) * bucket_ms as b, m.ts, m.online,
           -- A step counts as stalled when the counter did not grow over a normal gap (under 5 minutes, so a
           -- monitor restart is not taken for the site standing still).
           (m.upgrades <= lag(m.upgrades) over w and m.ts - lag(m.ts) over w < 300000) as stuck
    from public.monitor_volume m
    where m.ts >= from_ms - 300000 and m.ts < to_ms
    window w as (order by m.ts)
  )
  select v.b, count(*), avg(v.online)::double precision, min(v.online), max(v.online), count(*) filter (where v.stuck)
  from v where v.ts >= from_ms
  group by v.b order by v.b;
end
$$;

revoke all on function public.monitor_online_agg(bigint, bigint, bigint) from public, anon;
grant execute on function public.monitor_online_agg(bigint, bigint, bigint) to authenticated;
