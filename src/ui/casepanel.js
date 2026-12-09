// Case contents panel: on a case page, lists every item the case can drop with its site price,
// the cheapest and best drop, and (when the site publishes chances) each item's chance, "1 in N opens",
// the EV and what the chances mean for one open (chance of a drop worth the price, median drop, ...).
// Shown only while the page URL is a case page. Polls the URL every 500 ms; loads once per case.

import { h, s, createHost, attach, store, safe } from './dom.js';
import { BASE_CSS, CASE_PANEL_CSS } from './styles.js';
import { fmtMoney, fmtChance, fmtMult, fmtInt, fmtNumber, fmtPct, signClass, DASH } from './format.js';

const COLLAPSED_KEY = 'cst.ui.casePanelCollapsed';
const POLL_MS = 500;

/** "1 in N": one decimal below 10, whole numbers above. */
function oneInText(n) {
  return n < 10 ? fmtNumber(n, 1) : fmtInt(n);
}

/** A chance in percent, with more decimals for rare items. */
function chanceText(pct) {
  return fmtChance(pct, pct < 0.01 ? 4 : pct < 1 ? 3 : 2);
}

function icon(d) {
  return s(
    'svg',
    { viewBox: '0 0 16 16', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
    s('path', { d }),
  );
}
const CHEVRON_UP = 'M4 10l4-4 4 4';
const CHEVRON_DOWN = 'M4 6l4 4 4-4';

/**
 * @param {{
 *   getSlug: () => string|null,
 *   getInfo: (slug: string) => Promise<import('../capture/caseinfo.js').CaseInfo|null>,
 *   stats: {caseOdds: Function},
 *   currency?: () => string,
 * }} o
 */
export function mountCasePanel(o) {
  const cur = () => {
    try {
      return String((o.currency && o.currency()) ?? '');
    } catch {
      return '';
    }
  };

  const { host, root } = createHost('caser-tracker-cases', 2147482980);
  root.append(h('style', { text: BASE_CSS + CASE_PANEL_CSS }));
  const wrap = h('div', { class: 'root' });
  root.append(wrap);

  let collapsed = !!store.get(COLLAPSED_KEY, false);
  const toggle = h('button', {
    type: 'button',
    class: 'iconbtn',
    'aria-controls': 'cst-case-content',
    on: {
      click: () => {
        collapsed = !collapsed;
        store.set(COLLAPSED_KEY, collapsed);
        applyCollapsed();
      },
    },
  });
  const ttl = h('span', { class: 'ttl', text: 'Case contents' });
  const bar = h('div', { class: 'bar' }, ttl, toggle);
  const content = h('div', { class: 'content', id: 'cst-case-content' });
  const panel = h('div', { class: 'cpanel', role: 'region', 'aria-label': 'Case contents', hidden: true }, bar, content);
  wrap.append(panel);
  panel.addEventListener('keydown', (e) => e.stopPropagation());

  function applyCollapsed() {
    panel.classList.toggle('collapsed', collapsed);
    content.hidden = collapsed;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    toggle.setAttribute('aria-label', collapsed ? 'Expand case contents' : 'Collapse case contents');
    toggle.replaceChildren(icon(collapsed ? CHEVRON_DOWN : CHEVRON_UP));
  }
  applyCollapsed();

  let slug = null;
  let loadId = 0;

  async function load(forSlug) {
    const id = ++loadId;
    ttl.textContent = 'Case contents';
    content.replaceChildren(h('p', { class: 'muted pad', text: 'Loading items…' }));
    let info = null;
    let error = null;
    try {
      info = await o.getInfo(forSlug);
    } catch (e) {
      error = e;
    }
    if (id !== loadId) return; // the user moved to another case meanwhile
    if (error || !info) {
      content.replaceChildren(h('p', { class: 'error pad', role: 'alert', text: error ? `Could not load the case items: ${error.message || error}` : 'The site sent no items for this case.' }));
      return;
    }
    const res = safe(() => o.stats.caseOdds(info));
    if (res.error || !res.value) {
      content.replaceChildren(h('p', { class: 'error pad', role: 'alert', text: 'Could not compute the case outcomes.' }));
      return;
    }
    try {
      render(info, res.value);
    } catch (e) {
      console.warn('[caser-tracker] case panel render failed', e);
      content.replaceChildren(h('p', { class: 'error pad', role: 'alert', text: `Could not show the case items: ${e?.message || e}` }));
    }
  }

  function render(info, odds) {
    const c = cur();
    ttl.textContent = info.title;
    const multText = (m) => (m === null ? '' : fmtMult(m));

    const outcome = (label, it, extra) =>
      h(
        'div',
        { class: 'box' },
        h('div', { class: 'k', text: label }),
        h('div', { class: 'v num' }, it ? fmtMoney(it.price, c) : DASH, it && odds.casePrice > 0 ? h('span', { class: ['x', signClass(it.price - odds.casePrice)], text: multText(it.price / odds.casePrice) }) : null),
        h('div', { class: 's', title: it ? it.name : '', text: it ? it.name : '' }),
        extra ? h('div', { class: 's num', text: extra }) : null,
      );

    let evBox;
    if (odds.hasChances) {
      const ratio = odds.evRatio;
      evBox = h(
        'div',
        { class: 'box wide' },
        h('div', { class: 'k', text: 'Expected value per open', title: 'Sum of item price × the chance the site shows' }),
        h(
          'div',
          { class: 'v num' },
          fmtMoney(odds.ev, c),
          ratio !== null ? h('span', { class: ['x', signClass(ratio - 1)], text: `return ${fmtNumber(ratio, 3)}` }) : null,
        ),
        h(
          'div',
          { class: 's wrap' },
          odds.casePrice > 0
            ? `${fmtMoney(odds.ev - odds.casePrice, c, { sign: true })} per open on average, by the site's chances${ratio !== null && ratio < 1 ? `: the site keeps ${fmtPct(1 - ratio, 1)} of what is paid` : ''}.`
            : 'Free case.',
        ),
      );
    } else {
      evBox = h(
        'div',
        { class: 'box wide' },
        h('div', { class: 'k', text: 'Expected value per open' }),
        h('div', { class: 'v muted', text: 'Not available' }),
        h('div', { class: 's wrap', text: 'The site does not publish drop chances for this case, only prices.' }),
      );
    }

    const meta = [`${fmtInt(odds.n)} items · case price `, h('b', { class: 'num', text: odds.casePrice > 0 ? fmtMoney(odds.casePrice, c) : 'free' })];
    if (odds.opens !== null) meta.push(' · opened ', h('b', { class: 'num', text: fmtInt(odds.opens) }), ' times');
    const head = h(
      'div',
      { class: 'sum' },
      h('p', { class: 'meta' }, ...meta),
      h('div', { class: 'grid' }, outcome('Cheapest drop', odds.min), outcome('Best drop', odds.max, odds.top ? `1 in ${oneInText(odds.top.oneIn)} opens` : null), evBox),
      odds.hasChances ? meaning(odds, c) : null,
    );

    const rows = odds.items.map((it) => {
      const tip = [it.name];
      if (it.oneIn !== null) tip.push(`About 1 drop in ${oneInText(it.oneIn)} opens.`);
      if (it.tickets !== null && odds.ticketSpace) tip.push(`${fmtInt(it.tickets)} of ${fmtInt(odds.ticketSpace)} tickets${it.range ? ` (numbers ${fmtInt(it.range[0])} to ${fmtInt(it.range[1] - 1)})` : ''}.`);
      return h(
        'li',
        { class: 'item', title: tip.join('\n') },
        it.image ? h('img', { src: it.image, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' }) : h('span', { class: 'noimg' }),
        h('span', { class: 'name', text: it.name }),
        h(
          'span',
          { class: 'r' },
          h('span', { class: 'price num' }, fmtMoney(it.price, c), it.mult !== null ? h('span', { class: ['mult', signClass(it.mult - 1)], text: fmtMult(it.mult) }) : null),
          odds.hasChances ? h('span', { class: 'second num' }, chanceText(it.chance), it.oneIn !== null ? h('span', { class: 'faint', text: ` · 1 in ${oneInText(it.oneIn)}` }) : null) : null,
        ),
      );
    });

    const listHead = h('div', { class: 'lhead' }, h('span', { text: 'Item' }), h('span', { text: odds.hasChances ? 'Price ×case · chance · 1 in N' : 'Price ×case' }));
    content.replaceChildren(head, listHead, h('ul', { class: 'items' }, ...rows));
  }

  /** What the published chances mean for one open, in plain words. */
  function meaning(odds, c) {
    const pctText = (p) => (p === null ? DASH : fmtPct(p, p > 0 && p < 0.001 ? 3 : 1));
    const line = (label, value, sub, title) =>
      h('div', { class: 'line', title: title || null }, h('dt', { text: label }), h('dd', { class: 'num' }, value, sub ? h('span', { class: 'faint', text: ` · ${sub}` }) : null));
    const lines = [];
    if (odds.casePrice > 0) {
      lines.push(
        line('Worth the price or more', pctText(odds.profit), odds.profit > 0 ? `1 in ${oneInText(1 / odds.profit)}` : null, 'Chance one open drops an item worth at least the case price.'),
        line('Worth x2 or more', pctText(odds.double), odds.double > 0 ? `1 in ${oneInText(1 / odds.double)}` : null, 'Chance one open drops an item worth at least twice the case price.'),
        line('Worth under half', pctText(odds.halfLoss), null, 'Chance one open drops an item worth less than half the case price.'),
      );
    }
    if (odds.median !== null) lines.push(line('Half of opens drop at most', fmtMoney(odds.median, c), null, 'The median drop: half of all opens give an item worth this or less.'));
    if (odds.top?.evenOpens) lines.push(line('Best drop, 50% chance in', `${fmtInt(odds.top.evenOpens)} opens`, null, `Opens needed for an even chance of at least one ${odds.top.name}.`));

    const top = odds.top;
    const how = odds.ticketSpace && top
      ? `Each open draws 1 ticket out of ${fmtInt(odds.ticketSpace)}; an item's chance is its share of tickets. The best drop holds ${fmtInt(top.p * odds.ticketSpace)} tickets: ${chanceText(top.p * 100)}, about 1 in ${oneInText(top.oneIn)} opens. Chances hold over many opens; a short run can land far from them.`
      : 'A chance is how often an item drops over many opens; 1 in N means one drop per N opens on average. A short run can land far from it.';
    return h('div', { class: 'odds' }, h('div', { class: 'lt', text: 'What the chances mean' }), h('dl', null, ...lines), h('p', { class: 'how', text: how }));
  }

  function tick() {
    attach(host);
    let next = null;
    try {
      next = o.getSlug();
    } catch {
      next = null;
    }
    if (next === slug) return;
    slug = next;
    if (!slug) {
      loadId++;
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    load(slug);
  }

  const timer = setInterval(tick, POLL_MS);
  tick();

  return {
    destroy() {
      clearInterval(timer);
      host.remove();
    },
  };
}
