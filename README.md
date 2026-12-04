# Caser Stat Tracker

A Tampermonkey userscript for caser.gg and caser.one. It records your own case opens and upgrades
and shows, in a Stats panel with five tabs (Overview, Cases, Upgrades with Odds / Sessions / Mystery views,
Money, Factors) and a settings view behind the gear button. Each view leads with the plain result; test
statistics and method notes sit in "?" tooltips and "more" expanders:

- ROI per case, with a confidence interval, hit rate, best and median drop.
- Upgrade win rate and RTP per shown-chance bucket and per stake bucket, compared with the odds the site showed.
- Calibration: do your wins match the shown odds, with a significance test.
- Sessions: upgrades split into sessions (a session ends after 1 hour with no upgrade, case open or deposit). Each
  session shows wins against the wins the shown odds predict, a luck test, the longest losing run and how likely a run
  that long is, and a breakdown per shown chance. A summary tells whether sessions swing more than luck allows, and a
  "Losses in a row" table compares how often you lost 10, 20 or 30 times between wins with what fair draws give.
- Factors: hour, weekday, part of day, session position, loss streaks, mode, multiplier and more.
  Every factor carries a significance test with multiple-comparison correction, so random noise
  is labelled as noise.
- Odds: the real win rate at each shown-chance level against the shown odds, and how often the
  super-drop card appears and pays.
- Mystery upgrades: return, hit rate (item worth at least the stake), multiplier spread, results by stake.
- Money: deposits against withdrawals and holdings, over time and per day. Factors also include time
  since the last deposit and the upgrade number after a deposit.
- Upgrade overlay: for the upgrade you have selected, shows shown vs fair chance, the real chance at that
  level from your history, EV, and a 100-try projection. If the upgrade page lags, turn the card off with its ×
  button or in Stats → Settings (gear button); it then does no work at all.
- Outlook on the overlay: "Likely profitable", "Likely losing" or "Unclear" for the selected upgrade, from your
  real win rate at that chance level and at this moment (0-5 min, 5-15 min or 15+ min after your last deposit),
  with how confident the estimate is.
- Case contents panel: on any case page, a panel on the right lists every item the case can drop with the
  site's price and its multiple of the case price, plus the cheapest and best drop. For custom (player-made)
  cases the site also publishes each item's chance, so the panel shows the chances and the expected value per
  open. Official cases publish prices only, so their EV cannot be shown.
- Suggested stake on the overlay: a half-Kelly stake size for the selected upgrade (a percent of your balance,
  and a money amount when the balance is known), or "skip this one" when the upgrade has no edge.

