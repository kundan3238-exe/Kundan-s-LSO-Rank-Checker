/**
 * Page-side helpers for reading Google's local results. Injected into the tab
 * and called with chrome.scripting.executeScript (no message channel).
 *
 *   __lprRank.pack({ business })          -> the "Places" local pack (top 3) on the normal results page
 *   __lprRank.list({ business, maxRank }) -> the "More places" list, top N on that one page
 *
 * A local result is recognised by its "Directions" button: the cards of a list
 * are the repeating sibling blocks that each contain one. On a normal results
 * page other widgets can look the same (an AI Overview that lists clinics, a
 * photo carousel), so the local pack is only accepted when it sits under the
 * "Places" heading and above the "More places" link. If neither anchor exists
 * the pack is reported as not found and the "More places" list decides. The name match is EXACT (case,
 * punctuation, apostrophes, spacing ignored). Sponsored cards are skipped.
 */
(function () {
  'use strict';
  if (globalThis.__lprRank) return;

  const MAX_ROUNDS = 10;
  const WAIT_MS = 900;
  const TIME_BUDGET_MS = 24000;
  const PACK_WAIT_MS = 4000;      // longest wait for the Places list to draw
  const NO_PACK_WAIT_MS = 1200;   // give up sooner when the page has no sign of a Places list
  const CID_SELECTOR = '[data-cid], a[href*="ludocid="], a[href*="cid="]';
  const NAME_SELECTOR = '[role="heading"], .dbg0pd, .OSrXXb';
  const DIRECTIONS_SELECTOR = 'a, [role="button"], [role="link"]';
  const NOISE_LINE = /^(sponsored|ads?|schedule|website|directions|call|menu|order online|reserve a table|book online|on-site services|save|share)$/i;
  const RATING_LINE = /^(\d(?:[.,]\d)?|\(\s*[\d.,]+\s*[KkMm]?\s*\)|[\u2605\u2606\s]+)$/;

  const clean = (s, max = Infinity) => String(s == null ? '' : s).replace(/[\uE000-\uF8FF]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
  // Apostrophes are dropped, not turned into spaces, so Arya's, Arya’s and Aryas all compare equal.
  const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['\u2019\u2018`\u00B4\u02BC]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mapsSearch = (name) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}`;

  const linesOf = (card) => (card.innerText || card.textContent || '').split('\n').map((l) => clean(l)).filter(Boolean);

  function isSponsored(card) {
    if (card.querySelector('[data-text-ad], [aria-label="Sponsored"], [aria-label="Ad"]')) return true;
    return linesOf(card).slice(0, 6).some((l) => /^(sponsored|ads?)$/i.test(l));
  }

  /** Business name of a card: a heading if there is one, otherwise its first real text line. */
  function cardName(card) {
    const h = card.querySelector(NAME_SELECTOR);
    const t = h && clean(h.textContent, 200);
    if (t) return t;
    return linesOf(card).find((l) => !NOISE_LINE.test(l) && !RATING_LINE.test(l)) || '';
  }

  function placeLink(card) {
    for (const a of card.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') || '';
      const c = /[?&](?:ludocid|cid)=(\d+)/.exec(href);
      if (c) return `https://www.google.com/maps?cid=${c[1]}`;
      const hex = /0x[0-9a-f]+:0x([0-9a-f]+)/i.exec(href);
      if (hex) { try { return `https://www.google.com/maps?cid=${BigInt('0x' + hex[1]).toString()}`; } catch (_) { /* ignore */ } }
      if (/\/maps\/place\//.test(href)) return a.href;
    }
    const cidEl = card.querySelector('[data-cid]');
    return cidEl ? `https://www.google.com/maps?cid=${cidEl.getAttribute('data-cid')}` : '';
  }

  /* ---------- strategy A: cards that contain a "Directions" button ---------- */
  function isDirections(el) {
    const text = clean(el.textContent, 40);
    const aria = clean(el.getAttribute('aria-label'), 60);
    const href = `${el.getAttribute('href') || ''} ${el.getAttribute('data-url') || ''}`;
    return /^directions$/i.test(text) || /^directions\b/i.test(aria) || /\/maps\/dir\//.test(href);
  }

  /** The innermost "Directions" elements (a link wrapping a button counts once). */
  function directionsButtons() {
    const els = Array.from(document.querySelectorAll(DIRECTIONS_SELECTOR)).filter(isDirections);
    return els.filter((el) => !els.some((other) => other !== el && el.contains(other)));
  }

  /**
   * Groups the Directions buttons into cards: for each button, the ancestor level
   * with the most sibling blocks of the same kind that each hold a button is the
   * card level (a row of cards beats the 2 columns inside a single card).
   */
  function directionsGroups() {
    const buttons = directionsButtons();
    const groups = new Map(); // parent element -> cards, in document order
    for (const button of buttons) {
      let best = null;
      let node = button;
      for (let depth = 0; depth < 12 && node.parentElement && node !== document.body; depth++, node = node.parentElement) {
        const parent = node.parentElement;
        const sibs = Array.from(parent.children).filter((c) => c.tagName === node.tagName && buttons.some((b) => c.contains(b)));
        if (sibs.length >= 2 && (!best || sibs.length > best.count)) best = { node, parent, count: sibs.length };
      }
      if (!best) continue;
      if (!groups.has(best.parent)) groups.set(best.parent, []);
      if (!groups.get(best.parent).includes(best.node)) groups.get(best.parent).push(best.node);
    }
    return Array.from(groups.values());
  }

  /** The Places list: the first group of 2+ cards that are not all sponsored. */
  function collectByDirections() {
    for (const cards of directionsGroups()) {
      const organic = cards.filter((c) => !isSponsored(c));
      if (organic.length < 2) continue;
      return organic
        .map((card) => ({ key: card, name: cardName(card), link: null, card }))
        .filter((c) => c.name)
        .map((c) => Object.assign(c, { link: placeLink(c.card) || mapsSearch(c.name) }));
    }
    return [];
  }

  /* ---------- strategy B: place-id attributes (fallback) ---------- */
  function cidOf(el) {
    const attr = el.getAttribute('data-cid');
    if (attr) return attr;
    const m = /[?&](?:ludocid|cid)=(\d+)/.exec(el.getAttribute('href') || '');
    return m ? m[1] : '';
  }

  function cardByCid(el) {
    let card = el;
    for (let i = 0; i < 8 && card.parentElement && card.parentElement !== document.body; i++) {
      const parent = card.parentElement;
      const ids = new Set(Array.from(parent.querySelectorAll(CID_SELECTOR), cidOf).filter(Boolean));
      if (ids.size > 1) break;
      card = parent;
    }
    return card;
  }

  function collectByCid() {
    const out = [];
    const seen = new Set();
    for (const el of document.querySelectorAll(CID_SELECTOR)) {
      const cid = cidOf(el);
      if (!cid || seen.has(cid)) continue;
      const card = cardByCid(el);
      if (isSponsored(card)) continue;
      const name = cardName(card) || clean(el.getAttribute('aria-label'), 200);
      if (!name) continue;
      seen.add(cid);
      out.push({ key: cid, name, link: `https://www.google.com/maps?cid=${cid}`, card });
    }
    return out;
  }

  /* ---------- strategy C: find the business NAME on the page (last resort) ---------- */
  const looksLikeCard = (el) => {
    const t = clean(el.innerText || el.textContent, 1500);
    return t.length > 12 && t.length < 1500 && (/directions|website/i.test(t) || (/\d\.\d/.test(t) && /\(\s*\d[\d.,]*\s*[KkMm]?\s*\)/.test(t)));
  };

  function nameElements(target) {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return node.nodeValue.length > 3 && node.nodeValue.length < 200 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode() && out.length < 8) {
      if (norm(walker.currentNode.nodeValue) === target) out.push(walker.currentNode.parentElement);
    }
    return out;
  }

  /** Position of the name among sibling cards; the level with the MOST sibling cards is the card level. */
  function findByName(target) {
    const els = nameElements(target);
    for (const el of els) {
      let best = null;
      let node = el;
      for (let depth = 0; depth < 14 && node.parentElement && node !== document.body; depth++, node = node.parentElement) {
        const parent = node.parentElement;
        const sibs = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (sibs.length < 2 || sibs.length > 40 || !looksLikeCard(node)) continue;
        const cards = sibs.filter((c) => looksLikeCard(c) && !isSponsored(c));
        const idx = cards.indexOf(node);
        if (cards.length >= 2 && idx >= 0 && (!best || cards.length > best.size)) best = { rank: idx + 1, size: cards.length, card: node };
      }
      if (best) {
        const name = clean(el.textContent, 200);
        return Object.assign(best, { name, link: placeLink(best.card) || mapsSearch(name), nameElements: els.length, firstNameEl: els[0] });
      }
    }
    return { rank: null, size: 0, nameElements: els.length, firstNameEl: els[0] || null };
  }

  /* ---------- locating the local pack on a normal results page ---------- */
  /** Elements whose whole text is exactly `label` (e.g. the "Places" heading). */
  function labelElements(label) {
    const out = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/.test(parent.tagName)) return NodeFilter.FILTER_REJECT;
        return node.nodeValue.length < 40 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      },
    });
    while (walker.nextNode() && out.length < 10) {
      if (norm(walker.currentNode.nodeValue) === label) out.push(walker.currentNode.parentElement);
    }
    return out;
  }

  /** The "More places" link or button under the pack (element, not just its address). */
  function findMoreEl() {
    const els = Array.from(document.querySelectorAll('a[href], [role="button"], [role="link"]'));
    return els.find((a) => /[?&]tbm=lcl\b/.test(a.getAttribute('href') || ''))
      || els.find((a) => /^more (places|businesses)$/i.test(clean(a.textContent)) || /^more (places|businesses)$/i.test(clean(a.getAttribute('aria-label'))))
      || null;
  }

  const follows = (a, b) => !!(a.compareDocumentPosition(b) & 4) && !a.contains(b); // b comes after a in the page

  /** A card with a star rating and a review count, e.g. "4.9 ★★★★★ (444)". */
  const RATING_COUNT = /\(\s*\d[\d.,]*\s*[KkMm]?\s*\)/;
  const isRatingCard = (el) => { const t = el.textContent || ''; return t.length > 15 && t.length < 700 && /\d\.\d/.test(t) && RATING_COUNT.test(t); };

  /**
   * For pack layouts without Directions buttons: the first run of 2+ sibling cards
   * (rating + review count) between the "Places" heading and the "More places" link.
   */
  function ratingGroupAfter(headings, moreEl) {
    if (!headings.length) return null;
    const inRegion = (el) => headings.some((h) => follows(h, el))
      && (!moreEl || ((moreEl.compareDocumentPosition(el) & 2) && !el.contains(moreEl)));
    const groups = new Map(); // parent -> cards
    for (const el of document.querySelectorAll('div, li, article, section')) {
      if (el.childElementCount > 14 || !el.parentElement || !inRegion(el) || !isRatingCard(el)) continue;
      const list = groups.get(el.parentElement) || [];
      if (list.length && list[0].tagName !== el.tagName) continue;
      list.push(el);
      groups.set(el.parentElement, list);
    }
    for (const cards of groups.values()) {
      const organic = cards.filter((c) => !isSponsored(c));
      if (organic.length >= 2 && organic.length <= 40) return organic;
    }
    return null;
  }

  /**
   * The local pack: the list of cards under the "Places" heading and above the
   * "More places" link. Lists elsewhere (AI Overview, carousels) are skipped.
   */
  function collectPack() {
    const headings = labelElements('places');
    const moreEl = findMoreEl();
    if (!headings.length && !moreEl) return { cards: [], groups: [] };

    const groups = directionsGroups()
      .map((cards) => cards.filter((c) => !isSponsored(c)))
      .filter((cards) => cards.length >= 2);
    const named = (cards) => cards.map((card) => ({ key: card, name: cardName(card), link: null, card })).filter((c) => c.name)
      .map((c) => Object.assign(c, { link: placeLink(c.card) || mapsSearch(c.name) }));
    const afterHeading = (g) => headings.some((h) => follows(h, g[0]));
    const beforeMore = (g) => !!moreEl && follows(g[g.length - 1], moreEl);

    const strict = groups.find((g) => headings.length && moreEl && afterHeading(g) && beforeMore(g));
    const headingOnly = groups.find((g) => headings.length && afterHeading(g));
    const moreOnly = !headings.length ? groups.filter(beforeMore).pop() : null; // the group closest to the link
    const chosen = strict || headingOnly || moreOnly || ratingGroupAfter(headings, moreEl) || null;
    return { cards: chosen ? named(chosen) : [], groups: groups.map((g) => ({ size: g.length, first: cardName(g[0]) })) };
  }

  const STRATEGIES = [collectByDirections, collectByCid];

  /* ---------- helpers ---------- */
  /** The "More places" link under the local pack, if there is one. */
  function findMoreLink() {
    const links = Array.from(document.querySelectorAll('a[href]'));
    const candidate = links.find((a) => /[?&]tbm=lcl\b/.test(a.getAttribute('href') || ''))
      || links.find((a) => /^more (places|businesses)$/i.test(clean(a.textContent)) || /^more (places|businesses)$/i.test(clean(a.getAttribute('aria-label'))));
    return candidate ? candidate.href : '';
  }

  /** Structure-only HTML (no text) so a failed read can be diagnosed without exposing page content. */
  const skeleton = (el) => (el ? el.outerHTML.replace(/>[^<]+</g, '><').replace(/\s(style|d|href|src|srcset|data-url)="[^"]*"/g, '').slice(0, 2000) : '');

  function debugInfo(lists, byName) {
    const first = lists.find((l) => l.length);
    const chain = [];
    for (let n = byName && byName.firstNameEl; n && chain.length < 9 && n !== document.body; n = n.parentElement) {
      chain.push(`${n.tagName.toLowerCase()}${n.className ? '.' + String(n.className).split(/\s+/).slice(0, 2).join('.') : ''}[${n.childElementCount}]`);
    }
    const rso = document.querySelector('#rso, #center_col, #main');
    return {
      url: location.href,
      title: document.title,
      directionsButtons: directionsButtons().length,
      placesHeadingFound: labelElements('places').length > 0,
      moreLinkFound: !!findMoreEl(),
      groupsOnPage: collectPack().groups,
      cardsByDirections: lists[0].length,
      cardsByPlaceId: lists[1].length,
      listings: (first || []).slice(0, 30).map((c) => c.name),
      cardSkeleton: first ? skeleton(first[0].card) : '',
      nameElementsOnPage: byName ? byName.nameElements : 0,
      nameFoundAsCard: !!(byName && byName.rank),
      nameAncestors: chain,
      resultsOutline: rso ? Array.from(rso.children).slice(0, 12).map((c) => `${c.tagName.toLowerCase()}${c.id ? '#' + c.id : ''}${c.className ? '.' + String(c.className).split(/\s+/).slice(0, 2).join('.') : ''}[${c.childElementCount}]`) : [],
      pageStart: clean(document.body ? document.body.innerText : '', 150),
    };
  }

  function waitForChanges(timeoutMs) {
    return new Promise((resolve) => {
      let settle = null;
      const finish = (changed) => { observer.disconnect(); clearTimeout(timer); clearTimeout(settle); resolve(changed); };
      const observer = new MutationObserver(() => { clearTimeout(settle); settle = setTimeout(() => finish(true), 150); });
      const timer = setTimeout(() => finish(false), timeoutMs);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
  }

  /* ---------- step 1: the local pack ("Places" list on the results page) ---------- */
  async function pack({ business }) {
    const target = norm(business);
    if (!target) return { ok: false, error: 'No business name given.' };

    // The Places list can render after the rest of the page: wait for it, but not longer than needed.
    let found;
    const started = Date.now();
    for (;;) {
      found = collectPack();
      const waited = Date.now() - started;
      if (found.cards.length >= 2 || waited > PACK_WAIT_MS) break;
      const hasSign = labelElements('places').length > 0 || !!findMoreEl();
      if (!hasSign && document.readyState === 'complete' && waited > NO_PACK_WAIT_MS) break; // no pack on this page
      await sleep(200);
    }
    const cards = found.cards;
    const top = cards.slice(0, 3);                    // the first three of the Places list are the local pack
    const lists = [cards, []];
    const base = {
      ok: true, source: 'pack', scanned: cards.length, moreHref: findMoreLink(), packSize: top.length,
      packNames: top.map((c) => c.name), debug: debugInfo(lists, { rank: null, size: 0, nameElements: 0 }),
    };
    const i = top.findIndex((c) => norm(c.name) === target);
    return i >= 0 ? Object.assign(base, { rank: i + 1, name: top[i].name, link: top[i].link }) : Object.assign(base, { rank: null });
  }

  /* ---------- step 2: the "More places" list, top N on that ONE page ---------- */
  async function list({ business, maxRank }) {
    const target = norm(business);
    if (!target) return { ok: false, error: 'No business name given.' };
    const limit = Math.max(1, Number(maxRank) || 20);
    const started = Date.now();
    const all = [];
    const known = new Set();
    let strategy = -1;
    let stale = 0;

    const absorb = () => {
      if (strategy < 0) strategy = STRATEGIES.findIndex((f) => f().length); // pick one and stay with it
      if (strategy >= 0) for (const c of STRATEGIES[strategy]()) if (!known.has(c.key)) { known.add(c.key); all.push(c); }
    };
    const find = () => {
      const i = all.slice(0, limit).findIndex((c) => norm(c.name) === target);
      return i >= 0 ? { rank: i + 1, name: all[i].name, link: all[i].link } : null;
    };
    let byName = { rank: null, size: 0, nameElements: 0 };
    const finish = (extra) => Object.assign({ ok: true, source: 'list', scanned: all.length || byName.size, debug: debugInfo(STRATEGIES.map((f) => f()), byName) }, extra);

    for (let round = 0; round < MAX_ROUNDS && Date.now() - started < TIME_BUDGET_MS; round++) {
      const before = all.length;
      absorb();
      const hit = find();
      if (hit) return finish(hit);
      if (all.length >= limit) break;                // the top N are loaded and the business is not among them

      // Load more of THIS page (never page 2): bring the last entry into view and let the list grow.
      if (all.length) all[all.length - 1].card.scrollIntoView({ block: 'end', behavior: 'instant' });
      window.scrollTo(0, document.documentElement.scrollHeight);
      await waitForChanges(WAIT_MS);
      absorb();
      if (all.length > before) { stale = 0; continue; }
      if (++stale >= 2) break;                       // nothing more is loading
    }
    if (!all.length) {                               // no list recognised: last resort, find the name on the page
      byName = findByName(target);
      if (byName.rank && byName.rank <= limit) return finish({ rank: byName.rank, name: byName.name, link: byName.link });
    }
    return finish({ rank: null, names: all.slice(0, 40).map((c, i) => ({ name: c.name, pos: i + 1 })) });
  }

  globalThis.__lprRank = { pack, list, _internals: { norm, findMoreLink } };
})();
