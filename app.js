'use strict';

// ── WYKOP API v3 ──────────────────────────────────────────────────────────────

const WykopApi = {
  BASE: 'https://wykop.pl/api/v3',
  token: null,
  lastId: 0,

  async authenticate() {
    const res = await fetch(`${this.BASE}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: { key: S.appkey, secret: S.secret } }),
    });
    const json = await res.json();
    if (!res.ok) {
      throw new Error(json?.meta?.error?.message || `HTTP ${res.status}`);
    }
    this.token = json.data?.token;
    if (!this.token) throw new Error('Brak tokenu w odpowiedzi');
  },

  async _get(path) {
    const res = await fetch(`${this.BASE}${path}`, {
      headers: this.token ? { 'Authorization': `Bearer ${this.token}` } : {},
    });
    if (res.status === 401) {
      await this.authenticate();
      return this._get(path); // retry once
    }
    const json = await res.json();
    if (!res.ok) throw new Error(json?.meta?.error?.message || `HTTP ${res.status}`);
    return json;
  },

  async fetchInitial(tag) {
    const json = await this._get(`/tags/${encodeURIComponent(tag)}/stream?type=entry&sort=newest`);
const entries = (json.data || []).map(normalizeEntry).reverse(); // chronological
    if (entries.length) this.lastId = Math.max(...entries.map(e => Number(e.id)));
    return entries;
  },

  async fetchNewer(tag) {
    const json = await this._get(`/tags/${encodeURIComponent(tag)}/stream?type=entry&sort=newest`);
    const all = (json.data || []).map(normalizeEntry);
    const newer = all.filter(e => Number(e.id) > this.lastId).reverse(); // chronological
    if (newer.length) this.lastId = Math.max(...newer.map(e => Number(e.id)));
    return newer;
  },
};

// ── ENTRY NORMALIZATION ───────────────────────────────────────────────────────

function extractYouTubeId(url) {
  const m = String(url).match(/(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function normalizeMedia(e) {
  const m = e.media;
  if (m?.embed?.url) {
    const ytId = extractYouTubeId(m.embed.url);
    if (ytId) return { type: 'youtube', id: ytId };
    if (m.embed.preview) return { type: 'image', url: m.embed.preview };
  }
  if (m?.photo?.url) {
    const url = m.photo.url;
    return { type: url.toLowerCase().includes('.gif') ? 'gif' : 'image', url };
  }
  return null;
}

function normalizeEntry(e) {
  return {
    id:      e.id,
    author:  { login: e.author?.username ?? 'unknown' },
    content: e.content ?? '',
    date:    e.created_at ?? e.date ?? new Date().toISOString(),
    media:   normalizeMedia(e),
  };
}

// ── SETTINGS ──────────────────────────────────────────────────────────────────

const S = {
  get tag()     { return localStorage.getItem('wtm_tag') ?? ''; },
  set tag(v)    { localStorage.setItem('wtm_tag', v); },
  get appkey()  { return localStorage.getItem('wtm_appkey') ?? ''; },
  set appkey(v) { localStorage.setItem('wtm_appkey', v); },
  get secret()  { return localStorage.getItem('wtm_secret') ?? ''; },
  set secret(v) { localStorage.setItem('wtm_secret', v); },
  get speed()   { return parseFloat(localStorage.getItem('wtm_speed') ?? '0.6'); },
  set speed(v)  { localStorage.setItem('wtm_speed', String(v)); },
};

// ── DOM REFS ──────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

const screenConfig = $('screen-config');
const screenFeed   = $('screen-feed');
const inputTag     = $('input-tag');
const inputAppkey  = $('input-appkey');
const inputSecret  = $('input-secret');
const inputSpeed   = $('input-speed');
const speedDisplay = $('speed-display');
const btnStart     = $('btn-start');
const authError    = $('auth-error');
const tagDisplay   = $('tag-display');
const btnSettings  = $('btn-settings');
const feedEl       = $('feed');
const feedInner    = $('feed-inner');
const statusBadge  = $('status-badge');
const btnPause         = $('btn-pause');
const pauseIcon        = $('pause-icon');
const btnLive          = $('btn-live');
const progressRingCirc = document.querySelector('#progress-ring circle');
const RING_CIRC        = 169.6; // 2π × r(27)

// ── APP STATE ─────────────────────────────────────────────────────────────────

// IDLE | SCROLLING | WAITING | PAUSED
let state            = 'IDLE';
let rafId            = null;
let pollTimer        = null;
let prefetching      = false;
let lastEntryEl      = null;
let _expectedScrollTop = 0;   // what scrollTop should be after last auto-tick
let _scrollAccum      = 0;   // sub-pixel accumulator for speeds < 1
let _totalEntries    = 0;

const MAX_ENTRIES       = 20;
const PREFETCH_AHEAD_PX = 250;
const POLL_INTERVAL_MS  = 8_000;

// ── RENDER ────────────────────────────────────────────────────────────────────

function fmtTime(iso) {
  return new Date(iso).toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit' });
}

function esc(s) {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function makeMediaHtml(media) {
  if (!media) return '';
  if (media.type === 'image') {
    return `<div class="entry-media">` +
      `<a href="${esc(media.url)}" target="_blank" rel="noopener noreferrer">` +
      `<img src="${esc(media.url)}" loading="lazy" alt="" decoding="async">` +
      `</a></div>`;
  }
  if (media.type === 'gif') {
    return `<div class="entry-media entry-media--gif">` +
      `<a href="${esc(media.url)}" target="_blank" rel="noopener noreferrer">` +
      `<img src="${esc(media.url)}" loading="lazy" alt="">` +
      `</a><span class="media-badge">GIF</span>` +
      `</div>`;
  }
  if (media.type === 'youtube') {
    return `<div class="entry-media entry-media--video">` +
      `<iframe src="https://www.youtube-nocookie.com/embed/${esc(media.id)}" ` +
      `loading="lazy" allowfullscreen frameborder="0" title="YouTube" allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture"></iframe>` +
      `</div>`;
  }
  return '';
}

const URL_RE = /https?:\/\/[^\s<>"']+/g;

function linkify(text) {
  URL_RE.lastIndex = 0;
  let last = 0, result = '', m;
  while ((m = URL_RE.exec(text)) !== null) {
    result += esc(text.slice(last, m.index));
    // strip trailing punctuation that's unlikely part of the URL
    const url = m[0].replace(/[.,;!?)\]]+$/, '');
    result += `<a href="${url}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
    last = m.index + url.length;
  }
  result += esc(text.slice(last));
  return result;
}

function makeEntryEl(e) {
  const d = document.createElement('div');
  d.className = 'entry';
  d.dataset.id = e.id;
  d.innerHTML =
    `<div class="entry-header">` +
      `<span class="entry-date">${fmtTime(e.date)}</span>` +
      `<span class="entry-author">@${esc(e.author.login)}</span>` +
    `</div>` +
    `<div class="entry-content">${linkify(e.content)}</div>` +
    makeMediaHtml(e.media);
  return d;
}

function appendEntries(entries) {
  if (!entries.length) return;
  const frag = document.createDocumentFragment();
  for (const e of entries) {
    const el = makeEntryEl(e);
    frag.appendChild(el);
    lastEntryEl = el;
    _totalEntries++;
  }
  feedInner.appendChild(frag);

  // Trim oldest entries to keep history at MAX_ENTRIES
  while (_totalEntries > MAX_ENTRIES && feedInner.firstElementChild) {
    const removed = feedInner.firstElementChild;
    const h = removed.offsetHeight;
    removed.remove();
    // Compensate scrollTop so viewport doesn't jump (scroll anchoring may not fire)
    feedEl.scrollTop = Math.max(0, feedEl.scrollTop - h);
    _expectedScrollTop = Math.max(0, _expectedScrollTop - h);
    _totalEntries--;
  }
}

// ── rAF SCROLL LOOP ───────────────────────────────────────────────────────────

function tick() {
  if (state !== 'SCROLLING') { rafId = null; return; }

  // Detect manual scroll-up since last tick
  if (feedEl.scrollTop < _expectedScrollTop - 8) {
    state = 'PAUSED';
    pauseIcon.textContent = '▶';
    document.body.classList.add('is-paused');
    updateLiveBtn();
    rafId = null;
    return;
  }

  _scrollAccum += S.speed;
  if (_scrollAccum >= 1) {
    const step = Math.floor(_scrollAccum);
    _scrollAccum -= step;
    feedEl.scrollTop += step;
    _expectedScrollTop = feedEl.scrollTop;
    updateProgressRing();
  }

  // Pre-fetch when nearing end
  if (!prefetching) {
    const remaining = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight;
    if (remaining < PREFETCH_AHEAD_PX) {
      prefetching = true;
      prefetch();
    }
  }

  if (state === 'SCROLLING') {
    rafId = requestAnimationFrame(tick);
  } else {
    rafId = null;
  }
}

async function prefetch() {
  try {
    const entries = await WykopApi.fetchNewer(S.tag);
    if (entries.length) {
      appendEntries(entries);
    } else {
      enterWaiting();
    }
  } catch {
    enterWaiting();
  } finally {
    prefetching = false;
  }
}

// ── WAITING STATE ─────────────────────────────────────────────────────────────

function enterWaiting() {
  state = 'WAITING';
  btnPause.classList.add('is-waiting');

  // Scroll so last entry is at the top of the viewport
  const target = lastEntryEl
    ? lastEntryEl.getBoundingClientRect().top - feedEl.getBoundingClientRect().top + feedEl.scrollTop - 10
    : feedEl.scrollTop;

  animateScrollTo(Math.max(0, target), schedulePoll);
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(async () => {
    if (state !== 'WAITING') return;
    try {
      const entries = await WykopApi.fetchNewer(S.tag);
      if (entries.length) {
        appendEntries(entries);
        hideBadge();
        startScrolling();
      } else {
        schedulePoll();
      }
    } catch {
      schedulePoll();
    }
  }, POLL_INTERVAL_MS);
}

// ── SMOOTH ANIMATION ──────────────────────────────────────────────────────────

function animateScrollTo(target, cb) {
  const start = feedEl.scrollTop;
  const dist  = target - start;
  if (Math.abs(dist) < 2) { feedEl.scrollTop = target; cb?.(); return; }
  const t0  = performance.now();
  const DUR = 500;

  (function step(now) {
    let p = Math.min((now - t0) / DUR, 1);
    p = p < 0.5 ? 2 * p * p : -1 + (4 - 2 * p) * p;
    feedEl.scrollTop = start + dist * p;
    if (p < 1) requestAnimationFrame(step);
    else { feedEl.scrollTop = target; cb?.(); }
  })(performance.now());
}

// ── CONTROLS ──────────────────────────────────────────────────────────────────

function startScrolling() {
  state = 'SCROLLING';
  pauseIcon.textContent = '⏸';
  document.body.classList.remove('is-paused');
  btnPause.classList.remove('is-waiting');
  hideBadge();
  hideLiveBtn();
  _expectedScrollTop = feedEl.scrollTop;
  _scrollAccum = 0;
  if (!rafId) rafId = requestAnimationFrame(tick);
}

function stopScrolling() {
  if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
}

function togglePause() {
  if (state === 'SCROLLING') {
    stopScrolling();
    state = 'PAUSED';
    pauseIcon.textContent = '▶';
    document.body.classList.add('is-paused');
    updateLiveBtn();
  } else if (state === 'PAUSED') {
    startScrolling();
  }
}

function jumpToLive() {
  feedEl.scrollTop = feedEl.scrollHeight;
  _expectedScrollTop = feedEl.scrollTop;
  startScrolling();
}

function updateLiveBtn() {
  const atBottom = feedEl.scrollHeight - feedEl.scrollTop - feedEl.clientHeight < 60;
  btnLive.hidden = atBottom;
}

function hideLiveBtn() { btnLive.hidden = true; }

function updateProgressRing() {
  const scrollable = feedEl.scrollHeight - feedEl.clientHeight;
  const progress   = scrollable > 0 ? Math.min(feedEl.scrollTop / scrollable, 1) : 0;
  progressRingCirc.style.strokeDashoffset = RING_CIRC * (1 - progress);
}

// ── BADGE ─────────────────────────────────────────────────────────────────────

function showBadge(text) {
  statusBadge.textContent = text;
  statusBadge.hidden = false;
}

function hideBadge() {
  statusBadge.hidden = true;
}

// ── SCREEN TRANSITIONS ────────────────────────────────────────────────────────

function showConfig() {
  stopScrolling();
  clearTimeout(pollTimer);
  state = 'IDLE';
  screenFeed.hidden   = true;
  screenConfig.hidden = false;
  inputTag.value      = S.tag;
  inputAppkey.value   = S.appkey;
  inputSecret.value   = S.secret;
  inputSpeed.value    = S.speed;
  speedDisplay.textContent = S.speed.toFixed(2).replace(/\.?0+$/, '') || '0.6';
  authError.hidden    = true;
}

async function showFeed() {
  const tag = inputTag.value.trim().replace(/^#+/, '');
  if (!tag) { inputTag.focus(); inputTag.classList.add('error'); return; }
  inputTag.classList.remove('error');

  const key    = inputAppkey.value.trim();
  const secret = inputSecret.value.trim();
  if (!key || !secret) {
    authError.textContent = 'Podaj App Key i App Secret (zarejestruj aplikację na dev.wykop.pl).';
    authError.hidden = false;
    return;
  }

  S.tag    = tag;
  S.appkey = key;
  S.secret = secret;
  S.speed  = parseFloat(inputSpeed.value);

  btnStart.disabled    = true;
  btnStart.textContent = 'Łączenie...';
  authError.hidden     = true;

  try {
    await WykopApi.authenticate();
    const entries = await WykopApi.fetchInitial(tag);

    stopScrolling();
    clearTimeout(pollTimer);
    feedInner.innerHTML = '';
    feedEl.scrollTop    = 0;
    _expectedScrollTop  = 0;
    _totalEntries       = 0;
    lastEntryEl         = null;
    prefetching         = false;
    hideLiveBtn();

    screenConfig.hidden    = true;
    screenFeed.hidden      = false;
    tagDisplay.textContent = `#${tag}`;

    if (entries.length) appendEntries(entries);
    startScrolling();
  } catch (err) {
    authError.textContent = `Błąd: ${err.message}`;
    authError.hidden      = false;
  } finally {
    btnStart.disabled    = false;
    btnStart.textContent = 'Połącz i start';
  }
}

