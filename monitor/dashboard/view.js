// Turns the database answers (monitor_report, monitor_volume_agg) into what the dashboard shows.
// Pure, so the tests can run it.
//
// Three measures per kind:
//   index  observed against normal: upgrade wins against the wins the last 7 days' real rate predicts for
//          the same chance band and session phase (see supabase/migrations/*_monitor_derive.sql); case hits
//          (an open worth at least the case price) against each case's rate over the last 7 days. Each
//          upgrade or open counts once, whatever its size, so this settles fast. 1 = normal, above 1 =
//          better for players than usual.
//   shown  upgrade wins against the wins the shown chances predict (for cases the same as index).
//   return total value received per 1 staked. What players actually got, but one big win moves it a lot.
//
// Rows arrive late (revisits, history pages), so windows newer than the "settled" time are still filling:
// they are marked provisional and the comparisons end at the settled time.

import { HOUR, ratioOf, compareRatios, indexOf, indexZ, compareIndex } from './stats.js';

const MIN = 60 * 1000;
const DAY = 24 * HOUR;
export const KINDS = ['upgrade', 'case'];

/** Time ranges the page offers, with the bucket size the activity chart and table use, and the online chart's (finer, so short jumps show). */
export const RANGES = {
  '30m': { label: '30 minutes', span: 30 * MIN, bucket: 5 * MIN, online: MIN },
  '1h': { label: 'hour', span: HOUR, bucket: 5 * MIN, online: MIN },
  '3h': { label: '3 hours', span: 3 * HOUR, bucket: 15 * MIN, online: MIN },
  '6h': { label: '6 hours', span: 6 * HOUR, bucket: 30 * MIN, online: 2 * MIN },
  '24h': { label: '24 hours', span: DAY, bucket: HOUR, online: 5 * MIN },
  '3d': { label: '3 days', span: 3 * DAY, bucket: 3 * HOUR, online: 15 * MIN },
  '7d': { label: '7 days', span: 7 * DAY, bucket: 6 * HOUR, online: 30 * MIN },
  '30d': { label: '30 days', span: 30 * DAY, bucket: DAY, online: 2 * HOUR },
};

/** Window sizes for the two main charts, in minutes. */
export const WINDOWS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 360, 1440];
const MAX_WINDOWS = 800;
const MIN_WINDOWS = 3;
/** The window each range starts with. 24h starts at 30 min, the coarser of the two that come from the database's running totals; 15 min is as quick once the 15-minute slots exist, finer ones read every raw row of the day (about 1 million) and take 6 to 20 s. */
export const DEFAULT_WINDOW = { '30m': 1, '1h': 2, '3h': 5, '6h': 10, '24h': 30, '3d': 30, '7d': 60, '30d': 360 };

/** Step of the comparison report and of the glance lines. */
export const STEP = 5 * MIN;
/** What the glance lines cover. */
export const GLANCE_SPAN = 6 * HOUR;
/** How late rows arrive is measured (report.lag); with too few measured rows this is assumed. */
export const DEFAULT_LAG = 30 * MIN;
export const MAX_LAG = 2 * HOUR;
/** The newest window is read this long after it ends, as the signal alert does by default (SIGNAL_EARLY_MIN). */
export const EARLY_READ = 20 * MIN;
const MIN_LAG_ROWS = 200;

/** Window sizes that give a range between MIN_WINDOWS and MAX_WINDOWS windows. */
export function windowsFor(key) {
  const span = (RANGES[key] ?? RANGES['24h']).span;
  // Over a day, only whole quarter hours, and over 8 days whole 6 hours: the database answers those from its running
  // totals (fast at any range, which keep 15-minute slots); finer windows need the raw rows, which only stay fast
  // over a day or so.
  const step = span > 8 * DAY ? 360 : span > DAY ? 15 : 1;
  return WINDOWS.filter((m) => m % step === 0 && span / (m * MIN) <= MAX_WINDOWS && span / (m * MIN) >= MIN_WINDOWS);
}

/** The window to use: the one asked for if allowed, else the range's default. */
export function pickWindow(key, wanted) {
  const k = RANGES[key] ? key : '24h';
  const ok = windowsFor(k);
  if (ok.includes(Number(wanted))) return Number(wanted);
  return ok.includes(DEFAULT_WINDOW[k]) ? DEFAULT_WINDOW[k] : ok[0];
}

/** Range and windows aligned to the window size, the current (partial) window last. */
export function rangeSpec(key, now, windowMin = 15) {
  const k = RANGES[key] ? key : '24h';
  const r = RANGES[k];
  const win = pickWindow(k, windowMin) * MIN;
  const to = Math.floor(now / win) * win + win;
  const from = to - Math.ceil(r.span / win) * win;
  // The activity chart and table use the range's coarser bucket.
  const cto = Math.floor(now / r.bucket) * r.bucket + r.bucket;
  const cfrom = cto - Math.ceil(r.span / r.bucket) * r.bucket;
  const oto = Math.floor(now / r.online) * r.online + r.online;
  const ofrom = oto - Math.ceil(r.span / r.online) * r.online;
  return { key: k, label: r.label, from, to, window: win, coarse: { from: cfrom, to: cto, bucket: r.bucket }, online: { from: ofrom, to: oto, bucket: r.online } };
}

/**
 * monitor_online_agg answer -> one entry per bucket of the range (empty buckets have online null): average,
 * lowest and highest users online, and `stalled`, how many sample steps the site's upgrade counter stood still.
 */
export function onlineSeries(rows, { from, to, bucket }) {
  const by = new Map((rows ?? []).map((r) => [Number(r.bucket), r]));
  const out = [];
  for (let t = from; t < to; t += bucket) {
    const r = by.get(t);
    out.push({ bucket: t, samples: n0(r?.samples), online: numOrNull(r?.online), min: numOrNull(r?.online_min), max: numOrNull(r?.online_max), stalled: n0(r?.stalled) });
  }
  return out;
}
/** A bucket counts as the site being down or stalled when its upgrade counter stood still for 2 or more steps (about 2 minutes). */
export const STALL_STEPS = 2;

/**
 * The comparison and glance report: 5-minute buckets over the last 7 hours (the glance's 6 hours plus the
 * longest compared part before its first point), so the page can end the comparison at the settled time,
 * whatever the arrival lag turns out to be.
 */
export function compareSpec(now, minutes = 60) {
  const to = Math.floor(now / STEP) * STEP + STEP;
  return { from: to - GLANCE_SPAN - HOUR, to, bucket: STEP, minutes };
}

