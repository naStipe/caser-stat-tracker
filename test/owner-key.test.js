import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealKey, openKey, joinOwnerHistory } from '../src/store/owner-key.js';
import { OWNER_LOCK, OWNER_KEY_BOX } from '../src/store/owner.js';
import { isLock } from '../src/store/lock.js';

const KEY = 'A'.repeat(16) + 'b_-'.repeat(6); // a valid 34-character sync key

test('a sealed key opens with its password and nothing else', async () => {
  const box = await sealKey('right-pass', KEY);
  assert.ok(!JSON.stringify(box).includes(KEY));
  assert.ok(!JSON.stringify(box).includes('right-pass'));
  assert.equal(await openKey(box, 'right-pass'), KEY);
  assert.equal(await openKey(box, 'wrong-pass'), null);
  assert.equal(await openKey(null, 'right-pass'), null);
  assert.equal(await openKey({ ...box, data: box.data.slice(4) }, 'right-pass'), null);
});

test('sealing refuses something that is not a sync key', async () => {
  await assert.rejects(sealKey('right-pass', 'short'), /sync key/);
});

test('the built-in owner data is well formed', () => {
  assert.ok(isLock(OWNER_LOCK));
  assert.ok(OWNER_KEY_BOX === null || (OWNER_KEY_BOX.v === 1 && typeof OWNER_KEY_BOX.data === 'string'));
});

// joinOwnerHistory with fakes that record what was called.
const OLD = 'o'.repeat(32);
async function join({ password = 'right-pass', currentKey = OLD, merges = [7, 0] } = {}) {
  const box = await sealKey('right-pass', KEY);
  const calls = [];
  const res = joinOwnerHistory({
    box,
    password,
    currentKey,
    flushOld: async () => calls.push('flush'),
    mergeFrom: async (to, from) => {
      calls.push('merge');
      assert.equal(to, KEY);
      assert.equal(from, OLD);
      const m = merges.shift();
      if (m instanceof Error) throw m;
      return m;
    },
    adopt: async (key) => {
      assert.equal(key, KEY);
      calls.push('adopt');
    },
  });
  return { res, calls };
}

test('joins: flush, move, switch, move again', async () => {
  const { res, calls } = await join({ merges: [7, 2] });
  assert.deepEqual(await res, { joined: true, moved: 9 });
  assert.deepEqual(calls, ['flush', 'merge', 'adopt', 'merge']);
});

test('wrong password changes nothing', async () => {
  const { res, calls } = await join({ password: 'wrong-pass' });
  assert.deepEqual(await res, { joined: false, moved: 0 });
  assert.deepEqual(calls, []);
});

test('already on the owner key', async () => {
  const { res, calls } = await join({ currentKey: KEY });
  assert.deepEqual(await res, { joined: false, moved: 0 });
  assert.deepEqual(calls, []);
});

test('no old key', async () => {
  const { res, calls } = await join({ currentKey: null });
  assert.deepEqual(await res, { joined: true, moved: 0 });
  assert.deepEqual(calls, ['adopt']);
});

test('merge failure keeps the old key', async () => {
  const { res, calls } = await join({ merges: [new Error('server down')] });
  await assert.rejects(res, /server down/);
  assert.deepEqual(calls, ['flush', 'merge']);
});

test('moves again after the switch', async () => {
  const late = await join({ merges: [5, 3] });
  assert.deepEqual(await late.res, { joined: true, moved: 8 });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const failing = await join({ merges: [5, new Error('blip')] });
    assert.deepEqual(await failing.res, { joined: true, moved: 5 });
  } finally {
    console.warn = warn;
  }
});
