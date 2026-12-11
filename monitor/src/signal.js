// Signal alerts: a message when the next 30 minutes are expected above normal ("more hits than usual") and when
// that stops ("back to normal"), for upgrades and for cases. The dashboard card says the same in its "Next 30
// minutes" line; its green colour is a stricter test of the window alone (z 3 or more).
//
// The monitor reads the half-hour totals (monitor_hourly) and the normal rates (monitor_cal) with its secret key,
// builds the same per-window sums monitor_window_sums_rolled gives the page, and runs the page's own persistence()
// check on them, so the alert and the card answer the same question. Two things the card does not do:
// - The swing must hold without the window's 3 luckiest players (or unluckiest, for a low window). In the data
//   of 3-4 December 2026 the long run of green hours for cases came almost entirely from 3 players an hour; the
//   other players were at 0.95-1.07 of normal. A swing carried by a few players says nothing about anyone else.
// - It reads each window 20 minutes after it ends (SIGNAL_EARLY_MIN), from the rows in so far, instead of waiting
//   until 80% of its rows have arrived, which takes over 2 hours (see createSignal).
// - Each message says what the window after such a window returned per 1 over the last 7 days, next to the
//   window after any window. More wins or hits have not meant more money back.

import { persistence, settledAt } from '../dashboard/view.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SLOT = 30 * MIN;
/** The page's threshold for a link strong enough to read a direction from (index.html STRONG_R). */
export const STRONG_R = 0.3;
/** Fewest players and rows the window needs, as on the page. */
export const MIN_PLAYERS = 5;
export const MIN_ROWS = 30;
/** Players left out to check the swing is not one person's streak. */
export const TOP_PLAYERS = 3;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Normal rates from the totals, as monitor_window_sums_rolled: each case's hit rate over the cells given (7 days),
 * pulled towards the overall rate by 20 opens; for upgrades the band and phase factor (w + 10) / (ew + 10).
 */
export function normals(cells, cal) {
  const bySlug = new Map();
  let H = 0, N = 0;
  for (const c of cells) {
    if (c.kind !== 'case' || !c.slug) continue;
    const a = bySlug.get(c.slug) ?? { n: 0, h: 0 };
    a.n += num(c.n);
    a.h += num(c.hits);
    bySlug.set(c.slug, a);
    N += num(c.n);
    H += num(c.hits);
  }
  const g = N > 0 ? H / N : 0.35;
  const q = new Map([...bySlug].map(([s, a]) => [s, (a.h + 20 * g) / (a.n + 20)]));
  const f = new Map((cal ?? []).map((c) => [`${c.band}|${c.phase}`, (num(c.w) + 10) / (num(c.ew) + 10)]));
  return { q, f };
}

/** One cell's counts against normal: {n, o, e, v}, or null when it has none (as the SQL leaves such cells out). */
export function cellCounts(c, { q, f }) {
  if (c.kind === 'upgrade') {
    if (!(num(c.nw) > 0)) return null;
    const k = f.get(`${c.band}|${c.phase}`) ?? 1;
    return { n: num(c.nw), o: num(c.w), e: k * num(c.pe), v: k * num(c.pe) - k * k * num(c.pe2) };
  }
  const p = c.slug ? q.get(c.slug) : null;
  if (p == null || !(num(c.n) > 0)) return null;
  return { n: num(c.n), o: num(c.hits), e: p * num(c.n), v: p * (1 - p) * num(c.n) };
}

/** Half-hour series in the shape the page's persistence() reads, with stake and return. */
export function seriesFromCells(cells, norm) {
  const m = new Map();
  for (const c of cells) {
    const key = `${c.slot}|${c.kind}`;
    let s = m.get(key);
    if (!s) {
      s = c.kind === 'upgrade'
        ? { bucket: num(c.slot), kind: 'upgrade', nw: 0, w: 0, ea: 0, va: 0, sx: 0, sy: 0 }
        : { bucket: num(c.slot), kind: c.kind, nh: 0, h: 0, eh: 0, vh: 0, sx: 0, sy: 0 };
      m.set(key, s);
    }
    s.sx += num(c.x);
    s.sy += num(c.y);
    const k = cellCounts(c, norm);
    if (!k) continue;
    if (c.kind === 'upgrade') { s.nw += k.n; s.w += k.o; s.ea += k.e; s.va += k.v; }
    else { s.nh += k.n; s.h += k.o; s.eh += k.e; s.vh += k.v; }
  }
  return [...m.values()].sort((a, b) => a.bucket - b.bucket);
}