/** How late rows arrive, and the time before which windows are complete enough to judge. */
export function settledAt(lag, now) {
  const p80 = Number(lag?.p80);
  const known = Number(lag?.rows) >= MIN_LAG_ROWS && Number.isFinite(p80);
  const lagMs = known ? Math.min(MAX_LAG, Math.max(STEP, p80)) : DEFAULT_LAG;
  // capped: most rows arrive later than the page waits; windows past MAX_LAG are judged anyway.
  return { lagMs, known, capped: known && p80 > MAX_LAG, p50: known ? Number(lag.p50) : null, at: Math.floor((now - lagMs) / STEP) * STEP };
}

const n0 = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? 0 : Number(v));
const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** Numbers of one report row (the database sends some as strings, and nulls for empty sums). */
export function cleanRow(r) {
  const out = {};
  // players stays null when the report does not know it (ranges over 8 days, per band, case and stake size).
  for (const [k, v] of Object.entries(r ?? {})) out[k] = typeof v === 'string' && k !== 'kind' && k !== 'slug' && k !== 'band' ? n0(v) : k === 'players' && v == null ? null : v ?? 0;
  return out;
}

/**
 * The index of one row for a kind (upgrade: wins, case: hits). mode 'normal' compares upgrades with the
 * normal rate (falls back to the shown chance for a report without it), 'shown' with the shown chance.
 */
export function rowIndex(kind, r, mode = 'normal') {
  return indexOf(rowCounts(kind, r, mode));
}
/** The counts behind rowIndex: {n, obs, exp, v}. */
export function rowCounts(kind, r, mode = 'normal') {
  if (kind !== 'upgrade') return { n: n0(r?.nh), obs: n0(r?.h), exp: n0(r?.eh), v: n0(r?.vh) };
  const normal = mode === 'normal' && n0(r?.ea) > 0;
  return { n: n0(r?.nw), obs: n0(r?.w), exp: normal ? n0(r.ea) : n0(r?.ew), v: normal ? n0(r.va) : n0(r?.vw) };
}

/** Return per 1 of one row, with the per-player error when the row has it. */
export function rowMoney(r) {
  return ratioOf({ n: n0(r?.n), players: n0(r?.players), sx: n0(r?.sx), sy: n0(r?.sy), gxx: n0(r?.gxx), gyy: n0(r?.gyy), gxy: n0(r?.gxy) });
}

const sumRows = (rows) => {
  const out = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) if (typeof v === 'number') out[k] = (out[k] ?? 0) + v;
  return out;
};

/** Fewest players a window needs before its index counts: with fewer, one player's habits are the whole window. */
export const MIN_WINDOW_PLAYERS = 5;
const Z95 = 1.959964;

/**
 * The players behind one window of the comparison report: pl rows [bucket, kind (0 upgrade, 1 case), player, n,
 * observed, expected] with bucket in [from, to). Gives the player count and the sum of squared per-player
 * (observed - expected), or null when the report did not send them.
 */
export function windowPlayers(pl, kind, from, to) {
  if (!Array.isArray(pl)) return null;
  const k = kind === 'case' ? 1 : 0;
  const per = new Map();
  for (const r of pl) {
    if (r[1] !== k || !(r[0] >= from && r[0] < to)) continue;
    const a = per.get(r[2]) ?? { n: 0, obs: 0, exp: 0 };
    a.n += n0(r[3]);
    a.obs += n0(r[4]);
    a.exp += n0(r[5]);
    per.set(r[2], a);
  }
  let ss = 0, top = 0, n = 0;
  for (const a of per.values()) {
    ss += (a.obs - a.exp) ** 2;
    top = Math.max(top, a.n);
    n += a.n;
  }
  return { players: per.size, ss, top, n };
}

/**
 * An index whose range counts each player as one draw: every upgrade or open is a separate draw only if players
 * play independently, and one player's streak of cheap opens is not. The standard error is the larger of the
 * per-row one and the one clustered by player (with the few-clusters correction G / (G - 1)); the index is left
 * out ('thin') when fewer than MIN_WINDOW_PLAYERS players made it.
 */
export function clusterIndex(ix, wp) {
  if (!wp) return { ...ix, players: null, thin: false };
  const g = wp.players;
  const thin = g < MIN_WINDOW_PLAYERS;
  if (!(ix?.exp > 0) || !(g > 1)) return { ...ix, players: g, thin, top: wp.top };
  const se = Math.max(ix.se ?? 0, Math.sqrt((g / (g - 1)) * wp.ss) / ix.exp);
  return { ...ix, se, ci: [Math.max(0, ix.index - Z95 * se), ix.index + Z95 * se], players: g, thin, top: wp.top };
}

/**
 * An index against 1 (normal): verdict 'better' | 'worse' | 'same' | 'few', as compareIndex, and how unusual it
 * is: 'noise' (|z| under 2), 'mild' (2 to 3: checked every 30 minutes, about 2 a day happen by chance) or
 * 'strong' (3 and more: about one a week by chance).
 */
export function againstNormal(ix, { minExp = 5, minN = 30 } = {}) {
  if (!(ix?.n >= minN) || !(ix.exp >= minExp) || !(ix.se > 0) || ix.thin) return { ...ix, z: null, p: null, verdict: 'few', strength: 'few' };
  const z = (ix.index - 1) / ix.se;
  const p = 2 * (1 - normCdf(Math.abs(z)));
  const strength = Math.abs(z) >= 3 ? 'strong' : Math.abs(z) >= 2 ? 'mild' : 'noise';
  return { ...ix, z, p, verdict: p < 0.05 ? (z > 0 ? 'better' : 'worse') : 'same', strength };
}

/**
 * Does "right now" predict the next window? From a 7-day report in 30-minute buckets: each settled window of
 * `minutes` (30 or 60) becomes z = (observed - normal) / its standard error, and consecutive windows are
 * correlated. Pure noise gives a correlation near 0 and a spread of z near 1.
 * verdict: 'few' (under 20 pairs) | 'carry' (a good window tends to be followed by a good one) |
 *          'reverse' (followed by a bad one) | 'none' (no relation found).
 */
