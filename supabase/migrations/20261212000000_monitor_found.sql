-- Pulse monitor: leave out the play around every time a player was found, not only the latest.
--
-- Why. Since monitor 1.13 (9 December 2026, about 15:10 UTC) a known player the feed shows again is read back to
-- the newest row seen before, and those rows count as new play. The read ends at the win the feed showed, so its
-- last part is picked for being lucky: on 10 and 11 December the rows from the last 2 hours of such reads won 1.29
-- to 1.39 times the shown chance at 10-15%, against 0.93 to 1.03 for the older rows of the same reads, and the
-- "right now" upgrade card read about 1.1 to 1.25 all day. Before that, each such look was saved as history and
-- moved the player's discovery (the newest history row) there, so the play around the earlier discovery started
-- to count again.
--
-- What. monitor_found holds every time a player was found again (monitor 1.14 sends it). monitor_derive() marks
-- as near the rows from 2 hours before to 30 minutes after the discovery (the newest history row, as before) and
-- after any found time, so the reports leave them out. A found time arriving after its rows were derived is
-- applied on the next run: the player's rows from 2 hours before it are derived again (applied = false until
-- then). The running totals follow through the update trigger, as for any change of near.
--
-- Backfill. From the rows' arrival times (monitor_rows.added, 10-second groups per player):
--   - each group of history rows whose newest row is under 15 minutes older than its arrival: a first look
--     right after a feed win, with its newest row as the time (the rule the discovery already used);
--   - since 1.13, each group of new-play rows whose newest row is under 15 minutes old and whose oldest is at
--     least 30 minutes old: a read back after the feed showed the player again, or a revisit (leaving out the
--     play around a revisit costs rows but does not lean either way), with its arrival as the time.

create table if not exists public.monitor_found (
  u text not null,
  ts bigint not null,
  applied boolean not null default false,
  primary key (u, ts)
);
create index if not exists monitor_found_pending on public.monitor_found (u) where not applied;
alter table public.monitor_found enable row level security;
revoke all on public.monitor_found from anon, authenticated;

create or replace function public.monitor_derive(force_cal boolean default false)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  near_before constant bigint := 2::bigint * 3600000;
  near_after constant bigint := 30::bigint * 60000;
  session_gap constant bigint := 20::bigint * 60000;
  -- Rows this long before the first underived row are read too, for the gaps and session starts.
  lead_in constant bigint := 3::bigint * 3600000;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  done integer;
begin
  with t0 as (
    -- Players with rows not derived yet, and players with a found time not applied yet (from 2 hours before it).
    select p.u, min(p.ts) as from_ts from public.monitor_rows p where p.phase is null group by p.u
    union all
    select fo.u, min(fo.ts) - near_before from public.monitor_found fo where not fo.applied group by fo.u
  ), t as (
    select t0.u, min(t0.from_ts) as from_ts from t0 group by t0.u order by min(t0.from_ts) limit 500
  ), app as (
    -- A data-modifying CTE runs once whether or not it is read; the rest of the statement sees the found times
    -- as they were, which is all it needs.
    update public.monitor_found fo set applied = true from t where fo.u = t.u and not fo.applied
    returning fo.u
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
                     else 4 end end as phase,
      (s.anchor is not null and s.ts >= s.anchor - near_before and s.ts < s.anchor + near_after)
        or exists (select 1 from public.monitor_found fo
                   where fo.u = s.u and fo.ts > s.ts - near_after and fo.ts <= s.ts + near_before) as near
    from s
  )
  update public.monitor_rows m
  set phase = f.phase,
      near = f.near,
      post_found = (f.anchor is not null and f.ts >= f.anchor + near_after)
  from f
  where m.id = f.id and f.ts >= f.from_ts
    -- Rows after a late one are read again but mostly keep their values; only changes are written.
    and (m.phase is null or m.phase is distinct from f.phase
         or m.near is distinct from f.near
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

-- Found times from the rows already stored (see Backfill above). 1796828000000 is 2026-12-09 14:53 UTC, before
-- monitor 1.13 went live.
insert into public.monitor_found (u, ts)
with b as (
  select r.u, max(r.added) as a, max(r.ts) as newest, min(r.ts) as oldest, bool_and(r.back) as bk
  from public.monitor_rows r
  where r.added is not null
  group by r.u, r.added / 10000
)
select b.u, b.newest from b where b.bk and b.a - b.newest < 900000
union
select b.u, b.a from b where not b.bk and b.a >= 1796828000000 and b.a - b.newest < 900000 and b.a - b.oldest >= 1800000
on conflict do nothing;

-- Mark the rows around those times at once, rather than leaving about 18,000 players to monitor_derive() (500 a
-- minute, which would hold back the newest rows for about 40 minutes). Phases do not change; the update trigger
-- moves the rows out of the running totals.
update public.monitor_rows m set near = true
where m.near is distinct from true
  and exists (select 1 from public.monitor_found fo where fo.u = m.u and fo.ts > m.ts - 1800000 and fo.ts <= m.ts + 7200000);
update public.monitor_found set applied = true where not applied;