/**
 * One window against normal, from the cells of its players: all of them, and without the `top` players who pull
 * it furthest in the direction of the swing.
 */
export function windowCheck(cells, norm, kind, from, to, top = TOP_PLAYERS) {
  const byU = new Map();
  for (const c of cells) {
    if (c.kind !== kind || c.slot < from || c.slot >= to) continue;
    const k = cellCounts(c, norm);
    if (!k) continue;
    const p = byU.get(c.u) ?? { n: 0, o: 0, e: 0, v: 0 };
    p.n += k.n; p.o += k.o; p.e += k.e; p.v += k.v;
    byU.set(c.u, p);
  }
  const sum = (list) => list.reduce((t, p) => ({ n: t.n + p.n, o: t.o + p.o, e: t.e + p.e, v: t.v + p.v }), { n: 0, o: 0, e: 0, v: 0 });
  const stat = (s) => ({ n: s.n, index: s.e > 0 ? s.o / s.e : null, z: s.v > 0 ? (s.o - s.e) / Math.sqrt(s.v) : null });
  const players = [...byU.values()];
  const all = stat(sum(players));
  const dir = (all.z ?? 0) >= 0 ? 1 : -1;
  const rest = players.sort((a, b) => dir * ((b.o - b.e) - (a.o - a.e))).slice(top);
  return { ...all, players: players.length, rest: { ...stat(sum(rest)), players: rest.length } };
}

/**
 * Whether the card would be green for this kind, for the 30-minute window ending at `windowTo` (by default the last
 * settled one). The 7-day link is always measured on settled windows only; `windowTo` past the settled time reads
 * the newest window early, from the rows in so far (early: true).
 * state: 'open' (the next window is expected above normal, and that holds without the luckiest players),
 *        'closed', or 'unknown' (too few players or rows, or not enough history: the state does not change).
 */
export function evaluate(cells, cal, kind, settled, now, windowTo = Math.floor(settled / SLOT) * SLOT) {
  const norm = normals(cells, cal);
  const series = seriesFromCells(cells, norm);
  const p = persistence(series, kind, settled, 30);
  const to = windowTo;
  const from = to - SLOT;
  const w = windowCheck(cells, norm, kind, from, to);
  const base = { kind, from, to, p, w, early: to > Math.floor(settled / SLOT) * SLOT, ageMin: Math.round((now - to) / MIN) };
  if (p.verdict === 'few' || w.players < MIN_PLAYERS || w.n < MIN_ROWS || w.z == null) return { ...base, state: 'unknown' };
  const strong = (p.verdict === 'carry' || p.verdict === 'reverse') && Math.abs(p.r) >= STRONG_R;
  const nextZ = strong ? p.r * w.z : null;
  // Leaning up needs this window 1 z or more from normal, with and without its top players.
  const up = strong && nextZ > 0 && Math.abs(w.z) >= 1 && w.rest.z != null && Math.sign(w.rest.z) === Math.sign(w.z) && Math.abs(w.rest.z) >= 1;
  return { ...base, nextZ, state: up ? 'open' : 'closed' };
}

