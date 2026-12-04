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
export async function sealKey(password, key) {
  if (!isSyncKey(key)) throw new Error('That is not a sync key.');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aes = await deriveKey(password, salt, ITERATIONS);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(key)));
  return { v: 1, salt: toB64(salt), iv: toB64(iv), data: toB64(data), iter: ITERATIONS };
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
