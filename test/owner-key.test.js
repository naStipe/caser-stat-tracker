import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealKey, openKey, joinOwnerHistory, drainOldKey } from '../src/store/owner-key.js';
import { OWNER_LOCK, OWNER_KEY_BOX } from '../src/store/owner.js';
import { isLock, makeLock, checkPassword } from '../src/store/lock.js';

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
    settle: async () => calls.push('settle'),
  });
  return { res, calls };
}

test('joins: flush, move, switch, move again', async () => {
  const { res, calls } = await join({ merges: [7, 2] });
  assert.deepEqual(await res, { joined: true, moved: 9 });
  assert.deepEqual(calls, ['flush', 'merge', 'adopt', 'settle', 'merge']);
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
  assert.deepEqual(calls, ['adopt', 'settle']);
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

// What is left under the old key after a switch (events sent by requests already under way, or a
// second move that failed) is moved on every sync, until a move finds nothing a while after the switch.
test('the old key is drained on later syncs, then forgotten', async () => {
  const forgot = [];
  const run = (moved, now, pending = { key: OLD, since: 1_000_000 }) =>
    drainOldKey({
      pending,
      now,
      mergeFrom: async (from) => {
        assert.equal(from, OLD);
        if (moved instanceof Error) throw moved;
        return moved;
      },
      forget: () => forgot.push(now),
    });
  assert.equal(await run(4, 1_000_000 + 10_000), 4);
  assert.equal(await run(0, 1_000_000 + 10_000), 0);
  assert.deepEqual(forgot, [], 'too soon after the switch: a late request may still arrive');
  assert.equal(await run(3, 1_000_000 + 600_000), 3);
  assert.deepEqual(forgot, [], 'something moved: look again next time');
  assert.equal(await run(0, 1_000_000 + 600_000), 0);
  assert.deepEqual(forgot, [1_600_000]);
  await assert.rejects(run(new Error('down'), 1_000_000 + 600_000), /down/);
  assert.deepEqual(forgot, [1_600_000], 'a failed move keeps the old key for the next sync');
  assert.equal(await run(5, 1, null), 0);
  assert.equal(await run(5, 1, { key: 'bad', since: 0 }), 0);
});

test('the owner lock and box can use more PBKDF2 rounds', async () => {
  const box = await sealKey('right-pass', KEY, 1234);
  assert.equal(box.iter, 1234);
  assert.equal(await openKey(box, 'right-pass'), KEY);
  const lock = await makeLock('right-pass', 1234);
  assert.equal(lock.iter, 1234);
  assert.equal(await checkPassword(lock, 'right-pass'), true);
});
