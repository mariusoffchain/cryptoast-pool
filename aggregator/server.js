#!/usr/bin/env node
/**
 * Cryptoast live aggregator.
 *
 * Runs on the VPS, polls the pool on the Umbrel through the WireGuard tunnel
 * every AGGREGATOR_POLL_SECONDS, computes everything the public page and the
 * dashboard need, and serves it as /data.json plus the static files in public/.
 * The public never talks to the Umbrel directly. No npm dependencies.
 *
 * Env (see deploy/vps/vps.env.example): POOL_UPSTREAM, POOL_API_PORT,
 * AGGREGATOR_PORT, AGGREGATOR_POLL_SECONDS, POOL_DOMAIN, POOL_SV1_PORT,
 * POOL_SV2_PORT, LIVE_START, LIVE_END, EXPORTS_DIR (optional).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const env = (k, d) => (process.env[k] && process.env[k].trim()) || d;
const UPSTREAM = `http://${env('POOL_UPSTREAM', '127.0.0.1')}:${env('POOL_API_PORT', '2299')}`;
const PORT = parseInt(env('AGGREGATOR_PORT', '8080'));
const POLL_MS = parseInt(env('AGGREGATOR_POLL_SECONDS', '10')) * 1000;
const DOMAIN = env('POOL_DOMAIN', 'pool.offchain.media');
const SV1_PORT = parseInt(env('POOL_SV1_PORT', '3333'));
const SV2_PORT = parseInt(env('POOL_SV2_PORT', '4444'));
const SV1_TLS_PORT = parseInt(env('POOL_SV1_TLS_PORT', '')) || null; // Stratum V1 over TLS on the relay, null = not offered
const SV2_PUBLIC = env('SV2_PUBLIC', 'false') === 'true'; // SV2 port open on the relay
const LIVE_START = Date.parse(env('LIVE_START', '2026-12-05T09:00:00Z'));
const LIVE_END = Date.parse(env('LIVE_END', '2026-12-06T09:00:00Z'));
const EXPORTS_DIR = env('EXPORTS_DIR', '/srv/cryptoast/exports');
const PUBLIC_DIR = path.join(__dirname, 'public');
const TWO32 = 4294967296;

// ---------------------------------------------------------------- helpers

function truncate(address) {
    if (!address || typeof address !== 'string') return null;
    return address.length <= 12 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function clean(text, max = 40) {
    return String(text || '').replace(/[^\x20-\x7e -ɏ]/g, '').slice(0, max);
}

// Lido keeps the first token of the miner user agent; a bare version number is not a device name.
function deviceLabel(userAgent) {
    const label = clean(userAgent).trim();
    return !label || label === 'unknown' || /^[\d.]+$/.test(label) ? 'Autre' : label;
}

async function getJson(pathname, timeoutMs = 5000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
        const res = await fetch(UPSTREAM + pathname, { signal: ctrl.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } finally {
        clearTimeout(t);
    }
}

function fmtProbability(p) {
    if (!Number.isFinite(p) || p <= 0) return 0;
    return Math.min(1, p);
}

// ---------------------------------------------------------------- state

const sources = {}; // name -> { data, at, error }
const history = []; // 1 point per minute: { t, hashRate, miners, weight, bestShare }
let lastHistoryMinute = 0;
let data = null;
let lastGoodAt = 0;

async function pull(name, pathname) {
    try {
        const json = await getJson(pathname);
        sources[name] = { data: json, at: Date.now(), error: null };
    } catch (e) {
        sources[name] = { ...(sources[name] || { data: null, at: 0 }), error: e.name === 'AbortError' ? 'timeout' : e.message };
    }
    return sources[name];
}

async function poll() {
    await Promise.all([
        pull('reward', '/api/reward'),
        pull('top', '/api/reward/top?limit=25'),
        pull('health', '/api/reward/health'),
        pull('events', '/api/reward/events?limit=60'),
        pull('pool', '/api/pool'),
        pull('info', '/api/info'),
        pull('network', '/api/network'),
        pull('sv2', '/api/info/sv2'),
        pull('client', '/api/client'),
    ]);
    data = build();
}

function build() {
    const now = Date.now();
    const S = name => sources[name]?.data || null;
    const reward = S('reward'), health = S('health'), pool = S('pool'), info = S('info'), network = S('network'), sv2 = S('sv2'), client = S('client');
    const errors = Object.fromEntries(Object.entries(sources).filter(([, v]) => v.error).map(([k, v]) => [k, v.error]));
    const upstreamOk = !!(sources.health && !sources.health.error);
    if (upstreamOk) lastGoodAt = now;

    // --- miners
    const workers = Array.isArray(client?.workers) ? client.workers : [];
    const liveV1 = health?.miners?.liveV1 ?? null;
    const liveV2 = health?.miners?.liveV2 ?? null;
    const hashRate = Number(pool?.totalHashRate) || workers.reduce((a, w) => a + (Number(w.hashRate) || 0), 0);
    const devices = (info?.userAgents || []).map(u => ({ device: deviceLabel(u.userAgent), count: Number(u.count) || 0, hashRate: Number(u.totalHashRate) || 0, bestDifficulty: Number(u.bestDifficulty) || 0 }))
        .sort((a, b) => b.hashRate - a.hashRate).slice(0, 12);
    const addresses = new Set(workers.map(w => w.address).filter(Boolean));

    // --- network, difficulty, chances
    const difficulty = Number(network?.difficulty) || null;
    const height = network?.height ?? pool?.blockHeight ?? null;
    const bestShare = Number(info?.bestDifficulty) || 0;
    const totalWeight = Number(reward?.totalWeight) || 0;
    const remainingMs = Math.max(0, LIVE_END - now);
    const phase = now < LIVE_START ? 'before' : now > LIVE_END ? 'after' : 'live';
    const expectedBlockSeconds = difficulty && hashRate > 0 ? (difficulty * TWO32) / hashRate : null;
    const pRemaining = difficulty && hashRate > 0 ? fmtProbability(1 - Math.exp(-(hashRate * (remainingMs / 1000)) / (difficulty * TWO32))) : 0;
    const pCumulative = difficulty ? fmtProbability(1 - Math.exp(-totalWeight / difficulty)) : 0;
    const pFull24h = difficulty && hashRate > 0 ? fmtProbability(1 - Math.exp(-(hashRate * 86400) / (difficulty * TWO32))) : 0;

    // --- best shares ranking (no worker names, truncated addresses)
    const bestWorkers = workers
        .map(w => ({ address: truncate(w.address), bestDifficulty: Number(w.bestDifficulty) || 0, protocol: w.protocol === 'sv2' ? 'sv2' : 'sv1', hashRate: Number(w.hashRate) || 0 }))
        .filter(w => w.bestDifficulty > 0)
        .sort((a, b) => b.bestDifficulty - a.bestDifficulty)
        .slice(0, 10);

    // --- history (1 point per minute)
    const minute = Math.floor(now / 60000);
    if (upstreamOk && minute !== lastHistoryMinute) {
        lastHistoryMinute = minute;
        history.push({ t: minute * 60000, hashRate, miners: (liveV1 || 0) + (liveV2 || 0), weight: totalWeight, bestShare });
        if (history.length > 2880) history.splice(0, history.length - 2880);
    }

    // --- blocks found by the pool (ever)
    const blocksFound = (Array.isArray(pool?.blocksFound) ? pool.blocksFound : []).slice(-10).reverse()
        .map(b => ({ height: b.height, address: truncate(b.minerAddress) }));

    return {
        time: new Date(now).toISOString(),
        ageSeconds: sources.health?.at ? Math.round((now - sources.health.at) / 1000) : null,
        upstream: { ok: upstreamOk, lastGoodAt: lastGoodAt ? new Date(lastGoodAt).toISOString() : null, errors },
        live: {
            start: new Date(LIVE_START).toISOString(), end: new Date(LIVE_END).toISOString(), phase,
            elapsedSeconds: Math.max(0, Math.min(now, LIVE_END) - LIVE_START) / 1000 | 0,
            remainingSeconds: remainingMs / 1000 | 0,
        },
        connect: {
            host: DOMAIN, sv1: `stratum+tcp://${DOMAIN}:${SV1_PORT}`, sv1Port: SV1_PORT,
            sv1Tls: SV1_TLS_PORT ? `stratum+ssl://${DOMAIN}:${SV1_TLS_PORT}` : null, sv1TlsPort: SV1_TLS_PORT,
            // full SV2 address as Braiins OS expects it: the authority key is the last path segment
            sv2: sv2?.authorityPublicKey ? `stratum2+tcp://${DOMAIN}:${SV2_PORT}/${sv2.authorityPublicKey}` : `stratum2+tcp://${DOMAIN}:${SV2_PORT}`,
            sv2Port: SV2_PORT,
            sv2AuthorityPublicKey: sv2?.authorityPublicKey || null, sv2Enabled: !!sv2?.enabled && SV2_PUBLIC,
            userFormat: '<votre adresse bitcoin>.<nom de machine>', password: 'x',
        },
        rule: {
            text: '100 % de la récompense du bloc est répartie dans la coinbase au prorata du travail accepté : 1 % des shares = 1 % de la récompense. Pas de prime au trouveur, pas de commission.',
            minOutputSats: reward?.minOutput ?? null, maxOutputs: reward?.maxOutputs ?? null,
            fallbackAddress: reward?.fallbackAddress || null, network: reward?.network || null,
        },
        reward: reward ? {
            enabled: reward.enabled, mode: reward.mode, reason: reward.reason || null, forced: reward.forced,
            inWindow: reward.inWindow, coinbaseValue: reward.coinbaseValue, totalWeight,
            participants: reward.participants, paidParticipants: reward.paidParticipants, excludedCount: reward.excludedCount,
            computedAt: reward.computedAt, ledgerSha256: reward.ledgerSha256,
            outputs: (reward.outputs || []).slice(0, 300).map(o => ({ address: o.address, value: o.value, sharePercent: o.sharePercent })),
            top: (S('top') || []).map(t => ({ address: t.address, weight: t.weight, sharePercent: t.sharePercent })),
        } : null,
        miners: {
            liveV1, liveV2, live: (liveV1 || 0) + (liveV2 || 0), workers: workers.length, addresses: addresses.size,
            hashRate, devices, bestWorkers,
        },
        network: {
            height, difficulty, networkHashRate: Number(network?.networkhashps) || null,
            headers: network?.headers ?? null, ibd: network?.initialblockdownload ?? null,
            retarget: network?.difficultyAdjustment ? { progressPercent: network.difficultyAdjustment.progressPercent, remainingBlocks: network.difficultyAdjustment.remainingBlocks, difficultyChange: network.difficultyAdjustment.difficultyChange } : null,
        },
        chances: {
            expectedBlockSeconds, pRemainingWindow: pRemaining, pCumulativeSinceStart: pCumulative, pFull24h,
            bestShare, bestShareRatio: difficulty ? bestShare / difficulty : null, bestSharePercentOfBlock: difficulty ? (bestShare / difficulty) * 100 : null,
        },
        pool: {
            overall: health?.overall || (upstreamOk ? 'unknown' : 'down'),
            checks: health?.checks || null, uptimeSeconds: health?.uptimeSeconds ?? null,
            template: health?.template || null, node: health?.node || null, system: health?.system || null,
            exportsAgeSeconds: health?.exports?.currentAgeSeconds ?? null,
            sharesAccepted: info?.sharesAccepted ?? null, sharesRejected: info?.sharesRejected ?? null,
            blocksFound,
        },
        events: (S('events') || []).slice(0, 60).map(e => ({ time: e.time, kind: e.kind, level: e.level, message: clean(e.message, 200) })),
        history: history.slice(-360),
    };
}

// ---------------------------------------------------------------- http

const addressCache = new Map(); // addr -> { at, body, status }
const ipLast = new Map();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8' };

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...extra });
    res.end(body);
}

function serveStatic(res, file) {
    const abs = path.normalize(path.join(PUBLIC_DIR, file));
    if (!abs.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden', 'text/plain');
    fs.readFile(abs, (err, buf) => {
        if (err) return send(res, 404, 'not found', 'text/plain');
        send(res, 200, buf, MIME[path.extname(abs)] || 'application/octet-stream', { 'Cache-Control': 'public, max-age=30' });
    });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', 'text/plain');

    if (p === '/data.json') return send(res, 200, JSON.stringify(data || { upstream: { ok: false }, time: new Date().toISOString() }));
    if (p === '/history.json') return send(res, 200, JSON.stringify(history));
    if (p === '/healthz') return send(res, data && data.upstream.ok ? 200 : 503, JSON.stringify({ ok: !!(data && data.upstream.ok), ageSeconds: data?.ageSeconds ?? null }));

    if (p.startsWith('/address/')) {
        const addr = decodeURIComponent(p.slice(9)).trim();
        if (!/^[a-zA-Z0-9]{20,90}$/.test(addr)) return send(res, 400, JSON.stringify({ error: 'adresse mal formée' }));
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
        const last = ipLast.get(ip) || 0;
        if (Date.now() - last < 1000) return send(res, 429, JSON.stringify({ error: 'trop de requêtes, réessayez dans 1 s' }));
        ipLast.set(ip, Date.now());
        const key = addr.toLowerCase();
        const cached = addressCache.get(key);
        if (cached && Date.now() - cached.at < 10_000) return send(res, cached.status, cached.body);
        try {
            const json = await getJson('/api/reward/address/' + encodeURIComponent(addr));
            // never leak worker names: keep counts and totals only
            const out = {
                address: json.address, known: json.known, weight: json.weight, sharePercent: json.sharePercent,
                projectedValue: json.projectedValue, excludedReason: json.excludedReason, owed: json.owed,
                workers: (json.workers || []).length,
                protocols: [...new Set((json.workers || []).map(w => w.protocol))],
                lastSeen: (json.workers || []).map(w => w.lastSeen).sort().pop() || null,
                phase: Date.now() < LIVE_START ? 'before' : Date.now() > LIVE_END ? 'after' : 'live',
                liveStart: new Date(LIVE_START).toISOString(),
            };
            const body = JSON.stringify(out);
            addressCache.set(key, { at: Date.now(), body, status: 200 });
            return send(res, 200, body);
        } catch (e) {
            return send(res, 502, JSON.stringify({ error: 'pool injoignable, réessayez' }));
        }
    }

    if (p.startsWith('/exports/')) {
        // after the live: publish the ledger copy (truncated addresses are produced by publish-ledger.js)
        const name = path.basename(p);
        if (!/^[a-z0-9._-]+$/i.test(name)) return send(res, 400, 'bad name', 'text/plain');
        return fs.readFile(path.join(EXPORTS_DIR, 'public', name), (err, buf) => err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, buf, MIME[path.extname(name)] || 'application/octet-stream'));
    }

    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    if (p === '/dashboard' || p === '/obs') return serveStatic(res, 'dashboard.html');
    if (p === '/verifier' || p === '/verify') return serveStatic(res, 'verifier.html');
    return serveStatic(res, p.slice(1));
});

// periodic cleanup of the per-IP map
setInterval(() => { const cut = Date.now() - 60_000; for (const [ip, t] of ipLast) if (t < cut) ipLast.delete(ip); }, 60_000).unref();

poll().finally(() => {
    setInterval(() => void poll(), POLL_MS);
    server.listen(PORT, '127.0.0.1', () => console.log(`aggregator listening on 127.0.0.1:${PORT}, upstream ${UPSTREAM}, poll ${POLL_MS / 1000} s`));
});