export function persistence(series, kind, settledAt, minutes = 30, { minExp = 10 } = {}) {
  const len = minutes * MIN;
  const byWin = new Map();
  for (const raw of series ?? []) {
    if (raw.kind !== kind) continue;
    const r = cleanRow(raw);
    const start = Math.floor(Number(r.bucket) / len) * len;
    if (start + len > settledAt) continue;
    const c = rowCounts(kind, r);
    const s = byWin.get(start) ?? { n: 0, obs: 0, exp: 0, v: 0, sx: 0, sy: 0, money: false };
    s.n += c.n;
    s.obs += c.obs;
    s.exp += c.exp;
    s.v += c.v;
    if (raw.sx != null) { s.sx += n0(r.sx); s.sy += n0(r.sy); s.money = true; }
    byWin.set(start, s);
  }
  const z = new Map();
  for (const [start, s] of byWin) if (s.exp >= minExp && s.v > 0) z.set(start, (s.obs - s.exp) / Math.sqrt(s.v));
  const pairs = [];
  // For money: each pair's z and the stake and return of the window after it.
  const after = [];
  for (const [start, a] of z) {
    if (!z.has(start + len)) continue;
    pairs.push([a, z.get(start + len)]);
    const nx = byWin.get(start + len);
    if (nx.money && nx.sx > 0) after.push({ z: a, sx: nx.sx, sy: nx.sy });
  }
  const all = [...z.values()];
  const mean = (xs) => xs.reduce((t, x) => t + x, 0) / (xs.length || 1);
  const spread = all.length > 1 ? Math.sqrt(all.reduce((t, x) => t + (x - mean(all)) ** 2, 0) / (all.length - 1)) : null;
  const n = pairs.length;
  const money = nextMoney(after);
  if (n < 20) return { minutes, windows: all.length, pairs: n, r: null, ci: null, spread, verdict: 'few', points: pairs, money };
  const mx = mean(pairs.map((p) => p[0]));
  const my = mean(pairs.map((p) => p[1]));
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  const r = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
  // 95% range through Fisher's z.
  const fz = Math.atanh(Math.max(-0.999999, Math.min(0.999999, r)));
  const half = 1.959964 / Math.sqrt(n - 3);
  const ci = [Math.tanh(fz - half), Math.tanh(fz + half)];
  const verdict = ci[0] > 0 ? 'carry' : ci[1] < 0 ? 'reverse' : 'none';
  return { minutes, windows: all.length, pairs: n, r, ci, spread, verdict, points: pairs, money };
}

/** Fewest windows a group needs before nextMoney gives its return per 1. */
const MONEY_MIN_WINDOWS = 10;
/**
 * Return per 1 of the window after: after every window, after a window at least 1 z above normal (high) and after
 * one at least 1 z below (low). The 95% range treats each next window as one draw (a ratio estimate over
 * windows), so one big win counts once, inside its window. better: the window after a high one paid clearly more
 * than the window after any one. null when the rows carry no stake data.
 */
function nextMoney(after) {
  if (!after.length) return null;
  const group = (list) => {
    const sx = list.reduce((t, a) => t + a.sx, 0);
    const sy = list.reduce((t, a) => t + a.sy, 0);
    if (list.length < MONEY_MIN_WINDOWS || !(sx > 0)) return { windows: list.length, ratio: list.length && sx > 0 ? sy / sx : null, ci: null };
    const ratio = sy / sx;
    const k = list.length;
    const se = Math.sqrt((k / (k - 1)) * list.reduce((t, a) => t + (a.sy - ratio * a.sx) ** 2, 0)) / sx;
    return { windows: k, ratio, ci: [ratio - Z95 * se, ratio + Z95 * se] };
  };
  const all = group(after);
  const high = group(after.filter((a) => a.z >= 1));
  const low = group(after.filter((a) => a.z <= -1));
  return { all, high, low, better: !!(high.ci && all.ratio != null && high.ci[0] > all.ratio) };
}
/** Window sizes the "does one window predict the next?" check offers, in minutes. */
export const PREDICT_WINDOWS = [5, 10, 15, 30, 60];
/** Short windows hold few rows; below this many expected wins or hits a window is left out. */
export const PREDICT_MIN_EXP = 3;

/** monitor_window_sums rows ({bucket, kind, n, obs, exp, v}) in the shape persistence() reads. */
export function sumsToSeries(rows) {
  return (rows ?? []).map((r) =>
    r.kind === 'upgrade'
      ? { bucket: Number(r.bucket), kind: 'upgrade', nw: n0(r.n), w: n0(r.obs), ea: n0(r.exp), va: n0(r.v) }
      : { bucket: Number(r.bucket), kind: r.kind, nh: n0(r.n), h: n0(r.obs), eh: n0(r.exp), vh: n0(r.v) });
}

/** Window sizes (minutes) and ranges (days) the "does the whole site shift together?" check offers. */
export const SHARED_WINDOWS = [30, 60, 180, 360, 1440];
export const SHARED_DAYS = [7, 30];
/** Windows with less variance than this (about 5 expected wins or hits) are left out. */
const SHARED_MIN_V = 5;

