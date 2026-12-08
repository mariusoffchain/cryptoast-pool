#!/usr/bin/env node
/**
 * Cryptoast live aggregator.
 *
 * Runs on the VPS, polls the pool on the Umbrel through the WireGuard tunnel
 * every AGGREGATOR_POLL_SECONDS, computes everything the public pages need,
 * and serves it as JSON plus the static files in public/.
 * The public never talks to the Umbrel directly. No npm dependencies.
 *
 * Env (see deploy/vps/vps.env.example): POOL_UPSTREAM, POOL_API_PORT,
 * AGGREGATOR_PORT, AGGREGATOR_POLL_SECONDS, POOL_DOMAIN, POOL_SV1_PORT,
 * POOL_SV2_PORT, LIVE_START, LIVE_END, POOL_END, COUNT_START, EXPORTS_DIR, STATE_DIR,
 * TWITCH_CHANNEL, X_LIVE_URL, HIDDEN_NAMES_FILE, ARTICLE_REDIRECT, ARTICLE_URL, POOL_CLOSED (all optional).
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
// Overtime: the countdown stops at LIVE_END, the pool keeps counting shares until POOL_END (REWARD_WINDOW_END of the pool).
// POOL_END=open keeps the pool open with no end date (REWARD_WINDOW_END left empty on the pool).
const POOL_OPEN = env('POOL_END', '') === 'open';
const POOL_END = POOL_OPEN ? 8.64e15 : Math.max(LIVE_END, Date.parse(env('POOL_END', '')) || 0);
// Shares can start counting before the stream (REWARD_WINDOW_START of the pool). Defaults to the start of the live.
const COUNT_START = Date.parse(env('COUNT_START', env('LIVE_START', '2026-12-05T09:00:00Z')));
const EXPORTS_DIR = env('EXPORTS_DIR', '/srv/cryptoast/exports');
const STATE_FILE = path.join(env('STATE_DIR', '/var/lib/cryptoast'), 'aggregator-state.json');
const TWITCH_CHANNEL = env('TWITCH_CHANNEL', '').replace(/[^a-zA-Z0-9_]/g, '');
const X_LIVE_URL = /^https:\/\/(x|twitter)\.com\//.test(env('X_LIVE_URL', '')) ? env('X_LIVE_URL', '') : '';
const HIDDEN_NAMES_FILE = env('HIDDEN_NAMES_FILE', '/etc/cryptoast/noms-masques.txt'); // 1 word per line: machine names containing it are masked
const PLAYER_LEAD_MS = 30 * 60_000; // the video player is shown from 30 min before the live to 30 min after
// ARTICLE_REDIRECT=on sends the home page, /bilan and /verifier to the article on offchain.media with a
// 301 (the figures of the live are under #bilan). /rejoindre, /dashboard, /capot, JSON, /exports/,
// /registre-live.csv, /healthz and images stay served here. Off by default.
const ARTICLE_REDIRECT = env('ARTICLE_REDIRECT', 'off') === 'on';
const ARTICLE_URL = env('ARTICLE_URL', 'https://offchain.media/fr/article/live-cryptoast-24h-pool-bitcoin-bilan');
// POOL_CLOSED=on: the pool is shut down, /dashboard and /capot have nothing live left to show and go to the
// results in the article. A 302, so that reopening the pool only takes removing the variable.
const POOL_CLOSED = env('POOL_CLOSED', 'off') === 'on';
const CLOSED_PAGES = new Set(['/dashboard', '/dashboard.html', '/capot', '/capot.html']);
const PUBLIC_DIR = path.join(__dirname, 'public');
const TWO32 = 4294967296;

// ---------------------------------------------------------------- helpers

function truncate(address) {
    if (!address || typeof address !== 'string') return null;
    return address.length <= 12 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function clean(text, max = 40) {
    return String(text || '').replace(/[^\x20-\x7e\u00a0-\u024f\u2019\u2026]/g, '').slice(0, max);
}

// Lido keeps the first token of the miner user agent; a bare version number is not a device name.
function deviceLabel(userAgent) {
    const label = clean(userAgent).trim();
    return !label || label === 'unknown' || /^[\d.]+$/.test(label) ? 'Autre' : label;
}

// Machine names are public in the ranking: links and words listed in HIDDEN_NAMES_FILE are masked,
// a name that is itself a Bitcoin address is truncated.
function readHiddenNames(now) {
    if (now - hiddenNamesReadAt < 60_000) return;
    hiddenNamesReadAt = now;
    try { hiddenNames = fs.readFileSync(HIDDEN_NAMES_FILE, 'utf8').split('\n').map(l => l.trim().toLowerCase()).filter(l => l && !l.startsWith('#')); }
    catch (e) { hiddenNames = []; }
}

function machineName(name) {
    const raw = clean(name, 100).trim();
    if (/^(bc1|tb1|bcrt1|[13])[a-zA-HJ-NP-Z0-9]{20,}$/.test(raw)) return truncate(raw);
    const n = raw.slice(0, 24).trim();
    if (!n) return 'sans nom';
    const low = n.toLowerCase();
    if (/https?:|www\.|:\/\/|\.(com|net|org|io|fr|xyz)\b|t\.me/.test(low) || hiddenNames.some(h => low.includes(h))) return 'nom masqué';
    return n;
}

async function getJson(pathname, timeoutMs = 20000) {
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

// The pool writes its events for the operator. Outside the window an empty ledger is expected, not an error.
function publicEvent(e) {
    const idle = e.kind === 'rewardMode' && /outside window, no shares/.test(e.message || '');
    const message = clean(e.message, 200).replace('REPLI (outside window, no shares)', 'compteur à l’arrêt');
    return { time: e.time, kind: e.kind, level: idle ? 'info' : e.level, message };
}

function phaseAt(now) {
    return now < LIVE_START ? 'before' : now > POOL_END ? 'after' : 'live';
}

function countingAt(now) {
    return now >= COUNT_START && now <= POOL_END;
}

// ---------------------------------------------------------------- state

const sources = {}; // name -> { data, at, error }
let history = []; // 1 point per minute: { t, hashRate, miners, weight, bestShare, participants, pCum }
let lastHistoryMinute = 0;
let ledgerLog = []; // 1 entry per 5 min while shares are counted: { t, sha, participants, weight }
let baseline = null; // share counters of the pool when the window opened: { windowStart, accepted, rejected }
let liveBest = null; // best share seen inside the window: { windowStart, value, at, address, device }
let blocks = []; // blocks found by the pool, with the time the aggregator first saw them: { height, at, address, coinbaseValue, paid, participants }
let lastTemplate = null; // what the previous poll said about the block being mined, used when that block is found
const sessionBest = new Map(); // sessionId -> best difficulty already known for that session
let machines = {}; // address.name -> { windowStart, address, name, device, protocol, best, bestAt, hashRate, lastSeen }
let hiddenNames = []; let hiddenNamesReadAt = 0;
let data = null;
let dataJson = JSON.stringify({ upstream: { ok: false }, time: new Date().toISOString() });
let outputsJson = JSON.stringify({ outputs: [], top: [] });
let lastGoodAt = 0;

function loadState() {
    try {
        const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
        const cut = Date.now() - 72 * 3600_000;
        if (Array.isArray(s.history)) history = s.history.filter(p => p && p.t > cut);
        if (Array.isArray(s.ledgerLog)) ledgerLog = s.ledgerLog.filter(e => e && e.t >= COUNT_START - 3600_000);
        if (s.baseline && s.baseline.windowStart === COUNT_START) baseline = s.baseline;
        if (s.liveBest && s.liveBest.windowStart === COUNT_START) liveBest = s.liveBest;
        if (s.machines && typeof s.machines === 'object') machines = s.machines;
        if (Array.isArray(s.blocks)) blocks = s.blocks;
        console.log(`state restored: ${history.length} history points, ${ledgerLog.length} ledger entries`);
    } catch (e) {
        if (e.code !== 'ENOENT') console.error('state not restored:', e.message);
    }
}

let stateWarned = false;
function saveState() {
    const body = JSON.stringify({ savedAt: new Date().toISOString(), history, ledgerLog, baseline, liveBest, blocks, machines });
    fs.writeFile(STATE_FILE + '.tmp', body, err => {
        if (err) {
            if (!stateWarned) { stateWarned = true; console.error(`state not saved (${err.message}): charts restart empty after a restart`); }
            return;
        }
        fs.rename(STATE_FILE + '.tmp', STATE_FILE, () => {});
    });
}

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
        pull('top', '/api/reward/top?limit=500'),
        pull('health', '/api/reward/health'),
        pull('events', '/api/reward/events?limit=60'),
        pull('pool', '/api/pool'),
        pull('info', '/api/info'),
        pull('network', '/api/network'),
        pull('sv2', '/api/info/sv2'),
        pull('client', '/api/client'),
    ]);
    try {
        data = build();
        dataJson = JSON.stringify(data);
    } catch (e) {
        // keep serving the previous data
        console.error('build failed:', e.message);
    }
}

/**
 * Best share of the live. The pool only keeps an all-time best, which includes the
 * rehearsals, so the aggregator watches each session: a best difficulty that rises
 * while the window is open happened inside the window.
 */