const NAMES = { upgrade: ['Upgrades', 'wins', 'upgrades'], case: ['Cases', 'hits', 'opens'] };
const f2 = (v) => (v == null ? '–' : v.toFixed(2));
const f3 = (v) => (v == null ? '–' : v.toFixed(3));
const signed = (v) => (v == null ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}`);
const int = (v) => Math.round(num(v)).toLocaleString('en-US');

/**
 * The message for a change of state, or null when nothing changed (or the new state is unknown).
 * Kept short: what the window was, what is expected next, whether that has meant more money, and how fresh it is.
 * The card's big number is the settled window, up to 2 hours older; its "Newest" line reads the window this alert reads.
 */
export function message(prev, cur, { clock, openedAt } = {}) {
  if (cur.state === 'unknown' || cur.state === (prev ?? 'closed')) return null;
  const [Name, what, rows] = NAMES[cur.kind];
  const t = clock ?? ((ms) => new Date(ms).toISOString().slice(11, 16));
  const win = `${t(cur.from)}–${t(cur.to)}`;
  const line = `${win}: ${what} ${f2(cur.w.index)}× normal (z ${signed(cur.w.z)}, ${int(cur.w.n)} ${rows}, ${cur.w.players} players; ${f2(cur.w.rest.index)}× without the ${TOP_PLAYERS} luckiest).`;
  const fresh = cur.early
    ? `Early read, ${cur.ageMin} min after the window: about half its rows are in, so it can still change.`
    : `Read ${cur.ageMin} min after the window ended.`;
  if (cur.state === 'open') {
    const m = cur.p.money;
    const money = m?.high?.ci
      ? `Money: ${m.better ? 'better too' : 'not better'}. After such windows players got back ${f3(m.high.ratio)} per 1, against ${f3(m.all.ratio)} after any window.`
      : 'Money: too few such windows yet to tell.';
    return {
      code: `signal-${cur.kind}-open`,
      title: `${Name}: more ${what} than usual`,
      text: [line, `Next 30 min: likely a bit above normal too (z about ${signed(cur.nextZ)}).`, money, fresh, 'On the dashboard card this is the "Newest" line; the card\'s big number is an older window, about 2 hours back.'].join('\n'),
    };
  }
  const since = openedAt ? ` Started ${t(openedAt)}.` : '';
  return { code: `signal-${cur.kind}-closed`, title: `${Name}: back to normal`, text: [line + since, fresh].join('\n') };
}

const SUMMED = ['n', 'x', 'y', 'nw', 'w', 'pe', 'pe2', 'hits'];

/**
 * Collects cells, summing those before `keepFrom` over players: one cell per slot, kind, band, phase and case.
 * Only windowCheck() reads single players, and only for the newest window; normals() and seriesFromCells() are
 * sums, so they come out the same. Seven days of per-player cells (over 500,000 since the slots became 15 minutes)
 * filled the monitor's 256 MB and it ran out of memory; summed they are about a sixth of that.
 */
export function cellCompactor(keepFrom) {
  const kept = [];
  const groups = new Map();
  return {
    add(list) {
      for (const c of list) {
        if (!(num(c.slot) < keepFrom)) { kept.push(c); continue; }
        const key = `${c.slot}|${c.kind}|${c.band}|${c.phase}|${c.slug}`;
        let g = groups.get(key);
        if (!g) {
          g = { slot: num(c.slot), kind: c.kind, u: null, band: c.band, phase: c.phase, slug: c.slug };
          for (const f of SUMMED) g[f] = 0;
          groups.set(key, g);
        }
        // A cell cellCounts() leaves out adds only its stake and return, as in seriesFromCells().
        const counted = c.kind === 'upgrade' ? num(c.nw) > 0 : num(c.n) > 0;
        for (const f of counted ? SUMMED : ['x', 'y']) g[f] += num(c[f]);
      }
    },
    rows: () => [...groups.values()].concat(kept),
  };
}

/** `cells` with those before `keepFrom` summed over players (see cellCompactor). */
export function compactCells(cells, keepFrom) {
  const acc = cellCompactor(keepFrom);
  acc.add(cells);
  return acc.rows();
}

/** Lag from a sample of rows ({ts, added}): the inputs settledAt() takes. */
export function lagFromSample(rows) {
  const d = rows.map((r) => num(r.added) - num(r.ts)).filter((x) => x >= 0).sort((a, b) => a - b);
  if (!d.length) return { rows: 0 };
  const at = (p) => d[Math.min(d.length - 1, Math.floor(p * d.length))];
  return { rows: d.length, p50: at(0.5), p80: at(0.8) };
}

/**
 * The running part: every 5 minutes checks whether a new 30-minute window is due and, if so, evaluates it. With
 * `earlyMs` a window is read that long after it ends, from the rows in so far, instead of waiting until 80% of its
 * rows have arrived (which takes over 2 hours now that half the rows come from history pages). On the data of 2-4
 * December 2026 a reading 20 minutes after the window predicted the next window about as well as the final one
 * (correlation +0.33 against +0.37) and agreed with it at +0.73; it never showed a high window the final reading did
 * not, but missed about half of them.
 * @param {Object} o
 * @param {{ select: (path: string) => Promise<any[]>, selectAll: (path: string) => Promise<any[]> }} o.cloud
 * @param {{ send: Function }} o.notifier
 * @param {Object} o.state  saved with the monitor's state: {signal: {case: {state, openedAt}, upgrade: …}}
 * @param {() => void} o.persist
 * @param {(e: {level: string, code: string, message: string}) => void} o.event
 * @param {string[]} [o.kinds]
 * @param {(ms: number) => string} [o.clock]
 * @param {number|null} [o.earlyMs]  read each window this long after it ends; null waits until it has settled
 */
export function createSignal({ cloud, notifier, state, persist, event, log = console.log, now = Date.now, kinds = ['case', 'upgrade'], clock, earlyMs = null }) {
  state.signal ||= {};
  let lag = null, lagAt = 0, cells = null, cellsAt = 0, cal = null, lastTo = 0, busy = false;
  const cols = 'select=slot,kind,u,band,phase,slug,n,x,y,nw,w,pe,pe2,hits';

  async function readLag(t) {
    // 12 two-minute slices of rows 3 to 24 hours old: enough for the 80% arrival time without reading a day of rows.
    const sample = [];
    for (let i = 0; i < 12; i++) {
      const a = Math.floor(t - 3 * HOUR - i * (21 * HOUR / 12));
      const part = await cloud.select(`/rest/v1/monitor_rows?select=ts,added&ts=gte.${a}&ts=lt.${a + 2 * MIN}&added=not.is.null&or=(near.is.null,near.is.false)&limit=1000`);
      sample.push(...part);
    }
    return lagFromSample(sample);
  }

  /** Cells of [from, to), those before `keepFrom` summed over players page by page. */
  async function readCells(from, to, keepFrom) {
    const acc = cellCompactor(keepFrom);
    const rest = await cloud.selectAll(`/rest/v1/monitor_hourly?${cols}&slot=gte.${from}&slot=lt.${to}&kind=in.(${kinds.join(',')})&order=slot,kind,u,band,phase,sb,slug`, (page) => acc.add(page));
    if (Array.isArray(rest)) acc.add(rest);
    return acc.rows();
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const t = now();
      if (!lag || t - lagAt > 30 * MIN) { lag = await readLag(t); lagAt = t; }
      const settled = settledAt(lag, t).at;
      const settledTo = Math.floor(settled / SLOT) * SLOT;
      const to = earlyMs == null ? settledTo : Math.max(settledTo, Math.floor((t - earlyMs) / SLOT) * SLOT);
      if (to <= lastTo) return;
      const from = to - 7 * DAY - SLOT;
      // All 7 days every 6 hours (history reads keep filling old windows); the last 6 hours on every run.
      // Single players are kept only from the window read on (and the last 6 hours, which are read again anyway).
      const recentFrom = Math.floor((t - 6 * HOUR) / SLOT) * SLOT;
      const keepFrom = Math.min(recentFrom, to - SLOT);
      if (!cells || t - cellsAt > 6 * HOUR) {
        cells = null; // let the old copy go before reading the new one
        cells = await readCells(from, t + HOUR, keepFrom);
        cellsAt = t;
        cal = await cloud.select('/rest/v1/monitor_cal?select=band,phase,w,ew');
      } else {
        const fresh = await readCells(recentFrom, t + HOUR, keepFrom);
        cells = compactCells(cells.filter((c) => c.slot >= from && c.slot < recentFrom), keepFrom).concat(fresh);
      }
      lastTo = to;
      for (const kind of kinds) {
        const cur = evaluate(cells, cal, kind, settled, t, to);
        const prev = state.signal[kind] ?? { state: 'closed' };
        const msg = message(prev.state, cur, { clock, openedAt: prev.openedAt });
        if (cur.state !== 'unknown') state.signal[kind] = { state: cur.state, openedAt: cur.state === 'open' ? (prev.state === 'open' ? prev.openedAt : cur.from) : null };
        if (msg) {
          event({ level: 'info', code: msg.code, message: `${msg.title}. ${msg.text.split('\n')[0]}` });
          await notifier.send(msg.code, msg.title, msg.text, { force: true });
        }
      }
      persist();
    } catch (e) {
      log(`Signal check failed: ${e?.message ?? e}`);
      event({ level: 'warn', code: 'signal', message: `Signal check failed: ${e?.message ?? e}` });
    } finally {
      busy = false;
    }
  }

  return { tick };
}
