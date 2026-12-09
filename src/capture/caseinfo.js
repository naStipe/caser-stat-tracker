// Case contents: the items a case can drop, their prices and their chances.
//
// Two endpoints, both public GETs the site itself calls on a case page:
//   GET /api/game/cases/{slug}         official case: {case: {..., ticket_space, total_opens, version_id},
//                                      items: [{id, marketName, price, ...}],
//                                      odds: [{...item, chance, tickets, range_from, range_to}]}
//                                      Since December 2026 the site publishes `odds`: one entry per possible drop
//                                      (StatTrak variants are their own entry, so it can be longer than `items`).
//                                      chance is a fraction (0.0317 = 3.17%); tickets of ticket_space (1,000,000)
//                                      are the exact share, and range_from..range_to is the item's slice of tickets.
//   GET /api/game/custom-cases/{slug}  custom case: {id, slug, title, price, items: [{item: {...}, chancePercent}]}
// The case page URL is /{locale}/cases/{slug} for both kinds. The site tries the official endpoint
// first and falls back to the custom one on 404; fetchCaseInfo does the same.

import { num, numOrNull } from '../schema.js';

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
const arr = (v) => (Array.isArray(v) ? v : []);
const unwrap = (body) => (obj(body)?.data && typeof body.data === 'object' ? body.data : body);

/**
 * @typedef {{id:string|null, name:string, price:number, image:string|null, rarity:string|null, chance:number|null,
 *   tickets:number|null, range:[number, number]|null}} CaseItem
 *   chance is a percent (0-100), null when the site does not publish it. tickets and range: the item's share of the
 *   case's tickets (official cases), else null.
 * @typedef {{slug:string, title:string, price:number, custom:boolean, items:CaseItem[],
 *   ticketSpace:number|null, opens:number|null}} CaseInfo
 *   ticketSpace: how many tickets one open draws from (official cases). opens: the case's total opens, when shown.
 */

/** Case slug from a page path like "/en/cases/magnum" or "/cases/magnum". Null when not a case page. */
export function caseSlugFromPath(pathname) {
  const m = String(pathname || '').match(/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?cases\/([^/?#]+)\/?$/i);
  return m ? decodeURIComponent(m[1]) : null;
}

/** API path (after /api) of a case-contents response -> {slug, custom}, else null. */
export function caseDetailPath(path) {
  const m = String(path || '').split('?')[0].match(/^\/game\/(custom-)?cases\/([^/]+)$/);
  return m ? { slug: decodeURIComponent(m[2]), custom: !!m[1] } : null;
}

function toCaseItem(raw) {
  const o = obj(raw) ?? {};
  // Custom cases wrap the skin: {item: {...}, chancePercent}.
  const it = obj(o.item) ?? o;
  return {
    id: it.id != null ? String(it.id) : null,
    name: String(it.marketName ?? it.market_name ?? it.name ?? 'Unknown item'),
    price: num(it.price),
    image: typeof it.image === 'string' ? it.image : null,
    rarity: it.rarity != null ? String(it.rarity) : null,
    chance: numOrNull(o.chancePercent ?? o.chance ?? it.chance ?? null),
    tickets: null,
    range: null,
  };
}

/**
 * The `odds` list of an official case -> CaseItems with chances in percent. Tickets give the exact share when the
 * case says how many there are; otherwise the chance is read as a fraction when the chances add up to about 1.
 */
function oddsItems(odds, ticketSpace) {
  const items = odds.map((raw) => {
    const it = toCaseItem(raw);
    const tickets = numOrNull(raw.tickets);
    const from = numOrNull(raw.range_from ?? raw.rangeFrom);
    const to = numOrNull(raw.range_to ?? raw.rangeTo);
    return { ...it, tickets, range: from !== null && to !== null ? [from, to] : null };
  });
  const allTickets = ticketSpace > 0 && items.every((i) => i.tickets !== null);
  const sum = items.reduce((s, i) => s + (i.chance ?? 0), 0);
  const scale = Math.abs(sum - 1) < 0.01 ? 100 : 1;
  for (const i of items) {
    if (allTickets) i.chance = (i.tickets / ticketSpace) * 100;
    else if (i.chance !== null) i.chance *= scale;
  }
  return items;
}

/**
 * Normalize either case-contents response. Returns null when the body has no items.
 * @param {any} body
 * @param {{slug?: string, custom?: boolean}} hint
 * @returns {CaseInfo|null}
 */
export function caseInfoFromResponse(body, hint = {}) {
  const d = obj(unwrap(body));
  if (!d) return null;
  const c = obj(d.case) ?? d;
  const ticketSpace = numOrNull(c.ticket_space ?? c.ticketSpace);
  const odds = arr(d.odds ?? c.odds);
  const items = (odds.length ? oddsItems(odds, ticketSpace ?? 0) : arr(d.items ?? c.items).map(toCaseItem)).filter((i) => i.price > 0 || i.chance !== null);
  if (!items.length) return null;
  const slug = String(c.slug ?? hint.slug ?? '');
  if (!slug) return null;
  const opens = numOrNull(c.total_opens ?? c.totalOpens);
  return {
    slug,
    title: String(c.title ?? c.name ?? slug),
    price: num(c.price),
    custom: !!hint.custom || !obj(d.case),
    items,
    ticketSpace: ticketSpace !== null && ticketSpace > 0 ? ticketSpace : null,
    opens: opens !== null && opens >= 0 ? Math.round(opens) : null,
  };
}

/**
 * Fetch a case's contents the way the site does: official endpoint first, custom on 404.
 * @param {typeof fetch} fetchFn  the page's original fetch (not the hooked one)
 * @returns {Promise<CaseInfo|null>}
 */
export async function fetchCaseInfo(fetchFn, slug) {
  const enc = encodeURIComponent(slug);
  for (const [path, custom] of [[`/api/game/cases/${enc}`, false], [`/api/game/custom-cases/${enc}`, true]]) {
    const res = await fetchFn(path, { credentials: 'include', headers: { accept: 'application/json' } });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`case info: HTTP ${res.status}`);
    const info = caseInfoFromResponse(await res.json(), { slug, custom });
    if (info) return info;
  }
  return null;
}