function trackLiveBest(workers, now) {
    const inWindow = countingAt(now);
    const seen = new Set();
    for (const w of workers) {
        const id = w.sessionId;
        const best = Number(w.bestDifficulty) || 0;
        if (!id) continue;
        seen.add(id);
        const known = sessionBest.get(id);
        const startedInWindow = Date.parse(w.startTime) >= COUNT_START;
        const isNewRecord = known === undefined ? startedInWindow : best > known;
        sessionBest.set(id, Math.max(best, known || 0));
        if (inWindow && isNewRecord && best > ((liveBest && liveBest.value) || 0)) {
            liveBest = { windowStart: COUNT_START, value: best, at: now, address: truncate(w.address), device: deviceLabel(w.userAgent), name: String(w.name || '') };
        }
        trackMachine(w, best, now, inWindow, isNewRecord);
    }
    for (const id of sessionBest.keys()) if (!seen.has(id)) sessionBest.delete(id);
}

/**
 * Ranking of the machines by best share. Before the live it shows the rehearsals; when the window
 * opens every machine restarts at 0 and only shares found inside the window count, with the same
 * rule as the best share of the live. After the window the ranking is frozen.
 */
function trackMachine(w, best, now, inWindow, isNewRecord) {
    if (!w.address) return;
    const key = w.address + '.' + String(w.name || '').toLowerCase();
    const scope = now >= COUNT_START ? COUNT_START : null;
    let m = machines[key];
    if (!m || m.windowStart !== scope) {
        if (now > POOL_END) return;
        m = machines[key] = { windowStart: scope, address: w.address, name: String(w.name || ''), best: 0, bestAt: null };
    }
    Object.assign(m, { device: deviceLabel(w.userAgent), protocol: w.protocol === 'sv2' ? 'sv2' : 'sv1', hashRate: Number(w.hashRate) || 0, count: Math.max(1, Number(w.machines) || 1), lastSeen: now });
    const counts = scope === null ? true : inWindow && isNewRecord;
    if (counts && best > m.best) { m.best = best; m.bestAt = now; }
}