- Exchange panel: when you open "Change" (item replacement) on an inventory item, a panel on the left ranks the
  offered items by the money you receive selling them on CSFloat. "Typical" is the median of recent CSFloat sales
  (newest 20 of the last 30 days, or newest 10 of the last 90; sales under half or over 1.5x the median are
  dropped as sticker crafts or mistakes). "Fast sale" is the 25th percentile of the same sales, the price that
  sells quickly. Both are shown after CSFloat's 2% seller fee. With fewer than 3 such sales the panel falls back to
  CSFloat's base price (marked *). Each row has a sparkline of recent sales, sales in the last 30 days, the 14-day
  price trend and the gain or loss against your current item. Click a row (or your item's box) for a chart of every
  recent sale with its date, price and float, plus the typical, fast-sale and CSFloat base prices, the active
  listings and a link to the CSFloat listings. Clicking a row also selects that item in the site's list; you still
  confirm on the site. Prices are in euros, converted from CSFloat's US dollars with CSFloat's own exchange rate.
  Only the 50 items the site offers are ranked. Float and stickers change a real item's price,
  so check the listing.

Your events are stored on the tracker's server (Supabase), and the statistics are computed there, so the
script stays light however long your history gets. The history is filed under a random sync key that the
script makes on first run (Settings shows it; keep a copy, without it the history cannot be reached). The
server gets the events the script records (cases, upgrades, deposits, withdrawals, item names and prices,
your site account id and nickname), never your site login, cookies or token. The other outside request is
to CSFloat's public sales history and exchange rates, which get only item names. Prices and the euro rate are
cached for 6 hours.
The script only reads the site's API responses; it never changes requests or places bets.

## Install

1. Install the Tampermonkey extension for Chrome, Edge or Firefox.
2. Open https://raw.githubusercontent.com/naStipe/caser-stat-tracker/main/dist/caser-tracker.user.js
   and press "Install" on the page Tampermonkey shows.
3. Open caser.gg. A small "Tracker" button appears at the bottom-left.
4. Open the panel, go to Data, and press "Import my history from site". It loads past upgrades, case drops,
   withdrawals and deposits. The site rate-limits these requests, so a large history takes several minutes;
   keep the tab open. Running it again later only fetches what is new.

caser.gg and caser.one share one history: the sync key sits in Tampermonkey's script storage, which both
domains read. To see the same history in another browser, copy the key from Settings and paste it there
under "Use this key". New events are sent right away; events the server has not confirmed yet (offline,
server down) wait in the browser's IndexedDB and are sent on the next chance. "Clear all" deletes the history
on the server for every browser with the key. Export JSON / Import file still work as a backup.

Versions before 0.14 kept the whole history in the browser. On its first run, 0.14 uploads what the server
lacks (once per domain, resumable) and then deletes the browser's copy and the old copies in script storage.

### Stats server

`supabase/functions/stats` is a Supabase Edge Function that runs the statistics. Its code is
`src/server/views.js`, which calls the same `src/stats` modules the tests cover; `npm run build` bundles it
into `supabase/functions/stats/lib.js`. Deploy with
copying `index.ts` and `lib.js` to `/root/db/volumes/functions/stats/` on the server (self-hosted Supabase, see `selfhost/README.md`; the script sends the
publishable key, which is not a JWT). Results are cached per sync key until its events change, and per build,
so a deploy never serves answers from older code.

### Updates

The script header has `@updateURL` / `@downloadURL` pointing at the raw file above. Tampermonkey checks it
(once a day by default, or right away with "Check for userscript updates") and installs any build with a higher
`@version`. The panel title shows the running version; Settings → Updates checks right away (the tracker also
checks every 6 hours) and "Install" opens Tampermonkey's update page. To ship a change: bump `version` in `package.json`, run `npm run build`, commit `dist/`, push to `main`.

### Several site accounts

Every event keeps the id of the site account that made it. The panel always opens on the signed-in account (also after
logging into another one); once a second account has events, a picker under the title switches to another
account or to all of them until the next page load. When the site does not report who is signed in, the
tracker asks `/api/users/me` itself, once per login token.
Site sync, its "read to the end" flags and the 15-minute auto-sync run per account. Export and "Clear all" cover
every account. Events recorded before 0.9.0 without an account id count for the account with the most events.

### Owner lock

By default the tracker is in guest view: it shows only the signed-in account, exports only that account, and hides
"Clear all" and the sync key (the key opens every account). Enter the owner password in Settings → Owner lock (or the
"Unlock" button under the title) to see every account. It locks again on page reload or when another account signs
in, unless "Stay unlocked while … is signed in" is ticked; "Lock now" undoes that for the signed-in account. The
password is built in and stored only as a salted PBKDF2 hash (`OWNER_LOCK` in `src/store/owner.js`). The lock only
hides data in the tracker's panels: anyone with the browser's developer tools can still read the sync key and, with
it, every account's events.

### Every browser in the owner's history

The script also carries the owner's sync key, sealed with the owner password (`OWNER_KEY_BOX` in
`src/store/owner.js`). Entering the password in a browser that uses another key moves that browser's events into the
owner's history on the server and switches it to the owner's key for good; the unlock message says how many events
moved. If the move fails, the browser keeps its own key and tries again at the next unlock.

To set it up, or after changing the password: run `node tools/seal-owner.mjs` in a terminal. It asks for a new owner
password (twice, at least 16 characters; the lock and the sealed key use a million PBKDF2 rounds) and the sync key of the main browser (Settings → "Your history on the
server" → Copy key), shows nothing you type, and writes `src/store/owner.js`. Then `npm run build`, commit and push.
The sealed key is only as strong as the password: anyone with the script can try passwords offline, so use a long one.
The move needs the `sync_merge_batch` database function (`supabase/migrations/20261204000000_sync_merge.sql`).

## Pulse monitor

`monitor/` is a separate tool, not part of the userscript: a Docker service that samples other players' recent
upgrades and case drops on the site and writes them to Supabase, and a login-protected dashboard page that shows
whether play is more profitable now than a few hours ago. See `monitor/README.md`. The `pulse_*` tables in the
Supabase migrations belong to an earlier version of it inside the userscript and are no longer used.

## Develop

```bash
npm install
npm test          # unit tests for parsers, store helpers and stats
npm run build     # writes dist/caser-tracker.user.js
```

Previews (serve the project root, for example with the `preview` entry in `.claude/launch.json`):

- `docs/ui-preview.html`: UI with stub stats.
- `docs/integration.html`: real UI + the stats server's code on generated data (run in the page, see `src/server/local.js`).
- `docs/smoke.html`: the built userscript against a fake site API.
- `docs/smoke-accounts.html`: the built userscript tags live events with the signed-in account, also after a login switch.
- `docs/exchange-smoke.html`: the exchange panel against a fake replacement modal and fake CSFloat prices.

Module boundaries and the event schema are in `docs/CONTRACT.md`.
