// Shared helpers for the public page and the dashboard (vanilla JS, no build step).
const TWO32 = 4294967296;
/** decimal comma, as numbers are written in French */
function fr(s) { return String(s).replace('.', ','); }

function fmtHash(h) {
  if (!Number.isFinite(h) || h <= 0) return '0 H/s';
  const u = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
  let i = 0; while (h >= 1000 && i < u.length - 1) { h /= 1000; i++; }
  return `${fr(h < 10 ? h.toFixed(2) : h < 100 ? h.toFixed(1) : Math.round(h))} ${u[i]}`;
}
function fmtCompact(n) {
  if (!Number.isFinite(n)) return '–';
  if (n === 0) return '0';
  if (Math.abs(n) < 1) return fr(n.toPrecision(3));
  const u = ['', 'k', 'M', 'G', 'T', 'P', 'E'];
  let i = 0; while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${fr(n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : Math.round(n))}${u[i]}`;
}
function fmtBtc(sats) {
  if (!Number.isFinite(sats)) return '–';
  return fr((sats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')) + ' BTC';
}
function fmtSats(sats) { return Number.isFinite(sats) ? sats.toLocaleString('fr-FR') + ' sats' : '–'; }
function fmtPct(p, digits = 2) { return Number.isFinite(p) ? `${fr((p * 100).toFixed(digits))} %` : '–'; }
/** a percentage already computed by the pool (2 decimals) */
function fmtSharePercent(v) { return Number.isFinite(Number(v)) ? `${Number(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} %` : '–'; }
function fmtProb(p) {
  if (!Number.isFinite(p) || p <= 0) return '0 %';
  if (p < 1e-6) return `${fr((p * 100).toFixed(Math.min(14, 1 - Math.floor(Math.log10(p * 100)))))} %`;
  if (p < 0.01) return `${fr((p * 100).toFixed(4))} %`;
  return `${fr((p * 100).toFixed(2))} %`;
}
function fmtDuration(s) {
  if (!Number.isFinite(s) || s < 0) return '–';
  if (s > 0 && s < 1) return '< 1 s';
  s = Math.round(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 36500) return `${Math.round(d / 365).toLocaleString('fr-FR')} ans`;
  if (d > 365) return `${fr((d / 365).toFixed(1))} ans`;
  if (d > 0) return `${d} j ${h} h`;
  if (h > 0) return `${h} h ${String(m).padStart(2, '0')} min`;
  if (m > 0) return `${m} min ${String(sec).padStart(2, '0')} s`;
  return `${sec} s`;
}
/** ratio in [0, 1] shown as a percentage with sensible precision (0.0000012 % rather than 0.00000120 %) */
function fmtRatio(r) {
  if (!Number.isFinite(r) || r < 0) return '–';
  if (r >= 1) return '100 %';
  const pct = r * 100;
  if (pct === 0) return '0 %';
  if (pct >= 1) return `${fr(pct.toFixed(2))} %`;
  if (pct >= 1e-7) return `${fr(Number(pct.toPrecision(2)).toFixed(9).replace(/0+$/, ''))} %`;
  return 'moins de 0,0000001 %';
}
/** best share expressed against the block difficulty */
function fmtBestShare(best, ratio) {
  if (!(best > 0)) return { n: '–', sub: 'aucune share pour l’instant' };
  if (ratio >= 1) return { n: fmtCompact(best), sub: 'un bloc valide (au-dessus de la difficulté réseau)' };
  return { n: fmtCompact(best), sub: `${fmtRatio(ratio)} de la difficulté d’un bloc` };
}
/** true when the pool is not on mainnet: numbers are then meaningless and the pages say so */
function isTestNetwork(d) { const n = d && d.rule && d.rule.network; return !!n && n !== 'mainnet'; }
function fmtOdds(p) {
  if (!Number.isFinite(p) || p <= 0) return '–';
  const n = 1 / p;
  if (n >= 1e9) return `1 sur ${(n / 1e9).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} milliards`;
  return n >= 1e6 ? `1 sur ${(n / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} millions` : `1 sur ${Math.round(n).toLocaleString('fr-FR')}`;
}
function fmtTime(iso) { try { return new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/Paris' }); } catch { return '–'; } }
function fmtDateTime(iso) { try { const d = new Date(iso); return `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', timeZone: 'Europe/Paris' })} à ${fmtHour(d)}`; } catch { return '–'; } }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function $(id) { return document.getElementById(id); }
function set(id, html) { const el = $(id); if (el) el.innerHTML = html; }
function text(id, t) { const el = $(id); if (el) el.textContent = t; }

async function copyText(t, btn) {
  try { await navigator.clipboard.writeText(t); if (btn) { const o = btn.textContent; btn.textContent = 'copié'; setTimeout(() => btn.textContent = o, 1200); } } catch { prompt('Copiez :', t); }
}

function sparkline(points, key, width = 300, height = 60) {
  const vals = points.map(p => Number(p[key]) || 0);
  if (vals.length < 2) return `<svg width="${width}" height="${height}"></svg>`;
  const max = Math.max(...vals) || 1, min = 0;
  const step = width / (vals.length - 1);
  const d = vals.map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(height - 4 - ((v - min) / (max - min || 1)) * (height - 8)).toFixed(1)}`).join(' ');
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="#ff815e" stroke-width="2"/></svg>`;
}

/** probability of >= 1 block when hashing at `hashRate` H/s for `seconds` at `difficulty` */
function pBlock(hashRate, seconds, difficulty) {
  if (!(hashRate > 0) || !(seconds > 0) || !(difficulty > 0)) return 0;
  return 1 - Math.exp(-(hashRate * seconds) / (difficulty * TWO32));
}

async function loadData() {
  const res = await fetch('/data.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

function startPolling(render, intervalMs = 10000) {
  let failures = 0;
  const tick = async () => {
    try {
      const d = await loadData();
      failures = 0;
      const stale = $('stale');
      if (stale) {
        stale.style.display = d.upstream && d.upstream.ok ? 'none' : 'block';
        // jamais jointe : la pool n'est pas encore ouverte, ce n'est pas une panne
        if (d.upstream && !d.upstream.ok && !d.upstream.lastGoodAt) stale.textContent = 'La pool n’est pas encore ouverte. Les réglages ci-dessous seront actifs avant le live.';
      }
      renderBlockBar(d);
      render(d);
    } catch (e) {
      failures++;
      const stale = $('stale');
      if (stale && failures >= 2) stale.style.display = 'block';
    }
  };
  tick();
  setInterval(tick, intervalMs);
}

/** phase badge and nav state shared by every page */
function badge(el, cls, label) { if (el) { el.className = 'oc-badge ' + cls; el.textContent = label; } }
function renderPhaseBadge(l) {
  const ph = $('phase'); if (!ph || !l) return;
  if (l.overtime) badge(ph, 'warn', 'Live terminé'); else if (l.phase === 'live') badge(ph, 'live', 'Live en cours'); else if (l.phase === 'before') badge(ph, '', 'Avant le live'); else badge(ph, 'warn', 'Live terminé');
}
/** "jusqu’au lundi 7 décembre à 10 h, heure de Paris", or "jusqu’à nouvel ordre" when the pool has no end date */
/** "le mardi 8 décembre à minuit" when the pool ends on midnight in Paris, else "le lundi 7 décembre à 10 h" */
function poolEndText(l) {
  const t = Date.parse(l.poolEnd);
  return fmtHour(t) === '0 h' ? `le ${fmtDay(t - 60000)} à minuit` : `le ${fmtDay(t)} à ${fmtHour(t)}`;
}
/** notice shown once the pool has a closing date: where to mine next before it, that the pool is closed after it */
function renderClosing(l) {
  const el = $('closing'); if (!el) return;
  if (!l || !l.poolEnd) { el.style.display = 'none'; return; }
  el.style.display = 'block';
  el.innerHTML = l.phase === 'after'
    ? `La pool du live est fermée depuis ${poolEndText(l)}, heure de Paris.`
    : `La pool du live ferme ${poolEndText(l)}, heure de Paris, et les connexions seront coupées à cette heure. Pour continuer à miner, passez vos machines sur <a href="https://chauffagistes-btc.fr/pool" target="_blank" rel="noopener">la pool des Chauffagistes</a>.`
      // data-cta: the page has no big button of its own, the notice carries it
      + (el.dataset.cta === undefined ? '' : '<br><a class="next-pool" href="https://chauffagistes-btc.fr/pool" target="_blank" rel="noopener"><img src="/chauffagistes.jpg" alt="" width="80" height="80"><span class="t"><b>Miner avec Les Chauffagistes</b><span>Pool francophone, 0 % de frais</span></span></a>');
}
function untilPoolEnd(l) { return l.poolEnd ? `jusqu’au ${fmtDay(l.poolEnd)} à ${fmtHour(Date.parse(l.poolEnd))}, heure de Paris` : 'jusqu’à nouvel ordre'; }
/** "1 adresse", "2 adresses" */
function pl(n, word) { return `${Number(n || 0).toLocaleString('fr-FR')} ${word}${n > 1 ? 's' : ''}`; }
function fmtDay(iso) { try { return new Date(iso).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Europe/Paris' }); } catch { return '–'; } }
function fmtHour(t) { return new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' }).replace(':', ' h ').replace(/^0/, '').replace(/ h 00$/, ' h'); }

// ---------------------------------------------------------------- chart

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.5, 2, 3, 4, 5, 6, 8, 10]) if (v <= m * p) return m * p;
  return 10 * p;
}
/**
 * Line chart drawn at the real pixel width of `el`. `points` are { t, [key] }, `range` is { from, to } in ms
 * (the curve fills the axis as the live goes on), `fmt` formats a value for the axis and the readout.
 * `range.log` switches the vertical axis to powers of 10; values at or below 0 sit on the bottom line.
 */
function drawChart(el, points, key, fmt, range) {
  const pts = (points || []).filter(p => Number.isFinite(Number(p[key])));
  if (pts.length < 2) { el.innerHTML = '<div class="chart-empty muted">Pas encore assez de relevés pour tracer la courbe.</div>'; return; }
  const W = Math.max(280, el.clientWidth), H = 330, L = 2, R = 2, T = 26, B = 26;
  const t0 = range ? range.from : pts[0].t, t1 = range ? range.to : pts[pts.length - 1].t, span = Math.max(1, t1 - t0);
  const vals = pts.map(p => Number(p[key])), top = Math.max(...vals), minPos = Math.min(...vals.filter(v => v > 0));
  const log = !!(range && range.log) && Number.isFinite(minPos);
  const max = log ? 10 ** Math.ceil(Math.log10(top)) : niceMax(top);
  const lo = log ? Math.min(10 ** Math.floor(Math.log10(minPos)), max / 10) : 0;
  const decades = log ? Math.round(Math.log10(max / lo)) : 0;
  const frac = v => log ? Math.log10(Math.max(v, lo) / lo) / decades : v / max;
  const x = t => L + ((t - t0) / span) * (W - L - R), y = v => T + (1 - frac(v)) * (H - T - B);
  // range.tfmt labels the times (default: the hour only), range.band shades a period such as the live
  const tf = (range && range.tfmt) || fmtHour;
  const band = range && range.band ? `<rect x="${x(range.band[0]).toFixed(1)}" y="${T}" width="${(x(range.band[1]) - x(range.band[0])).toFixed(1)}" height="${H - T - B}" fill="rgba(255,255,255,.05)"/>` : '';
  const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(Number(p[key])).toFixed(1)}`).join(' ');
  const area = `${line} L${x(pts[pts.length - 1].t).toFixed(1)},${y(lo)} L${x(pts[0].t).toFixed(1)},${y(lo)} Z`;
  const marks = [];
  if (log) { const step = Math.ceil(decades / 5); for (let i = decades; i >= 0; i -= step) marks.push(lo * 10 ** i); }
  else marks.push(0, max / 2, max);
  let grid = '';
  for (const v of marks) {
    grid += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="rgba(255,255,255,.09)"/>`;
    if (v > 0) grid += `<text x="${L + 2}" y="${y(v) - 6}" fill="rgba(255,255,255,.62)" font-size="12">${esc(fmt(v))}</text>`;
  }
  const hours = span / 3600_000, stepH = [1, 2, 3, 4, 6, 12].find(s => hours / s <= (W < 520 ? 4 : 8)) || 12;
  let ticks = '';
  // ticks fall on round hours of Paris, not of UTC
  const off = ((Number(new Date(t0).toLocaleString('en-GB', { hour: '2-digit', hour12: false, timeZone: 'Europe/Paris' })) - new Date(t0).getUTCHours() + 24) % 24) * 3600_000;
  const first = Math.ceil((t0 + off) / (stepH * 3600_000)) * stepH * 3600_000 - off;
  for (let t = first; t <= t1; t += stepH * 3600_000) {
    const anchor = x(t) < 30 ? 'start' : x(t) > W - 30 ? 'end' : 'middle';
    ticks += `<text x="${x(t).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}" fill="rgba(255,255,255,.62)" font-size="12">${esc(tf(t))}</text>`;
  }
  el.innerHTML = `<div class="chart-read muted" aria-live="off"></div><svg width="${W}" height="${H}" role="img" style="display:block;touch-action:pan-y">${band}${grid}${ticks}
    <path d="${area}" fill="rgba(255,129,94,.10)"/><path d="${line}" fill="none" stroke="#ff815e" stroke-width="2" stroke-linejoin="round"/>
    <line class="cur" y1="${T}" y2="${H - B}" stroke="rgba(255,255,255,.4)" style="display:none"/><circle class="cur" r="4" fill="#ff815e" style="display:none"/></svg>`;
  const svg = el.querySelector('svg'), read = el.querySelector('.chart-read'), curLine = svg.querySelector('line.cur'), curDot = svg.querySelector('circle.cur');
  const last = pts[pts.length - 1];
  const idle = () => { read.textContent = `Dernier relevé, ${tf(last.t)} : ${fmt(Number(last[key]))}`; curLine.style.display = curDot.style.display = 'none'; };
  idle();
  svg.addEventListener('pointermove', e => {
    const px = e.clientX - svg.getBoundingClientRect().left, t = t0 + ((px - L) / (W - L - R)) * span;
    let best = pts[0]; for (const p of pts) if (Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
    curLine.setAttribute('x1', x(best.t)); curLine.setAttribute('x2', x(best.t)); curDot.setAttribute('cx', x(best.t)); curDot.setAttribute('cy', y(Number(best[key])));
    curLine.style.display = curDot.style.display = '';
    read.textContent = `${tf(best.t)} : ${fmt(Number(best[key]))}`;
  });
  svg.addEventListener('pointerleave', idle);
}

// ---------------------------------------------------------------- "Mon adresse"

function addressBadge(j) {
  if (j.known && j.mode === 'fallback') return ['warn', 'Mode repli'];
  if (j.known && j.mode === 'pending') return ['', 'Calcul en cours'];
  if (!j.known) return j.connected && j.connected.workers > 0 ? ['warn', 'Connectée, pas encore comptée'] : ['', 'Pas encore vue'];
  if (j.excludedReason === 'below-min-output') return ['warn', 'Sous la part minimale'];
  if (j.excludedReason === 'over-max-outputs') return ['warn', 'Hors des sorties du bloc'];
  if (j.excludedReason) return ['bad', 'Adresse refusée'];
  return ['ok', 'Dans le bloc'];
}
function addressRows(rows) {
  return `<ul class="oc-rows flat">${rows.filter(Boolean).map(([k, v]) => `<li><span class="k">${k}</span><span class="v tx">${v}</span></li>`).join('')}</ul>`;
}
function liveRows(j) {
  const c = j.connected || {};
  return [
    ['Machines connectées', c.workers > 0 ? `${c.workers} en ce moment` : 'aucune en ce moment'],
    c.workers > 0 ? ['Hashrate mesuré', fmtHash(c.hashRate)] : null,
    c.workers > 0 && c.since ? ['Connectée depuis', fmtDateTime(c.since)] : null,
    j.bestDifficulty > 0 ? ['Meilleure share', `${fmtCompact(j.bestDifficulty)}${j.bestRatio ? `, soit ${fmtRatio(j.bestRatio)} de la difficulté d’un bloc` : ''}`] : null,
  ];
}
/** shown on top of an address when the pool has found a block during the live */
function blocksNote(j) {
  const b = (j.blocks || [])[0]; if (!b) return '';
  return `<div class="oc-note found" style="margin:0 0 16px"><b>La pool a trouvé le bloc ${Number(b.height).toLocaleString('fr-FR')}</b>, le ${fmtDateTime(b.time)}. Si votre adresse était dans le bloc à ce moment-là, votre part figure dans sa transaction coinbase, visible sur un explorateur de blocs et dépensable après 100 confirmations.</div>`;
}
function fmtBtc3(sats) { return (sats / 1e8).toLocaleString('fr-FR', { minimumFractionDigits: 3, maximumFractionDigits: 3 }) + ' BTC'; }
/** who found the block: the machine name is chosen by its owner, so it is escaped */
function finderHtml(b) {
  if (!b || !b.finder) return '';
  return `<b>${esc(b.finder)}</b>${b.finderDevice ? ` <span class="muted">${esc(b.finderDevice)}</span>` : ''}`;
}
function blockSentence(b) {
  if (!b.coinbaseValue) return 'La récompense est partagée dans le bloc, au prorata du travail de chacun.';
  return `${fmtBtc3(b.coinbaseValue)} partagés ${b.paid ? `entre ${pl(b.paid, 'adresse')}` : 'entre les mineurs'}, directement dans le bloc.`;
}
/** pieces of paper falling over the page for a few seconds, drawn on a canvas */
function confetti(canvas, seconds) {
  const ctx = canvas.getContext('2d'), colors = ['#ff815e', '#ffbd82', '#b8ffbf', '#ffffff'];
  const fit = () => { canvas.width = innerWidth; canvas.height = innerHeight; }; fit();
  const parts = Array.from({ length: Math.min(260, Math.round(innerWidth / 5)) }, () => ({
    x: Math.random() * innerWidth, y: -Math.random() * innerHeight * 1.2, w: 6 + Math.random() * 9, h: 10 + Math.random() * 14,
    vx: -1.5 + Math.random() * 3, vy: 2.5 + Math.random() * 4.5, r: Math.random() * 6.3, vr: -0.15 + Math.random() * 0.3, c: colors[Math.floor(Math.random() * colors.length)],
  }));
  const t0 = performance.now();
  const frame = now => {
    if (!canvas.isConnected) return;
    const left = seconds * 1000 - (now - t0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (left <= -1500) return;
    ctx.globalAlpha = left > 0 ? 1 : Math.max(0, 1 + left / 1500);
    for (const p of parts) {
      p.x += p.vx; p.y += p.vy; p.r += p.vr;
      if (p.y > canvas.height + 20 && left > 0) { p.y = -20; p.x = Math.random() * canvas.width; }
      ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.r); ctx.fillStyle = p.c; ctx.fillRect(-p.w / 2, -p.h / 2 * Math.abs(Math.cos(p.r)), p.w, p.h * Math.abs(Math.cos(p.r))); ctx.restore();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
/** Full-page announcement of a block found by the pool. */
function celebrateBlock(b) {
  if ($('celebrate')) return;
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const o = document.createElement('div');
  o.id = 'celebrate'; o.className = 'celebrate' + (calm ? ' calm' : ''); o.setAttribute('role', 'dialog'); o.setAttribute('aria-label', 'Bloc trouvé par la pool');
  o.innerHTML = `<canvas aria-hidden="true"></canvas><div class="cel-box">
    <div class="cel-title">Bloc trouvé</div>
    <div class="cel-height num" id="cel-height">${Number(b.height).toLocaleString('fr-FR')}</div>
    ${b.finder ? `<p class="cel-finder">Trouvé par ${finderHtml(b)}</p>` : ''}
    <p class="cel-sub">La pool vient de miner le bloc ${Number(b.height).toLocaleString('fr-FR')} de Bitcoin. ${blockSentence(b)}</p>
    <div class="cel-actions"><a class="oc-cta orange" href="/dashboard">Voir la répartition</a><button class="oc-cta sm" type="button" id="cel-close">Fermer</button></div>
  </div>`;
  document.body.appendChild(o);
  const close = () => { o.classList.add('out'); setTimeout(() => o.remove(), 350); document.removeEventListener('keydown', onKey); };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  $('cel-close').addEventListener('click', close);
  o.addEventListener('click', e => { if (e.target === o) close(); });
  if (!calm) {
    confetti(o.querySelector('canvas'), 9);
    // the height rolls up to its value like a counter
    const el = $('cel-height'), t0 = performance.now(), from = b.height - 400;
    const roll = now => { const k = Math.min(1, (now - t0) / 1400), e = 1 - Math.pow(1 - k, 3); el.textContent = Math.round(from + (b.height - from) * e).toLocaleString('fr-FR'); if (k < 1 && el.isConnected) requestAnimationFrame(roll); };
    requestAnimationFrame(roll);
  }
}
/**
 * Called at every refresh, on every page. A block found during the live plays the announcement once per
 * browser while it is fresh, then leaves a bar across the top of the page for good.
 */
function renderBlockBar(d) {
  const b = ((d.pool || {}).blocksFound || []).find(x => x.inLive);
  let el = $('blockbar');
  if (!b) { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('a'); el.id = 'blockbar'; el.className = 'blockbar'; el.href = '/dashboard'; document.body.prepend(el); }
  el.innerHTML = `<b>Un bloc a été trouvé.</b> Bloc ${Number(b.height).toLocaleString('fr-FR')}, miné par la pool le ${fmtDateTime(b.time)}.`;
  document.title = document.title.startsWith('Bloc trouvé') ? document.title : `Bloc trouvé · ${document.title}`;
  const fresh = Date.now() - Date.parse(b.time) < 30 * 60_000;
  let seen = false; try { seen = localStorage.getItem('bloc-' + b.height) === '1'; } catch {}
  if (fresh && !seen) { try { localStorage.setItem('bloc-' + b.height, '1'); } catch {} celebrateBlock(b); }
}
/** shares are counted from countStart, which can come before the stream; older answers only carry the phase */
const isCounting = o => o.counting ?? o.phase === 'live';
const countStartOf = o => o.countStart || o.liveStart;
/** HTML of the result for one address, from the /address/<a> answer */
function addressHtml(j) {
  const [cls, label] = addressBadge(j);
  const head = `<div class="addr-head"><span class="oc-badge ${cls}">${label}</span><code>${esc(j.address)}</code></div>`;
  const foot = `<p class="muted small" style="margin:14px 0 0">Relevé à ${fmtTime(j.time)}, heure de Paris. Mise à jour toutes les 10 s.</p>`;
  if (!j.known) {
    const c = j.connected || {};
    let msg;
    if (c.workers > 0 && !isCounting(j) && j.phase !== 'after') msg = `Votre mineur est bien branché, vos réglages sont bons. Le compteur démarre le ${fmtDateTime(countStartOf(j))}, heure de Paris. Vos shares compteront à partir de cette heure, sans rien changer.`;
    else if (c.workers > 0 && isCounting(j)) msg = 'Votre mineur est connecté mais aucune share n’est encore comptée. Attendez 1 à 2 min.';
    else if (c.workers > 0) msg = 'Votre mineur est connecté, mais le live est terminé. Ces shares ne comptent plus.';
    else if (!isCounting(j) && j.phase !== 'after') msg = `Aucun mineur connecté avec cette adresse. Vous pouvez brancher le vôtre dès maintenant pour tester vos réglages. Le compteur démarre le ${fmtDateTime(countStartOf(j))}, heure de Paris.`;
    else if (j.phase === 'after') msg = 'Le live est terminé et cette adresse n’a aucune share enregistrée.';
    else msg = 'Aucune share acceptée pour l’instant. Vérifiez l’identifiant (adresse.nom), le port, et attendez 1 à 2 min après la connexion.';
    // nothing is counted yet: show what this hashrate would weigh if a block fell, as an estimate
    let est = '';
    if (c.workers > 0 && c.hashRate > 0 && j.poolHashRate > 0 && j.coinbaseValue > 0 && j.phase !== 'after') {
      const share = Math.min(1, c.hashRate / j.poolHashRate), sats = Math.floor(share * j.coinbaseValue), small = j.minOutputSats && sats < j.minOutputSats;
      const span = j.slidingWindowHours ? `pendant les ${j.slidingWindowHours} dernières heures` : 'depuis l’ouverture du registre';
      est = `<div class="oc-grid c3" style="gap:14px;margin-top:18px">
        <div class="oc-stat"><span class="oc-label">Part estimée</span><div class="n sm">${fmtRatio(share)}</div><div class="sub">de la puissance de la pool, en ce moment</div></div>
        <div class="oc-stat"><span class="oc-label">Si la pool minait un bloc</span><div class="n sm">environ ${fmtSats(sats)}</div><div class="sub">${small ? `sous la part minimale de ${fmtSats(j.minOutputSats)}, versé à OpenSats` : `si vous aviez miné à cette puissance ${span}`}</div></div>
        <div class="oc-stat"><span class="oc-label">Récompense du bloc</span><div class="n sm">${fmtBtc(j.coinbaseValue)}</div><div class="sub">partagée entre tous les mineurs</div></div>
      </div><p class="muted small" style="margin:10px 0 0">Estimation haute, d’après le hashrate mesuré. Le vrai calcul se fait sur les shares comptées ${span} : une machine qui arrive plus tard part d’une part plus petite, qui grandit ensuite.</p>`;
    }
    return `<div class="oc-card addr-card">${blocksNote(j)}${head}<p style="margin:14px 0 0">${msg}</p>${est}${c.workers > 0 ? addressRows(liveRows(j)) : ''}${foot}</div>`;
  }
  // In fallback mode, or right after a restart, the pool has no split to show: say so instead of « 0 sats ».
  if (j.mode === 'fallback' || j.mode === 'pending') {
    const msg = j.mode === 'fallback'
      ? 'La pool est en mode repli : si un bloc tombait maintenant, toute la récompense irait à l’adresse de repli et serait redistribuée à la main selon le registre. Votre travail reste compté.'
      : 'La pool vient de redémarrer, la répartition se recalcule. Votre travail reste compté. Réessayez dans 1 min.';
    return `<div class="oc-card addr-card">${blocksNote(j)}${head}<p style="margin:14px 0 0">${msg}</p>${addressRows([
      ['Travail compté', `${fmtCompact(j.weight)} de difficulté cumulée`],
      j.firstSeen ? ['1re share comptée', fmtDateTime(j.firstSeen)] : null,
      j.lastSeen ? ['Dernière share comptée', fmtDateTime(j.lastSeen)] : null,
      ...liveRows(j),
    ])}${foot}</div>`;
  }
  const below = j.excludedReason === 'below-min-output', over = j.excludedReason === 'over-max-outputs';
  const amount = j.excludedReason ? j.owed : j.projectedValue;
  const where = below ? `sous la part minimale de ${fmtSats(j.minOutputSats)}, versé à OpenSats` : over ? 'payé à la main après le live, depuis l’adresse de repli' : j.excludedReason ? 'adresse refusée, impossible à écrire dans un bloc' : 'écrit dans le bloc, payé par le réseau Bitcoin';
  const bar = below && j.minOutputSats ? `<div style="margin-top:18px"><div class="oc-bar"><span style="width:${Math.min(100, (j.owed / j.minOutputSats) * 100).toFixed(1)}%"></span></div>
    <p class="muted small" style="margin:8px 0 0">Il manque ${fmtSats(Math.max(0, j.minOutputSats - j.owed))} à votre part pour entrer dans le bloc. Elle grandit avec chaque share.</p></div>` : '';
  return `<div class="oc-card addr-card">${blocksNote(j)}${head}
    <div class="oc-grid c3" style="gap:14px;margin-top:18px">
      <div class="oc-stat"><span class="oc-label">Votre part</span><div class="n sm">${fmtRatio(j.shareExact)}</div><div class="sub">du travail de la pool</div></div>
      <div class="oc-stat"><span class="oc-label">Si le bloc tombait maintenant</span><div class="n sm">${fmtSats(amount)}</div><div class="sub">${where}</div></div>
      <div class="oc-stat"><span class="oc-label">Rang</span><div class="n sm">${j.rank ? (j.rankCapped ? 'au-delà de 500' : j.rank) : '–'}</div><div class="sub">sur ${j.participants ?? '–'} adresses au registre</div></div>
    </div>${bar}
    ${addressRows([
      ['Travail compté', `${fmtCompact(j.weight)} de difficulté cumulée`],
      ['Shares comptées', `${(j.sharesCounted || 0).toLocaleString('fr-FR')}, sur ${j.workers} machine(s)${j.protocols && j.protocols.length ? ' en ' + j.protocols.map(p => p === 'sv2' || p === 'v2' ? 'Stratum V2' : 'Stratum V1').join(' et ') : ''}`],
      j.firstSeen ? ['1re share comptée', fmtDateTime(j.firstSeen)] : null,
      j.lastSeen ? ['Dernière share comptée', fmtDateTime(j.lastSeen)] : null,
      ...liveRows(j),
    ])}${foot}</div>`;
}
/** made-up answers, so that anyone can see what the page shows before plugging a miner */
function addressExample(kind) {
  const now = Date.now(), iso = ms => new Date(ms).toISOString();
  const base = { address: 'bc1q…votre adresse', coinbaseValue: 315662712, minOutputSats: 2100, participants: 212, phase: 'live', counting: true, liveStart: iso(now - 6 * 3600e3), liveEnd: iso(now + 18 * 3600e3), time: iso(now), rankCapped: false };
  if (kind === 'avant') return { ...base, known: false, weight: 0, poolHashRate: 1.5e14, phase: 'before', counting: false, liveStart: iso(now + 36 * 3600e3), countStart: iso(now + 36 * 3600e3), connected: { workers: 1, hashRate: 1.21e12, since: iso(now - 25 * 60e3), lastSeen: iso(now - 4e3) }, bestDifficulty: 48200, bestRatio: 48200 / 145e12 };
  if (kind === 'petite') return { ...base, known: true, weight: 4310, shareExact: 0.0000037, sharePercent: 0, projectedValue: 0, excludedReason: 'below-min-output', owed: 1168, rank: 188, workers: 1, sharesCounted: 912, protocols: ['sv1'], firstSeen: iso(now - 5.6 * 3600e3), lastSeen: iso(now - 31e3), connected: { workers: 1, hashRate: 5.5e7, since: iso(now - 5.7 * 3600e3), lastSeen: iso(now - 31e3) }, bestDifficulty: 921, bestRatio: 921 / 145e12 };
  return { ...base, known: true, weight: 6.13e9, shareExact: 0.0042, sharePercent: 0.42, projectedValue: 1325783, excludedReason: null, owed: 0, rank: 37, workers: 2, sharesCounted: 18420, protocols: ['sv1', 'sv2'], firstSeen: iso(now - 5.9 * 3600e3), lastSeen: iso(now - 6e3), connected: { workers: 2, hashRate: 2.38e12, since: iso(now - 5.95 * 3600e3), lastSeen: iso(now - 6e3) }, bestDifficulty: 1.92e9, bestRatio: 1.92e9 / 145e12 };
}
/**
 * Wires an address form: `input`, `button`, `out` are element ids. Refreshes every 10 s once an
 * address is shown, and keeps the address in the URL so the page can be bookmarked.
 */
function setupAddressCheck(input, button, out, examples) {
  let current = null, timer = null;
  const show = async (quiet) => {
    if (!current) return;
    try {
      const res = await fetch('/address/' + encodeURIComponent(current));
      const j = await res.json();
      if (!res.ok) { if (!quiet || res.status !== 429) $(out).innerHTML = `<div class="oc-note bad">${esc(j.error || 'erreur')}</div>`; return; }
      $(out).innerHTML = addressHtml(j);
    } catch { if (!quiet) $(out).innerHTML = '<div class="oc-note bad">Impossible de joindre le serveur.</div>'; }
  };
  const check = () => {
    const a = $(input).value.trim(); if (!a) return;
    current = a; $(out).innerHTML = '<p class="muted">Vérification…</p>';
    try { history.replaceState(null, '', location.pathname + '?address=' + encodeURIComponent(a) + location.hash); } catch {}
    clearInterval(timer); timer = setInterval(() => show(true), 10000);
    show(false);
  };
  $(button).addEventListener('click', check);
  $(input).addEventListener('keydown', e => { if (e.key === 'Enter') check(); });
  if (examples) document.querySelectorAll(examples).forEach(b => b.addEventListener('click', () => {
    current = null; clearInterval(timer);
    $(out).innerHTML = `<div class="oc-note test" style="margin:0 0 12px">Exemple avec des chiffres inventés, pour montrer ce que la page affiche.</div>${addressHtml(addressExample(b.dataset.example))}`;
  }));
  const q = new URLSearchParams(location.search);
  if (q.get('address')) { $(input).value = q.get('address'); check(); }
  else if (q.get('exemple') && examples) { const b = document.querySelector(`${examples}[data-example="${CSS.escape(q.get('exemple'))}"]`) || document.querySelector(examples); if (b) b.click(); }
}

/**
 * Overall state of the pool as shown to the public. Outside the live the counter is off on purpose and
 * the pool reports that as a warning: it is not a fault, so it does not turn the badge orange.
 */
function poolState(d) {
  const p = d.pool || {}, checks = p.checks || {};
  let st = p.overall || 'down';
  if (st === 'degraded' && d.live && !isCounting(d.live) && Object.entries(checks).every(([k, c]) => c.state === 'ok' || k === 'reward')) st = 'ok';
  return st;
}
function renderStateBadges(d, stateId, modeId) {
  const st = poolState(d), rw = d.reward, live = d.live && isCounting(d.live);
  badge($(stateId), st === 'ok' ? 'ok' : st === 'degraded' ? 'warn' : 'bad', st === 'ok' ? 'Pool en marche' : st === 'degraded' ? 'Pool dégradée' : 'Pool hors service');
  if (!rw) return;
  if (rw.mode === 'split') badge($(modeId), 'ok', 'Répartition automatique');
  else if (rw.mode === 'fallback') badge($(modeId), live ? 'warn' : '', live ? 'Mode repli' : 'Compteur à l’arrêt');
  else badge($(modeId), '', rw.mode === 'pending' ? 'Démarrage en cours' : rw.mode);
}