function machineRanking(now) {
    readHiddenNames(now);
    const scope = now >= COUNT_START ? COUNT_START : null;
    for (const [key, m] of Object.entries(machines)) if (m.windowStart !== scope) delete machines[key];
    // Machine names are chosen by the miners: keep the table bounded, dropping offline machines with the lowest best share first.
    const keys = Object.keys(machines);
    if (keys.length > 5000) {
        keys.sort((a, b) => (now - machines[a].lastSeen < 120_000) - (now - machines[b].lastSeen < 120_000) || machines[a].best - machines[b].best);
        for (const key of keys.slice(0, keys.length - 5000)) delete machines[key];
    }
    const list = Object.values(machines);
    return {
        count: list.length,
        online: list.filter(m => now - m.lastSeen < 120_000).length,
        list: list
            .map(m => ({ name: machineName(m.name), device: m.device, machines: now - m.lastSeen < 120_000 ? (m.count || 1) : 1, address: truncate(m.address), protocol: m.protocol, online: now - m.lastSeen < 120_000, hashRate: now - m.lastSeen < 120_000 ? m.hashRate : 0, best: m.best, bestAt: m.bestAt ? new Date(m.bestAt).toISOString() : null }))
            .sort((a, b) => b.best - a.best || b.hashRate - a.hashRate)
            .slice(0, 1000),
    };
}

