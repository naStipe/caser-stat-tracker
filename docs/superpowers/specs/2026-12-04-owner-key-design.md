# Owner key: every browser of the owner shares one history

## Intent

All browsers and profiles that run the tracker belong to the owner. Today each one makes its own random
sync key, so each holds a separate history (the bobinator profile has 6 780 events the main browser
cannot see). The owner wants every browser in one history, without copying keys or exporting and
importing files.

## Goals

- Entering the owner password once in a browser puts that browser on the owner's history for good.
- Whatever that browser had under its own key moves into the owner's history on the server, by itself.
- The main history (68 854 events) stays under its current key; nothing is re-keyed.

## Non-goals

- No admin view across keys of other people. All installs are the owner's.
- No change to the stats server function or to how stats are computed.
- The manual "Paste the sync key from your other browser" stays as it is.

## Anti-goals

- The sync key must never appear as plain text in the public repo or the published userscript.
- A failed move must never lose events: the browser stays on its old key until the move is done.

## Constraints

- The repo is public and installed scripts update from `dist/` on GitHub.
- The owner password exists only as a PBKDF2 hash in `src/store/lock.js`, so it can already be guessed
  offline from the public script. The sealed key has the same strength as that password.
- The database is self-hosted; migrations are applied by hand (`selfhost/README.md`).

## Approaches

- **A. Password unlocks a sealed copy of the owner key (picked).** The build carries the current key
  encrypted with the owner password. Unlocking decrypts it, moves this browser's old events over, and
  switches. One password entry per browser; the main history stays put.
- B. Key derived from the password. Same steps for the owner, but the main history would have to move
  to the derived key once, and every password change would move everything again.
- C. Keep pasting the key by hand, only automate the move of events. Less automatic than asked.

The owner picked A.

## Design

1. **Sealed key file** `src/store/owner.js` (generated; the code is in `src/store/owner-key.js`) exports `OWNER_KEY_BOX`: `{v, salt, iv, data, iter}` or
   `null`. AES-GCM, key from PBKDF2-SHA-256 of the owner password with its own salt (not the lock's).
2. **Seal script** `tools/seal-owner.mjs`, run by the owner in a terminal: asks for a new owner password
   (hidden, twice) and the sync key, checks the key format, writes the new `OWNER_LOCK` and the sealed key to
   that file. Run again after a password change. Claude never sees the password or the key.
3. **Database function** `sync_merge_batch(from_key text)` (new migration). The caller's header key is the
   target. Moves up to 5 000 rows of `from_key` into the target, using the same rule as `sync_push`
   (higher rank wins, deleted stays deleted), deletes the moved rows from `from_key`, and returns
   `{moved, done}`. When done: joins `history_complete` and `account_names` into the target's
   `sync_accounts` row (the target's names win), deletes the `from_key` row and its `stats_cache`.
   Knowing `from_key` is the proof of owning it, like every other sync call.
4. **Unlock flow** (`unlockWith` in `src/main.js`): after a correct password, when `OWNER_KEY_BOX` is set
   and decrypts to a key other than this browser's: send what the outbox holds to the old key, call
   `sync_merge_batch` until done, then switch to the owner key the way `setCloudKey` does (reset caches,
   run a sync). On any failure the browser stays on its old key and the panel shows the error; the next
   unlock tries again.
5. **Settings text**: the unlock message says when this browser joined the owner's history and how
   many events moved, and the owner-lock card shows since when this browser uses it.
6. **New owner password**: the current one is written in `test/lock.test.js`, which is public. The seal
   script sets a new password (12+ characters) together with the sealed key, and the test stops naming it.
7. **Release**: version 0.18.0, together with the account picker fix already in the working tree. The
   migration has to be on the server before the release; without it the move fails safely.

## Left to the builder

- Exact wording of the settings text.
- Tests: the merge rule (`sync_merge_batch` behaviour mirrored in a unit test of the client flow with a
  fake cloud), sealing and unsealing round trip, and that a failed merge keeps the old key.