// ── EVENTS ────────────────────────────────────────────────────────────────────

inputSpeed.addEventListener('input', () => {
  const v = parseFloat(inputSpeed.value);
  speedDisplay.textContent = v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  S.speed = v;
});

btnStart.addEventListener('click', showFeed);

inputTag.addEventListener('input', () => inputTag.classList.remove('error'));

btnSettings.addEventListener('click', showConfig);

btnPause.addEventListener('click', togglePause);
btnLive.addEventListener('click', jumpToLive);

feedEl.addEventListener('scroll', () => {
  updateProgressRing();
  if (state === 'PAUSED') updateLiveBtn();
}, { passive: true });

// ── INIT ──────────────────────────────────────────────────────────────────────

(async () => {
  // Load credentials from server-side config.json (Docker volume mount)
  try {
    const res = await fetch('/config.json');
    if (res.ok) {
      const cfg = await res.json();
      if (cfg.appkey) S.appkey = cfg.appkey;
      if (cfg.secret) S.secret = cfg.secret;
    }
  } catch { /* no config file — use localStorage */ }

  inputTag.value    = S.tag;
  inputAppkey.value = S.appkey;
  inputSecret.value = S.secret;
  inputSpeed.value  = S.speed;
  speedDisplay.textContent = S.speed.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
})();
