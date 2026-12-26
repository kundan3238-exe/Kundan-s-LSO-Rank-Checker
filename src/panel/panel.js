/**
 * Side panel: the whole app. It opens ONE new tab and, for each keyword in
 * turn, searches Google in that same tab: first the local pack on the normal
 * results page and, only if the business is not in the top 3, the "More places"
 * list down to the chosen position. Not found = "-". If Google shows a
 * verification page the run pauses and resumes once it is solved. Every step
 * has a time limit and the current step is shown, so nothing can hang silently.
 * Keep the panel open while it runs.
 */
(function () {
  'use strict';

  const STORE_KEY = 'lpr.state';
  const MAX_KEYWORDS = 50;
  const GAP_MS = [1000, 2200];                 // pause between keywords
  const BLOCK_TIMEOUT_MS = 10 * 60 * 1000;     // how long to wait for the person
  const MAX_ATTEMPTS = 4;
  const NAV_TIMEOUT_MS = 20000;                // a page must be readable within this
  const UNREADABLE_GRACE_MS = 6000;            // an unreadable page this long means the person is needed
  const POLL_MS = 150;
  const PACK_TIMEOUT_MS = 15000;
  const LIST_TIMEOUT_MS = 45000;
  const SWAPPED = /message channel (is )?closed|back\/forward cache|Receiving end does not exist|context invalidated|moved into|Frame with ID|was removed|No frame with id/i;
  const GOOGLE_URL = /^https:\/\/(www\.)?google\.[a-z.]+\//i;
  const CANCELLED = Object.assign(new Error('Stopped.'), { cancelled: true });

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, min, max, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d; };
  const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['\u2019\u2018`\u00B4\u02BC]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();

  let rows = [];            // { keyword, status, rank, name, link, date, note, debug }
  let running = false;
  let cancelled = false;
  let blockPromise = null;  // set while the person is answering Google's check
  let tabId = null;         // the single tab used for every keyword
  let lastPage = null;      // last thing we saw in the tab: { href, title, error }
  let stepText = '';
  let currentKeyword = '';
  let runBusiness = '';     // the business the current results were checked for

  const alive = () => { if (cancelled) throw CANCELLED; };

  /** Rejects if `promise` takes longer than `ms`, naming what was being done. */
  function withTimeout(promise, ms, what) {
    let timer;
    const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out while ${what}.`)), ms); });
    return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
  }

  /* ---------- helpers ---------- */
  function parseKeywords(text) {
    const seen = new Set();
    const out = [];
    for (const line of String(text || '').split(/\r?\n/)) {
      const kw = line.replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!kw || seen.has(kw.toLowerCase())) continue;
      seen.add(kw.toLowerCase());
      out.push(kw);
    }
    return out;
  }

  const enc = (q) => encodeURIComponent(q).replace(/%20/g, '+');
  const serpUrl = (q) => `https://www.google.com/search?q=${enc(q)}&hl=en`;
  const localUrl = (q) => `https://www.google.com/search?q=${enc(q)}&tbm=lcl&hl=en`;

  function today() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  /** Google verification / consent pages need the person. */
  const isBlockedHref = (href) => /^https:\/\/(www\.)?google\.[a-z.]+\/sorry\//i.test(href || '') || /^https:\/\/consent\.google\./i.test(href || '');
  const blockedError = (why) => Object.assign(new Error(why || 'Google is asking for verification.'), { blocked: true });

  function setError(msg) { const el = $('error'); el.textContent = msg || ''; el.classList.toggle('hidden', !msg); }
  function setNotice(msg) { const el = $('notice'); el.textContent = msg || ''; el.classList.toggle('hidden', !msg); }
  function step(text) {
    stepText = text;
    const el = $('step');
    el.textContent = running && text ? `“${currentKeyword}”: ${text}` : '';
    el.classList.toggle('hidden', !(running && text));
  }

  /* ---------- persistence ---------- */
  let saveTimer = null;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      chrome.storage.local.set({
        [STORE_KEY]: { business: $('business').value, keywords: $('keywords').value, maxRank: $('maxRank').value, mapsOnly: $('mapsOnly').checked, runBusiness, rows },
      }).catch(() => {});
    }, 200);
  }

  /** The business's own Maps link, taken from any keyword where it was found in this run. */
  function businessLink() {
    const found = rows.find((r) => typeof r.rank === 'number' && r.link);
    return found ? found.link : '';
  }

  /** Every finished row gets a link: its own, else the business's link, else a Maps search for the name. */
  function linkFor(row) {
    if (row.link) return row.link;
    if (row.status !== 'done' && row.status !== 'error') return '';
    const name = row.name || runBusiness || $('business').value.trim();
    return businessLink() || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}`;
  }

  /* ---------- rendering ---------- */
  function badge(row) {
    const span = document.createElement('span');
    span.className = 'badge';
    const r = row.rank;
    if (row.status === 'queued') { span.className += ' b-low'; span.textContent = 'Waiting'; }
    else if (row.status === 'checking') { span.className += ' b-low'; span.textContent = 'Checking…'; }
    else if (row.status === 'idle') { span.className += ' b-low'; span.textContent = 'Not checked'; }
    else if (typeof r === 'number') { span.className += r <= 3 ? ' b-good' : r <= 10 ? ' b-mid' : ' b-low'; span.textContent = String(r); }
    else if (r === '-') { span.className += ' b-low'; span.textContent = '-'; }
    else { span.className += ' b-bad'; span.textContent = String(r || 'Error'); }
    return span;
  }

  function render() {
    document.body.classList.toggle('running', running);
    const total = rows.length;
    const settled = (r) => r.status === 'done' || r.status === 'error' || r.status === 'idle';
    const finished = rows.filter(settled).length;
    $('results').classList.toggle('hidden', total === 0);
    $('fill').style.width = total ? `${(finished / total) * 100}%` : '0';
    $('progress').textContent = running
      ? `${finished} of ${total} done…`
      : `${rows.filter((r) => r.status === 'done').length} of ${total} checked.`;
    step(stepText);

    const summary = $('summary');
    summary.replaceChildren();
    for (const row of rows) {
      const li = document.createElement('li');
      li.appendChild(document.createTextNode(`${row.keyword} - `));
      li.appendChild(badge(row));
      summary.appendChild(li);
    }

    const body = $('rows');
    body.replaceChildren();
    for (const row of rows) {
      const tr = body.insertRow();

      const link = tr.insertCell();
      const href = linkFor(row);
      if (href) {
        const a = document.createElement('a');
        a.href = href; a.textContent = 'Open'; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.title = href;
        link.appendChild(a);
      }

      const name = tr.insertCell();
      name.textContent = row.name || '';
      if (row.note) { const n = document.createElement('span'); n.className = 'note'; n.textContent = row.note; name.appendChild(n); }

      tr.insertCell().appendChild(badge(row));
      tr.insertCell().textContent = row.keyword;
    }

    const hasData = rows.some((r) => r.status === 'done' || r.status === 'error');
    $('run').classList.toggle('hidden', running);
    $('stop').classList.toggle('hidden', !running);
    $('copy').disabled = !hasData;
    $('summaryCopy').disabled = !hasData;
    $('clear').disabled = running;
    $('retry').classList.toggle('hidden', running || !rows.some((r) => r.status === 'error' || r.status === 'idle'));
  }

  /* ---------- the one tab ---------- */
  /** What the tab is showing right now, read from inside the page (does not depend on tab.url). */
  async function probe() {
    try {
      const [out] = await withTimeout(chrome.scripting.executeScript({
        target: { tabId },
        func: () => ({ href: location.href, state: document.readyState, title: document.title }),
      }), 6000, 'reading the page');
      lastPage = out && out.result ? out.result : { error: 'No answer from the page.' };
    } catch (err) {
      lastPage = { error: (err && err.message) || String(err) };
    }
    return lastPage;
  }

  /** Polls until the tab shows a page that has stopped loading (readyState interactive or complete). */
  async function waitReady(maxMs = NAV_TIMEOUT_MS) {
    const deadline = Date.now() + maxMs;
    let p = null;
    while (Date.now() < deadline) {
      alive();
      p = await probe();
      if (p.error && /No tab with id/i.test(p.error)) throw Object.assign(new Error('The checking tab was closed.'), { tabClosed: true });
      if (p.href && p.href !== 'about:blank' && p.state !== 'loading') return p;
      await sleep(POLL_MS);
    }
    return p || { error: 'The page did not respond.' };
  }

  /**
   * Navigates the single tab and returns as soon as the new page is readable (no waiting for images or
   * the 'complete' event). Throws {blocked} when Google needs the person.
   */
  async function navigate(url, label) {
    alive();
    step(label);
    const previous = lastPage && lastPage.href ? lastPage.href : '';
    try {
      await chrome.tabs.update(tabId, { url });
    } catch (err) {
      throw Object.assign(new Error('The checking tab was closed.'), { tabClosed: true });
    }
    const started = Date.now();
    let sawLoading = false;
    let p = null;
    while (Date.now() - started < NAV_TIMEOUT_MS) {
      alive();
      p = await probe();
      if (p.error && /No tab with id/i.test(p.error)) throw Object.assign(new Error('The checking tab was closed.'), { tabClosed: true });
      if (p.state === 'loading') sawLoading = true;
      const fresh = !!p.href && p.href !== 'about:blank' && (p.href !== previous || sawLoading);
      if (fresh && p.state !== 'loading') break;
      if (p.error && Date.now() - started > UNREADABLE_GRACE_MS) break;  // not a page we can read
      await sleep(POLL_MS);
    }
    lastPage = p;
    if (!p || p.error) throw blockedError(`Chrome could not read the page (${(p && p.error) || 'no answer'}). If Google is showing a consent or sign-in page, complete it in the tab.`);
    if (isBlockedHref(p.href)) throw blockedError();
    if (!GOOGLE_URL.test(p.href)) throw new Error(`Google sent the tab to an unexpected page: ${p.href}`);
    return p;
  }

  /** Brings the tab forward until the person has answered Google. */
  function solveBlock(reason) {
    if (blockPromise) return blockPromise;
    blockPromise = (async () => {
      try {
        setNotice(reason || 'Google is asking you to verify. Solve it in the checking tab; the checks resume automatically afterward.');
        step('waiting for you to solve Google’s check…');
        try {
          const tab = await chrome.tabs.update(tabId, { active: true });
          await chrome.windows.update(tab.windowId, { focused: true });
        } catch (_) { /* window gone */ }
        const deadline = Date.now() + BLOCK_TIMEOUT_MS;
        while (!cancelled && Date.now() < deadline) {
          await sleep(1500);
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (!tab) return false;
          const p = await probe();
          if (p.href && GOOGLE_URL.test(p.href) && !isBlockedHref(p.href) && p.state === 'complete') return true;
        }
        return false;
      } finally {
        setNotice('');
        blockPromise = null;
      }
    })();
    return blockPromise;
  }

  /* ---------- reading the page ---------- */
  /** Runs __lprRank[fn](arg) inside the tab; if Google swaps the page meanwhile, waits and retries. */
  async function callPage(fn, arg, timeoutMs) {
    let lastErr = null;
    for (let tries = 0; tries < 4; tries++) {
      alive();
      try {
        await withTimeout(chrome.scripting.executeScript({ target: { tabId }, files: ['src/content/rank.js'] }), 8000, 'preparing the page');
        const [out] = await withTimeout(chrome.scripting.executeScript({
          target: { tabId },
          func: (name, a) => globalThis.__lprRank[name](a),
          args: [fn, arg],
        }), timeoutMs, fn === 'pack' ? 'reading the local pack' : 'reading the “More places” list');
        if (out && out.result) return out.result;
        lastErr = new Error('The page returned no data.');
      } catch (err) {
        lastErr = err;
        if (!SWAPPED.test((err && err.message) || '')) throw err;
      }
      await sleep(700);
      const p = await waitReady();
      if (p.error || isBlockedHref(p.href)) throw blockedError();
    }
    throw lastErr || new Error('Could not read the page.');
  }

  /** One full pass for a keyword: local pack first, then "More places". */
  async function attemptKeyword(keyword, cfg) {
    await navigate(serpUrl(keyword), 'searching Google…');
    step('reading the local pack…');
    const first = await callPage('pack', { business: cfg.business }, PACK_TIMEOUT_MS);
    if (!first.ok) throw new Error(first.error || 'Could not read the results page.');
    if (typeof first.rank === 'number') return Object.assign(first, { source: 'pack' });

    // Business not found in pack.
    if (cfg.mapsOnly) {
       const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(keyword)}`;
       await navigate(maps, 'opening Maps…');
       step(`looking for business in Maps (top ${cfg.maxRank})…`);
       const res = await callPage('list', { business: cfg.business, maxRank: cfg.maxRank }, LIST_TIMEOUT_MS);
       if (!res.ok) throw new Error(res.error || 'Could not read Maps.');
       return Object.assign(res, { source: 'maps', packNames: first.packNames || [] });
    }

    const more = GOOGLE_URL.test(first.moreHref || '') ? first.moreHref : localUrl(keyword);
    await navigate(more, 'not in the top 3, opening “More places”…');
    step(`looking down the list to position ${cfg.maxRank}…`);
    const second = await callPage('list', { business: cfg.business, maxRank: cfg.maxRank }, LIST_TIMEOUT_MS);

    if (second.ok && typeof second.rank === 'number') {
        return Object.assign(second, { source: 'list', packNames: first.packNames || [] });
    }

    // Fallback: Still not found, check Maps
    const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(keyword)}`;
    await navigate(maps, 'not in “More places”, opening Maps…');
    step(`looking for business in Maps (top ${cfg.maxRank})…`);
    const mapsRes = await callPage('list', { business: cfg.business, maxRank: cfg.maxRank }, LIST_TIMEOUT_MS);

    if (!mapsRes.ok) throw new Error(mapsRes.error || 'Could not read Maps.');
    return Object.assign(mapsRes, { source: 'maps', packNames: first.packNames || [] });
  }

  async function checkKeyword(keyword, cfg) {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      alive();
      try {
        return await attemptKeyword(keyword, cfg);
      } catch (err) {
        if (!(err && err.blocked)) throw err;
        if (!(await solveBlock(/could not read/i.test(err.message) ? err.message : undefined))) throw new Error('Google verification was not completed.');
        lastPage = null; // solved: search this keyword again from the start
      }
    }
    throw new Error('Google kept asking for verification.');
  }

  function applyResult(row, res, cfg) {
    row.date = today();
    row.status = 'done';
    row.debug = res.debug || null;

    // What the local pack on the results page contained (shown when "More places" was needed).
    const short = (t) => (t.length > 28 ? `${t.slice(0, 27)}…` : t);
    const packInfo = res.packNames
      ? (res.packNames.length ? ` Pack was: ${res.packNames.map(short).join(', ')}.` : ' No local pack recognised on the results page.')
      : '';

    if (typeof res.rank === 'number') {
      Object.assign(row, { rank: res.rank, name: res.name, link: res.link, note: res.source === 'pack' ? 'Found in the local pack.' : `Found in “More places”.${packInfo}` });
      return;
    }
    const target = norm(cfg.business);
    const close = (res.names || []).find((n) => { const k = norm(n.name); return k && (k.includes(target) || (k.length >= 4 && target.includes(k))); });
    Object.assign(row, {
      rank: '-', name: cfg.business, link: '',
      note: (!res.scanned ? 'No businesses could be read on the results page (see Copy diagnostics).'
        : close ? `Similar listing at #${close.pos}: “${close.name}”`
        : `Not in the top ${Math.min(res.scanned, cfg.maxRank)} listings.`) + packInfo,
    });
  }

  /** True when the page gave us nothing to rank against (no pack, no list): worth one more try. */
  const nothingRead = (res) => !!res && typeof res.rank !== 'number' && !res.scanned && !(res.packNames && res.packNames.length);

  /** Checks a keyword; if it failed or nothing could be read, tries once more before giving up. */
  async function checkWithRetry(keyword, cfg) {
    let res = null;
    let failure = null;
    try {
      res = await checkKeyword(keyword, cfg);
    } catch (err) {
      if (err && (err.cancelled || err.tabClosed)) throw err;
      failure = err;
    }
    if (!cancelled && (failure || nothingRead(res))) {
      step('nothing could be read, trying this keyword once more…');
      await sleep(1500);
      return checkKeyword(keyword, cfg);   // a second failure is reported as the error
    }
    if (failure) throw failure;
    return res;
  }

  /* ---------- the run ---------- */
  /** retryOnly = true re-checks just the keywords that failed or were not reached, keeping finished ones. */
  async function start(retryOnly) {
    setError('');
    let business;
    let indices;
    if (retryOnly === true) {
      business = runBusiness || $('business').value.replace(/\s+/g, ' ').trim();
      indices = rows.map((r, i) => (r.status === 'done' ? -1 : i)).filter((i) => i >= 0);
      if (!indices.length) return;
      for (const i of indices) Object.assign(rows[i], { status: 'queued', rank: '', name: '', link: '', date: '', note: '', debug: null });
    } else {
      business = $('business').value.replace(/\s+/g, ' ').trim();
      const keywords = parseKeywords($('keywords').value);
      if (!business) return setError('Enter your business name.');
      if (!keywords.length) return setError('Enter at least one keyword.');
      if (keywords.length > MAX_KEYWORDS) return setError(`Up to ${MAX_KEYWORDS} keywords at a time.`);
      rows = keywords.map((keyword) => ({ keyword, status: 'queued', rank: '', name: '', link: '', date: '', note: '', debug: null }));
      indices = rows.map((_, i) => i);
      runBusiness = business;
    }
    const cfg = { business, maxRank: clamp($('maxRank').value, 3, 60, 20), mapsOnly: $('mapsOnly').checked };
    $('maxRank').value = cfg.maxRank;

    running = true;
    cancelled = false;
    lastPage = null;
    render();
    save();

    try {
      step('opening a new tab…');
      const win = await chrome.windows.getCurrent();
      const tab = await chrome.tabs.create({ windowId: win.id, url: 'about:blank', active: true });
      tabId = tab.id;

      for (let k = 0; k < indices.length && !cancelled; k++) {
        const row = rows[indices[k]];
        currentKeyword = row.keyword;
        row.status = 'checking';
        render();
        try {
          const res = await checkWithRetry(row.keyword, cfg);
          if (res) applyResult(row, res, cfg);
        } catch (err) {
          if (err && (err.cancelled || err.tabClosed)) { row.status = 'idle'; throw err; }
          Object.assign(row, {
            status: 'error', rank: 'Error', name: cfg.business, link: '', date: today(),
            note: `${(err && err.message) || 'Failed.'}${lastPage && lastPage.href ? ` (page: ${lastPage.href.slice(0, 80)})` : ''}`,
            debug: Object.assign({ error: (err && err.message) || 'Failed.', step: stepText }, lastPage || {}),
          });
        }
        render();
        save();
        if (!cancelled && k < indices.length - 1) { step('short pause before the next keyword…'); await sleep(GAP_MS[0] + Math.random() * (GAP_MS[1] - GAP_MS[0])); }
      }
    } catch (err) {
      if (!(err && err.cancelled)) setError((err && err.message) || String(err));
    } finally {
      running = false;
      stepText = '';
      for (const row of rows) if (row.status === 'queued' || row.status === 'checking') row.status = 'idle';
      await closeTab();
      setNotice('');
      render();
      save();
    }
  }

  async function closeTab() {
    if (tabId == null) return;
    const id = tabId;
    tabId = null;
    try { await chrome.tabs.remove(id); } catch (_) { /* already closed */ }
  }

  async function stop() {
    cancelled = true;
    $('stop').disabled = true;
    await closeTab();
    $('stop').disabled = false;
  }

  /* ---------- copying ---------- */
  function guard(text) {
    if (text === '-') return text; // a plain dash is our "not found" marker
    return /^[=@\t\r]/.test(text) || /^[+-](?![\d\s().,-]+$)/.test(text) ? `'${text}` : text;
  }

  const usable = () => rows.filter((r) => r.status === 'done' || r.status === 'error');

  const tsvCell = (v) => (v == null ? '' : guard(String(v)).replace(/[\t\r\n]+/g, ' '));

  function toTsv(includeHeader) {
    const lines = usable().map((r) => [linkFor(r), r.name, r.keyword, r.rank].map(tsvCell).join('\t'));
    if (includeHeader) lines.unshift(['Maps Link', 'Business Name', 'Keyword', 'Local Pack Rank'].join('\t'));
    return lines.join('\n');
  }

  async function copyText(text, doneMessage) {
    setError('');
    try {
      await navigator.clipboard.writeText(text);
      $('progress').textContent = doneMessage;
    } catch (err) {
      setError((err && err.message) || 'Could not copy.');
    }
  }

  const copy = () => copyText(toTsv($('withHeader').checked), `Copied ${usable().length} row(s). Paste into Google Sheets.`);
  // keyword in one cell, rank in the next (tab-separated, so Google Sheets splits them into two columns)
  const copySummary = () => copyText(usable().map((r) => [r.keyword, r.rank].map(tsvCell).join('\t')).join('\n'), 'Summary copied.');

  const copyDiagnostics = () => copyText(JSON.stringify({
    extension: chrome.runtime.getManifest().version,
    business: $('business').value,
    checkedAt: new Date().toISOString(),
    rows: rows.map((r) => ({ keyword: r.keyword, status: r.status, rank: r.rank, note: r.note, debug: r.debug || null })),
  }, null, 2), 'Diagnostics copied. Paste them to your assistant.');

  /* ---------- init ---------- */
  async function init() {
    const saved = (await chrome.storage.local.get(STORE_KEY))[STORE_KEY];
    if (saved) {
      $('business').value = saved.business || '';
      $('keywords').value = saved.keywords || '';
      $('maxRank').value = saved.maxRank || 20;
      $('mapsOnly').checked = !!saved.mapsOnly;
      runBusiness = saved.runBusiness || saved.business || '';
      rows = (saved.rows || []).map((r) => (r.status === 'queued' || r.status === 'checking' ? { ...r, status: 'idle' } : r));
    }
    for (const id of ['business', 'keywords', 'maxRank']) $(id).addEventListener('input', save);
    $('run').addEventListener('click', () => start(false));
    $('retry').addEventListener('click', () => start(true));
    $('stop').addEventListener('click', stop);
    $('copy').addEventListener('click', copy);
    $('summaryCopy').addEventListener('click', copySummary);
    $('diag').addEventListener('click', copyDiagnostics);
    $('clear').addEventListener('click', () => { rows = []; render(); save(); });
    $('reset').addEventListener('click', async () => {
      if (confirm("Are you sure? This will clear all data and restart the extension.")) {
        await chrome.storage.local.clear();
        chrome.runtime.reload();
      }
    });
    render();
  }

  window.addEventListener('pagehide', () => { cancelled = true; if (tabId != null) chrome.tabs.remove(tabId).catch(() => {}); });
  init();
})();
