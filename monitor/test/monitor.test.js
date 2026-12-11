import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CasePrices, upgradeRows, caseRows, feedDrops, feedTier, feedItems, feedSample, volumeSample, hashUser } from '../src/parse.js';
import { aggregate, ratioOf, compareRatios, combine, volumeRates, pulseSummary, pulseWindows, indexOf, compareIndex, HOUR } from '../dashboard/stats.js';
import { rangeSpec, onlineSeries, buildReport, monitorHealth, compareSpec, windowsFor, pickWindow, settledAt, againstNormal, persistence, situation, dailyPattern, sumsToSeries, sharedShift, depositCheck, STEP, DEFAULT_LAG, tailCounts, arrivalShare, windowPlayers, windowBands, WINDOW_BANDS, clusterIndex, MIN_WINDOW_PLAYERS, luckReport, LUCK_BINS } from '../dashboard/view.js';
import { createCollector, HttpError, fieldNames } from '../src/collector.js';
import { createSite, jwtExpiry } from '../src/site.js';
import { createCloud } from '../src/cloud.js';
import { alertRequest, createNotifier } from '../src/notify.js';
import { createMonitor } from '../src/main.js';

const T0 = Date.parse('2026-11-14T12:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const tmp = () => mkdtemp(join(tmpdir(), 'pulse-monitor-'));

const upRow = (id, ms, stake, won, target = stake * 2) => ({
  id: String(id), status: won ? 'won' : 'lost', probability: String((stake / target) * 1.03), addedBalance: '0',
  betItems: [{ id: 'b', price: String(stake) }], targetItem: { id: 't', price: String(target) },
  wonItem: won ? { id: 't', price: String(target) } : null, createdAt: iso(ms),
});
const caseRow = (id, ms, slug, price) => ({
  id: String(id), action: 'won_case', price: String(price), createdAt: iso(ms),
  item: { id: 'i', marketName: 'X', price: String(price) }, source: { type: 'case', case: { slug } },
});
const prices = () => {
  const p = new CasePrices();
  p.learnList({ cases: [{ id: '1', slug: 'magnum', price: '19' }] });
  return p;
};

// ---- parse ----

test('parse: settled upgrades and paid case drops become anonymous rows', () => {
  const ups = upgradeRows({ items: [upRow(1, T0, 10, true), upRow(2, T0, 10, false), { ...upRow(3, T0, 10, false), status: 'pending' }] }, 'h1');
  assert.deepEqual(ups.map((r) => [r.id, r.stake, r.returned, r.u]), [['upgrade:1', 10, 20, 'h1'], ['upgrade:2', 10, 0, 'h1']]);
  assert.ok(Math.abs(ups[0].chance - 51.5) < 1e-9);
  const unknown = new Set();
  const cs = caseRows({ items: [caseRow(5, T0, 'magnum', 7), caseRow(6, T0, 'gone', 3), { id: 7, action: 'sold' }] }, prices(), 'h1', { unknownSlugs: unknown });
  assert.deepEqual(cs.map((r) => [r.id, r.kind, r.stake, r.returned]), [['case:5', 'case', 19, 7]]);
  assert.deepEqual([...unknown], ['gone']);
  for (const r of ups) assert.deepEqual(Object.keys(r).sort(), ['back', 'chance', 'id', 'kind', 'returned', 'stake', 'ts', 'u', 'won']);
  for (const r of cs) assert.deepEqual(Object.keys(r).sort(), ['back', 'chance', 'id', 'kind', 'returned', 'slug', 'stake', 'tier', 'ts', 'u']);
  assert.deepEqual(ups.map((r) => r.won), [true, false]);
  assert.equal(cs[0].slug, 'magnum');
});

test('parse: feed wins are skipped by item name, featured upgrades are read once, prices of one case', () => {
  const win = { ...upRow(1, T0, 10, true, 100), targetItem: { id: 't', marketName: 'AWP | Asiimov', price: '100' } };
  const loss = { ...upRow(2, T0, 10, false, 100), targetItem: { id: 't', marketName: 'AWP | Asiimov', price: '100' } };
  const skip = new Set(['AWP | Asiimov', 'Knife']);
  assert.deepEqual(upgradeRows({ items: [win, loss] }, 'h', { skip, back: true }).map((r) => [r.id, r.back]), [['upgrade:2', true]]);
  assert.equal(upgradeRows({ items: [loss], featured: [loss, win] }, 'h').length, 2, 'featured adds the win, not the repeat');
  const drop = { ...caseRow(5, T0, 'magnum', 7), item: { marketName: 'Knife', price: '7' } };
  assert.equal(caseRows({ items: [drop] }, prices(), 'h', { skip }).length, 0);
  const p = new CasePrices();
  p.learnOne({ case: { slug: 'gone', price: '3.5' } });
  assert.equal(p.get('gone'), 3.5);
  const mystery = { ...upRow(9, T0, 10, false), isMystery: true, wonItem: { price: '4' } };
  assert.deepEqual(upgradeRows({ items: [mystery] }, 'h').map((r) => [r.returned, r.chance]), [[4, null]]);
});

test('parse: feed, volume, hash', () => {
  const d = feedDrops({ liveDrops: [{ user: { id: '1' }, item: { marketName: 'A' } }, { user: { id: 1 }, item: { marketName: 'B' } }], hotDrops: [{ user: { id: 'bad id!' } }] });
  assert.deepEqual([...d.keys()], ['1']);
  assert.deepEqual([...d.get('1')], ['A', 'B']);
  assert.deepEqual(volumeSample({ cases_opened: 10, upgrader_count: 5, online: 3 }, T0), { ts: T0, cases: 10, upgrades: 5, online: 3 });
  assert.equal(volumeSample({}, T0), null);
  assert.equal(hashUser('941604', 'a'), hashUser('941604', 'a'));
  assert.notEqual(hashUser('941604', 'a'), hashUser('941604', 'b'));
  assert.match(hashUser('941604', 'a'), /^[0-9a-f]{16}$/);
});

// ---- stats ----

test('stats: return per 1 with an interval clustered by player', () => {
  const rows = [];
  for (let p = 0; p < 10; p++) for (let i = 0; i < 10; i++) rows.push({ id: `${p}-${i}`, kind: 'upgrade', ts: T0 + i, u: `p${p}`, stake: 10, returned: i % 2 ? 19 : 0 });
  const [a] = aggregate(rows, { from: T0, to: T0 + HOUR, bucketMs: HOUR });
  assert.equal(a.n, 100);
  assert.equal(a.players, 10);
  const r = ratioOf(a);
  assert.ok(Math.abs(r.ratio - 0.95) < 1e-12);
  assert.ok(r.se < 1e-9, 'every player has the same total');
  assert.equal(ratioOf({ ...a, players: 3 }).ci, null);
});

test('stats: a clear change is flagged, noise is not', () => {
  const mk = (players, perPlayer, ret) => {
    const rows = [];
    for (let p = 0; p < players; p++) for (let i = 0; i < perPlayer; i++) rows.push({ id: `${p}-${i}`, kind: 'case', ts: T0, u: `p${p}`, stake: 10, returned: ret(p, i) });
    return combine(aggregate(rows, { from: T0, to: T0 + 1, bucketMs: 1 }), 'case');
  };
  const low = mk(20, 10, (p, i) => (i < 2 ? 30 : 2));
  const high = mk(20, 10, (p, i) => (i < 4 ? 30 : 2));
  assert.equal(compareRatios(high, low).verdict, 'better');
  assert.equal(compareRatios(low, high).verdict, 'worse');
  assert.equal(compareRatios(mk(20, 10, (p, i) => ((p + i) % 5 === 0 ? 30 : 2)), mk(20, 10, (p, i) => ((p + i + 1) % 5 === 0 ? 30 : 2))).verdict, 'same');
  assert.equal(compareRatios(mk(2, 5, () => 10), low).verdict, 'few');
});

test('stats: volume rates and summary windows', () => {
  const s = [0, 1, 2, 3].map((m) => ({ ts: T0 + m * 60000, cases: 1000 + m * 100, upgrades: 500 + m * 60, online: 10 + m }));
  assert.equal(volumeRates(s, { from: T0, to: T0 + HOUR }).casesPerMin, 100);
  const now = T0 + 30 * 60000;
  const w = pulseWindows(now);
  const rows = [{ id: 'a', kind: 'upgrade', ts: now - 10 * 60000, u: 'x', stake: 10, returned: 12 }];
  const one = (win) => aggregate(rows, { from: win.from, to: win.to, bucketMs: win.to - win.from });
  const sum = pulseSummary({ recent: one(w.recent), base: one(w.base), day: one(w.day), hours: aggregate(rows, w.hours) }, [], now);
  assert.equal(sum.hours.length, 24);
  assert.equal(sum.hours[0].start, T0);
  assert.equal(sum.compare.upgrade.recent.ratio, 1.2);
});

test('parse: drop-line colours as the site draws them', () => {
  assert.equal(feedTier({ marketName: '★ Navaja Knife | Scorched (Minimal Wear)', rarity: '10' }), 'gold');
  assert.equal(feedTier({ marketName: 'M4A4 | Howl (Field-Tested)', skin: 'Howl', rarity: '4' }), 'gold');
  assert.equal(feedTier({ marketName: 'Sticker | ZywOo (Gold)', rarity: '4' }), 'purple');
  assert.equal(feedTier({ marketName: 'Some patch', type: '13', rarity: '10' }), 'purple');
  assert.equal(feedTier({ marketName: 'AK-47 | Jaguar', rarity: '10' }), 'red');
  assert.equal(feedTier({ marketName: 'X', rarity: '12' }), 'pink');
  assert.equal(feedTier({ marketName: 'X', rarity: '15' }), 'blue');
  assert.equal(feedTier({ marketName: 'X', rarity: '14' }), 'light');
  assert.equal(feedTier({ marketName: 'X', rarity: 'Mythical' }), 'purple');
  assert.equal(feedTier({ marketName: 'X' }), 'grey');
  const drop = (id, rarity, probability = '0.0000', price = '10') => ({ id: String(id), probability, user: { id: '1' }, item: { marketName: 'X', price, rarity } });
  const body = { liveDrops: [drop(105, '10', '0.5'), drop(104, '15'), drop(103, '16')], hotDrops: [drop(105, '10', '0.5'), drop('bad', '10')] };
  const items = feedItems(body);
  assert.deepEqual(items.map((d) => [d.id, d.tier, d.up]), [[105, 'red', true], [104, 'blue', false], [103, 'purple', false]]);
  const first = feedSample(items, { ts: T0 });
  assert.equal(first.seen, 3);
  assert.equal(first.span, null, 'the first read has nothing to measure from');
  // Since drop 100: 5 drops happened, the read still shows 3 of them, 2 were missed.
  const next = feedSample(items, { ts: T0 + 30000, lastId: 100, lastAt: T0 });
  assert.deepEqual([next.seen, next.span, next.elapsed, next.red, next.blue, next.purple, next.up, next.value], [3, 5, 30000, 1, 1, 1, 1, 30]);
  const none = feedSample(items, { ts: T0 + 60000, lastId: 105, lastAt: T0 + 30000 });
  assert.deepEqual([none.seen, none.span], [0, 0]);
});

test('collector: each feed read counts only drops it has not seen', async () => {
  const site = fakeSite();
  const drop = (id, rarity) => ({ id: String(id), probability: '0', user: { id: '42' }, item: { marketName: 'W', price: '5', rarity } });
  site.feed = { liveDrops: [drop(11, '10'), drop(10, '2')] };
  const feed = [];
  let reads = 0;
  let t = T0;
  const c = createCollector({
    getJson: async (p) => {
      if (p.startsWith('/api/live-drops') && ++reads === 2) site.feed = { liveDrops: [drop(14, '3'), drop(13, '10'), drop(11, '10')] };
      if (reads >= 2 && p.startsWith('/api/live-drops')) c.stop();
      return site.getJson(p);
    },
    hashUser: async (id) => `h${id}`,
    saveRows: async () => {},
    saveVolume: async () => {},
    saveFeed: async (f) => feed.push(f),
    now: () => t,
    sleep: async (ms) => { t += ms; },
    options: { gapMs: 1000 },
  });
  await c.start();
  assert.equal(feed.length, 2);
  assert.deepEqual([feed[0].seen, feed[0].span, feed[0].red, feed[0].blue], [2, null, 1, 1]);
  assert.deepEqual([feed[1].seen, feed[1].span, feed[1].red, feed[1].purple], [2, 3, 1, 1]);
});

// ---- collector ----

function fakeSite() {
  const site = { feed: { liveDrops: [{ user: { id: '42' } }] }, ups: { 42: [] }, inv: { 42: [] }, fail: null };
  site.getJson = async (path) => {
    if (site.fail) {
      const f = site.fail;
      site.fail = null;
      throw new HttpError(f, path);
    }
    const p = path.split('?')[0];
    if (p === '/api/game/cases') return { cases: [{ id: '1', slug: 'magnum', price: '19' }] };
    if (p === '/api/live-drops') return site.feed;
    if (p === '/api/statistics') return { cases_opened: 100, upgrader_count: 50, online: 5 };
    let m = p.match(/^\/api\/game\/upgrade\/public-history\/(\w+)$/);
    if (m) return { items: [...site.ups[m[1]]].reverse() };
    m = p.match(/^\/api\/users\/(\w+)\/inventory\/history$/);
    if (m) return { items: [...site.inv[m[1]]].reverse() };
    throw new HttpError(404, p);
  };
  return site;
}

function harness(site, options = {}) {
  let t = T0;
  const saved = [];
  const c = createCollector({
    getJson: (p) => site.getJson(p),
    hashUser: async (id) => `h${id}`,
    saveRows: async (rows) => saved.push(...rows),
    saveVolume: async () => {},
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    options: { gapMs: 1000, ...options },
  });
  return { c, saved, advance: (ms) => (t += ms), now: () => t };
}

test('collector: a found player is backfilled without the feed win, then followed for new rows', async () => {
  const site = fakeSite();
  site.feed = { liveDrops: [{ user: { id: '42' }, item: { marketName: 'Big Win' } }] };
  const big = { ...upRow(2, T0 - 1000, 100, true, 1000), targetItem: { id: 't', marketName: 'Big Win', price: '1000' } };
  site.ups[42].push(upRow(0, T0 - 8 * 86400000, 10, true), upRow(1, T0 - 60000, 10, false), big);
  site.inv[42].push(caseRow(10, T0 - 5000, 'magnum', 50));
  const { c, saved, now } = harness(site);
  let added = false;
  let budget = 30;
  const origGet = site.getJson;
  site.getJson = async (path) => {
    if (--budget === 0) c.stop();
    if (!added && saved.some((r) => r.kind === 'case')) {
      added = true;
      site.ups[42].push(upRow(3, now(), 10, false), upRow(4, now(), 10, true));
      site.inv[42].push(caseRow(11, now(), 'magnum', 5));
    }
    return origGet(path);
  };
  await c.start();
  const by = Object.fromEntries(saved.map((r) => [r.id, r]));
  assert.ok(!by['upgrade:2'], 'the feed win is never counted');
  assert.ok(!by['upgrade:0'], 'rows older than 7 days are not read');
  assert.equal(by['upgrade:1'].back, true);
  assert.equal(by['case:10'].back, true);
  assert.equal(by['upgrade:3'].back, false);
  assert.equal(by['case:11'].back, false);
  assert.equal(saved.length, 5, 'nothing is counted twice');
});

test('collector: a custom case gets its price from the custom-case endpoint, so its opens are kept', async () => {
  const site = fakeSite();
  site.inv[42].push(caseRow(20, T0 - 5000, 'case-e180f124', 40));
  const asked = [];
  const orig = site.getJson;
  site.getJson = async (path) => {
    asked.push(path.split('?')[0]);
    if (path === '/api/game/custom-cases/case-e180f124') return { id: 'x', slug: 'case-e180f124', title: 'Mine', price: '25', items: [] };
    return orig(path);
  };
  const { c, saved } = harness(site);
  let budget = 40;
  const g = site.getJson;
  site.getJson = async (path) => {
    if (--budget === 0) c.stop();
    return g(path);
  };
  await c.start();
  assert.ok(asked.includes('/api/game/cases/case-e180f124'), 'the official endpoint is tried first');
  assert.ok(asked.includes('/api/game/custom-cases/case-e180f124'), 'then the custom one, on 404');
  const row = saved.find((r) => r.id === 'case:20');
  assert.ok(row, 'the open is kept once the price is known');
  assert.equal(row.stake, 25);
  assert.equal(row.slug, 'case-e180f124');
});

test('case watch: the page read gives opens, price and chances; the drop line gives its big drops once each', async () => {
  const { caseSnap, hitItems } = await import('../src/parse.js');
  const page = { id: 'x', slug: 'case-w', title: 'T', price: '548.460', totalOpens: 24001, items: [
    { item: { marketName: '★ Knife', price: '10144.120' }, chancePercent: '5' }, { item: { marketName: 'Negev', price: '28.990' }, chancePercent: 95 }] };
  const snap = caseSnap(page, 'case-w', T0);
  assert.deepEqual(snap, { slug: 'case-w', ts: T0, opens: 24001, price: 548.46, items: [{ name: '★ Knife', price: 10144.12, chance: 5 }, { name: 'Negev', price: 28.99, chance: 95 }] });
  assert.deepEqual(hitItems(snap).map((i) => i.name), ['★ Knife']);
  assert.equal(caseSnap({ case: { slug: 'magnum', price: '19' }, items: [] }, 'magnum', T0).opens, null, 'official cases show no opens');
  // Official cases since December 2026: an odds list (chance as a fraction, tickets of ticket_space) and total_opens.
  const official = { case: { slug: 'magnum', price: '19.000', total_opens: 197634721, ticket_space: 1000000 },
    items: [{ marketName: 'P90 | Wave Breaker (Well-Worn)', price: '59.920' }],
    odds: [{ marketName: 'StatTrak™ P90 | Wave Breaker (Well-Worn)', price: '59.920', chance: '0.250000', tickets: 250000 },
      { marketName: 'Negev', price: '5.000', chance: '0.750000', tickets: 750000 }] };
  assert.deepEqual(caseSnap(official, 'magnum', T0), { slug: 'magnum', ts: T0, opens: 197634721, price: 19,
    items: [{ name: 'StatTrak™ P90 | Wave Breaker (Well-Worn)', price: 59.92, chance: 25 }, { name: 'Negev', price: 5, chance: 75 }] });
  const noTickets = { ...official, case: { ...official.case, ticket_space: null } };
  assert.deepEqual(caseSnap(noTickets, 'magnum', T0).items.map((i) => i.chance), [25, 75], 'a fraction chance without tickets');

  const site = fakeSite();
  site.feed = { liveDrops: [
    { id: 7, probability: '0.0000', user: { id: '42' }, item: { marketName: '★ Knife', price: '10144.12' } },
    { id: 6, probability: '12.5', user: { id: '43' }, item: { marketName: '★ Knife', price: '10144.12' } },
    { id: 5, probability: '0', user: { id: '44' }, item: { marketName: 'Negev', price: '28.99' } }] };
  const orig = site.getJson;
  let pageReads = 0;
  site.getJson = async (path) => {
    if (path === '/api/game/custom-cases/case-w') { pageReads++; return page; }
    return orig(path);
  };
  let t = T0;
  const snaps = [], hits = [];
  let budget = 30;
  const c = createCollector({
    getJson: async (p) => { if (--budget === 0) c.stop(); return site.getJson(p); },
    hashUser: async (id) => `h${id}`, saveRows: async () => {}, saveVolume: async () => {},
    loadWatch: async () => ['case-w', 'bad slug!'],
    saveCaseSnap: async (x) => snaps.push(x), saveCaseHits: async (l) => hits.push(...l),
    now: () => t, sleep: async (ms) => { t += ms; }, options: { gapMs: 1000, feedEveryMs: 5000, feedMaxMs: 5000 },
  });
  await c.start();
  assert.ok(pageReads >= 1 && snaps.length === pageReads, 'the watched page is read and kept');
  assert.equal(snaps[0].opens, 24001);
  assert.ok(hits.length >= 1, 'the knife from a case shows as a hit');
  assert.ok(hits.every((h) => h.slug === 'case-w' && h.dropId === 7), 'not the upgrade (it has a chance), not the cheap item');
  assert.equal(c.status().watchedCases, 1, 'a slug that is not one is left out');
});

test('collector: the one-time case-list re-read adds custom-case rows of recent players, most recent first', async () => {
  const site = fakeSite();
  site.feed = { liveDrops: [] };
  site.inv[42] = [caseRow(30, T0 - 3 * HOUR, 'magnum', 19), caseRow(31, T0 - 2 * HOUR, 'case-mine', 40)];
  site.inv[43] = [caseRow(40, T0 - HOUR, 'case-mine', 40)];
  site.inv[44] = [caseRow(50, T0 - 9 * 24 * HOUR, 'case-mine', 40)];
  const orig = site.getJson;
  const order = [];
  site.getJson = async (path) => {
    const m = path.match(/^\/api\/users\/(\w+)\/inventory\/history/);
    if (m) order.push(m[1]);
    if (path === '/api/game/custom-cases/case-mine') return { slug: 'case-mine', price: '25', items: [] };
    return orig(path);
  };
  const known = [
    { id: '42', seen: T0, revisited: T0, newest: { upgrade: 0, case: T0 - 2 * HOUR }, hist: { upgrade: null, case: null } },
    { id: '43', seen: T0, revisited: T0, newest: { upgrade: 0, case: T0 - HOUR }, hist: { upgrade: null, case: null } },
    { id: '44', seen: T0, revisited: T0, newest: { upgrade: 0, case: T0 - 9 * 24 * HOUR }, hist: { upgrade: null, case: null } },
  ];
  let t = T0;
  const saved = [];
  let budget = 25;
  const c = createCollector({
    getJson: async (p) => { if (--budget === 0) c.stop(); return site.getJson(p); },
    hashUser: async (id) => `h${id}`, saveRows: async (rows) => saved.push(...rows), saveVolume: async () => {},
    initial: { known }, now: () => t, sleep: async (ms) => { t += ms; },
    options: { gapMs: 1000, counterChecks: false, revisitStaleMs: 1e12, revisitColdMs: 1e12, revisitMs: 1e12, revisitWarmMs: 1e12, revisitHotMs: 1e12 },
  });
  await c.start();
  assert.deepEqual(order.filter((x, i) => order.indexOf(x) === i).slice(0, 2), ['43', '42'], 'the most recent case player first');
  assert.ok(!order.includes('44'), 'a player with no case play in the last 7 days is not read');
  const added = saved.filter((r) => r.addOnly);
  assert.deepEqual(added.map((r) => r.id).sort(), ['case:31', 'case:40'], 'only custom-case rows, not the listed case');
  assert.ok(added.every((r) => r.back === false && r.slug === 'case-mine' && r.stake === 25));
  const st = c.exportState();
  assert.equal(st.rescanKey, 'custom-cases-2026-11-16');
  assert.deepEqual(st.rescan, [], 'done');
  assert.equal(c.status().rescanLeft, 0);

  // A restart with the key set does not start it again.
  const c2 = createCollector({ getJson: async () => { c2.stop(); return {}; }, hashUser: async (id) => id, saveRows: async () => {}, saveVolume: async () => {}, initial: { known, rescanKey: st.rescanKey, rescan: [] }, now: () => t, sleep: async () => {} });
  assert.equal(c2.status().rescanLeft, 0);
});

test('collector: a player read asked for from the dashboard reads their case list and reports progress', async () => {
  const site = fakeSite();
  site.feed = { liveDrops: [] };
  site.inv[77] = [caseRow(60, T0 - 2 * HOUR, 'case-mine', 40), caseRow(61, T0 - HOUR, 'case-mine', 40), caseRow(62, T0 - HOUR, 'magnum', 19), caseRow(63, T0 - 10 * 24 * HOUR, 'case-mine', 40)];
  const orig = site.getJson;
  site.getJson = async (path) => {
    if (path === '/api/game/custom-cases/case-mine') return { slug: 'case-mine', price: '25', items: [] };
    if (path.startsWith('/api/users/999/')) throw new HttpError(404, path);
    return orig(path);
  };
  const jobs = [{ id: 1, player: '77', slug: 'case-mine' }, { id: 2, player: '999', slug: null }];
  const updates = [];
  let t = T0;
  const saved = [];
  let budget = 20;
  const c = createCollector({
    getJson: async (p) => { if (--budget === 0) c.stop(); return site.getJson(p); },
    hashUser: async (id) => `h${id}`, saveRows: async (rows) => saved.push(...rows), saveVolume: async () => {},
    nextFetch: async () => jobs.find((j) => !updates.some((u) => u.id === j.id && (u.status === 'done' || u.status === 'failed'))) ?? null,
    updateFetch: async (id, fields) => updates.push({ id, ...fields }),
    now: () => t, sleep: async (ms) => { t += ms; }, options: { gapMs: 1000, fetchCheckMs: 1000 },
  });
  await c.start();
  const done = updates.find((u) => u.id === 1 && u.status === 'done');
  assert.ok(updates.find((u) => u.id === 1 && u.status === 'reading' && u.u === 'h77'), 'reading, with the hash');
  assert.ok(done, 'the first read finishes');
  assert.equal(done.player, null, 'the site id is cleared when done');
  assert.equal(done.rows, 3, 'rows older than 9 days are not kept');
  assert.equal(done.matched, 2, 'two opens of the asked case');
  const mine = saved.filter((r) => r.u === 'h77');
  assert.ok(mine.every((r) => r.addOnly && r.back === false));
  const missing = updates.find((u) => u.id === 2 && u.status === 'failed');
  assert.ok(missing && /no player/.test(missing.message) && missing.player === null, 'an unknown player fails without stopping the monitor');
  assert.equal(c.status().stopReason, null);
});

test('collector: 429 pauses, 401 stops', async () => {
  const site = fakeSite();
  const { c } = harness(site);
  site.fail = 429;
  let n = 0;
  const orig = site.getJson;
  site.getJson = async (p) => {
    if (++n === 2) site.fail = 401;
    return orig(p);
  };
  await c.start();
  assert.equal(c.status().running, false);
  assert.match(c.status().error, /refused/);
  assert.equal(n, 2);
});

test('collector: caps and expiry', async () => {
  const site = fakeSite();
  site.feed = { liveDrops: Array.from({ length: 50 }, (_, i) => ({ user: { id: String(100 + i) }, item: { marketName: 'W' } })) };
  for (let i = 0; i < 50; i++) {
    site.ups[100 + i] = [upRow(i, T0 - 1000, 10, false)];
    site.inv[100 + i] = [];
  }
  const { c, advance } = harness(site, { maxPlayers: 5, maxQueue: 10 });
  let budget = 3 + 2 * 8;
  const orig = site.getJson;
  site.getJson = async (p) => {
    if (--budget === 0) c.stop();
    return orig(p);
  };
  await c.start();
  assert.equal(c.status().players, 5);
  assert.ok(c.status().queued <= 10);
  advance(3 * HOUR);
  assert.equal(c.status().players, 0);
});

// ---- site login ----

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (expMs, n = 0) => `${b64({ alg: 'none' })}.${b64({ exp: Math.floor(expMs / 1000), n })}.sig`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Fake site behind fetch, with rotating refresh tokens. */
function fakeWorld(clock) {
  const w = { issued: 0, refreshTokens: new Set(['r0']), access: new Set(), calls: [], htmlNext: false, killAccess: false };
  w.db = { rows: new Map(), volume: new Map(), status: null, events: [], private: {}, deletes: [], fail: 0 };
  w.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === 'db.supabase.test') return fakeSupabase(w.db, u, init);
    w.calls.push(`${init.method || 'GET'} ${u.pathname}`);
    assert.match(init.headers['user-agent'], /^pulse-collector\//);
    if (u.pathname === '/api/users/auth/refresh') {
      const { refreshToken } = JSON.parse(init.body);
      if (!w.refreshTokens.has(refreshToken)) return json(401, { code: 401 });
      const token = jwt(clock() + 15 * 60000, ++w.issued);
      w.access.add(token);
      w.refreshTokens.delete(refreshToken);
      w.refreshTokens.add(`r${w.issued}`);
      return json(200, { token, refreshToken: `r${w.issued}` });
    }
    if (w.killAccess) {
      w.killAccess = false;
      w.access.clear();
    }
    if (!w.access.has((init.headers.authorization || '').replace(/^Bearer /, ''))) return json(401, { code: 401, message: 'JWT Token not found' });
    if (w.htmlNext) {
      w.htmlNext = false;
      return new Response('<html>challenge</html>', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (u.pathname === '/api/game/cases') return json(200, { cases: [{ id: '1', slug: 'magnum', price: '19' }] });
    if (u.pathname === '/api/live-drops') return json(200, { liveDrops: [{ user: { id: '42' }, item: { marketName: 'Big' } }] });
    if (u.pathname === '/api/statistics') return json(200, { cases_opened: 100, upgrader_count: 50, online: 5 });
    if (u.pathname === '/api/game/upgrade/public-history/42') return json(200, { items: [upRow(7, clock() - 60000, 10, false)] });
    if (u.pathname === '/api/users/42/inventory/history') return json(200, { items: [caseRow(9, clock() - 30000, 'magnum', 5)] });
    return json(404, {});
  };
  return w;
}

test('site: jwt expiry, renewal before expiry, rotated token kept', async () => {
  assert.equal(jwtExpiry(jwt(T0)), Math.floor(T0 / 1000));
  assert.equal(jwtExpiry('junk'), null);
  let t = T0;
  const w = fakeWorld(() => t);
  const saved = [];
  const site = createSite({ fetch: w.fetch, base: 'https://caser.test', userAgent: 'pulse-collector/test', tokens: { refresh: 'r0' }, saveTokens: (x) => saved.push(x), now: () => t });
  await site.getJson('/api/statistics');
  await site.getJson('/api/statistics');
  assert.deepEqual(w.calls, ['POST /api/users/auth/refresh', 'GET /api/statistics', 'GET /api/statistics']);
  assert.equal(saved.at(-1).refresh, 'r1');
  t += 15 * 60000;
  await site.getJson('/api/statistics');
  assert.equal(site.tokens().refresh, 'r2');
});

test('site: a 401 renews once; a dead refresh token or an HTML page throws', async () => {
  let t = T0;
  const w = fakeWorld(() => t);
  const site = createSite({ fetch: w.fetch, base: 'https://caser.test', userAgent: 'pulse-collector/test', tokens: { refresh: 'r0' }, saveTokens: () => {}, now: () => t });
  await site.getJson('/api/statistics');
  w.killAccess = true;
  assert.equal((await site.getJson('/api/statistics')).online, 5);
  w.htmlNext = true;
  await assert.rejects(site.getJson('/api/statistics'), (e) => e instanceof HttpError && e.status === 403);
  w.refreshTokens.clear();
  w.killAccess = true;
  await assert.rejects(site.getJson('/api/statistics'), (e) => e instanceof HttpError && e.status === 401);
});

/** The parts of Supabase's REST API the monitor uses. */
function fakeSupabase(db, u, init) {
  assert.equal(init.headers.apikey, 'sb_secret_test');
  if (db.fail) {
    db.fail--;
    return json(503, { message: 'down' });
  }
  const table = u.pathname.replace('/rest/v1/', '');
  if (init.method === 'DELETE') {
    db.deletes.push(`${table}?${u.searchParams}`);
    return new Response(null, { status: 204 });
  }
  const body = JSON.parse(init.body);
  if (table === 'monitor_status') {
    db.status = body;
    return new Response(null, { status: 201 });
  }
  if (table === 'monitor_events') {
    db.events.push(...body);
    return new Response(null, { status: 201 });
  }
  if (table === 'monitor_private') {
    db.private[body.key] = body.value;
    return new Response(null, { status: 201 });
  }
  if (table === 'monitor_rows') {
    assert.match(init.headers.prefer, /merge-duplicates/);
    const ids = body.map((r) => r.id);
    assert.equal(new Set(ids).size, ids.length, 'no id twice in one request');
    for (const r of body) db.rows.set(r.id, r);
  } else {
    assert.match(init.headers.prefer, /ignore-duplicates/);
    for (const r of body) if (!db.volume.has(r.ts)) db.volume.set(r.ts, r);
  }
  return new Response(null, { status: 201 });
}

// ---- monitor ----

const ENV = { CASER_REFRESH_TOKEN: 'r0', CASER_BASE: 'https://caser.test', SUPABASE_URL: 'https://db.supabase.test', SUPABASE_SECRET_KEY: 'sb_secret_test' };

async function startMonitor(w, env, clock, budgetN = 12) {
  let budget = budgetN;
  const m = await createMonitor({
    env,
    fetch: async (url, init) => {
      if (!String(url).includes('supabase.test') && --budget === 0) m.stop();
      return w.fetch(url, init);
    },
    version: 'test',
    log: () => {},
    now: clock.now,
    sleep: async (ms) => clock.advance(ms),
  });
  return m;
}

test('monitor: sends rows, volume and its status to Supabase, keeps tokens and salt across restarts', async () => {
  const dir = await tmp();
  try {
    let t = T0;
    const clock = { now: () => t, advance: (ms) => (t += ms) };
    const w = fakeWorld(() => t);
    const env = { ...ENV, DATA_DIR: dir };
    const first = await startMonitor(w, env, clock);
    assert.equal(first.config.gapMs, 8000);
    assert.equal(first.config.retentionDays, 90);
    assert.equal((await first.run()).error, null);
    assert.deepEqual([...w.db.rows.keys()].sort(), ['case:9', 'upgrade:7']);
    const row = w.db.rows.get('upgrade:7');
    assert.match(row.u, /^[0-9a-f]{16}$/);
    assert.equal(row.back, true);
    assert.ok(w.db.volume.size >= 1);
    assert.equal(w.db.status.id, 1);
    assert.equal(w.db.status.status.running, false, 'the final report says it stopped');
    assert.equal(w.db.status.status.version, 'test');
    assert.ok(w.db.status.status.disk.total > 0 && w.db.status.status.disk.free >= 0, 'the server disk size is reported');
    assert.ok(w.db.deletes.some((d) => d.startsWith('monitor_volume?ts=lt.')), 'old samples are pruned');
    assert.ok(!w.db.deletes.some((d) => d.startsWith('monitor_rows')), 'raw rows are left to the database');
    const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.equal(state.tokens.refresh, `r${w.issued}`);
    assert.equal(state.pendingRows.length, 0);
    // Real player ids stay in the local state (for revisits) and never reach Supabase.
    assert.deepEqual(state.collector.known.map((k) => k.id), ['42']);
    const sent = JSON.stringify({ rows: [...w.db.rows.values()], events: w.db.events, status: w.db.status, private: w.db.private });
    assert.ok(!sent.includes('"42"') && !sent.includes(':42,') && !sent.includes(':42}'), 'no player ids in Supabase');
    assert.ok(w.db.events.some((e) => e.code === 'start'), 'the start is logged');
    assert.equal(w.db.private.alert_url, '', 'no alert URL set');
    assert.equal(state.alive, true, 'still marked alive until shutdown()');
    await first.shutdown();
    assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).alive, false);

    t += 20 * 60000; // the saved access token has run out
    const issued = w.issued;
    const second = await startMonitor(w, env, clock);
    assert.equal(second.state.salt, state.salt);
    await second.run();
    assert.equal(w.issued, issued + 1, 'the rotated refresh token still works');

    w.refreshTokens.add('fresh');
    const third = await startMonitor(w, { ...env, CASER_REFRESH_TOKEN: 'fresh' }, clock);
    assert.equal(third.state.tokens.refresh, 'fresh', 'a new env token replaces the saved one');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('monitor: rows wait on disk while Supabase is down and go out on the next try', async () => {
  const dir = await tmp();
  try {
    let t = T0;
    const clock = { now: () => t, advance: (ms) => (t += ms) };
    const w = fakeWorld(() => t);
    w.db.fail = 100;
    const m = await startMonitor(w, { ...ENV, DATA_DIR: dir }, clock);
    await m.run();
    assert.equal(w.db.rows.size, 0);
    const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
    assert.equal(state.pendingRows.length, 2, 'kept for later');
    w.db.fail = 0;
    await m.flush();
    assert.equal(w.db.rows.size, 2);
    assert.equal(m.state.pendingRows.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('monitor: a dead refresh token stops the collector before any data request', async () => {
  const dir = await tmp();
  try {
    let t = T0;
    const w = fakeWorld(() => t);
    w.refreshTokens.clear();
    const m = await startMonitor(w, { ...ENV, CASER_REFRESH_TOKEN: 'gone', DATA_DIR: dir }, { now: () => t, advance: (ms) => (t += ms) }, 100);
    assert.match((await m.run()).error, /login/);
    assert.deepEqual(w.calls, ['POST /api/users/auth/refresh']);
    assert.match(w.db.status.status.error, /login/, 'the dashboard learns why');
    assert.ok(w.db.events.some((e) => e.code === 'login' && e.level === 'error'), 'logged as an event');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('monitor: refuses to start without a token or a Supabase key', async () => {
  const dir = await tmp();
  try {
    await assert.rejects(createMonitor({ env: { DATA_DIR: dir, SUPABASE_SECRET_KEY: 'k' }, fetch: async () => {}, version: 't', log: () => {} }), /CASER_REFRESH_TOKEN/);
    await assert.rejects(createMonitor({ env: { DATA_DIR: dir, CASER_REFRESH_TOKEN: 'r' }, fetch: async () => {}, version: 't', log: () => {} }), /SUPABASE_SECRET_KEY/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- cloud ----

test('cloud: batches inserts, sends a legacy JWT key as Authorization too', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 201 });
  };
  const rows = Array.from({ length: 2500 }, (_, i) => ({ id: `upgrade:${i}`, kind: 'upgrade', ts: T0, u: 'h', stake: 1, returned: 0, chance: null, back: false }));
  await createCloud({ fetch, url: 'https://x.supabase.co/', key: 'sb_secret_abc' }).push(rows, []);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, 'https://x.supabase.co/rest/v1/monitor_rows?on_conflict=id');
  assert.equal(calls[0].init.headers.authorization, undefined);
  calls.length = 0;
  await createCloud({ fetch, url: 'https://x.supabase.co', key: 'eyJhbGciOi.x.y' }).status({ running: true });
  assert.equal(calls[0].init.headers.authorization, 'Bearer eyJhbGciOi.x.y');
  const failing = createCloud({ fetch: async () => json(401, { message: 'Invalid API key' }), url: 'https://x.supabase.co', key: 'bad' });
  await assert.rejects(failing.push(rows.slice(0, 1), []), /401.*Invalid API key/);
});

// ---- dashboard ----

test('dashboard view: windows, comparison, heat map and tables from the report', () => {
  const now = T0 + 25 * 60000;
  const spec = rangeSpec('24h', now, 15);
  const W = 15 * 60000;
  assert.equal(spec.window, W);
  assert.equal(spec.to, Math.floor(now / W) * W + W);
  assert.equal(spec.coarse.bucket, HOUR);
  assert.equal(rangeSpec('nope', now).key, '24h');
  assert.deepEqual(windowsFor('30d'), [360, 1440], 'over 8 days only whole 6 hours');
  assert.equal(pickWindow('30d', 15), 360, 'the range default');
  assert.deepEqual(windowsFor('30m'), [1, 2, 5, 10]);
  assert.equal(pickWindow('30m', 15), 1);
  assert.equal(pickWindow('1h', 5), 5);
  // The comparison report: 5-minute steps over the glance's 6 hours plus the longest compared part.
  const cs = compareSpec(now, 30);
  assert.equal(cs.bucket, STEP);
  assert.equal(cs.to, Math.floor(now / STEP) * STEP + STEP);
  assert.equal(cs.to - cs.from, 7 * HOUR);
  assert.equal(pickWindow('6h', 20), 20);
  // Arrival lag: measured once enough rows have it, else assumed; at least one step, at most 2 hours.
  assert.equal(settledAt(null, now).lagMs, DEFAULT_LAG);
  assert.equal(settledAt({ rows: 50, p80: 60000 }, now).known, false);
  assert.equal(settledAt({ rows: 500, p50: 30000, p80: 60000 }, now).lagMs, STEP);
  assert.equal(settledAt({ rows: 500, p50: 30000, p80: 9 * HOUR }, now).lagMs, 2 * HOUR);
  assert.equal(settledAt({ rows: 500, p50: 30000, p80: 9 * HOUR }, now).capped, true);
  assert.equal(settledAt({ rows: 500, p50: 30000, p80: 60000 }, now).capped, false);
  assert.equal(settledAt({ rows: 500, p50: 30000, p80: 60000 }, now).at, Math.floor((now - STEP) / STEP) * STEP);
  // Shapes as monitor_report sends them (some numbers as strings, empty sums as null). Normal ("ea") expects 8 wins, the shown chances 10.
  const up = (bucket, w, extra = {}) => ({ bucket, kind: 'upgrade', n: 40, players: 10, up: 4, sx: '400', sy: 380, gxx: 16000, gyy: 15000, gxy: 15000, nw: 40, w, ew: 10, vw: 8, ea: 8, va: 6, nh: 0, h: null, eh: null, vh: null, ...extra });
  const phaseRow = { phase: 1, cg: 1, n: 100, players: 9, sx: 1000, sy: 1100, w: 30, ew: 20, vw: 16, ea: 25, va: 18 };
  const report = {
    series: [up(spec.to - 3 * W, 12), up(spec.to - 2 * HOUR, 8), up(spec.to - W, 8)],
    heat: [{ dow: 4, hour: 13, kind: 'upgrade', n: 40, sx: 400, sy: 380, nw: 40, w: 12, ew: 10, vw: 8, ea: 8, va: 6, nh: 0, h: null, eh: null, vh: null }],
    bands: [{ band: 'b', n: 100, players: 9, sx: 1000, sy: 950, w: 25, ew: 20, vw: 16, ea: 25, va: 18 }],
    phases: [phaseRow],
    phases_norm: [{ phase: 1, cg: 1, n: 1000, w: 250, ew: 200 }],
    cases: [{ slug: 'magnum', n: 50, players: 7, sx: 950, sy: 900, h: 20, eh: 17.5, vh: 11, price: 19 }],
    stakes: [{ kind: 'case', sb: 2, n: 50, players: 7, sx: 950, sy: 900, nw: 0, w: null, ew: null, vw: null, nh: 50, h: 20, eh: 17.5, vh: 11 }],
    totals: [{ kind: 'upgrade', players: 12, up: 5 }],
    excluded: [{ kind: 'upgrade', n: 7 }],
    lag: { rows: 500, p50: 30000, p80: 60000 },
  };
  const settled = settledAt(report.lag, now).at;
  // The 30 minutes before the settled time win 11 of 8 normal per step; the 90 before, 8 of 8.
  const cmpSeries = [];
  for (let t = cs.from; t < cs.to; t += STEP) {
    if (t >= settled) continue;
    cmpSeries.push(up(t, t >= settled - 30 * 60000 ? 11 : 8, { n: 50, nw: 50 }));
  }
  const cmp = { series: cmpSeries, phases: [phaseRow] };
  const v = buildReport({ report, cmp, compareMinutes: 30, volume: [{ bucket: String(spec.coarse.to - HOUR), samples: '60', cases_per_min: '9000.5', upgrades_per_min: '6000', online: '2500' }], spec, now });
  const k = v.kinds.upgrade;
  assert.equal(k.windows.length, 96);
  const at = (t) => k.windows.find((w) => w.start === t);
  assert.equal(at(spec.to - 3 * W).index.index, 1.5, 'against normal');
  assert.equal(at(spec.to - 3 * W).shown.index, 1.2, 'against the shown chances');
  assert.equal(at(spec.to - 3 * W).provisional, false);
  assert.equal(k.windows.at(-1).provisional, true, 'the current window is still arriving');
  assert.equal(k.avg.index, 28 / 24);
  assert.equal(k.shownAvg.index, 28 / 30);
  assert.equal(k.best[0].start, spec.to - 3 * W, 'the best settled window; the provisional one is left out');
  assert.ok(!k.best.some((w) => w.provisional));
  assert.equal(k.worst[0].start, spec.to - 2 * HOUR);
  assert.equal(k.tails.windows, k.windows.filter((w) => !w.provisional && w.index.n >= 10 && w.z != null).length, 'tails count the ranked windows');
  assert.ok(at(spec.to - 3 * W).smooth != null);
  assert.equal(k.money.ratio, 0.95);
  // Against normal over the 30 minutes before the settled time: 66 wins where 48 are normal, z = 3.
  assert.equal(v.compare.upgrade.to, settled);
  assert.equal(v.compare.upgrade.index, 66 / 48);
  assert.equal(v.compare.upgrade.verdict, 'better');
  assert.equal(v.compare.upgrade.base.index, 1);
  assert.equal(v.compare.upgrade.before.verdict, 'better');
  assert.equal(v.compare.case.verdict, 'few');
  assert.equal(v.early.upgrade, null, 'no newer window than the compared one when rows arrive within minutes');
  // With rows 2 hours late, the newest whole window 20 minutes old is read early, apart from the compared one.
  const late = buildReport({ report: { ...report, lag: { rows: 500, p50: HOUR, p80: 9 * HOUR } }, cmp: { series: cmpSeries.map((r) => ({ ...r })), phases: [phaseRow] }, compareMinutes: 30, spec, now });
  const eTo = Math.floor((now - 20 * 60000) / (30 * 60000)) * 30 * 60000;
  assert.equal(late.early.upgrade.to, eTo);
  assert.equal(late.early.upgrade.from, eTo - 30 * 60000);
  assert.ok(late.early.upgrade.to > late.compare.upgrade.to);
  // Glance: one point per step over 6 hours; the one at the settled time is the compared part.
  const g = v.glance.upgrade;
  assert.equal(g.points.length, 6 * 12 + 1);
  assert.equal(g.points.find((p) => p.t === settled).index, 66 / 48);
  assert.equal(g.points.at(-1).provisional, true);
  assert.equal(g.points.find((p) => p.t === settled).provisional, false);
  assert.equal(v.heat.upgrade[3][13].index.index, 1.5);
  assert.equal(v.hours.upgrade[13].index.index, 1.5);
  assert.equal(v.hours.upgrade[12].index.index, null);
  assert.equal(v.bands[0].label, '10–15%');
  assert.equal(v.bands[0].winRate, 0.25);
  assert.equal(v.bands[0].index.index, 1.25);
  assert.equal(v.bands[0].normal.index, 1);
  // Session phase x chance group.
  const first = v.phases.find((r) => r.phase === 1).cells[0];
  assert.equal(first.shown.index, 1.5);
  assert.equal(first.normal.index, 1.2);
  assert.equal(first.usual.index, 1.25);
  assert.equal(v.phases.find((r) => r.phase === 2).cells[0].n, 0);
  assert.equal(v.fresh.now.index, 1.5);
  assert.equal(v.fresh.usual.index, 1.25);
  assert.deepEqual(v.excluded, { upgrade: 7, case: 0 });
  assert.equal(v.settled.known, true);
  // A report without "ea" (an older database function) falls back to the shown chances.
  const old = buildReport({ report: { series: [up(spec.to - 3 * W, 12, { ea: null, va: null })] }, cmp: {}, spec, now });
  assert.equal(old.kinds.upgrade.windows.find((w) => w.start === spec.to - 3 * W).index.index, 1.2);
  assert.equal(againstNormal({ n: 100, obs: 30, exp: 20, se: 0.2, index: 1.5 }).verdict, 'better');
  assert.equal(againstNormal({ n: 100, obs: 24, exp: 20, se: 0.2, index: 1.2 }).verdict, 'same');
  assert.equal(againstNormal({ n: 10, obs: 3, exp: 2, se: 0.5, index: 1.5 }).verdict, 'few');
  assert.equal(againstNormal({ n: 100, obs: 30, exp: 20, se: 0.2, index: 1.5 }).z, 2.5);
  assert.equal(v.cases[0].hitRate, 0.4);
  assert.equal(v.cases[0].index.index, 20 / 17.5);
  assert.equal(v.stakes[0].index.index, 20 / 17.5);
  assert.deepEqual(v.totals.upgrade, { players: 12, up: 5 });
  assert.equal(v.volume.buckets.length, 24);
  assert.equal(v.volume.buckets.at(-1).casesPerMin, 9000.5);
  assert.equal(v.volume.buckets[0].casesPerMin, null);
});

test('dashboard view: whether a window predicts the next, a situation lookup, and the pattern by day', () => {
  const H = 30 * 60000;
  const start = Date.parse('2026-11-10T00:00:00Z');
  // Windows alternate high and low: each one predicts the opposite of the next.
  const alt = [];
  for (let i = 0; i < 60; i++) alt.push({ bucket: String(start + i * H), kind: 'upgrade', nw: 100, w: i % 2 ? 30 : 10, ea: 20, va: 16 });
  const settled = start + 60 * H;
  const rev = persistence(alt, 'upgrade', settled, 30);
  assert.equal(rev.pairs, 59);
  assert.ok(rev.r < -0.99);
  assert.equal(rev.verdict, 'reverse');
  assert.ok(Math.abs(rev.spread - 2.5 * Math.sqrt(60 / 59)) < 1e-9, 'z = ±2.5 each window');
  // Hour windows join two 30-minute buckets; the last window still arriving is left out.
  const hour = persistence(alt, 'upgrade', settled - H, 60);
  assert.equal(hour.windows, 29);
  // Windows that swing at random carry no pattern; too few pairs say so.
  const noise = (i) => { const x = Math.sin(i * 12.9898 + 4.1) * 43758.5453; return x - Math.floor(x); };
  const flat = Array.from({ length: 40 }, (_, i) => ({ bucket: start + i * H, kind: 'upgrade', nw: 100, w: Math.round(14 + 12 * noise(i)), ea: 20, va: 16 }));
  assert.equal(persistence(flat, 'upgrade', start + 40 * H, 30).verdict, 'none');
  assert.equal(persistence(flat.slice(0, 10), 'upgrade', start + 10 * H, 30).verdict, 'few');
  assert.equal(persistence(flat, 'case', start + 40 * H, 30).pairs, 0);
  // Money in the window after: windows without stake data give no money answer.
  assert.equal(rev.money, null);
  // Hits carry from window to window (high follows high), but the window after a high one returns the same per 1.
  const carry = [];
  for (let i = 0; i < 60; i++) {
    const hi = Math.floor(i / 4) % 2 === 1;
    carry.push({ bucket: start + i * H, kind: 'case', nh: 100, h: hi ? 40 : 20, eh: 30, vh: 21, sx: 1000, sy: i % 3 ? 900 : 1000 });
  }
  const c = persistence(carry, 'case', start + 60 * H, 30);
  assert.equal(c.verdict, 'carry');
  assert.ok(c.money, 'stake data gives a money answer');
  // z = ±10/sqrt(21) ≈ ±2.18: every window is far from normal, half above, half below.
  assert.equal(c.money.all.windows, 59);
  const nextSy = carry.slice(1).reduce((t, r) => t + r.sy, 0);
  assert.ok(Math.abs(c.money.all.ratio - nextSy / 59000) < 1e-9);
  assert.ok(c.money.high.windows >= 25 && c.money.low.windows >= 25);
  assert.ok(Math.abs(c.money.high.ratio - c.money.all.ratio) < 0.02, 'a high window says nothing about the next one\'s money');
  assert.ok(c.money.high.ci[0] < c.money.all.ratio && c.money.high.ci[1] > c.money.all.ratio);
  assert.equal(c.money.better, false);
  // A next window that pays more after every high one does count as better.
  const pays = carry.map((r, i) => ({ ...r, sy: i > 0 && carry[i - 1].h === 40 ? 1500 + (i % 3) * 10 : 900 + (i % 3) * 10 }));
  const p2 = persistence(pays, 'case', start + 60 * H, 30);
  assert.equal(p2.money.better, true);

  const week = {
    situations: [{ band: 'b', phase: 1, n: '400', players: 30, sx: 40000, sy: 36000, w: 60, ew: 48, vw: 42, ea: 58, gxx: 6e7, gyy: 5e7, gxy: 5.4e7 }],
    daily: [
      { day: start, phase: 1, cg: 1, n: 100, w: 15, ew: 12, vw: 10 },
      { day: start, phase: 2, cg: 3, n: 50, w: 20, ew: 25, vw: 12 },
      { day: start, phase: 4, cg: 3, n: 50, w: 20, ew: 25, vw: 12 },
      { day: start + 86400000, phase: 1, cg: 1, n: 80, w: 8, ew: 10, vw: 9 },
    ],
  };
  const st = situation(week, 'b', 1);
  assert.equal(st.n, 400);
  assert.equal(st.shown.index, 1.25);
  assert.equal(st.winRate, 0.15);
  assert.equal(st.money.ratio, 0.9);
  assert.ok(st.money.ci, 'clustered range with 30 players');
  assert.equal(situation(week, 'g', 1).n, 0);
  const days = dailyPattern(week);
  assert.equal(days.length, 2);
  assert.equal(days[0].fresh.index, 1.25);
  assert.equal(days[0].high.index, 0.8);
  assert.equal(days[0].high.n, 100);
  assert.equal(days[1].fresh.index, 0.8);
  assert.equal(days[1].high.index, null);
  // buildReport hands them to the page.
  const now = start + 61 * H;
  const v = buildReport({ report: { lag: { rows: 500, p50: 60000, p80: 60000 } }, cmp: {}, week: { ...week, series: alt }, compareMinutes: 30, spec: rangeSpec('1h', now, 2), now });
  assert.equal(v.persistence.upgrade[30].verdict, 'reverse');
  // The check at a picked window size, from monitor_window_sums rows.
  const sums = alt.map((r) => ({ bucket: String(r.bucket), kind: 'upgrade', n: '100', obs: r.w, exp: 20, v: 16 }));
  const vp = buildReport({ report: { lag: { rows: 500, p50: 60000, p80: 60000 } }, cmp: {}, predict: { minutes: 30, rows: sums }, compareMinutes: 30, spec: rangeSpec('1h', now, 2), now });
  assert.equal(vp.predict.minutes, 30);
  assert.equal(vp.predict.upgrade.verdict, 'reverse');
  assert.equal(vp.predict.case.verdict, 'few');
  assert.deepEqual(sumsToSeries([{ bucket: '5', kind: 'case', n: 4, obs: 2, exp: 1.5, v: 1 }]), [{ bucket: 5, kind: 'case', nh: 4, h: 2, eh: 1.5, vh: 1 }]);
  assert.equal(v.persistence.case[30].verdict, 'few');
  assert.equal(v.daily.length, 2);
  assert.equal(v.week, v.week);
  assert.equal(againstNormal({ n: 100, obs: 30, exp: 20, se: 0.1, index: 1.5 }).strength, 'strong');
  assert.equal(againstNormal({ n: 100, obs: 30, exp: 20, se: 0.2, index: 1.5 }).strength, 'mild');
  assert.equal(againstNormal({ n: 100, obs: 24, exp: 20, se: 0.2, index: 1.2 }).strength, 'noise');
});

test('dashboard view: whether the whole site shifts together, and the own deposits by what came before', () => {
  const H = 60 * 60000;
  const start = Date.parse('2026-11-10T00:00:00Z');
  const noise = (i) => { const x = Math.sin(i * 12.9898 + 4.1) * 43758.5453; return x - Math.floor(x) - 0.5; };
  // 40 windows of 20 players, 100 expected wins each. No shared shift: cross products of different players
  // scatter around 0, while players cluster on their own (ww 1.4 times v).
  const win = (i, xc, extra = {}) => ({ bucket: String(start + i * H), kind: 'upgrade', n: 500, players: 20, obs: 100 + 10 * noise(i), exp: '100', v: 80, xc, xe: 9500, ww: 112, x: 1000, y: 970, ...extra });
  const none = Array.from({ length: 40 }, (_, i) => win(i, 400 * noise(i + 7)));
  const s = sharedShift(none, 'upgrade', { bucketMs: H, settledAt: start + 40 * H });
  assert.equal(s.windows, 40);
  assert.equal(s.verdict, 'none');
  assert.ok(Math.abs(s.within - 1.4) < 1e-9);
  assert.ok(s.upper > 0 && s.upper < 0.1, 'an upper bound on the shared swing');
  // Everyone in a window shifted by about 5%: xc averages 0.0025 * xe.
  const shared = Array.from({ length: 40 }, (_, i) => win(i, 0.0025 * 9500 + 100 * noise(i + 3)));
  const t = sharedShift(shared, 'upgrade', { bucketMs: H, settledAt: start + 40 * H });
  assert.equal(t.verdict, 'shared');
  assert.ok(Math.abs(t.sd - 0.05) < 0.01);
  // Windows still arriving and thin windows are left out; under 20 windows says so.
  assert.equal(sharedShift(none, 'upgrade', { bucketMs: H, settledAt: start + 10 * H }).verdict, 'few');
  assert.equal(sharedShift([win(0, 0, { v: 2 })], 'upgrade', { bucketMs: H, settledAt: start + 40 * H }).windows, 0);
  assert.equal(sharedShift(none, 'case', { bucketMs: H, settledAt: start + 40 * H }).windows, 0);
  // The site gives back: a window where it earned more is followed by one where players win more.
  const give = Array.from({ length: 40 }, (_, i) => win(i, 0, { y: 1000 - 100 * noise(i), obs: 100 + 100 * noise(i - 1) }));
  assert.equal(sharedShift(give, 'upgrade', { bucketMs: H, settledAt: start + 40 * H }).payback.verdict, 'gives');
  assert.equal(s.payback.n, 39);

  // Own deposits: other players hot or cold before, drop line gold share before.
  const dep = (i, w, extra) => ({ ts: start + i * H, n: 10, w, e: '2', v: 1.6, ...extra });
  const deps = [
    ...Array.from({ length: 6 }, (_, i) => dep(i, 3, { siteW: 60, siteE: 50, seen: 20, gold: 15 })),
    ...Array.from({ length: 6 }, (_, i) => dep(10 + i, 2, { siteW: 50, siteE: 50, seen: 20, gold: 10 })),
    ...Array.from({ length: 6 }, (_, i) => dep(20 + i, 1 + (i % 2), { siteW: 40, siteE: 50, seen: 20, gold: 5 })),
    dep(30, 2, { siteW: null, siteE: null, seen: 3, gold: 3 }),
    dep(31, 0, { n: 0, e: 0 }),
  ];
  const c = depositCheck(deps);
  assert.equal(c.all.deposits, 19, 'deposits with no upgrades after them are left out');
  assert.equal(c.all.obs, 41);
  assert.equal(c.site.deposits, 18);
  assert.deepEqual(c.site.groups.map((g) => g.deposits), [6, 6, 6]);
  assert.equal(c.site.groups[0].index, 1.5);
  assert.equal(c.site.groups[2].index, 0.75);
  assert.ok(c.site.z > 2);
  assert.deepEqual(c.gold.groups.map((g) => g.deposits), [6, 6, 6], 'thirds by gold share; under 10 drops seen is not judged');
  assert.equal(c.gold.groups[0].from, 0.75);
  assert.equal(c.gold.groups[0].index, 1.5, 'most gold first');
  assert.equal(c.gold.groups[2].to, 0.25);
  assert.deepEqual(depositCheck(deps.slice(0, 7)).gold.groups.map((g) => g.deposits), [2, 3, 2]);
  assert.equal(c.gold.meanGold, 0.5);
  assert.ok(c.site.groups[2].se >= Math.sqrt(6 * 1.6) / 12, 'never below the binomial error');
  assert.equal(depositCheck([]).all.index, null);
});

test('stats: win and hit index with a binomial range, and its comparison', () => {
  const ix = indexOf({ n: 100, obs: 30, exp: 25, v: 18 });
  assert.equal(ix.index, 1.2);
  assert.ok(Math.abs(ix.se - Math.sqrt(18) / 25) < 1e-12);
  assert.equal(indexOf({ n: 0, obs: 0, exp: 0, v: 0 }).index, null);
  assert.equal(compareIndex({ n: 100, obs: 40, exp: 25, v: 18 }, { n: 300, obs: 75, exp: 75, v: 55 }).verdict, 'better');
  assert.equal(compareIndex({ n: 100, obs: 26, exp: 25, v: 18 }, { n: 300, obs: 75, exp: 75, v: 55 }).verdict, 'same');
  assert.equal(compareIndex({ n: 10, obs: 9, exp: 2, v: 1.6 }, { n: 300, obs: 75, exp: 75, v: 55 }).verdict, 'few');
});

test('dashboard view: monitor health from its last report', () => {
  const now = T0;
  const at = (ms) => new Date(now - ms).toISOString();
  assert.equal(monitorHealth(null, now).level, 'warn');
  assert.equal(monitorHealth({ updated_at: at(60000), status: { running: true } }, now).level, 'ok');
  assert.equal(monitorHealth({ updated_at: at(10 * 60000), status: { running: true } }, now).level, 'bad');
  assert.match(monitorHealth({ updated_at: at(60000), status: { running: false, error: 'signed out?' } }, now).text, /signed out/);
  assert.equal(monitorHealth({ updated_at: at(60000), status: { running: true, pausedUntil: now + 60000 } }, now).level, 'warn');
  assert.equal(monitorHealth({ updated_at: at(60000), status: { running: true, cloudError: 'x' } }, now).level, 'warn');
  assert.equal(monitorHealth({ updated_at: at(60000), status: { running: true, errorStreak: 6, error: 'fetch failed' } }, now).level, 'warn');
  assert.equal(monitorHealth({ updated_at: at(60000), status: { running: true, disk: { total: 30e9, free: 17e9 } } }, now).level, 'ok');
  assert.match(monitorHealth({ updated_at: at(60000), status: { running: true, disk: { total: 30e9, free: 1.5e9 } } }, now).text, /disk is almost full: 1\.5 GB free of 30\.0 GB/);
});

test('dashboard page: its script parses', async () => {
  const { spawnSync } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../dashboard/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script type="module">([\s\S]*)<\/script>/)?.[1];
  assert.ok(script, 'module script found');
  const dir = await tmp();
  try {
    const file = join(dir, 'page.mjs');
    await writeFile(file, script);
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---- collector: history, revisits, page size, errors ----

/** A site whose history lists page by limit/offset, newest first, with an optional page size cap. */
function pagedSite({ upgrades = 0, cases = 0, stepMs = 30 * 60000, cap = Infinity, refuseOver = Infinity } = {}) {
  const site = { calls: [], ups: [], inv: [], feed: { liveDrops: [{ user: { id: '7' }, item: { marketName: 'W' } }] }, fail: null };
  for (let i = 0; i < upgrades; i++) site.ups.push(upRow(i, T0 - i * stepMs, 10, i % 4 === 0));
  for (let i = 0; i < cases; i++) site.inv.push(caseRow(1000 + i, T0 - i * stepMs, 'magnum', 9));
  site.getJson = async (path) => {
    site.calls.push(path);
    if (site.fail) throw site.fail;
    const [p, q] = path.split('?');
    const qs = new URLSearchParams(q ?? '');
    const limit = Number(qs.get('limit'));
    if (limit > refuseOver) throw new HttpError(400, p);
    const off = Number(qs.get('offset'));
    const page = (list) => ({ items: list.slice(off, off + Math.min(limit, cap)) });
    if (p === '/api/game/cases') return { cases: [{ id: '1', slug: 'magnum', price: '19' }] };
    if (p === '/api/live-drops') return site.feed;
    if (p === '/api/statistics') return { cases_opened: 1, upgrader_count: 1, online: 1 };
    if (/^\/api\/users\/[^/]+\/stats$/.test(p)) return { withdrawnAmount: 0, upgradesMade: site.ups.length, casesOpened: site.inv.length };
    if (p.startsWith('/api/game/upgrade/public-history/')) return page(site.ups);
    if (p.startsWith('/api/users/')) return page(site.inv);
    throw new HttpError(404, p);
  };
  return site;
}

function run(site, { budget, options = {}, initial } = {}) {
  let t = T0;
  const saved = [];
  const found = [];
  const events = [];
  let left = budget;
  const c = createCollector({
    getJson: async (p) => {
      if (--left === 0) c.stop();
      return site.getJson(p);
    },
    hashUser: async (id) => `h${id}`,
    saveRows: async (rows) => saved.push(...rows),
    saveFound: async (f) => found.push(f),
    saveVolume: async () => {},
    onEvent: (e) => events.push(e),
    now: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    initial,
    options: { gapMs: 1000, ...options },
  });
  return { c, saved, found, events, now: () => t, done: c.start() };
}

test('collector: reads a found player history back 7 days with larger pages when the site allows them', async () => {
  // 600 upgrades every 30 min = 12.5 days; 7 days = 337 rows.
  const site = pagedSite({ upgrades: 600, cases: 3 });
  const { c, saved, events, done } = run(site, { budget: 40 });
  await done;
  const ups = saved.filter((r) => r.kind === 'upgrade');
  assert.ok(site.calls.some((p) => p.includes('limit=100')), 'asked for 100 rows');
  assert.ok(events.some((e) => e.code === 'page-size' && /100/.test(e.message)));
  assert.equal(c.status().pageSize, 100);
  assert.ok(ups.length >= 330 && ups.length <= 337, `about 7 days of rows (${ups.length})`);
  assert.ok(ups.every((r) => r.ts >= T0 - 7 * 24 * 3600e3));
  assert.equal(new Set(ups.map((r) => r.id)).size, ups.length, 'no row twice');
  const offsets = site.calls.filter((p) => p.includes('public-history')).map((p) => Number(new URLSearchParams(p.split('?')[1]).get('offset')));
  assert.deepEqual(offsets.slice(0, 4), [0, 100, 200, 300], 'pages follow each other');
  assert.deepEqual(c.exportState().known.map((k) => k.id), ['7']);
  assert.equal(c.exportState().pageProbe, 'ok');
});

test('collector: falls back to 50-row pages when the site caps or refuses larger ones', async () => {
  for (const [opts, probe] of [[{ cap: 50 }, 'capped'], [{ refuseOver: 50 }, 'refused']]) {
    const site = pagedSite({ upgrades: 200, ...opts });
    const { c, done } = run(site, { budget: 12 });
    await done;
    assert.equal(c.status().pageSize, 50, probe);
    assert.equal(c.exportState().pageProbe, probe);
    const later = site.calls.filter((p) => p.includes('public-history')).slice(-1)[0];
    assert.match(later, /limit=50/);
  }
  // The decision is kept across restarts.
  const site = pagedSite({ upgrades: 10 });
  const { c, done } = run(site, { budget: 6, initial: { pageProbe: 'capped', pageSize: 50 } });
  await done;
  assert.ok(site.calls.filter((p) => p.includes('limit=')).every((p) => p.includes('limit=50')));
  assert.equal(c.status().pageSize, 50);
});

test('collector: revisits a known player after the revisit time, only for rows newer than the last seen', async () => {
  const site = pagedSite({ upgrades: 5 });
  site.feed = { liveDrops: [] };
  const initial = { profileProbed: true, known: [{ id: '7', seen: T0, revisited: T0 - 4 * 3600e3, newest: { upgrade: T0 - 2 * 30 * 60000, case: 0 }, deep: true, ctr: { upgrade: 3, case: 0 } }] };
  const { c, saved, done } = run(site, { budget: 6, initial });
  await done;
  // Rows 0 and 1 are newer than the last seen (row 2's time); nothing older comes back.
  assert.deepEqual(saved.filter((r) => r.kind === 'upgrade').map((r) => r.id).sort(), ['upgrade:0', 'upgrade:1']);
  assert.ok(c.exportState().known[0].revisited >= T0, 'marked as revisited');
  assert.ok(site.calls.includes('/api/users/7/stats'), 'not playing now: counters first');
  assert.ok(!site.calls.some((p) => p.includes('/inventory/history') && /offset=0\b/.test(p)), 'the case counter did not move, so that list is not checked for new rows');
  assert.deepEqual(c.exportState().known[0].ctr, { upgrade: 5, case: 0 });
});

const DAY_MS = 24 * 3600e3;
const quietPlayer = (id, played, revisited, ctr) => ({ id, seen: played, revisited, newest: { upgrade: played, case: played }, hist: { upgrade: null, case: null }, ctr });

test('collector: a quiet player whose counters did not move costs one request; a moved counter reads only its list', async () => {
  const site = pagedSite({ upgrades: 3, cases: 2 });
  site.feed = { liveDrops: [] };
  const still = run(site, { budget: 4, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16', known: [quietPlayer('q', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, { upgrade: 3, case: 2 })] } });
  await still.done;
  assert.equal(site.calls.at(-1), '/api/users/q/stats');
  assert.ok(!site.calls.some((p) => /history/.test(p)), 'no list read');
  assert.equal(still.c.status().counterChecks, true);

  site.calls.length = 0;
  const moved = run(site, { budget: 5, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16', known: [quietPlayer('q', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, { upgrade: 3, case: 1 })] } });
  await moved.done;
  assert.ok(site.calls.some((p) => p.includes('/api/users/q/inventory/history')), 'case list read');
  assert.ok(!site.calls.some((p) => p.includes('public-history')), 'upgrade list not read');
  assert.equal(moved.saved.filter((r) => r.kind === 'case').length, 2);
});

test('collector: the first counter check only sets the base', async () => {
  const site = pagedSite({ upgrades: 3 });
  site.feed = { liveDrops: [] };
  const { c, done } = run(site, { budget: 5, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16', known: [quietPlayer('q', T0 - 2 * DAY_MS, T0 - 7 * 3600e3)] } });
  await done;
  assert.ok(site.calls.includes('/api/users/q/stats'));
  assert.ok(!site.calls.some((p) => /history/.test(p)));
  assert.deepEqual(c.exportState().known[0].ctr, { upgrade: 3, case: 0 });
});

test('collector: cold tiers by recency, and the most overdue for its tier goes first', async () => {
  const site = pagedSite({ upgrades: 1 });
  site.feed = { liveDrops: [] };
  const ctr = { upgrade: 1, case: 0 };
  const known = [
    quietPlayer('stale', T0 - 10 * DAY_MS, T0 - 25 * 3600e3, ctr), // 24 h tier, 25 h ago: 1.04 times its interval
    quietPlayer('cold', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, ctr), // 6 h tier, 7 h ago: 1.17 times
    quietPlayer('later', T0 - 10 * DAY_MS, T0 - 20 * 3600e3, ctr), // 24 h tier, not due
  ];
  const { c, done } = run(site, { budget: 6, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16', known } });
  await done;
  const order = site.calls.filter((p) => p.endsWith('/stats')).map((p) => p.split('/')[3]);
  assert.deepEqual(order, ['cold', 'stale']);
  assert.equal(c.status().revisitsDue, 0);
});

test('collector: players who bet small and have not played for a day are checked half as often', async () => {
  const site = pagedSite({ upgrades: 1 });
  site.feed = { liveDrops: [] };
  const ctr = { upgrade: 1, case: 0 };
  const known = [
    { ...quietPlayer('small', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, ctr), bet: 20 }, // 6 h tier doubled: not due at 7 h
    { ...quietPlayer('big', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, ctr), bet: 500 },
    { ...quietPlayer('unknown', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, ctr) }, // no stake seen yet: the normal tier
  ];
  const { c, done } = run(site, { budget: 6, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16', known } });
  await done;
  const order = site.calls.filter((p) => p.endsWith('/stats')).map((p) => p.split('/')[3]);
  assert.deepEqual(order.sort(), ['big', 'unknown']);
  assert.equal(c.exportState().known.find((k) => k.id === 'small').bet, 20, 'kept across restarts');
});

test('collector: reports counters that said "no new play" when the list later shows some', async () => {
  const site = pagedSite({ upgrades: 3 });
  site.feed = { liveDrops: [] };
  const orig = site.getJson;
  let checks = 0;
  // The first check still shows the old counter although three rows are newer than the last seen.
  site.getJson = async (p) => (p.endsWith('/stats') && ++checks === 1 ? { upgradesMade: 0, casesOpened: 0 } : orig(p));
  const initial = { profileProbed: true, known: [quietPlayer('q', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, { upgrade: 0, case: 0 })] };
  const { c, events, done } = run(site, { budget: 7, initial, options: { revisitColdMs: 5000 } });
  await done;
  assert.ok(site.calls.some((p) => p.includes('public-history/q')), 'list read after the counter moved');
  const e = events.find((x) => x.code === 'counters');
  assert.ok(e && e.level === 'warn', 'reported');
  assert.match(e.message, /2 upgrade row/, 'the row from the check time itself is within the slack');
  assert.equal(c.status().counterMisses, 1);
});

test('collector: the feed is read less often while it brings no players to look at, and at once again when it does', async () => {
  const site = pagedSite({ upgrades: 1 });
  const feedTimes = [];
  let clock = () => 0;
  const orig = site.getJson;
  site.getJson = async (p) => {
    if (p === '/api/live-drops') {
      feedTimes.push(clock());
      // From the 7th read on, two players the monitor has not seen.
      if (feedTimes.length === 7) site.feed = { liveDrops: ['n1', 'n2'].map((id) => ({ user: { id }, item: { marketName: 'W' } })) };
    }
    return orig(p);
  };
  // Reads 1-6 show the same player: the first queues them (one player keeps 30 s), the rest add nobody.
  const r = run(site, { budget: 60, initial: { profileProbed: true } });
  clock = r.now;
  await r.done;
  const gaps = feedTimes.slice(1).map((x, i) => Math.round((x - feedTimes[i]) / 1000));
  const want = [30, 45, 68, 90, 90, 90, 30];
  assert.ok(gaps.length >= want.length, `feed read ${feedTimes.length} times`);
  // Turns are about a second long here, so a read can come a few seconds after it is due.
  want.forEach((w, i) => assert.ok(gaps[i] >= w && gaps[i] <= w + 4, `gap ${i + 1}: ${gaps[i]} s, want about ${w} s`));
  assert.ok([30_000, 45_000, 68_000, 90_000].includes(r.c.status().feedEveryMs));
});

test('collector: falls back to reading lists when stats lose their counters', async () => {
  const site = pagedSite({ upgrades: 2, cases: 1 });
  site.feed = { liveDrops: [] };
  const orig = site.getJson;
  site.getJson = async (p) => (p.endsWith('/stats') ? { withdrawnAmount: 1 } : orig(p));
  const initial = { profileProbed: true, known: [quietPlayer('q', T0 - 2 * DAY_MS, T0 - 7 * 3600e3, { upgrade: 0, case: 0 })] };
  const { c, events, done } = run(site, { budget: 6, initial });
  await done;
  assert.ok(events.some((e) => e.code === 'counters'));
  assert.equal(c.status().counterChecks, false);
  assert.ok(site.calls.some((p) => p.includes('public-history/q')) && site.calls.some((p) => p.includes('/api/users/q/inventory/history')));
});

test('collector: a run of failed turns is reported once, and so is the recovery', async () => {
  const site = pagedSite({ upgrades: 1 });
  site.fail = new Error('fetch failed');
  let calls = 0;
  const orig = site.getJson;
  site.getJson = async (p) => {
    if (++calls === 7) site.fail = null;
    return orig(p);
  };
  const { c, events, done } = run(site, { budget: 10, options: { errorStreak: 5 } });
  await done;
  const codes = events.map((e) => e.code);
  assert.equal(codes.filter((x) => x === 'errors').length, 1);
  assert.ok(codes.includes('recovered'));
  assert.equal(c.status().errorStreak, 0);
});

test('collector: HTTP 403 stops with a block reason', async () => {
  const site = pagedSite({ upgrades: 1 });
  site.fail = new HttpError(403, '/api/game/cases');
  const { c, events, done } = run(site, { budget: 50 });
  await done;
  assert.equal(c.status().stopReason, 'blocked');
  assert.equal(events.at(-1).code, 'blocked');
  assert.equal(site.calls.length, 1, 'nothing after the block');
});

// ---- alerts ----

test('alerts: request format per service', () => {
  const d = alertRequest('https://discord.com/api/webhooks/1/abc', 'T', 'M');
  assert.deepEqual(d, { url: 'https://discord.com/api/webhooks/1/abc', body: { content: 'T\nM' } });
  const t = alertRequest('https://api.telegram.org/bot123:XYZ/sendMessage?chat_id=-100', 'T', 'M');
  assert.deepEqual(t, { url: 'https://api.telegram.org/bot123:XYZ/sendMessage', body: { chat_id: '-100', text: 'T\nM' } });
  const n = alertRequest('https://ntfy.sh/my-topic', 'T', 'M');
  assert.deepEqual(n, { url: 'https://ntfy.sh/', body: { topic: 'my-topic', title: 'T', message: 'M', priority: 4 } });
  const o = alertRequest('https://example.test/hook', 'T', 'M');
  assert.deepEqual(o.body, { title: 'T', text: 'M' });
});

test('alerts: the same problem is sent at most once per quiet time, unless forced; failures do not throw', async () => {
  let t = T0;
  const sent = [];
  const okFetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(null, { status: 204 });
  };
  const n = createNotifier({ fetch: okFetch, url: 'https://ntfy.sh/x', now: () => t, log: () => {} });
  assert.equal(await n.send('paused', 'T', 'a'), true);
  assert.equal(await n.send('paused', 'T', 'b'), false);
  assert.equal(await n.send('login', 'T', 'c'), true);
  assert.equal(await n.send('paused', 'T', 'd', { force: true }), true);
  t += 31 * 60000;
  assert.equal(await n.send('paused', 'T', 'e'), true);
  assert.deepEqual(sent.map((b) => b.message), ['a', 'c', 'd', 'e']);
  const offline = async () => {
    throw new Error('offline');
  };
  assert.equal(await createNotifier({ fetch: offline, url: 'https://ntfy.sh/x', log: () => {}, retryMs: 0 }).send('x', 'T', 'M'), false);
  // A network error or a server error gets one more try.
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    return new Response(null, { status: 200 });
  };
  assert.equal(await createNotifier({ fetch: flaky, url: 'https://ntfy.sh/x', log: () => {}, retryMs: 0 }).send('x', 'T', 'M'), true);
  assert.equal(calls, 2);
  let refused = 0;
  const bad = async () => ((refused++), new Response(null, { status: 400 }));
  assert.equal(await createNotifier({ fetch: bad, url: 'https://ntfy.sh/x', log: () => {}, retryMs: 0 }).send('x', 'T', 'M'), false);
  assert.equal(refused, 1, 'a refused request is not tried again');
  assert.equal(await createNotifier({ fetch: offline, url: null }).send('x', 'T', 'M'), false);
});

test('monitor: alerts on a stop, confirms alert setup once, and reports a restart after a hard kill', async () => {
  const dir = await tmp();
  try {
    let t = T0;
    const clock = { now: () => t, advance: (ms) => (t += ms) };
    const w = fakeWorld(() => t);
    const alerts = [];
    const env = { ...ENV, DATA_DIR: dir, ALERT_URL: 'https://ntfy.sh/pulse-test' };
    let m;
    const make = async (budget) => {
      let left = budget;
      m = await createMonitor({
        env,
        fetch: async (url, init) => {
          if (String(url).startsWith('https://ntfy.sh/')) {
            alerts.push(JSON.parse(init.body));
            return new Response(null, { status: 200 });
          }
          if (!String(url).includes('supabase.test') && --left === 0) m.stop();
          return w.fetch(url, init);
        },
        version: 'test',
        log: () => {},
        now: clock.now,
        sleep: async (ms) => clock.advance(ms),
      });
      return m;
    };
    await (await make(6)).run();
    assert.equal(w.db.private.alert_url, 'https://ntfy.sh/pulse-test', 'the watchdog gets the URL');
    assert.equal(alerts.filter((a) => /set up/.test(a.title)).length, 1, 'setup message once');
    // No shutdown(): like a killed container. The next start says so, and setup is not sent again.
    await (await make(6)).run();
    assert.ok(alerts.some((a) => /without shutting down/.test(a.message)));
    assert.equal(alerts.filter((a) => /set up/.test(a.title)).length, 1);
    await m.shutdown();
    // The login dies: an error event and an alert.
    w.refreshTokens.clear();
    w.access.clear();
    t += 20 * 60000;
    await make(50);
    assert.match((await m.run()).error, /login/);
    assert.ok(alerts.some((a) => /refused the account/.test(a.message)));
    assert.ok(w.db.events.some((e) => e.code === 'login'));
    // A crash is remembered and logged on the next start.
    await m.shutdown({ crash: 'TypeError: boom' });
    w.refreshTokens.add('again');
    env.CASER_REFRESH_TOKEN = 'again';
    await (await make(4)).run();
    assert.ok(w.db.events.some((e) => e.code === 'restarted' && /boom/.test(e.message)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('collector: players playing now are revisited first and often, quiet ones rarely', async () => {
  const site = pagedSite({ upgrades: 3 });
  site.feed = { liveDrops: [] };
  const M = 60000;
  const initial = {
    profileProbed: true,
    known: [
      { id: 'quiet', seen: T0 - 2 * 24 * 3600e3, revisited: T0 - 3600e3, newest: { upgrade: T0 - 2 * 24 * 3600e3, case: 0 }, hist: { upgrade: null, case: null } },
      { id: 'warm', seen: T0 - 3600e3, revisited: T0 - 40 * M, newest: { upgrade: T0 - 2 * 3600e3, case: 0 }, hist: { upgrade: null, case: null }, ctr: { upgrade: 0, case: 0 } },
      { id: 'hot', seen: T0 - 3600e3, revisited: T0 - 15 * M, newest: { upgrade: T0 - 10 * M, case: 0 }, hist: { upgrade: null, case: null } },
    ],
  };
  const { c, done } = run(site, { budget: 12, initial });
  await done;
  const order = site.calls.filter((p) => p.includes('public-history')).map((p) => p.split('/').pop().split('?')[0]);
  assert.deepEqual(order.slice(0, 2), ['hot', 'warm'], 'playing now first, then recently');
  assert.ok(!order.includes('quiet'), 'not due yet');
  assert.equal(c.status().activeNow, 2, 'hot, and warm once its revisit found a row from now');
  assert.equal(c.exportState().profileProbed, true);
});

test('collector: probes profile field names once, and a refused profile does not stop it', async () => {
  const site = pagedSite({ upgrades: 1 });
  site.feed = { liveDrops: [] };
  const orig = site.getJson;
  site.getJson = async (p) => {
    if (/^\/api\/users\/[^/]+$/.test(p)) return { user: { id: '7', nickname: 'secret-name', lastSeenAt: '2026-11-14T12:00:00Z' }, online: true };
    if (/\/stats$/.test(p)) throw new HttpError(403, p);
    return orig(p);
  };
  const initial = { known: [{ id: '7', seen: T0, revisited: T0, newest: { upgrade: T0, case: 0 }, deep: true }] };
  const { c, events, done } = run(site, { budget: 8, initial });
  await done;
  const e = events.find((x) => x.code === 'profile-fields');
  assert.ok(e, 'reported');
  assert.match(e.message, /user\.lastSeenAt/);
  assert.match(e.message, /online/);
  assert.ok(!e.message.includes('secret-name'), 'names only, never values');
  assert.match(e.message, /HTTP 403/);
  assert.equal(c.status().stopReason, null, '403 on the probe does not stop the collector');
  assert.equal(events.filter((x) => x.code === 'profile-fields').length, 1, 'once');
  assert.deepEqual(fieldNames({ a: 1, b: { c: 2 }, d: [1] }), ['a', 'b.c', 'd']);
});

test('collector: history waits while other work has turns, then reads, and resumes after a restart', async () => {
  const site = pagedSite({ upgrades: 600, cases: 3 });
  site.feed = { liveDrops: Array.from({ length: 12 }, (_, i) => ({ user: { id: `p${i}` }, item: { marketName: 'W' } })) };
  const deepCalls = () => site.calls.filter((p) => p.includes('public-history') && !/offset=0/.test(p));
  // Followed players always have work: history gets no turn.
  const busy = run(site, { budget: 60, options: { profileEveryMs: 1 }, initial: { profileProbed: true } });
  await busy.done;
  const histPages = (s) => s.known.reduce((n, k) => n + (k.hist.upgrade?.pages ?? 0) + (k.hist.case?.pages ?? 0), 0);
  assert.equal(histPages(busy.c.exportState()), 0, 'no history pages while follows are busy');
  site.calls.length = 0;
  // After a restart nobody is followed and nobody is due: history reads.
  site.feed = { liveDrops: [] };
  const quiet = run(site, { budget: 30, initial: JSON.parse(JSON.stringify(busy.c.exportState())) });
  await quiet.done;
  const n = deepCalls().length;
  assert.ok(n >= 10, `history pages read once nothing else waits (${n})`);
  const state = quiet.c.exportState();
  const p0 = state.known.find((k) => k.hist.upgrade && k.hist.upgrade.offset >= 100);
  assert.ok(p0, 'progress is saved');
  // A restart picks up where it stopped instead of starting over or forgetting.
  site.calls.length = 0;
  const second = run(site, { budget: 20, initial: JSON.parse(JSON.stringify(state)) });
  await second.done;
  const resumed = deepCalls().find((p) => p.includes(`/${p0.id}?`));
  assert.ok(resumed, 'its history is read again after the restart');
  assert.equal(Number(new URLSearchParams(resumed.split('?')[1]).get('offset')), p0.hist.upgrade.offset);
});

test('collector: a known player shown in the feed again is not found again: their new rows are new play', async () => {
  const site = pagedSite({ upgrades: 4 }); // rows at T0, T0 - 30 min, ...; the feed shows player 7
  const initial = {
    profileProbed: true,
    rescanKey: 'custom-cases-2026-11-16',
    known: [{ id: '7', seen: T0 - 3 * 3600e3, revisited: T0, newest: { upgrade: T0 - 60 * 60000, case: 0 }, hist: { upgrade: null, case: null } }],
  };
  const { saved, found, done } = run(site, { budget: 5, initial });
  await done;
  const mine = saved.filter((r) => r.kind === 'upgrade');
  assert.equal(mine.length, 2, 'only the rows newer than the last seen');
  assert.ok(mine.every((r) => !r.back), 'not history, so where the player was found stays put');
  // The read ends at the win the feed showed: the time of the look is saved, so the rows around it are left out.
  assert.equal(found.length, 1);
  assert.equal(found[0].u, 'h7');
  assert.ok(found[0].ts >= T0 && found[0].ts >= Math.max(...mine.map((r) => r.ts)), 'the look comes after the rows it read');
});

test('collector: a player the feed shows for the first time is not saved as found again', async () => {
  const site = pagedSite({ upgrades: 4 });
  const { saved, found, done } = run(site, { budget: 5, initial: { profileProbed: true, rescanKey: 'custom-cases-2026-11-16' } });
  await done;
  assert.ok(saved.some((r) => r.kind === 'upgrade' && r.back), 'the first look is history');
  assert.equal(found.length, 0);
});

test('collector: a known player shown again after more play than a re-look reads is found again', async () => {
  // 30 rows a minute apart, pages of 50 at most: last seen 3 h ago, so the re-look cannot reach it in 2 pages.
  const site = pagedSite({ upgrades: 400, stepMs: 60000 });
  const initial = {
    profileProbed: true,
    rescanKey: 'custom-cases-2026-11-16',
    pageProbe: 'capped',
    known: [{ id: '7', seen: T0 - 5 * 3600e3, revisited: T0, newest: { upgrade: T0 - 300 * 60000, case: 0 }, hist: { upgrade: null, case: null } }],
  };
  const { saved, done } = run(site, { budget: 6, initial, options: { relookPages: 2 } });
  await done;
  const mine = saved.filter((r) => r.kind === 'upgrade');
  assert.equal(mine.length, 100, 'two pages read');
  assert.ok(mine.every((r) => r.back), 'incomplete: history, so the play around the win is left out');
});

test('collector: a player playing now whose last check found nothing is checked through counters', async () => {
  const site = pagedSite({ upgrades: 3 });
  site.feed = { liveDrops: [] };
  const M = 60000;
  const ctr = { upgrade: 3, case: 0 };
  const initial = {
    profileProbed: true,
    rescanKey: 'custom-cases-2026-11-16',
    known: [
      // Last row 20 min ago, checked 15 min ago: probably stopped. Counters unchanged: one request.
      { id: 'stopped', seen: T0 - 3600e3, revisited: T0 - 15 * M, newest: { upgrade: T0 - 20 * M, case: 0 }, hist: { upgrade: null, case: null }, ctr },
      // Last row 5 min ago: read at once, no counter request.
      { id: 'playing', seen: T0 - 3600e3, revisited: T0 - 11 * M, newest: { upgrade: T0 - 5 * M, case: 0 }, hist: { upgrade: null, case: null }, ctr },
    ],
  };
  const { done } = run(site, { budget: 8, initial });
  await done;
  const of = (id) => site.calls.filter((p) => p.includes(`/${id}/`) || p.includes(`/${id}?`));
  assert.deepEqual(of('stopped'), ['/api/users/stopped/stats']);
  assert.ok(!of('playing').some((p) => p.endsWith('/stats')), 'no counter check for a player with a fresh row');
  assert.ok(of('playing').some((p) => p.includes('public-history/playing')));
});

test('collector: a state saved before 1.4 reads recent players history again', async () => {
  const site = pagedSite({ upgrades: 600 });
  site.feed = { liveDrops: [] };
  const initial = {
    profileProbed: true,
    known: [
      { id: 'old', seen: T0 - 9 * 24 * 3600e3, revisited: T0, newest: { upgrade: T0 - 9 * 24 * 3600e3, case: 0 }, deep: true },
      { id: 'recent', seen: T0, revisited: T0, newest: { upgrade: T0 - 3600e3, case: 0 }, deep: true },
    ],
  };
  const { c, done } = run(site, { budget: 4, initial });
  await done;
  const hist = site.calls.filter((p) => p.includes('public-history'));
  assert.ok(hist.length && hist.every((p) => p.includes('/recent?')), 'only the player who played in the last 7 days');
  assert.match(hist[0], /offset=50\b/);
  assert.equal(c.exportState().known.find((k) => k.id === 'old').hist.upgrade, null);
});

test('view: drop-line colours per window, and the thirds by cheap-colour share', async () => {
  const { feedReport } = await import('../dashboard/view.js');
  const spec = { from: T0, to: T0 + 6 * 600000, window: 600000 };
  const rows = [0, 1, 2, 3, 4, 5].map((i) => ({ bucket: T0 + i * 600000, seen: 20, span: '30', elapsed: 600000, red: 20 - i * 3, purple: i * 3, up: 5, value: 100 }));
  const res = [0, 1, 2, 3, 4, 5].map((i) => ({ start: T0 + i * 600000, index: { n: 100, obs: 50 - i * 3, exp: 50, se: 0.1, index: (50 - i * 3) / 50 } }));
  const f = feedReport(rows, spec, { upgrade: { windows: res }, case: { windows: [] } }, T0 + 6 * 600000, T0 + 6 * 600000);
  assert.equal(f.windows.length, 6);
  assert.equal(f.windows[0].perMin, 3);
  assert.equal(f.windows[5].low, 15 / 20);
  const same = f.check.upgrade[0];
  assert.equal(same.windows, 6);
  assert.ok(same.thirds[0].index.index > same.thirds[2].index.index, 'more cheap colours, fewer wins here');
  assert.ok(same.z < 0);
  assert.equal(f.check.upgrade[1].windows, 5, 'the next window exists for all but the last');
  assert.equal(f.check.case[0].windows, 0);
});

test('tailCounts: windows beyond 2 and 3 standard errors on each side, against chance', () => {
  const zs = [-3.4, -2.5, -2, -1.9, 0, 0.4, 2.1, 3, 3.2, ...Array(991).fill(0)];
  const t = tailCounts(zs.map((z) => ({ z })));
  assert.equal(t.windows, 1000);
  assert.deepEqual(t.levels.map((l) => [l.z, l.low, l.high]), [[2, 3, 3], [3, 1, 2]]);
  assert.ok(Math.abs(t.levels[0].expected - 22.75) < 0.05, 'one tail beyond 2: 2.28% of windows');
  assert.ok(Math.abs(t.levels[1].expected - 1.35) < 0.01, 'one tail beyond 3: 0.135% of windows');
  assert.deepEqual(tailCounts([]), { windows: 0, levels: [{ z: 2, low: 0, high: 0, expected: 0 }, { z: 3, low: 0, high: 0, expected: 0 }] });
});

test('arrivalShare: share of rows earlier windows had at the same age, 24-hour reference first', () => {
  const arr = {
    upgrade_12: { windows: 12, present: '600', final: '1000', p10: 0.4, p90: 0.86 },
    upgrade_24: { windows: 3, present: 300, final: 800, p10: 0.3, p90: 0.5 },
    case_12: { windows: 5, present: 500, final: 600 },
    case_24: { windows: 12, present: 450, final: 900, p10: null, p90: null },
  };
  const up = arrivalShare(arr, 'upgrade', 477);
  assert.equal(up.hours, 12, 'too few windows have 24 hours yet, so the 12-hour reference is used');
  assert.equal(up.share, 0.6);
  assert.equal(up.windows, 12);
  assert.deepEqual([up.p10, up.p90], [0.4, 0.86]);
  assert.equal(up.expected, 795, '477 rows at 60% may end near 795');
  const cs = arrivalShare(arr, 'case', 0);
  assert.equal(cs.hours, 24);
  assert.equal(cs.share, 0.5);
  assert.equal(cs.expected, null, 'no rows, no scaled estimate');
  assert.equal(cs.p10, null);
  assert.equal(arrivalShare({ upgrade_12: { windows: 5, present: 1, final: 2 } }, 'upgrade', 10), null, 'under 6 windows: not measured');
  assert.equal(arrivalShare({ upgrade_12: { windows: 8, present: 0, final: 0 } }, 'upgrade', 10), null);
  assert.equal(arrivalShare(null, 'upgrade', 10), null);
});

test('collector: over the known cap, players never seen playing are forgotten before players with rows', async () => {
  const k = (id, seen, upgrade) => ({ id, seen, revisited: T0, newest: { upgrade, case: 0 }, hist: { upgrade: null, case: null } });
  const known = [k('old-player', T0 - 5 * HOUR, T0 - 5 * HOUR), k('new-idle', T0 - HOUR, 0), k('old-idle', T0 - 6 * HOUR, 0), k('new-player', T0 - HOUR, T0 - HOUR)];
  const c = createCollector({
    getJson: async () => { c.stop(); return {}; }, hashUser: async (id) => id, saveRows: async () => {}, saveVolume: async () => {},
    initial: { known, profileProbed: true }, now: () => T0, sleep: async () => {}, options: { knownMax: 2 },
  });
  await c.start();
  assert.deepEqual(c.exportState().known.map((x) => x.id).sort(), ['new-player', 'old-player']);
});

test('online chart: fine buckets aligned to the range, gaps filled, stalled steps kept', () => {
  const now = Date.UTC(2026, 10, 26, 15, 7);
  const spec = rangeSpec('3d', now, 30);
  assert.equal(spec.online.bucket, 15 * 60000);
  assert.equal(spec.online.from % spec.online.bucket, 0);
  assert.ok(spec.online.to > now && spec.online.to - now <= spec.online.bucket);
  const rows = onlineSeries([{ bucket: String(spec.online.from + spec.online.bucket), samples: 13, online: 7759.2, online_min: 7533, online_max: 8200, stalled: 13 }], spec.online);
  assert.equal(rows.length, (spec.online.to - spec.online.from) / spec.online.bucket);
  assert.equal(rows[0].online, null);
  assert.deepEqual(rows[1], { bucket: spec.online.from + spec.online.bucket, samples: 13, online: 7759.2, min: 7533, max: 8200, stalled: 13 });
});

test('players: a window made by a few players is greyed out and a lopsided one gets a wider range', () => {
  const T = 1_800_000_000_000;
  // pl rows: [bucket, kind (0 upgrade, 1 case), player, n, observed, expected]
  const one = [[T, 1, 'aaaa', 300, 0, 100]];
  assert.deepEqual(windowPlayers(one, 'case', T, T + 300000), { players: 1, ss: 10000, top: 300, n: 300 });
  assert.equal(windowPlayers(one, 'upgrade', T, T + 300000).players, 0, 'other kind is not counted');
  assert.equal(windowPlayers(one, 'case', T + 300000, T + 600000).players, 0, 'other window is not counted');
  assert.equal(windowPlayers(undefined, 'case', T, T + 1), null, 'an old report without players');

  const ix = { n: 304, obs: 6, exp: 100, v: 60, index: 0.06, se: Math.sqrt(60) / 100, ci: [0, 0.2] };
  assert.equal(clusterIndex(ix, windowPlayers(one, 'case', T, T + 300000)).thin, true, 'one player is thin');
  assert.equal(clusterIndex(ix, null).thin, false, 'no player data keeps the index as it was');
  assert.equal(againstNormal(clusterIndex(ix, windowPlayers(one, 'case', T, T + 300000))).strength, 'few');

  // 6 players, one of them most of the window: the clustered range is wider than the per-row one.
  const six = [[T, 1, 'a', 250, 10, 100], ...['b', 'c', 'd', 'e', 'f'].map((u) => [T, 1, u, 10, 4, 4])];
  const c = clusterIndex({ n: 300, obs: 30, exp: 120, v: 60, index: 0.25, se: Math.sqrt(60) / 120, ci: [0.1, 0.4] }, windowPlayers(six, 'case', T, T + 300000));
  assert.equal(c.thin, false);
  assert.equal(c.players, 6);
  assert.ok(c.se > Math.sqrt(60) / 120 * 3, 'the lopsided player widens the range');
  assert.ok(c.ci[1] - c.ci[0] > 0.4 - 0.1);

  // An even window keeps the per-row range.
  const even = ['a', 'b', 'c', 'd', 'e', 'f'].map((u) => [T, 1, u, 50, 17, 17.5]);
  const e = clusterIndex({ n: 300, obs: 102, exp: 105, v: 70, index: 102 / 105, se: Math.sqrt(70) / 105, ci: [0.8, 1.1] }, windowPlayers(even, 'case', T, T + 300000));
  assert.equal(e.se, Math.sqrt(70) / 105);
  assert.equal(MIN_WINDOW_PLAYERS, 5);
});

test('luck: players per bin of return per 1, with totals and the middle player', () => {
  const data = { min_rows: 10, kinds: [
    { kind: 'all', players: 6, few: 4, bins: [
      { bin: 0, players: '3', n: 90, x: 3000, y: 100, up: 0, sg: [1, 2, 0, 0, 0], wg: [3, 0, 0, 0, 0] },
      { bin: 9, players: 2, n: 40, x: 2000, y: 1900, up: 0, sg: [0, 1, 1, 0, 0], wg: [0, 2, 0, 0, 0] },
      { bin: 22, players: 1, n: 12, x: 500, y: 9000, up: 1, sg: [0, 1, 0, 0, 0], wg: [0, 0, 1, 0, 0] },
    ] },
    { kind: 'case', players: 0, few: 1, bins: [] },
  ] };
  const r = luckReport(data, 'all');
  assert.equal(r.bins.length, LUCK_BINS.length);
  assert.equal(r.bins[0].players, 3, 'numbers sent as strings are read');
  assert.equal(r.bins[5].players, 0, 'empty bins are kept');
  assert.deepEqual([r.bins[22].lo, r.bins[22].hi], [5, null]);
  assert.deepEqual([r.total.players, r.total.x, r.total.y, r.total.up, r.few], [6, 5500, 11000, 1, 4]);
  assert.deepEqual(r.total.sg, [1, 4, 1, 0, 0]);
  assert.deepEqual(r.total.wg, [3, 2, 1, 0, 0]);
  assert.equal(r.median.bin, 0, 'the 3rd of 6 players sits in the first bin');
  const c = luckReport(data, 'case');
  assert.equal(c.total.players, 0);
  assert.equal(c.median, null);
  assert.equal(luckReport(null).total.players, 0);
});

test('luck: an answer from the 6-hour totals has a stake minimum and no biggest wins', () => {
  const r = luckReport({ min_staked: 1000, since: 1_762_516_800_000, kinds: [{ kind: 'all', players: 2, few: 5, bins: [{ bin: 9, players: 2, x: 5000, y: 4600, up: 0, sg: [0, 0, 2, 0, 0] }] }] });
  assert.equal(r.long, true);
  assert.equal(r.minStaked, 1000);
  assert.equal(r.minRows, null);
  assert.equal(r.since, 1_762_516_800_000);
  assert.deepEqual(r.total.wg, [0, 0, 0, 0, 0]);
  assert.equal(r.bins[9].n, 0);
  assert.equal(luckReport({ min_rows: 10, kinds: [] }).long, false);
});

test('luck: a detailed long answer reads like a raw one, and says where details start and whether it is after-found', () => {
  const T = 1_764_460_800_000;
  const r = luckReport({ min_rows: 10, min_staked: null, since: T, detail_since: T, after_only: true, kinds: [{ kind: 'all', players: 1, few: 0, bins: [{ bin: 12, players: 1, n: 30, x: 100, y: 120, up: 1, sg: [0, 1, 0, 0, 0], wg: [0, 1, 0, 0, 0] }] }] });
  assert.equal(r.long, false, 'with row counts it filters by rows and has biggest wins');
  assert.equal(r.minRows, 10);
  assert.equal(r.detailSince, T);
  assert.equal(r.afterOnly, true);
  assert.deepEqual(r.total.wg, [0, 1, 0, 0, 0]);
});

test('windowBands: wins against normal per chance group, clustered by player, only inside the window', () => {
  const T = T0;
  const rows = [];
  // 10 players with 10%-ish upgrades: 10 each, 2 wins where 1.6 are normal; and the same in band b.
  for (let p = 0; p < 10; p++) {
    rows.push([T, 'a', `p${p}`, 10, 2, 1.6, 1.44]);
    rows.push([T, 'b', `p${p}`, 10, 2, 1.6, 1.44]);
  }
  // A 50% band with only 3 players: too few to judge.
  for (let p = 0; p < 3; p++) rows.push([T, 'e', `q${p}`, 20, 10, 10, 5]);
  // Outside the window: ignored.
  rows.push([T + 300000, 'c', 'x', 100, 100, 20, 16]);
  const out = windowBands(rows, T, T + 300000);
  assert.deepEqual(out.map((b) => b.band), WINDOW_BANDS.map(([b]) => b));
  const low = out[0];
  assert.equal(low.n, 200);
  assert.equal(low.players, 10, 'a and b are one group; a player in both counts once');
  assert.ok(Math.abs(low.index - 1.25) < 1e-9);
  assert.ok(low.z > 0 && low.strength !== 'few');
  assert.equal(out[1].n, 0, 'the row outside the window is not counted');
  assert.equal(out[1].strength, 'few');
  assert.equal(out[3].strength, 'few', 'under 5 players');
  assert.equal(windowBands(undefined, T, T + 1), null, 'an old report without pb5');
});