/** Pearson correlation of pairs with a 95% range through Fisher's z, or nulls under 20 pairs. */
function correlation(pairs) {
  const n = pairs.length;
  if (n < 20) return { n, r: null, ci: null };
  const mx = pairs.reduce((t, p) => t + p[0], 0) / n;
  const my = pairs.reduce((t, p) => t + p[1], 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of pairs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  const r = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
  const fz = Math.atanh(Math.max(-0.999999, Math.min(0.999999, r)));
  const half = 1.959964 / Math.sqrt(n - 3);
  return { n, r, ci: [Math.tanh(fz - half), Math.tanh(fz + half)] };
}

/**
 * Does the whole site shift together? From monitor_shared windows (per window: obs, exp, v, and xc, xe, ww).
 * If the site raised or lowered the odds for everyone at times, different players in one window would be lucky
 * or unlucky together. xc holds only the products of different players' residuals, so it averages 0 without a
 * shared shift, and tau^2 * xe with a relative shift of standard deviation tau common to everyone in a window:
 *   tau2 = sum(xc) / sum(xe), its standard error from the spread of xc - tau2 * xe across windows.
 * within = sum(ww) / sum(v): how much players' own results cluster inside a window (1 = not at all).
 * spread = mean of z^2 per window (1 = pure chance), which mixes both.
 * payback: the site's margin in a window ((staked - returned) / staked) against the next window's z. Positive
 * means the site gives back after it earned; negative means it keeps taking.
 * verdict: 'few' (under 20 windows) | 'shared' (tau2 clearly above 0) | 'none'.
 */
export function sharedShift(windows, kind, { bucketMs, settledAt }) {
  const rows = [];
  for (const raw of windows ?? []) {
    if (raw.kind !== kind) continue;
    const r = cleanRow(raw);
    if (r.bucket + bucketMs > settledAt || !(r.v >= SHARED_MIN_V) || !(r.exp > 0)) continue;
    rows.push(r);
  }
  rows.sort((a, b) => a.bucket - b.bucket);
  const k = rows.length;
  const sum = (f) => rows.reduce((t, r) => t + f(r), 0);
  const sxe = sum((r) => r.xe);
  const tau2 = k && sxe > 0 ? sum((r) => r.xc) / sxe : null;
  const se = tau2 != null && k > 1 ? Math.sqrt(sum((r) => (r.xc - tau2 * r.xe) ** 2)) / sxe : null;
  const within = k ? sum((r) => r.ww) / sum((r) => r.v) : null;
  const spread = k ? sum((r) => (r.obs - r.exp) ** 2 / r.v) / k : null;
  // A negative tau2 is noise (or the normal rates being fitted on the same rows), not a sign of less than no shared
  // shift, so it counts as 0 for the bound; otherwise a lucky draw would claim a tighter bound than the data gives.
  const upper = tau2 != null && se != null ? Math.sqrt(Math.max(0, tau2) + 1.959964 * se) : null;
  const sd = tau2 != null ? Math.sqrt(Math.max(0, tau2)) : null;
  const byStart = new Map(rows.map((r) => [r.bucket, r]));
  const pairs = [];
  for (const r of rows) {
    const next = byStart.get(r.bucket + bucketMs);
    if (next && r.x > 0) pairs.push([(r.x - r.y) / r.x, (next.obs - next.exp) / Math.sqrt(next.v)]);
  }
  const payback = correlation(pairs);
  const verdict = k < 20 || se == null ? 'few' : tau2 - 1.959964 * se > 0 ? 'shared' : 'none';
  return {
    windows: k, rows: sum((r) => r.n), players: k ? sum((r) => r.players) / k : null,
    tau2, se, sd, upper, within, spread, verdict,
    payback: { ...payback, verdict: payback.r == null ? 'few' : payback.ci[0] > 0 ? 'gives' : payback.ci[1] < 0 ? 'takes' : 'none' },
  };
}

/** Wins against the shown chance over a set of deposits, with a standard error clustered by deposit. */
function depositIndex(list) {
  const obs = list.reduce((t, d) => t + d.w, 0);
  const exp = list.reduce((t, d) => t + d.e, 0);
  const n = list.reduce((t, d) => t + d.n, 0);
  if (!(exp > 0)) return { deposits: list.length, n, obs, exp, index: null, se: null, ci: null };
  const index = obs / exp;
  const k = list.length;
  // A player's wins right after one deposit cluster, so the plain binomial error would be too small.
  const clustered = k >= 5 ? Math.sqrt((list.reduce((t, d) => t + (d.w - index * d.e) ** 2, 0) * k) / (k - 1)) / exp : null;
  const binomial = Math.sqrt(list.reduce((t, d) => t + d.v, 0)) / exp;
  const se = Math.max(clustered ?? 0, binomial);
  return { deposits: k, n, obs, exp, index, se, ci: [Math.max(0, index - 1.959964 * se), index + 1.959964 * se] };
}

/** First group against last group, in standard errors. */
const groupZ = (a, b) => (a.se > 0 && b.se > 0 && a.index != null && b.index != null && a.deposits >= 5 && b.deposits >= 5
  ? (a.index - b.index) / Math.sqrt(a.se ** 2 + b.se ** 2) : null);

/** Gold share of the drop line in the 15 minutes before a deposit: these many drops seen are needed to judge it. */
export const DEPOSIT_MIN_SEEN = 10;

/**
 * The owner's own deposits (monitor_shared.deposits): wins against the shown chance in the 5 minutes after each,
 * split by how other players did in the half hour before it (wins against normal) and by the drop line's gold
 * share in the 15 minutes before it. If the site loosened the odds for everyone at times, deposits made while
 * others were winning, or while the line was full of gold, would show a bigger boost.
 */
export function depositCheck(deposits) {
  const list = (deposits ?? []).map(cleanRow).filter((d) => d.n > 0 && d.e > 0);
  const withSite = list.filter((d) => d.siteE >= 20);
  const siteIx = (d) => d.siteW / d.siteE;
  const site = [
    { key: 'hot', label: 'Others winning (1.05 and up)', ...depositIndex(withSite.filter((d) => siteIx(d) >= 1.05)) },
    { key: 'mid', label: 'Others as usual (0.95–1.05)', ...depositIndex(withSite.filter((d) => siteIx(d) >= 0.95 && siteIx(d) < 1.05)) },
    { key: 'cold', label: 'Others losing (under 0.95)', ...depositIndex(withSite.filter((d) => siteIx(d) < 0.95)) },
  ];
  // Gold sits near half of the line almost all the time, so fixed cut-offs would put nearly every deposit in one
  // group: split the deposits into thirds by their gold share instead, most gold first.
  const share = (d) => d.gold / d.seen;
  const withFeed = list.filter((d) => d.seen >= DEPOSIT_MIN_SEEN).sort((a, b) => share(b) - share(a));
  const third = (i) => withFeed.slice(Math.round((i * withFeed.length) / 3), Math.round(((i + 1) * withFeed.length) / 3));
  const gold = ['Most gold', 'Middle', 'Least gold'].map((label, i) => {
    const part = third(i);
    return { key: ['hot', 'mid', 'cold'][i], label, from: part.length ? share(part.at(-1)) : null, to: part.length ? share(part[0]) : null, ...depositIndex(part) };
  });
  const meanGold = withFeed.length ? withFeed.reduce((t, d) => t + share(d), 0) / withFeed.length : null;
  return {
    all: depositIndex(list),
    site: { groups: site, z: groupZ(site[0], site[2]), corr: correlation(withSite.map((d) => [siteIx(d), d.w / d.e])), deposits: withSite.length },
    gold: { groups: gold, z: groupZ(gold[0], gold[2]), corr: correlation(withFeed.map((d) => [share(d), d.w / d.e])), deposits: withFeed.length, meanGold },
  };
}

function normCdf(z) {
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

export function cleanVolume(v) {
  return { bucket: Number(v.bucket), samples: n0(v.samples), casesPerMin: numOrNull(v.cases_per_min), upgradesPerMin: numOrNull(v.upgrades_per_min), online: numOrNull(v.online) };
}
const EMPTY_VOLUME = { bucket: 0, samples: 0, casesPerMin: null, upgradesPerMin: null, online: null };

export const PHASES = [
  [1, 'First 5 minutes'],
  [2, '5–15 minutes'],
  [3, '15–60 minutes'],
  [4, 'After an hour'],
  [0, 'Start not seen'],
];
export const CHANCE_GROUPS = [
  [1, 'under 15%'],
  [2, '15–35%'],
  [3, '35% and up'],
];
/** Chance groups of the right-now card's "by chance" row: band letters and label. */
export const WINDOW_BANDS = [
  ['ab', 'under 15%'],
  ['c', '15–25%'],
  ['d', '25–35%'],
  ['e', '35–55%'],
  ['fg', '55% and up'],
];

/**
 * Upgrade wins against normal per chance group over [from, to), from the comparison report's pb5 rows [bucket,
 * band, player, n, wins, normal wins, variance]. The range is clustered by player as in clusterIndex. Null when
 * the report did not send pb5.
 */
export function windowBands(pb5, from, to) {
  if (!Array.isArray(pb5)) return null;
  return WINDOW_BANDS.map(([letters, label]) => {
    const per = new Map();
    let n = 0, obs = 0, exp = 0, v = 0;
    for (const r of pb5) {
      if (!(r[0] >= from && r[0] < to) || !letters.includes(r[1])) continue;
      const a = per.get(r[2]) ?? { obs: 0, exp: 0 };
      a.obs += n0(r[4]);
      a.exp += n0(r[5]);
      per.set(r[2], a);
      n += n0(r[3]); obs += n0(r[4]); exp += n0(r[5]); v += n0(r[6]);
    }
    let ss = 0;
    for (const a of per.values()) ss += (a.obs - a.exp) ** 2;
    const ix = clusterIndex(indexOf({ n, obs, exp, v }), { players: per.size, ss, top: 0, n });
    return { band: letters, label, ...againstNormal(ix, { minExp: 3, minN: 20 }) };
  });
}

export const BANDS = [
  ['a', 'under 10%'],
  ['b', '10–15%'],
  ['c', '15–25%'],
  ['d', '25–35%'],
  ['e', '35–55%'],
  ['f', '55–70%'],
  ['g', '70% and up'],
];

/**
 * The last 7 days for one shown-chance band and session phase: wins against the shown chance, and return
 * per 1 with a range clustered by player. From the "situations" of a 7-day report.
 */
export function situation(week, band, phase) {
  const r = cleanRow((week?.situations ?? []).find((s) => s.band === band && Number(s.phase) === Number(phase)));
  return {
    n: n0(r.n),
    players: n0(r.players),
    shown: indexOf({ n: n0(r.n), obs: n0(r.w), exp: n0(r.ew), v: n0(r.vw) }),
    winRate: r.n ? n0(r.w) / n0(r.n) : null,
    shownRate: r.n ? n0(r.ew) / n0(r.n) : null,
    money: ratioOf({ n: n0(r.n), players: n0(r.players), sx: n0(r.sx), sy: n0(r.sy), gxx: n0(r.gxx), gyy: n0(r.gyy), gxy: n0(r.gxy) }),
  };
}

/**
 * Day by day over the 7-day report: low chances (under 15%) in the first 5 minutes of a session, and high
 * chances (35% and up) at any time, against the shown chance. Shows whether the pattern holds or changes.
 */
export function dailyPattern(week) {
  const days = new Map();
  for (const raw of week?.daily ?? []) {
    const r = cleanRow(raw);
    const d = days.get(r.day) ?? { day: r.day, fresh: { n: 0, obs: 0, exp: 0, v: 0 }, high: { n: 0, obs: 0, exp: 0, v: 0 } };
    const add = (t) => { t.n += r.n; t.obs += r.w; t.exp += r.ew; t.v += r.vw; };
    if (Number(r.phase) === 1 && Number(r.cg) === 1) add(d.fresh);
    if (Number(r.cg) === 3) add(d.high);
    days.set(r.day, d);
  }
  return [...days.values()].sort((a, b) => a.day - b.day).map((d) => ({ day: d.day, fresh: indexOf(d.fresh), high: indexOf(d.high) }));
}

/** Earlier windows the arrival reference needs, per hours after their end it compares with, before it is shown. */
export const ARRIVAL_MIN_WINDOWS = { 24: 12, 12: 6 };

/**
 * How complete the compared window probably is. From monitor_arrival: over the last 3 days, the rows earlier
 * windows had at the same age, against what they had 24 hours after they ended (once 12 windows have that), else
 * 12 hours after (6 windows). null while neither reference is big enough. expected: the window's rows scaled up.
 * @param {any} arr  monitor_arrival's answer, {upgrade_24: {windows, present, final, p10, p90}, ...}
 * @param {'upgrade'|'case'} kind
 * @param {number} n  the window's rows so far
 */
export function arrivalShare(arr, kind, n) {
  for (const hours of [24, 12]) {
    const a = arr?.[`${kind}_${hours}`];
    const windows = n0(a?.windows);
    const present = n0(a?.present);
    const final = n0(a?.final);
    if (windows < ARRIVAL_MIN_WINDOWS[hours] || !(final > 0)) continue;
    const share = present / final;
    return { hours, windows, share, p10: numOrNull(a.p10), p90: numOrNull(a.p90), expected: share > 0 && n > 0 ? n / share : null };
  }
  return null;
}

/** How far from the range average (in standard errors) the extreme-window counts are taken. */
export const TAIL_Z = [2, 3];

/**
 * How many settled windows sit beyond each TAIL_Z on either side of the range average, against how many pure chance
 * gives (windows x one tail of the normal curve). Low and high both well past chance: windows just vary more than
 * chance. Only the low side past chance: there were real dips.
 */
export function tailCounts(ranked) {
  const n = ranked.length;
  return {
    windows: n,
    levels: TAIL_Z.map((z) => ({
      z,
      low: ranked.filter((w) => w.z <= -z).length,
      high: ranked.filter((w) => w.z >= z).length,
      expected: n * normCdf(-z),
    })),
  };
}

/**
 * @param {Object} o
 * @param {any} o.report    monitor_report over the range, per window
 * @param {any} o.cmp       monitor_report over compareSpec(now) (5-minute buckets)
 * @param {any} [o.week]    monitor_report over the last 7 days in 30-minute buckets (self-check, lookup, day by day)
 * @param {{minutes: number, rows: any[]}} [o.predict]  monitor_window_sums over the last 7 days in windows of `minutes`
 * @param {any[]} o.volume  monitor_volume_agg over the range, per coarse bucket
 * @param {any[]} o.volRecent  monitor_volume_agg over the compared recent part
 * @param {any[]} o.volBase    monitor_volume_agg over the part before it
 * @param {ReturnType<typeof rangeSpec>} o.spec
 * @param {number} o.now
 */
export function buildReport({ report, cmp, week = null, predict = null, heatReport = null, compareMinutes = 60, volume = [], volRecent = [], volBase = [], feed = [], spec, now }) {
  const series = (report?.series ?? []).map(cleanRow);
  const settled = settledAt(report?.lag ?? cmp?.lag, now);
  const out = { now, spec, settled, kinds: {}, compare: {}, early: {}, compareMoney: {}, glance: {}, heat: {}, hours: {}, totals: {}, excluded: {} };
  const len = compareMinutes * MIN;
  const cmpRows = (cmp?.series ?? []).map(cleanRow);
  const cs = compareSpec(now, compareMinutes);

  for (const kind of KINDS) {
    const rows = series.filter((r) => r.kind === kind);
    const total = sumRows(rows);
    const avg = rowIndex(kind, total);
    const byStart = new Map(rows.map((r) => [Number(r.bucket), r]));
    const windows = [];
    // Smoothing: the last hour of windows (a quarter of the range for short ranges).
    const steps = Math.max(1, Math.round(Math.min(HOUR, (spec.to - spec.from) / 4) / spec.window));
    const roll = [];
    for (let t = spec.from; t < spec.to; t += spec.window) {
      const r = byStart.get(t) ?? null;
      const index = rowIndex(kind, r);
      roll.push(r ?? {});
      if (roll.length > steps) roll.shift();
      const smooth = rowIndex(kind, sumRows(roll.map((x) => cleanRow(x))));
      windows.push({
        start: t,
        end: Math.min(t + spec.window, now),
        provisional: t + spec.window > settled.at,
        n: n0(r?.n),
        players: n0(r?.players),
        up: n0(r?.up),
        index,
        shown: rowIndex(kind, r, 'shown'),
        z: indexZ(index, avg.index),
        money: rowMoney(r),
        smooth: smooth.index,
      });
    }
    const ranked = windows.filter((w) => !w.provisional && w.index.n >= 10 && w.z != null).sort((a, b) => b.z - a.z);
    out.kinds[kind] = {
      windows,
      avg,
      shownAvg: rowIndex(kind, total, 'shown'),
      money: ratioOf({ n: total.n ?? 0, players: 0, sx: total.sx ?? 0, sy: total.sy ?? 0 }),
      best: ranked.filter((w) => w.z > 0).slice(0, 5),
      worst: ranked.filter((w) => w.z < 0).reverse().slice(0, 5),
      tails: tailCounts(ranked),
    };

    // The last `compareMinutes` before the settled time, against normal and against the 3 times as long before.
    const c = cmpRows.filter((r) => r.kind === kind);
    const inPart = (from, to) => c.filter((r) => Number(r.bucket) >= from && Number(r.bucket) < to);
    const sr = sumRows(inPart(settled.at - len, settled.at));
    const sb = sumRows(inPart(settled.at - 4 * len, settled.at - len));
    const ri = clusterIndex(rowIndex(kind, sr), windowPlayers(cmp?.pl, kind, settled.at - len, settled.at));
    const bi = rowIndex(kind, sb);
    out.compare[kind] = { ...againstNormal(ri), from: settled.at - len, to: settled.at, before: compareIndex(rowCounts(kind, sr), rowCounts(kind, sb)), base: bi,
      bands: kind === 'upgrade' ? windowBands(cmp?.pb5, settled.at - len, settled.at) : null };
    // The newest whole window, read EARLY_READ after it ends from the rows in so far, as the signal alert reads it.
    // Only when it is newer than the compared (settled) window; null otherwise.
    const eTo = Math.floor((now - EARLY_READ) / len) * len;
    out.early[kind] = eTo > settled.at
      ? { ...againstNormal(clusterIndex(rowIndex(kind, sumRows(inPart(eTo - len, eTo))), windowPlayers(cmp?.pl, kind, eTo - len, eTo))), from: eTo - len, to: eTo }
      : null;
    out.compareMoney[kind] = compareRatios(
      { n: sr.n ?? 0, players: sr.players ?? 0, sx: sr.sx ?? 0, sy: sr.sy ?? 0, gxx: sr.gxx ?? 0, gyy: sr.gyy ?? 0, gxy: sr.gxy ?? 0 },
      { n: sb.n ?? 0, players: sb.players ?? 0, sx: sb.sx ?? 0, sy: sb.sy ?? 0, gxx: sb.gxx ?? 0, gyy: sb.gyy ?? 0, gxy: sb.gxy ?? 0 },
    );

    // Glance line: the index over the `compareMinutes` before each 5-minute step of the last 6 hours.
    const points = [];
    for (let t = cs.to - GLANCE_SPAN; t <= cs.to; t += STEP) {
      const end = Math.min(t, now);
      const ix = clusterIndex(rowIndex(kind, sumRows(inPart(t - len, t))), windowPlayers(cmp?.pl, kind, t - len, t));
      points.push({ t: end, index: ix.n >= 20 ? ix.index : null, ci: ix.n >= 20 ? ix.ci : null, n: ix.n, players: ix.players, thin: !!ix.thin, provisional: t > settled.at });
    }
    out.glance[kind] = { points, from: cs.to - GLANCE_SPAN, to: now };

    // Weekday x hour, and hour of day over all days.
    const heat = ((heatReport ?? report)?.heat ?? []).map(cleanRow).filter((r) => r.kind === kind);
    const cells = Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => null));
    for (const r of heat) {
      const d = Number(r.dow) - 1;
      const h = Number(r.hour);
      if (d >= 0 && d < 7 && h >= 0 && h < 24) cells[d][h] = { index: rowIndex(kind, r), money: rowMoney(r), n: n0(r.n) };
    }
    out.heat[kind] = cells;
    out.hours[kind] = Array.from({ length: 24 }, (_, h) => {
      const rs = heat.filter((r) => Number(r.hour) === h);
      const s = sumRows(rs);
      return { hour: h, index: rowIndex(kind, s), money: rowMoney(s), n: s.n ?? 0 };
    });
    const tot = (report?.totals ?? []).find((x) => x.kind === kind);
    out.totals[kind] = { players: n0(tot?.players), up: n0(tot?.up) };
    out.excluded[kind] = n0((report?.excluded ?? []).find((x) => x.kind === kind)?.n);
  }

  out.bands = (report?.bands ?? []).map(cleanRow).sort((a, b) => String(a.band).localeCompare(String(b.band))).map((b) => ({
    band: b.band,
    label: { a: 'under 10%', b: '10–15%', c: '15–25%', d: '25–35%', e: '35–55%', f: '55–70%', g: '70% and up' }[b.band] ?? b.band,
    n: b.n,
    players: b.players,
    index: indexOf({ n: b.n, obs: b.w, exp: b.ew, v: b.vw }),
    normal: b.ea > 0 ? indexOf({ n: b.n, obs: b.w, exp: b.ea, v: b.va }) : null,
    winRate: b.n ? b.w / b.n : null,
    shownRate: b.n ? b.ew / b.n : null,
    money: ratioOf({ n: b.n, players: 0, sx: b.sx, sy: b.sy }),
  }));

  // Session phase x chance group: in the range (against the shown chance and against normal) and the 7-day normal.
  const ph = (report?.phases ?? []).map(cleanRow);
  const norm = (report?.phases_norm ?? []).map(cleanRow);
  const cell = (list, p, g) => list.find((r) => Number(r.phase) === p && Number(r.cg) === g);
  out.phases = PHASES.map(([p, label]) => ({
    phase: p,
    label,
    cells: CHANCE_GROUPS.map(([g]) => {
      const r = cell(ph, p, g);
      const nr = cell(norm, p, g);
      return {
        n: n0(r?.n),
        players: n0(r?.players),
        shown: indexOf({ n: n0(r?.n), obs: n0(r?.w), exp: n0(r?.ew), v: n0(r?.vw) }),
        normal: indexOf({ n: n0(r?.n), obs: n0(r?.w), exp: n0(r?.ea), v: n0(r?.va) }),
        usual: indexOf({ n: n0(nr?.n), obs: n0(nr?.w), exp: n0(nr?.ew), v: 0 }),
        money: ratioOf({ n: n0(r?.n), players: 0, sx: n0(r?.sx), sy: n0(r?.sy) }),
      };
    }),
  }));
  // The headline of the phase effect: low chances in the first 5 minutes of a session, over the glance span.
  const fresh = cell((cmp?.phases ?? []).map(cleanRow), 1, 1);
  const freshNorm = cell(norm.length ? norm : (cmp?.phases_norm ?? []).map(cleanRow), 1, 1);
  out.fresh = {
    now: indexOf({ n: n0(fresh?.n), obs: n0(fresh?.w), exp: n0(fresh?.ew), v: n0(fresh?.vw) }),
    vsNormal: indexOf({ n: n0(fresh?.n), obs: n0(fresh?.w), exp: n0(fresh?.ea), v: n0(fresh?.va) }),
    usual: indexOf({ n: n0(freshNorm?.n), obs: n0(freshNorm?.w), exp: n0(freshNorm?.ew), v: 0 }),
  };

  out.cases = (report?.cases ?? []).map(cleanRow).map((c) => ({
    slug: c.slug,
    n: c.n,
    players: c.players,
    price: c.price,
    hitRate: c.n ? c.h / c.n : null,
    normalRate: c.n ? c.eh / c.n : null,
    index: indexOf({ n: c.n, obs: c.h, exp: c.eh, v: c.vh }),
    money: ratioOf({ n: c.n, players: 0, sx: c.sx, sy: c.sy }),
  }));
  const STAKES = { 1: 'under 100', 2: '100–1,000', 3: '1,000–10,000', 4: '10,000 and up' };
  out.stakes = (report?.stakes ?? []).map(cleanRow).map((s) => ({
    kind: s.kind,
    label: STAKES[s.sb] ?? String(s.sb),
    n: s.n,
    players: s.players,
    index: rowIndex(s.kind, s),
    money: ratioOf({ n: s.n, players: 0, sx: s.sx, sy: s.sy }),
  }));

  const vol = volume.map(cleanVolume);
  out.volume = {
    buckets: [],
    recent: volRecent[0] ? cleanVolume(volRecent[0]) : EMPTY_VOLUME,
    base: volBase[0] ? cleanVolume(volBase[0]) : EMPTY_VOLUME,
  };
  for (let t = spec.coarse.from; t < spec.coarse.to; t += spec.coarse.bucket) out.volume.buckets.push(vol.find((v) => v.bucket === t) ?? { ...EMPTY_VOLUME, bucket: t });
  out.compareMinutes = compareMinutes;

  // Does a window predict the next one? And the 7-day lookup and day-by-day pattern.
  out.persistence = {};
  for (const kind of KINDS) out.persistence[kind] = { 30: persistence(week?.series, kind, settled.at, 30), 60: persistence(week?.series, kind, settled.at, 60) };
  // The same check at the window size picked on the page, from monitor_window_sums.
  if (predict) {
    const rows = sumsToSeries(predict.rows);
    out.predict = { minutes: predict.minutes };
    for (const kind of KINDS) out.predict[kind] = persistence(rows, kind, settled.at, predict.minutes, { minExp: PREDICT_MIN_EXP });
  }
  out.week = week;
  out.daily = dailyPattern(week);
  out.feed = feedReport(feed, spec, out.kinds, settled.at, now);
  return out;
}

