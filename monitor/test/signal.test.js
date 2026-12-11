import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normals, cellCounts, seriesFromCells, windowCheck, evaluate, message, lagFromSample, createSignal, compactCells } from '../src/signal.js';

const SLOT = 30 * 60000;
const start = Date.parse('2026-11-27T00:00:00Z');

/**
 * Case cells for `slots` half hours: 10 players, 100 opens each per slot, usual rate 0.3. Blocks of 4 slots
 * alternate high and low (hits move together window to window). `lucky` puts the whole swing on 3 players.
 */
function caseCells(slots, { lucky = false, highLast = true } = {}) {
  const cells = [];
  for (let i = 0; i < slots; i++) {
    const high = i === slots - 1 ? highLast : Math.floor(i / 4) % 2 === 1;
    for (let p = 0; p < 10; p++) {
      const swing = lucky ? (p < 3 ? (high ? 20 : -6) : 0) : high ? 6 : -2;
      cells.push({ slot: start + i * SLOT, kind: 'case', u: `p${p}`, band: '', phase: -1, slug: 'c1', n: 100, x: 1000, y: 950, nw: 0, w: 0, pe: 0, pe2: 0, hits: 30 + swing });
    }
  }
  return cells;
}

test('signal: normals and per-cell counts as the database computes them', () => {
  const cells = [
    { kind: 'case', slug: 'a', n: 80, hits: 20 },
    { kind: 'case', slug: 'b', n: 20, hits: 20 },
    { kind: 'case', slug: '', n: 50, hits: 50 },
  ];
  const norm = normals(cells, [{ band: 'b', phase: 1, w: 30, ew: 20 }]);
  // Overall rate 40/100; a: (20 + 20 * 0.4) / (80 + 20).
  assert.equal(norm.q.get('a'), 0.28);
  assert.equal(norm.q.get('b'), (20 + 8) / 40);
  assert.equal(cellCounts({ kind: 'case', slug: '', n: 5, hits: 1 }, norm), null);
  const up = cellCounts({ kind: 'upgrade', band: 'b', phase: 1, nw: 10, w: 3, pe: 2, pe2: 0.5 }, norm);
  assert.equal(up.e, 2 * 40 / 30);
  assert.equal(up.v, (40 / 30) * 2 - (40 / 30) ** 2 * 0.5);
  assert.equal(cellCounts({ kind: 'upgrade', band: 'z', phase: 0, nw: 0, w: 0, pe: 0, pe2: 0 }, norm), null);
});

test('signal: series per half hour carry stake and return for the money check', () => {
  const cells = caseCells(3);
  const s = seriesFromCells(cells, normals(cells, []));
  assert.equal(s.length, 3);
  assert.equal(s[0].nh, 1000);
  assert.equal(s[0].sx, 10000);
  assert.equal(s[0].sy, 9500);
});

test('signal: a window carried by its 3 luckiest players does not count without them', () => {
  const cells = caseCells(2, { lucky: true });
  const w = windowCheck(cells, normals(cells, []), 'case', start + SLOT, start + 2 * SLOT);
  assert.equal(w.players, 10);
  assert.ok(w.z > 1);
  assert.equal(w.rest.players, 7);
  assert.ok(w.rest.z < 1, "without them the window is not high");
});

test('signal: cells summed over players before the window give the same reading as per-player cells', () => {
  const ups = [];
  for (let i = 0; i < 61; i++) for (let p = 0; p < 8; p++) {
    ups.push({ slot: start + i * SLOT, kind: 'upgrade', u: `p${p}`, band: p % 2 ? 'a' : 'b', phase: p % 3, slug: null, n: 0, x: 50, y: 48, nw: 10, w: 3 + ((i >> 2) % 2) * 2 + (p === 0 ? 1 : 0), pe: 3, pe2: 0.9, hits: 0 });
    // An upgrade cell without counted rows still carries stake and return.
    if (p === 0) ups.push({ slot: start + i * SLOT, kind: 'upgrade', u: 'q', band: 'a', phase: 0, slug: null, n: 0, x: 7, y: 5, nw: 0, w: 0, pe: 1, pe2: 0.2, hits: 0 });
  }
  const cells = caseCells(61).concat(ups);
  const cal = [{ band: 'a', phase: 0, w: 30, ew: 20 }];
  const settled = start + 61 * SLOT;
  const small = compactCells(cells, start + 60 * SLOT);
  assert.ok(small.length < cells.length / 2);
  for (const kind of ['case', 'upgrade']) {
    const a = evaluate(cells, cal, kind, settled, settled);
    const b = evaluate(small, cal, kind, settled, settled);
    assert.equal(b.state, a.state);
    assert.ok(Math.abs(b.p.r - a.p.r) < 1e-9);
    assert.ok(Math.abs(b.w.z - a.w.z) < 1e-9);
    assert.equal(b.w.rest.players, a.w.rest.players);
  }
  assert.deepEqual(compactCells(small, start + 60 * SLOT), small);
});

