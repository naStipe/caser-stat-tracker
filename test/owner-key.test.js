import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealKey, openKey } from '../src/store/owner-key.js';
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