function build() {
    const now = Date.now();
    const S = name => sources[name]?.data || null;
    const reward = S('reward'), health = S('health'), pool = S('pool'), info = S('info'), network = S('network'), sv2 = S('sv2'), client = S('client');
    const errors = Object.fromEntries(Object.entries(sources).filter(([, v]) => v.error).map(([k, v]) => [k, v.error]));
    const upstreamOk = !!(sources.health && !sources.health.error);
    if (upstreamOk) lastGoodAt = now;
    const phase = phaseAt(now);
    const counting = now >= COUNT_START;

    // --- miners
    const workers = Array.isArray(client?.workers) ? client.workers : [];
    const liveV1 = health?.miners?.liveV1 ?? null;
    const liveV2 = health?.miners?.liveV2 ?? null;
    const hashRate = Number(pool?.totalHashRate) || workers.reduce((a, w) => a + (Number(w.hashRate) || 0), 0);
    const devices = (info?.userAgents || []).map(u => ({ device: deviceLabel(u.userAgent), count: Number(u.count) || 0, hashRate: Number(u.totalHashRate) || 0, bestDifficulty: Number(u.bestDifficulty) || 0 }))
        .sort((a, b) => b.hashRate - a.hashRate).slice(0, 12);
    const addresses = new Set(workers.map(w => w.address).filter(Boolean));
    if (!sources.client?.error) trackLiveBest(workers, now);

    // --- network, difficulty, chances
    const difficulty = Number(network?.difficulty) || null;
    const height = network?.height ?? pool?.blockHeight ?? null;
    const totalWeight = Number(reward?.totalWeight) || 0;
    const remainingMs = Math.max(0, LIVE_END - now);
    const overtime = now > LIVE_END && now <= POOL_END;
    // in overtime there is no known end: the chances are given over 24 h
    const horizonMs = overtime ? 86400_000 : remainingMs;
    const expectedBlockSeconds = difficulty && hashRate > 0 ? (difficulty * TWO32) / hashRate : null;
    const pRemaining = difficulty && hashRate > 0 ? fmtProbability(1 - Math.exp(-(hashRate * (horizonMs / 1000)) / (difficulty * TWO32))) : 0;
    const pCumulative = difficulty ? fmtProbability(1 - Math.exp(-totalWeight / difficulty)) : 0;
    const pFull24h = difficulty && hashRate > 0 ? fmtProbability(1 - Math.exp(-(hashRate * 86400) / (difficulty * TWO32))) : 0;
    // before the live there is no live record yet: show the best share of the pool since it started (rehearsals)
    const bestShare = !counting ? (Number(info?.bestDifficulty) || 0) : ((liveBest && liveBest.value) || 0);

    // --- shares counted by the pool: since the window opened once it has, since the pool started before
    let accepted = info?.sharesAccepted ?? null, rejected = info?.sharesRejected ?? null, sharesScope = 'pool';
    if (counting && accepted != null) {
        if (!baseline || baseline.windowStart !== COUNT_START || accepted < baseline.accepted) baseline = { windowStart: COUNT_START, accepted, rejected: rejected || 0, at: now };
        accepted -= baseline.accepted; rejected = Math.max(0, (rejected || 0) - baseline.rejected); sharesScope = 'live';
    }

    // --- history (1 point per minute) and ledger fingerprints (1 per 5 min while shares are counted)
    const minute = Math.floor(now / 60000);
    if (upstreamOk && minute !== lastHistoryMinute) {
        lastHistoryMinute = minute;
        history.push({ t: minute * 60000, hashRate, miners: (liveV1 || 0) + (liveV2 || 0), weight: totalWeight, bestShare, participants: reward?.participants ?? 0, pCum: pCumulative });
        if (history.length > 4320) history.splice(0, history.length - 4320);
        const slot = Math.floor(now / 300_000) * 300_000;
        if (reward?.ledgerSha256 && totalWeight > 0 && (!ledgerLog.length || ledgerLog[ledgerLog.length - 1].t < slot)) {
            ledgerLog.push({ t: slot, sha: reward.ledgerSha256, participants: reward.participants, weight: totalWeight });
            if (ledgerLog.length > 400) ledgerLog.splice(0, ledgerLog.length - 400);
        }
        saveState();
    }

    // --- blocks found by the pool (ever); the pool gives no time, so the aggregator keeps when it first saw each one
    let newBlock = false;
    for (const b of (Array.isArray(pool?.blocksFound) ? pool.blocksFound : [])) {
        if (b && b.height != null && !blocks.some(x => x.height === b.height)) {
            // by the time the block shows up the pool already works on the next one: the figures of the found block are those of the previous poll
            const t = lastTemplate && lastTemplate.height === b.height ? lastTemplate : {};
            const finder = machines[b.minerAddress + '.' + String(b.worker || '').toLowerCase()];
            blocks.push({ height: b.height, at: now, confirmed: false, address: truncate(b.minerAddress), worker: String(b.worker || ''), device: finder ? finder.device : null, coinbaseValue: t.coinbaseValue ?? null, paid: t.paid ?? null, participants: t.participants ?? null });
            newBlock = true;
        }
    }
    // The pool lists every candidate it submitted, whatever the node answered. Only announce a block once the
    // pool's event log says the node accepted it; the time of the block is the time of that event.
    for (const e of (Array.isArray(S('events')) ? S('events') : [])) {
        const m = e && e.kind === 'blockSubmitted' && /hauteur (\d+), réponse (SUCCESS!|duplicate)\s*$/.exec(String(e.message || ''));
        const b = m && blocks.find(x => x.height === Number(m[1]));
        if (b && !b.confirmed) { b.confirmed = true; b.at = Date.parse(e.time) || b.at; newBlock = true; }
    }
    if (newBlock) saveState();
    const blocksFound = blocks.filter(b => b.confirmed).slice(-10).reverse().map(b => ({ height: b.height, address: b.address, time: new Date(b.at).toISOString(), finder: b.worker != null ? machineName(b.worker) : null, finderDevice: b.device || null, inLive: b.at >= COUNT_START && b.at <= LIVE_END + PLAYER_LEAD_MS, coinbaseValue: b.coinbaseValue ?? null, paid: b.paid ?? null, participants: b.participants ?? null }));

    // --- block being mined: subsidy from the height, fees are the rest of the coinbase value
    const templateHeight = health?.template?.height ?? null;
    const coinbaseValue = reward?.coinbaseValue ?? health?.template?.coinbaseValue ?? null;
    const subsidy = templateHeight != null ? Math.floor(50e8 / 2 ** Math.floor(templateHeight / 210000)) : null;
    if (templateHeight != null && reward) lastTemplate = { height: templateHeight, coinbaseValue, paid: reward.paidParticipants, participants: reward.participants };

    // --- outputs of the coinbase if the block fell now (the full list goes to /outputs.json)
    const fallbackShort = truncate(reward?.fallbackAddress);
    const outputs = (reward?.outputs || []).slice(0, 300).map(o => ({ address: o.address, value: o.value, sharePercent: o.sharePercent, fallback: o.address === fallbackShort || o.address === reward?.fallbackAddress }));
    const top = (S('top') || []).slice(0, 25).map(t => ({ address: t.address, weight: t.weight, sharePercent: t.sharePercent }));
    outputsJson = JSON.stringify({ time: new Date(now).toISOString(), computedAt: reward?.computedAt || null, mode: reward?.mode || null, coinbaseValue, outputs, top });

    return {
        time: new Date(now).toISOString(),
        ageSeconds: sources.health?.at ? Math.round((now - sources.health.at) / 1000) : null,
        upstream: { ok: upstreamOk, lastGoodAt: lastGoodAt ? new Date(lastGoodAt).toISOString() : null, errors },
        live: {
            start: new Date(LIVE_START).toISOString(), end: new Date(LIVE_END).toISOString(), poolEnd: POOL_OPEN ? null : new Date(POOL_END).toISOString(), phase,
            countStart: new Date(COUNT_START).toISOString(), counting: countingAt(now), overtime,
            elapsedSeconds: Math.max(0, Math.min(now, LIVE_END) - LIVE_START) / 1000 | 0,
            remainingSeconds: remainingMs / 1000 | 0,
            twitchChannel: TWITCH_CHANNEL || null, xUrl: X_LIVE_URL || null,
            playerOn: !!TWITCH_CHANNEL && now >= LIVE_START - PLAYER_LEAD_MS && now <= (overtime ? LIVE_END : LIVE_END + PLAYER_LEAD_MS),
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
            text: reward?.slidingWindowHours
                ? `100 % de la récompense du bloc est répartie dans la coinbase au prorata du travail accepté pendant les ${reward.slidingWindowHours} dernières heures : 1 % des shares de cette période = 1 % de la récompense. Pas de prime au trouveur, pas de commission.`
                : '100 % de la récompense du bloc est répartie dans la coinbase au prorata du travail accepté : 1 % des shares = 1 % de la récompense. Pas de prime au trouveur, pas de commission.',
            minOutputSats: reward?.minOutput ?? null, maxOutputs: reward?.maxOutputs ?? null,
            fallbackAddress: reward?.fallbackAddress || null, network: reward?.network || null,
        },
        reward: reward ? {
            enabled: reward.enabled, mode: reward.mode, reason: reward.reason || null, forced: reward.forced,
            inWindow: reward.inWindow, slidingWindowHours: reward.slidingWindowHours ?? null, coinbaseValue: reward.coinbaseValue, totalWeight,
            participants: reward.participants, paidParticipants: reward.paidParticipants, excludedCount: reward.excludedCount,
            computedAt: reward.computedAt, ledgerSha256: reward.ledgerSha256,
            outputsCount: outputs.length, outputs: outputs.slice(0, 12), top: top.slice(0, 10),
            fallbackValue: outputs.filter(o => o.fallback).reduce((a, o) => a + o.value, 0),
            ledgerLog: ledgerLog.slice(-8).reverse().map(e => ({ time: new Date(e.t).toISOString(), sha: e.sha, participants: e.participants, weight: e.weight })),
        } : null,
        miners: {
            liveV1, liveV2, live: (liveV1 || 0) + (liveV2 || 0), workers: workers.reduce((a, w) => a + Math.max(1, Number(w.machines) || 1), 0), addresses: addresses.size,
            hashRate, devices, machines: machineRanking(now),
        },
        network: {
            height, difficulty, networkHashRate: Number(network?.networkhashps) || null,
            headers: network?.headers ?? null, ibd: network?.initialblockdownload ?? null,
            mempoolTx: network?.pooledtx ?? null,
            retarget: network?.difficultyAdjustment ? { progressPercent: network.difficultyAdjustment.progressPercent, remainingBlocks: network.difficultyAdjustment.remainingBlocks, difficultyChange: network.difficultyAdjustment.difficultyChange } : null,
        },
        template: {
            height: templateHeight, ageSeconds: health?.template?.ageSeconds ?? null, refreshedAt: health?.template?.refreshedAt || null,
            coinbaseValue, subsidy, fees: coinbaseValue != null && subsidy != null ? Math.max(0, coinbaseValue - subsidy) : null,
        },
        chances: {
            expectedBlockSeconds, pRemainingWindow: pRemaining, pCumulativeSinceStart: pCumulative, pFull24h,
            expectedBlocks: difficulty ? totalWeight / difficulty : null,
            bestShare, bestShareScope: !counting ? 'pool' : 'live',
            bestShareAt: counting && liveBest ? new Date(liveBest.at).toISOString() : null,
            bestShareAddress: counting && liveBest ? liveBest.address : null,
            bestShareDevice: counting && liveBest ? liveBest.device : null,
            bestShareName: counting && liveBest && liveBest.name != null ? machineName(liveBest.name) : null,
            bestShareRatio: difficulty ? bestShare / difficulty : null, bestSharePercentOfBlock: difficulty ? (bestShare / difficulty) * 100 : null,
        },
        pool: {
            overall: health?.overall || (upstreamOk ? 'unknown' : 'down'),
            checks: health?.checks || null, uptimeSeconds: health?.uptimeSeconds ?? null,
            node: health?.node || null, system: health?.system || null,
            exportsAgeSeconds: health?.exports?.currentAgeSeconds ?? null,
            sharesAccepted: accepted, sharesRejected: rejected, sharesScope,
            blocksFound,
        },
        events: (S('events') || []).slice(0, 60).map(publicEvent),
        history: history.slice(-60),
    };
}