/** How the monitor is doing, from its last report (monitor_status). */
export function monitorHealth(row, now) {
  if (!row) return { level: 'warn', text: 'The monitor has not reported yet.' };
  const s = row.status ?? {};
  const at = Date.parse(row.updated_at) || 0;
  const ago = now - at;
  if (!s.running) return { level: 'bad', text: `The collector stopped: ${s.error || 'no reason given'}`, at };
  if (ago > 5 * MIN) return { level: 'bad', text: `No report from the monitor for ${Math.round(ago / MIN)} minutes. Is the container running?`, at };
  if (s.pausedUntil && s.pausedUntil > now) return { level: 'warn', text: `Paused by the site (HTTP 429) until ${new Date(s.pausedUntil).toLocaleTimeString()}.`, at };
  if (s.cloudError) return { level: 'warn', text: `Running, but writing to Supabase failed: ${s.cloudError}`, at };
  if (s.errorStreak >= 5) return { level: 'warn', text: `Running, but requests keep failing (${s.errorStreak} in a row): ${s.error}`, at };
  if (diskLow(s.disk)) return { level: 'warn', text: `Running, but the server's disk is almost full: ${fmtGB(s.disk.free)} free of ${fmtGB(s.disk.total)}.`, at };
  return { level: 'ok', text: 'Running.', at };
}

