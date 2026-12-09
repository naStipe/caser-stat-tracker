// Outcome range, expected value and what the chances mean for one case, from the site's published contents.

/** Opens needed for an even (50%) chance of at least one drop of something with chance p (fraction) per open. */
export function opensForEvenChance(p) {
  if (!(p > 0)) return null;
  if (p >= 0.5) return 1;
  return Math.ceil(Math.log(0.5) / Math.log(1 - p));
}

/**
 * @param {import('../capture/caseinfo.js').CaseInfo} info
 * @returns {{
 *   n: number, casePrice: number, ticketSpace: number|null, opens: number|null,
 *   min: {name:string, price:number}|null, max: {name:string, price:number}|null,
 *   hasChances: boolean, chanceSum: number|null,
 *   ev: number|null, evRatio: number|null,   // EV per open, and EV / case price
 *   profit: number|null,    // chance (fraction) one open drops an item worth at least the case price
 *   double: number|null,    // ... worth at least twice the case price
 *   halfLoss: number|null,  // ... worth less than half the case price
 *   median: number|null,    // half of all opens drop an item worth at most this
 *   top: {name:string, price:number, p:number, oneIn:number, evenOpens:number|null}|null, // the best drop
 *   items: Array<CaseItem & {mult: number|null, p: number|null, oneIn: number|null}>  // sorted by price, highest first
 * }}
 *   Chance fields are null when the case has no usable chances. p: the item's chance as a fraction (normalized so
 *   all add up to 1); oneIn: 1 / p, "1 in N opens".
 */
export function caseOdds(info) {
  const items = Array.isArray(info?.items) ? info.items : [];
  const casePrice = Number(info?.price) > 0 ? Number(info.price) : 0;
  const sorted = items
    .map((i) => ({ ...i, mult: casePrice > 0 ? i.price / casePrice : null }))
    .sort((a, b) => b.price - a.price || String(a.name).localeCompare(String(b.name)));

  // Chances count only when every item has one and they add up to about 100%.
  const withChance = sorted.filter((i) => typeof i.chance === 'number' && Number.isFinite(i.chance));
  const chanceSum = withChance.length ? withChance.reduce((s, i) => s + i.chance, 0) : null;
  const hasChances = sorted.length > 0 && withChance.length === sorted.length && Math.abs(chanceSum - 100) < 0.5;

  // Everything below uses the chances normalized to 100%, so rounding in the site's numbers does not skew it.
  for (const i of sorted) {
    i.p = hasChances ? i.chance / chanceSum : null;
    i.oneIn = i.p > 0 ? 1 / i.p : null;
  }
  const share = (test) => (hasChances ? sorted.reduce((s, i) => s + (test(i) ? i.p : 0), 0) : null);
  const ev = hasChances ? sorted.reduce((s, i) => s + i.price * i.p, 0) : null;

  let median = null;
  if (hasChances) {
    let cum = 0;
    for (let k = sorted.length - 1; k >= 0; k--) {
      cum += sorted[k].p;
      if (cum >= 0.5 - 1e-9) {
        median = sorted[k].price;
        break;
      }
    }
  }

  const best = sorted[0];
  // The best drop: all items at the top price count together (two skins can share it).
  const topP = hasChances && best ? share((i) => i.price === best.price) : null;
  const pick = (i) => (i ? { name: i.name, price: i.price } : null);
  return {
    n: sorted.length,
    casePrice,
    ticketSpace: Number(info?.ticketSpace) > 0 ? Number(info.ticketSpace) : null,
    opens: typeof info?.opens === 'number' && Number.isFinite(info.opens) ? info.opens : null,
    min: pick(sorted[sorted.length - 1]),
    max: pick(best),
    hasChances,
    chanceSum,
    ev,
    evRatio: ev !== null && casePrice > 0 ? ev / casePrice : null,
    profit: casePrice > 0 ? share((i) => i.price >= casePrice) : null,
    double: casePrice > 0 ? share((i) => i.price >= 2 * casePrice) : null,
    halfLoss: casePrice > 0 ? share((i) => i.price < casePrice / 2) : null,
    median,
    top: topP > 0 ? { name: best.name, price: best.price, p: topP, oneIn: 1 / topP, evenOpens: opensForEvenChance(topP) } : null,
    items: sorted,
  };
}