const CHART_RANGES_MS = { '1h': 3600_000, '6h': 6 * 3600_000, '24h': 24 * 3600_000 };

/**
 * Chart data, at most 300 points. Without a range: the last 24 h before the ledger opens, then everything
 * since it opened. With a range (1h, 6h, 24h): that much time up to now.
 */
function chartHistory(range) {
    const now = Date.now();
    const span = CHART_RANGES_MS[range];
    const from = span ? now - span : now < COUNT_START ? now - 24 * 3600_000 : Math.min(COUNT_START, LIVE_START - PLAYER_LEAD_MS);
    // The curve ends now, so that it fills the chart; after the live it ends with the window.
    const to = Math.min(now, span || now < COUNT_START ? now : POOL_END + PLAYER_LEAD_MS);
    const points = history.filter(p => p.t >= from && p.t <= to);
    const step = Math.max(1, Math.ceil(points.length / 300));
    const sampled = points.filter((_, i) => i % step === 0 || i === points.length - 1);
    return { range: span ? range : 'all', from: new Date(from).toISOString(), to: new Date(to).toISOString(), stepMinutes: step, points: sampled };
}

// ---------------------------------------------------------------- under the hood

// The pool's live view (template, coinbase, shares) is only fetched while someone looks at it,
// every 2 s at most, and served to every visitor from the same copy.
const LIVE_REFRESH_MS = 2000;
let live = { json: null, at: 0, error: null, inFlight: null };