/** The server's disk counts as almost full under 10% or 2 GB free (the database grows by itself). */
export const diskLow = (d) => !!d && d.total > 0 && (d.free < d.total * 0.1 || d.free < 2e9);
export const fmtGB = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

/**
 * Colour groups of the site's drop line (the live feed of big wins), best first, with the colours the site
 * draws under each item. The monitor stores how many drops of each it saw per feed read (monitor_feed).
 */
export const FEED_TIERS = [
  ['gold', '#FFAE39', 'Gold (knives, gloves)'],
  ['red', '#FF5E5E', 'Red'],
  ['pink', '#EE5DFF', 'Pink'],
  ['purple', '#A26EFF', 'Purple (and stickers)'],
  ['blue', '#5A75FF', 'Blue'],
  ['light', '#88BEF9', 'Light blue'],
  ['grey', '#B8CADD', 'Grey'],
];
/** The groups counted as the "cheap colours" share: purple and below. */
export const FEED_LOW = ['purple', 'blue', 'light', 'grey'];
/** A window needs this many drops seen before its colour mix is used. */
export const FEED_MIN_SEEN = 10;

/**
 * The drop line per window of the range, and whether its colour mix goes with the results.
 * check[kind][lag]: windows split into thirds by their share of purple-and-below drops; for each third the
 * pooled index (vs normal) of the same window (lag 0) or the window after it (lag 1). Only settled result
 * windows count.
 */