test('signal: green when hits carry and the window is high without its top players; closed when it is not', () => {
  const settled = start + 60 * SLOT;
  const open = evaluate(caseCells(60), [], 'case', settled, settled + 10 * 60000);
  assert.equal(open.p.verdict, 'carry');
  assert.equal(open.state, 'open');
  assert.ok(open.nextZ > 0);
  assert.equal(open.ageMin, 10);
  assert.equal(evaluate(caseCells(60, { highLast: false }), [], 'case', settled, settled).state, 'closed');
  assert.equal(evaluate(caseCells(60, { lucky: true }), [], 'case', settled, settled).state, 'closed');
  // Too little history: the state does not change.
  assert.equal(evaluate(caseCells(10), [], 'case', start + 10 * SLOT, start + 10 * SLOT).state, 'unknown');
});

test('signal: messages only on a change, with the money line and the delay', () => {
  const settled = start + 60 * SLOT;
  const cur = evaluate(caseCells(60), [], 'case', settled, settled + 40 * 60000);
  const m = message('closed', cur);
  assert.equal(m.code, 'signal-case-open');
  assert.equal(m.title, 'Cases: more hits than usual');
  assert.match(m.text, /without the 3 luckiest/);
  assert.match(m.text, /players got back 0\.950 per 1/);
  assert.match(m.text, /Read 40 min after the window ended/);
  assert.equal(message('open', cur), null);
  const closed = { ...cur, state: 'closed' };
  const c = message('open', closed, { openedAt: start + 58 * SLOT });
  assert.equal(c.title, 'Cases: back to normal');
  assert.match(c.text, /Started 05:00/);
  assert.equal(message(undefined, closed), null);
  assert.equal(message('open', { ...cur, state: 'unknown' }), null);
});

test('signal: arrival lag from a sample of rows', () => {
  assert.deepEqual(lagFromSample([]), { rows: 0 });
  const rows = Array.from({ length: 10 }, (_, i) => ({ ts: 0, added: (i + 1) * 60000 }));
  assert.deepEqual(lagFromSample(rows), { rows: 10, p50: 6 * 60000, p80: 9 * 60000 });
});

test('signal: the running check reads once per settled window and sends open, then over', async () => {
  let cells = caseCells(60);
  let t = start + 60 * SLOT + 31 * 60000; // 30 min default lag: the last full window is the one ending at slot 60
  const sent = [];
  const events = [];
  const cloud = {
    select: async (path) => (path.includes('monitor_rows') ? [] : []),
    selectAll: async () => cells,
  };
  const state = {};
  const s = createSignal({ cloud, notifier: { send: async (code, title) => sent.push(title) }, state, persist: () => {}, event: (e) => events.push(e), now: () => t, kinds: ['case'] });
  await s.tick();
  assert.deepEqual(sent, ['Cases: more hits than usual']);
  assert.equal(state.signal.case.state, 'open');
  assert.equal(state.signal.case.openedAt, start + 59 * SLOT);
  await s.tick(); // same window: nothing new
  assert.equal(sent.length, 1);
  // The next window is back to normal.
  cells = cells.concat(caseCells(61, { highLast: false }).filter((c) => c.slot === start + 60 * SLOT));
  t += SLOT;
  await s.tick();
  assert.deepEqual(sent, ['Cases: more hits than usual', 'Cases: back to normal']);
  assert.equal(state.signal.case.state, 'closed');
  assert.equal(events.length, 2);
});

test('signal: with earlyMs the newest window is read 20 minutes after it ends, not when it has settled', async () => {
  const cells = caseCells(60);
  const end = start + 60 * SLOT;
  // Rows take 2 hours to arrive: settled is 2 hours back, so the high last window would wait that long.
  const slow = Array.from({ length: 300 }, (_, i) => ({ ts: 0, added: 2 * 3600000 + i }));
  const late = evaluate(cells, [], 'case', end - 2 * 3600000, end + 20 * 60000);
  assert.equal(late.to, end - 2 * 3600000);
  assert.equal(late.early, false);
  const early = evaluate(cells, [], 'case', end - 2 * 3600000, end + 20 * 60000, end);
  assert.equal(early.early, true);
  assert.equal(early.state, 'open');
  assert.match(message('closed', early).text, /Early read, 20 min after the window/);

  let t = end + 21 * 60000;
  const sent = [];
  const cloud = { select: async (path) => (path.includes('monitor_rows') ? slow : []), selectAll: async () => cells };
  const s = createSignal({ cloud, notifier: { send: async (code, title, text) => sent.push(text) }, state: {}, persist: () => {}, event: () => {}, now: () => t, kinds: ['case'], earlyMs: 20 * 60000 });
  await s.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Early read, 21 min after/);
});
