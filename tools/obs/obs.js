// Shared by the OBS browser-source pages. Reads the public JSON of the pool site.
const Q = new URLSearchParams(location.search);
const SRC = (Q.get('src') || 'https://pool.offchain.media').replace(/\/$/, '');
const $ = id => document.getElementById(id);
const fr = (n, d) => Number(n).toLocaleString('fr-FR', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }).replace(/[  ]/g, ' ');
const pad2 = n => String(n).padStart(2, '0');

function fmtHash(h) {
  if (!h || h <= 0) return '0 H/s';
  const u = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
  let i = 0;
  while (h >= 1000 && i < u.length - 1) { h /= 1000; i++; }
  return fr(h, h < 10 ? 2 : h < 100 ? 1 : 0) + ' ' + u[i];
}
function fmtBig(n) {
  if (!n || n <= 0) return '0';
  const u = ['', ' k', ' M', ' G', ' T', ' P'];
  let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return fr(n, n < 10 ? 2 : n < 100 ? 1 : 0) + u[i];
}
function fmtPercent(p) {
  if (!p || p <= 0) return '0 %';
  if (p >= 10) return fr(p, 0) + ' %';
  if (p >= 1) return fr(p, 1) + ' %';
  const d = Math.min(8, 1 - Math.floor(Math.log10(p)));
  return fr(p, d) + ' %';
}
function fmtClock(s) {
  s = Math.max(0, Math.floor(s));
  return pad2(Math.floor(s / 3600)) + ':' + pad2(Math.floor(s % 3600 / 60)) + ':' + pad2(s % 60);
}
// fixed-width digits, so a ticking clock set in Anton does not wobble
const digits = str => String(str).replace(/[0-9]/g, c => '<span class="dg">' + c + '</span>').replace(/:/g, '<span class="dg c">:</span>');
const fmtBtc = sats => fr(sats / 1e8, 2);
function setHtml(id, html) { const e = $(id); if (e && e.dataset.h !== html) { e.dataset.h = html; e.innerHTML = html; } }

const POOL = { data: null, skew: 0, lastGood: 0 };
const now = () => Date.now() + POOL.skew;
const fresh = () => POOL.data && Date.now() - POOL.lastGood < 120000;

// phase and seconds left, computed from the pool's clock rather than the computer's
function liveClock() {
  const d = POOL.data;
  if (!d || !d.live) return { phase: 'unknown', seconds: 0 };
  const t = now(), a = Date.parse(d.live.start), b = Date.parse(d.live.end);
  if (t < a) return { phase: 'before', seconds: (a - t) / 1000 };
  if (t < b) return { phase: 'live', seconds: (b - t) / 1000 };
  return { phase: 'after', seconds: 0 };
}
function foundBlocks() {
  const d = POOL.data;
  return ((d && d.pool && d.pool.blocksFound) || []).slice().sort((x, y) => y.height - x.height);
}

const listeners = [];
function onData(fn) { listeners.push(fn); if (POOL.data) fn(POOL.data); }
async function poll() {
  try {
    const r = await fetch(SRC + '/data.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    POOL.data = d; POOL.lastGood = Date.now();
    if (d.time) POOL.skew = Date.parse(d.time) - Date.now();
    listeners.forEach(fn => { try { fn(d); } catch (e) { console.error(e); } });
  } catch (e) { console.warn('pool data', e.message); }
}
function startPolling(ms) { poll(); setInterval(poll, ms || 10000); }

// reglages.js is a plain file edited by hand during the live; reloaded every 5 s
let REGLAGES = {};
const reglagesListeners = [];
function onReglages(fn) { reglagesListeners.push(fn); fn(REGLAGES); }
function loadReglages() {
  const s = document.createElement('script');
  s.src = 'reglages.js?x=' + Date.now();
  s.onload = () => { REGLAGES = window.REGLAGES || {}; reglagesListeners.forEach(fn => fn(REGLAGES)); s.remove(); };
  s.onerror = () => s.remove();
  document.head.appendChild(s);
}
function startReglages() { loadReglages(); setInterval(loadReglages, 5000); }