export function feedReport(rows, spec, kinds, settledAtMs, now) {
  const by = new Map((rows ?? []).map((r) => [Number(r.bucket), cleanRow(r)]));
  const windows = [];
  for (let t = spec.from; t < spec.to; t += spec.window) {
    const r = by.get(t) ?? {};
    const seen = n0(r.seen);
    const counts = Object.fromEntries(FEED_TIERS.map(([k]) => [k, n0(r[k])]));
    const low = FEED_LOW.reduce((s, k) => s + counts[k], 0);
    const elapsed = n0(r.elapsed);
    windows.push({
      start: t,
      end: Math.min(t + spec.window, now),
      seen,
      counts,
      low: seen ? low / seen : null,
      span: n0(r.span),
      perMin: elapsed > 0 ? (n0(r.span) / elapsed) * MIN : null,
      up: n0(r.up),
      value: n0(r.value),
    });
  }
  const check = {};
  for (const kind of KINDS) {
    const res = kinds?.[kind]?.windows ?? [];
    check[kind] = [0, 1].map((lag) => {
      const pairs = [];
      for (let i = 0; i + lag < windows.length && i + lag < res.length; i++) {
        const f = windows[i];
        const w = res[i + lag];
        if (f.seen < FEED_MIN_SEEN || f.low == null || !w || w.start + spec.window > settledAtMs || !(w.index?.exp > 0)) continue;
        pairs.push({ low: f.low, obs: w.index.obs, exp: w.index.exp, v: w.index.se > 0 ? (w.index.se * w.index.exp) ** 2 : 0, n: w.index.n });
      }
      pairs.sort((a, b) => a.low - b.low);
      const thirds = [0, 1, 2].map((g) => {
        const part = pairs.slice(Math.floor((g * pairs.length) / 3), Math.floor(((g + 1) * pairs.length) / 3));
        const sum = part.reduce((s, p) => ({ n: s.n + p.n, obs: s.obs + p.obs, exp: s.exp + p.exp, v: s.v + p.v }), { n: 0, obs: 0, exp: 0, v: 0 });
        return { windows: part.length, from: part[0]?.low ?? null, to: part.at(-1)?.low ?? null, index: indexOf(sum) };
      });
      const [a, , c] = thirds;
      const z = a.index.se > 0 && c.index.se > 0 && a.index.index != null && c.index.index != null ? (c.index.index - a.index.index) / Math.hypot(a.index.se, c.index.se) : null;
      return { lag, windows: pairs.length, thirds, z };
    });
  }
  return { windows, check };
}

