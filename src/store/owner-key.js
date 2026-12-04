// The owner's sync key, sealed with the owner password so it can ship in the public script.
// Every browser of the owner opens it with the password and joins the owner's history.
//
// AES-GCM with a key made by PBKDF2-SHA-256 from the password. The box is only as strong as the
// password: anyone with the script can try passwords offline.

import { isSyncKey } from './cloud.js';

const ITERATIONS = 200_000;

function toB64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

function fromB64(s) {
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}

async function deriveKey(password, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/**
 * Seal a sync key with a password.
 * @returns {Promise<{v: 1, salt: string, iv: string, data: string, iter: number}>}
 */
export async function sealKey(password, key, iterations = ITERATIONS) {
  if (!isSyncKey(key)) throw new Error('That is not a sync key.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await deriveKey(password, salt, iterations);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(key)));
  return { v: 1, salt: toB64(salt), iv: toB64(iv), data: toB64(data), iter: iterations };
}

/** The sync key in the box, or null (no box, wrong password, damaged box). Never throws. */
export async function openKey(box, password) {
  try {
    if (!box || box.v !== 1 || typeof password !== 'string' || !Number.isInteger(box.iter) || box.iter <= 0) return null;
    const aes = await deriveKey(password, fromB64(box.salt), box.iter);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv) }, aes, fromB64(box.data));
    const key = new TextDecoder().decode(plain);
    return isSyncKey(key) ? key : null;
  } catch {
    return null;
  }
}

/**
 * Join this browser to the owner's history: open the owner key with the password, move what this
 * browser's own key holds into it, and switch to it. Nothing changes when the password does not open
 * the key or the browser already uses it. Until the move is done the browser keeps its old key, so a
 * failure loses nothing and the next try moves what is left.
 * @param {{box: any, password: string, currentKey: string|null,
 *   flushOld: () => Promise<void>,
 *   mergeFrom: (ownerKey: string, fromKey: string) => Promise<number>,
 *   adopt: (ownerKey: string) => Promise<void>|void,
 *   settle: () => Promise<void>}} o  settle: waits for requests still under way with the old key
 * @returns {Promise<{joined: boolean, moved: number}>}
 */
export async function joinOwnerHistory({ box, password, currentKey, flushOld, mergeFrom, adopt, settle }) {
  const ownerKey = await openKey(box, password);
  if (!ownerKey || ownerKey === currentKey) return { joined: false, moved: 0 };
  let moved = 0;
  if (currentKey) {
    // Events still queued here go to the old key first, then everything moves.
    await flushOld();
    moved += await mergeFrom(ownerKey, currentKey);
  }
  await adopt(ownerKey);
  await settle();
  if (currentKey) {
    // A live event can reach the old key while the move runs. What this misses, drainOldKey moves later.
    try {
      moved += await mergeFrom(ownerKey, currentKey);
    } catch (err) {
      console.warn('[caser-tracker] could not move the last events of the old key', err);
    }
  }
  return { joined: true, moved };
}

/** How long after a switch a request under the old key may still arrive (another tab, a slow import). */
export const DRAIN_GRACE_MS = 5 * 60 * 1000;

/**
 * Move what reached the old key after the switch. Called on every sync while an old key is pending;
 * forgets it once a move finds nothing and the switch is DRAIN_GRACE_MS old. Errors propagate and keep
 * the old key pending for the next sync.
 * @param {{pending: {key: string, since: number}|null, now: number,
 *   mergeFrom: (fromKey: string) => Promise<number>, forget: () => void}} o
 * @returns {Promise<number>} rows moved
 */
export async function drainOldKey({ pending, now, mergeFrom, forget }) {
  if (!pending || !isSyncKey(pending.key)) return 0;
  const moved = await mergeFrom(pending.key);
  if (moved === 0 && now - (Number(pending.since) || 0) >= DRAIN_GRACE_MS) forget();
  return moved;
}