function publicShare(s) {
    return {
        at: s.at, id: /^[0-9a-f]{8}$/.test(s.machineId) ? s.machineId : null, protocol: s.protocol === 'v2' ? 'v2' : 'v1',
        machine: machineName(s.worker), device: deviceLabel(s.device), address: truncate(s.address),
        header: /^[0-9a-f]{160}$/.test(s.header) ? s.header : null,
        hash: /^[0-9a-f]{64}$/.test(s.hash) ? s.hash : null,
        difficulty: Number(s.difficulty) || 0, jobDifficulty: Number(s.jobDifficulty) || 0, block: !!s.block,
        jobVersion: Number(s.jobVersion) >>> 0, jobTime: Number(s.jobTime) >>> 0,
    };
}

function publicLive(j) {
    readHiddenNames(Date.now());
    const c = j.coinbase;
    return {
        time: j.time, poolStartedAt: j.startedAt, template: j.template, tips: j.tips, jobs: j.jobs, sharesSeen: j.sharesSeen,
        coinbase: c && { ...c, outputs: c.outputs.map(o => ({ ...o, address: o.address && truncate(o.address) })) },
        shares: (j.shares || []).map(publicShare),
        best: (j.best || []).map(publicShare),
        bestOnTip: (j.bestOnTip || []).map(publicShare),
        machines: (j.machines || []).map(publicShare),
    };
}