/**
 * Periods the luck chart offers, in days (0: everything since the monitor started). Up to a week it reads the raw
 * rows (kept 9 days, monitor_luck); longer periods read the per-player 6-hour totals (monitor_luck_long).
 */
export const LUCK_DAYS = [1, 3, 7, 30, 0];
export const LUCK_RAW_DAYS = 7;
/** Fewest rows of a kind a player needs in the period to be placed in the luck chart (raw rows). */
export const LUCK_MIN_ROWS = 10;
/** Least a player must have staked in a longer period to be placed (the 6-hour totals have no row count). */
export const LUCK_MIN_STAKED = 1000;
/** The luck chart's bins of return per 1: 0.1 wide up to 2, then 2–3, 3–5 and 5 and up (as monitor_luck numbers them). */
export const LUCK_BINS = [
  ...Array.from({ length: 20 }, (_, i) => ({ lo: i / 10, hi: (i + 1) / 10 })),
  { lo: 2, hi: 3 }, { lo: 3, hi: 5 }, { lo: 5, hi: null },
];
/** Groups for a player's total staked and biggest single return, as monitor_luck counts them. */
export const LUCK_GROUPS = ['under 100', '100–1k', '1k–10k', '10k–100k', '100k and up'];

/**
 * monitor_luck answer -> for one kind ('all', 'upgrade' or 'case'): one entry per bin (empty bins included),
 * with the players in it, their total staked and returned, how many ended up in profit, and how they split by
 * total staked (sg) and biggest single return (wg); plus totals over all binned players and the median bin.
 */
export function luckReport(data, kind = 'all') {
  const k = (data?.kinds ?? []).find((x) => x?.kind === kind);
  const by = new Map((k?.bins ?? []).map((b) => [n0(b.bin), b]));
  const groups = (a) => LUCK_GROUPS.map((_, i) => n0(a?.[i]));
  const bins = LUCK_BINS.map((r, i) => {
    const b = by.get(i);
    return { bin: i, lo: r.lo, hi: r.hi, players: n0(b?.players), n: n0(b?.n), x: n0(b?.x), y: n0(b?.y), up: n0(b?.up), sg: groups(b?.sg), wg: groups(b?.wg) };
  });
  const total = { players: 0, n: 0, x: 0, y: 0, up: 0, sg: LUCK_GROUPS.map(() => 0), wg: LUCK_GROUPS.map(() => 0) };
  for (const b of bins) {
    for (const f of ['players', 'n', 'x', 'y', 'up']) total[f] += b[f];
    b.sg.forEach((v, i) => { total.sg[i] += v; });
    b.wg.forEach((v, i) => { total.wg[i] += v; });
  }
  // The bin that holds the middle player.
  let median = null;
  for (let i = 0, seen = 0; i < bins.length && total.players; i++) {
    seen += bins[i].players;
    if (seen * 2 >= total.players) { median = bins[i]; break; }
  }
  // Answers from the 6-hour totals (monitor_luck_long) have no row counts or biggest single returns.
  const long = data?.min_staked != null;
  return { kind, long, minRows: long ? null : n0(data?.min_rows) || LUCK_MIN_ROWS, minStaked: long ? n0(data.min_staked) : null, since: numOrNull(data?.since), detailSince: numOrNull(data?.detail_since), afterOnly: !!data?.after_only, few: n0(k?.few), bins, total, median };
}
