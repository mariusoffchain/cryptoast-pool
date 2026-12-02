// Shared helpers for the public page and the dashboard (vanilla JS, no build step).
const TWO32 = 4294967296;

function fmtHash(h) {
  if (!Number.isFinite(h) || h <= 0) return '0 H/s';
  const u = ['H/s', 'kH/s', 'MH/s', 'GH/s', 'TH/s', 'PH/s', 'EH/s'];
  let i = 0; while (h >= 1000 && i < u.length - 1) { h /= 1000; i++; }
  return `${h < 10 ? h.toFixed(2) : h < 100 ? h.toFixed(1) : Math.round(h)} ${u[i]}`;
}
function fmtCompact(n) {
  if (!Number.isFinite(n)) return '–';
  if (n === 0) return '0';
  if (Math.abs(n) < 1) return n.toPrecision(3);
  const u = ['', 'k', 'M', 'G', 'T', 'P', 'E'];
  let i = 0; while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return `${n < 10 ? n.toFixed(2) : n < 100 ? n.toFixed(1) : Math.round(n)}${u[i]}`;
}
function fmtBtc(sats) {
  if (!Number.isFinite(sats)) return '–';
  return (sats / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '') + ' BTC';
}
function fmtSats(sats) { return Number.isFinite(sats) ? sats.toLocaleString('fr-FR') + ' sats' : '–'; }
function fmtPct(p, digits = 2) { return Number.isFinite(p) ? `${(p * 100).toFixed(digits)} %` : '–'; }
function fmtProb(p) {
  if (!Number.isFinite(p) || p <= 0) return '0 %';
  if (p < 1e-6) return `${(p * 100).toExponential(2)} %`;
  if (p < 0.01) return `${(p * 100).toFixed(4)} %`;
  return `${(p * 100).toFixed(2)} %`;
}
function fmtDuration(s) {
  if (!Number.isFinite(s) || s < 0) return '–';
  if (s > 0 && s < 1) return '< 1 s';
  s = Math.round(s);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d > 365) return `${(d / 365).toFixed(1)} ans`;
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
  if (pct >= 1) return `${pct.toFixed(2)} %`;
  if (pct >= 1e-7) return `${Number(pct.toPrecision(2)).toString().replace('e-', 'e-')} %`;
  return `${pct.toExponential(1)} %`;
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
  return n >= 1e6 ? `1 sur ${fmtCompact(n)}` : `1 sur ${Math.round(n).toLocaleString('fr-FR')}`;
}
function fmtTime(iso) { try { return new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Europe/Paris' }); } catch { return '–'; } }
function fmtDateTime(iso) { try { return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Paris' }); } catch { return '–'; } }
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
  return `<svg viewBox="0 0 ${width} ${height}" width="100%" height="${height}" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="#f7931a" stroke-width="2"/></svg>`;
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
function notSeenHtml(j) {
  const head = `<span class="oc-label muted">Pas encore vue</span><p style="margin:8px 0 0"><code>${esc(j.address)}</code></p>`;
  if (j.phase === 'before') return `<div class="oc-note">${head}<p style="margin:8px 0 0">Le compteur démarre le ${fmtDateTime(j.liveStart)}, heure de Paris. Vous pouvez brancher votre mineur avant pour tester vos réglages, mais ses shares ne comptent qu’à partir de cette heure.</p></div>`;
  if (j.phase === 'after') return `<div class="oc-note">${head}<p style="margin:8px 0 0">Le live est terminé et cette adresse n’a aucune share enregistrée pendant les 24 h.</p></div>`;
  return `<div class="oc-note">${head}<p style="margin:8px 0 0">Aucune share acceptée pour l’instant. Vérifiez l’identifiant (adresse.nom), le port, et attendez 1 à 2 min après la connexion.</p></div>`;
}