async function liveJson() {
    if (live.json && Date.now() - live.at < LIVE_REFRESH_MS) return live.json;
    if (!live.inFlight) {
        live.inFlight = getJson('/api/live?shares=60', 4000)
            .then(j => { live.json = JSON.stringify({ ok: true, ...publicLive(j) }); live.at = Date.now(); live.error = null; })
            .catch(e => { live.error = e.name === 'AbortError' ? 'timeout' : e.message; })
            .finally(() => { live.inFlight = null; });
    }
    await live.inFlight;
    // an older copy is better than nothing; none at all means the pool does not offer this view yet
    return live.json || JSON.stringify({ ok: false, error: live.error || 'indisponible' });
}

// ---------------------------------------------------------------- http

const addressCache = new Map(); // addr -> { at, body, status }
const ipLast = new Map();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8' };

function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...extra });
    res.end(body);
}

function serveStatic(res, file) {
    const abs = path.normalize(path.join(PUBLIC_DIR, file));
    if (!abs.startsWith(PUBLIC_DIR)) return send(res, 403, 'forbidden', 'text/plain');
    fs.readFile(abs, (err, buf) => {
        if (err) return send(res, 404, 'not found', 'text/plain');
        // share cards need absolute addresses: the pages carry a placeholder for the public origin
        if (abs.endsWith('.html')) buf = Buffer.from(buf.toString('utf8').replaceAll('__ORIGIN__', `https://${DOMAIN}`));
        send(res, 200, buf, MIME[path.extname(abs)] || 'application/octet-stream', { 'Cache-Control': 'public, max-age=30' });
    });
}

/** Everything the "Mon adresse" page shows for one address. Worker names never leave the pool. */
async function addressStatus(addr) {
    const [json, live] = await Promise.all([
        getJson('/api/reward/address/' + encodeURIComponent(addr)),
        getJson('/api/client/' + encodeURIComponent(addr)).catch(() => null),
    ]);
    const counted = json.workers || [];
    const sessions = Array.isArray(live?.workers) ? live.workers : [];
    // rank among the addresses of the ledger; the pool sends the 500 largest
    const top = Array.isArray(sources.top?.data) ? sources.top.data : [];
    const reward = sources.reward?.data || null;
    const above = json.weight > 0 ? top.filter(t => t.weight > json.weight).length : null;
    const difficulty = Number(sources.network?.data?.difficulty) || null;
    const bestDifficulty = Number(live?.bestDifficulty) || 0;
    const now = Date.now();
    return {
        address: json.address, known: json.known, weight: json.weight, sharePercent: json.sharePercent,
        shareExact: reward?.totalWeight > 0 ? json.weight / reward.totalWeight : 0,
        projectedValue: json.projectedValue, excludedReason: json.excludedReason, owed: json.owed,
        coinbaseValue: reward?.coinbaseValue ?? null, minOutputSats: reward?.minOutput ?? null,
        mode: reward?.mode ?? null, slidingWindowHours: reward?.slidingWindowHours ?? null,
        rank: above == null ? null : above + 1, rankCapped: above != null && above >= top.length && top.length >= 500,
        participants: reward?.participants ?? null,
        workers: counted.length,
        sharesCounted: counted.reduce((a, w) => a + (Number(w.count) || 0), 0),
        protocols: [...new Set(counted.map(w => w.protocol))],
        firstSeen: counted.map(w => w.firstSeen).sort()[0] || null,
        lastSeen: counted.map(w => w.lastSeen).sort().pop() || null,
        poolHashRate: data?.miners?.hashRate ?? null,
        blocks: (data?.pool?.blocksFound || []).filter(b => b.inLive),
        connected: {
            workers: sessions.length,
            hashRate: sessions.reduce((a, w) => a + (Number(w.hashRate) || 0), 0),
            since: sessions.map(w => w.startTime).filter(Boolean).sort()[0] || null,
            lastSeen: sessions.map(w => w.lastSeen).filter(Boolean).sort().pop() || null,
        },
        bestDifficulty, bestRatio: difficulty && bestDifficulty ? bestDifficulty / difficulty : null,
        phase: phaseAt(now), liveStart: new Date(LIVE_START).toISOString(), liveEnd: new Date(LIVE_END).toISOString(),
        counting: countingAt(now), countStart: new Date(COUNT_START).toISOString(),
        time: new Date(now).toISOString(),
    };
}

// Pages retired once the article is online, and where they lead in it ('' for its top).
// /rejoindre (Les Chauffagistes), /dashboard and /capot stay served here.
const ARTICLE_TABS = {
    '/': '', '/index.html': '', '/live': '',
    '/verifier': '', '/verifier.html': '', '/verify': '',
    '/bilan': '#bilan', '/bilan.html': '#bilan',
};

/** Where a request goes when ARTICLE_REDIRECT is on, or null to serve it here. */
function articleRedirect(req, p) {
    if (!ARTICLE_REDIRECT) return null;
    const page = p.length > 1 ? p.replace(/\/+$/, '') : p;
    if (Object.hasOwn(ARTICLE_TABS, page)) return ARTICLE_URL + ARTICLE_TABS[page];
    // /address/<a> is the JSON of the "Mon adresse" page: only a browser opening it as a page is redirected.
    const accept = String(req.headers.accept || '');
    if (page.startsWith('/address/') && accept.includes('text/html')) return ARTICLE_URL;
    return null;
}

const server = http.createServer((req, res) => {
    // A malformed URL or escape sequence throws: answer 400 instead of letting the rejection end the process.
    handle(req, res).catch(() => { try { send(res, 400, 'bad request', 'text/plain'); } catch {} });
});

async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed', 'text/plain');

    if (p === '/data.json') return send(res, 200, dataJson);
    if (p === '/outputs.json') return send(res, 200, outputsJson);
    if (p === '/history.json') return send(res, 200, JSON.stringify(chartHistory(url.searchParams.get('range'))));
    if (p === '/live.json') return send(res, 200, await liveJson());
    if (p === '/healthz') return send(res, data && data.upstream.ok ? 200 : 503, JSON.stringify({ ok: !!(data && data.upstream.ok), ageSeconds: data?.ageSeconds ?? null }));

    const moved = articleRedirect(req, p);
    if (moved) return send(res, 301, '', 'text/plain; charset=utf-8', { Location: moved, 'Cache-Control': 'public, max-age=3600' });
    if (POOL_CLOSED && CLOSED_PAGES.has(p.length > 1 ? p.replace(/\/+$/, '') : p)) return send(res, 302, '', 'text/plain; charset=utf-8', { Location: ARTICLE_URL + '#bilan', 'Cache-Control': 'no-store' });

    if (p.startsWith('/address/')) {
        const addr = decodeURIComponent(p.slice(9)).trim();
        if (!/^[a-zA-Z0-9]{20,90}$/.test(addr)) return send(res, 400, JSON.stringify({ error: 'adresse mal formée' }));
        const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
        const key = /^(bc1|tb1|bcrt1)/i.test(addr) ? addr.toLowerCase() : addr;
        const cached = addressCache.get(key);
        if (cached && Date.now() - cached.at < 10_000) return send(res, cached.status, cached.body);
        const last = ipLast.get(ip) || 0;
        if (Date.now() - last < 1000) return send(res, 429, JSON.stringify({ error: 'trop de requêtes, réessayez dans 1 s' }));
        ipLast.set(ip, Date.now());
        try {
            const body = JSON.stringify(await addressStatus(addr));
            addressCache.set(key, { at: Date.now(), body, status: 200 });
            return send(res, 200, body);
        } catch (e) {
            const body = JSON.stringify({ error: 'pool injoignable, réessayez' });
            addressCache.set(key, { at: Date.now() - 7_000, body, status: 502 });
            return send(res, 502, body);
        }
    }

    if (p.startsWith('/exports/')) {
        // after the live: publish the ledger copy (truncated addresses are produced by publish-ledger.js)
        const name = path.basename(p);
        if (!/^[a-z0-9._-]+$/i.test(name)) return send(res, 400, 'bad name', 'text/plain');
        return fs.readFile(path.join(EXPORTS_DIR, 'public', name), (err, buf) => err ? send(res, 404, 'not found', 'text/plain') : send(res, 200, buf, MIME[path.extname(name)] || 'application/octet-stream'));
    }

    if (p === '/favicon.ico') return serveStatic(res, 'favicon-32.png');
    if (p === '/' || p === '/index.html' || p === '/live') return serveStatic(res, 'index.html');
    if (p === '/rejoindre' || p === '/join') return serveStatic(res, 'rejoindre.html');
    if (p === '/dashboard') return serveStatic(res, 'dashboard.html');
    if (p === '/verifier' || p === '/verify') return serveStatic(res, 'verifier.html');
    if (p === '/capot' || p === '/sous-le-capot') return serveStatic(res, 'capot.html');
    if (p === '/bilan') return serveStatic(res, 'bilan.html');
    return serveStatic(res, p.slice(1));
}

// periodic cleanup of the per-IP map and of the address cache
setInterval(() => {
    const cut = Date.now() - 60_000;
    for (const [ip, t] of ipLast) if (t < cut) ipLast.delete(ip);
    for (const [k, v] of addressCache) if (v.at < cut) addressCache.delete(k);
}, 60_000).unref();

loadState();
poll().finally(() => {
    setInterval(() => poll().catch(e => console.error('poll failed:', e.message)), POLL_MS);
    server.listen(PORT, '127.0.0.1', () => console.log(`aggregator listening on 127.0.0.1:${PORT}, upstream ${UPSTREAM}, poll ${POLL_MS / 1000} s`));
});
