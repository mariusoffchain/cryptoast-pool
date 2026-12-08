// Stratum V1 aggregator for one farm: many miners in, few connections to the pool out.
// Each pool connection (upstream) serves up to MAX miners. A miner gets extranonce1 = pool extranonce1 +
// a 2-byte prefix and an extranonce2 shortened by 2 bytes, so all miners of an upstream search disjoint
// spaces of the same jobs. Each miner works at its own difficulty (MINER_DIFF): the aggregator checks every
// share itself, answers the miner at once, and forwards to the pool only the shares that also meet the
// difficulty the pool set on the shared connection.
// Usage: node farm-aggregator.js <listenPort> <poolHost> <poolPort> <startDiff> <user> [maxMinersPerUpstream] [minerDiff]
const net = require('net');
const crypto = require('crypto');
const [listenPort, poolHost, poolPort, startDiff, USER, maxArg, minerDiffArg] = process.argv.slice(2);
const MAX = Number(maxArg || 100);
const MINER_DIFF = Number(minerDiffArg || 524288);
const MIN_MINER_DIFF = Math.min(MINER_DIFF, 1024);
const DIFF1 = BigInt('0x00000000ffff0000000000000000000000000000000000000000000000000000');
const upstreams = new Set();
const stats = { local: 0, low: 0, stale: 0, forwarded: 0, accepted: 0, rejected: 0 };
const send = (sock, obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };
const sha256d = buf => crypto.createHash('sha256').update(crypto.createHash('sha256').update(buf).digest()).digest();
const le32 = hex => { const b = Buffer.alloc(4); b.writeUInt32LE(parseInt(hex, 16) >>> 0); return b; };
const targetOf = diff => DIFF1 * 1000000n / BigInt(Math.max(1, Math.round(diff * 1000000)));

function swapWords(hex) {
    const b = Buffer.from(hex, 'hex');
    for (let i = 0; i < b.length; i += 4) b.subarray(i, i + 4).reverse();
    return b;
}

// Hash of the block header a share stands for, as a number (bigger = easier).
function shareValue(job, extranonce1, p) {
    const [, , extranonce2, ntime, nonce, versionBits] = p;
    const [, prevhash, coinb1, coinb2, branches, version, nbits] = job;
    let root = sha256d(Buffer.from(coinb1 + extranonce1 + extranonce2 + coinb2, 'hex'));
    for (const b of branches) root = sha256d(Buffer.concat([root, Buffer.from(b, 'hex')]));
    let v = parseInt(version, 16) >>> 0;
    if (versionBits != null) v = ((v & ~0x1fffe000) | (parseInt(versionBits, 16) & 0x1fffe000)) >>> 0;
    const vb = Buffer.alloc(4); vb.writeUInt32LE(v);
    const header = Buffer.concat([vb, swapWords(prevhash), root, le32(ntime), le32(nbits), le32(nonce)]);
    return BigInt('0x' + Buffer.from(sha256d(header)).reverse().toString('hex'));
}

function lines(sock, onLine) {
    let buf = '';
    sock.on('data', chunk => {
        buf += chunk.toString('utf8');
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim();
            buf = buf.slice(i + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            onLine(msg);
        }
        if (buf.length > 65536) sock.destroy();
    });
}

function newUpstream() {
    const up = { sock: net.connect(Number(poolPort), poolHost), ready: false, e1: null, en2: 0, configure: null,
        diff: Number(startDiff), notify: null, jobs: new Map(), miners: new Map(), nextId: 10, nextPrefix: 0 };
    upstreams.add(up);
    up.sock.setNoDelay(true);
    send(up.sock, { id: 1, method: 'mining.configure', params: [['version-rolling'], { 'version-rolling.mask': '1fffe000', 'version-rolling.min-bit-count': 2 }] });
    send(up.sock, { id: 2, method: 'mining.subscribe', params: ['Antminer farm-aggregator/1.1'] });
    send(up.sock, { id: 3, method: 'mining.suggest_difficulty', params: [Number(startDiff)] });
    send(up.sock, { id: 4, method: 'mining.authorize', params: [USER, 'x'] });
    lines(up.sock, msg => {
        if (msg.method === 'mining.set_difficulty') { up.diff = Number(msg.params[0]) || up.diff; return; }
        if (msg.method === 'mining.notify') {
            up.notify = msg.params;
            if (msg.params[8]) up.jobs.clear();
            up.jobs.set(msg.params[0], msg.params);
            if (up.jobs.size > 30) up.jobs.delete(up.jobs.keys().next().value);
            for (const m of up.miners.values()) if (m.active) send(m.sock, { id: null, method: 'mining.notify', params: up.notify });
            return;
        }
        if (msg.id === 1) { up.configure = msg.result; return; }
        if (msg.id === 2 && Array.isArray(msg.result)) {
            up.e1 = msg.result[1]; up.en2 = msg.result[2]; up.ready = true;
            for (const m of up.miners.values()) { const q = m.queue; m.queue = []; q.forEach(x => handleMiner(m, x)); }
            return;
        }
        if (msg.id >= 10) { if (msg.result === true) stats.accepted++; else stats.rejected++; }
    });
    const close = () => { upstreams.delete(up); up.sock.destroy(); for (const m of up.miners.values()) m.sock.destroy(); };
    up.sock.on('error', close); up.sock.on('close', close);
    return up;
}

function pickUpstream() {
    for (const up of upstreams) if (up.miners.size < MAX) return up;
    return newUpstream();
}

function handleMiner(m, msg) {
    const up = m.up;
    if (!up.ready) { if (m.queue.length < 50) m.queue.push(msg); return; }
    const reply = (result, error = null) => send(m.sock, { id: msg.id, result, error });
    switch (msg.method) {
        case 'mining.configure':
            return reply(up.configure ?? { 'version-rolling': true, 'version-rolling.mask': '1fffe000' });
        case 'mining.subscribe':
            return reply([[['mining.set_difficulty', m.prefix], ['mining.notify', m.prefix]], up.e1 + m.prefix, up.en2 - 2]);
        case 'mining.authorize':
            reply(true);
            m.active = true;
            send(m.sock, { id: null, method: 'mining.set_difficulty', params: [m.diff] });
            if (up.notify) send(m.sock, { id: null, method: 'mining.notify', params: [...up.notify.slice(0, 8), true] });
            return;
        case 'mining.submit': {
            const p = msg.params || [];
            if (typeof p[2] !== 'string' || p[2].length !== (up.en2 - 2) * 2) return reply(false, [20, 'Bad extranonce2 size', null]);
            const job = up.jobs.get(p[1]);
            if (!job) { stats.stale++; return reply(false, [21, 'Job not found', null]); }
            let value;
            try { value = shareValue(job, up.e1 + m.prefix, p); } catch { return reply(false, [20, 'Malformed share', null]); }
            if (value > targetOf(m.prevDiff && Date.now() - m.changedAt < 30000 ? Math.min(m.diff, m.prevDiff) : m.diff)) { stats.low++; return reply(false, [23, 'Low difficulty share', null]); }
            stats.local++; m.count++;
            reply(true);
            if (value <= targetOf(up.diff)) {
                stats.forwarded++;
                send(up.sock, { id: up.nextId++, method: 'mining.submit', params: [USER, p[1], m.prefix + p[2], p[3], p[4], ...(p[5] != null ? [p[5]] : [])] });
            }
            return;
        }
        case 'mining.suggest_difficulty': {
            const d = Number((msg.params || [])[0]);
            if (d > 0 && !m.active) m.diff = Math.max(MIN_MINER_DIFF, d);
            return reply(true);
        }
        case 'mining.extranonce.subscribe':
            return reply(true);
        default:
            return reply(null, [20, 'Unknown method', null]);
    }
}

net.createServer(sock => {
    const up = pickUpstream();
    let prefix;
    do { prefix = (up.nextPrefix++ & 0xffff).toString(16).padStart(4, '0'); } while (up.miners.has(prefix));
    const m = { sock, up, prefix, active: false, queue: [], diff: MINER_DIFF, count: 0, since: Date.now() };
    up.miners.set(prefix, m);
    sock.setNoDelay(true);
    lines(sock, msg => handleMiner(m, msg));
    const close = () => {
        sock.destroy();
        if (up.miners.delete(prefix) && up.miners.size === 0) { upstreams.delete(up); up.sock.destroy(); }
    };
    sock.on('error', close); sock.on('close', close);
}).listen(Number(listenPort), '127.0.0.1');

// Per-miner vardiff: about 1 share every 10 s, so a big proxy behind one connection does not flood the relay.
setInterval(() => {
    const now = Date.now();
    for (const up of upstreams) for (const m of up.miners.values()) {
        const secs = (now - m.since) / 1000;
        if (!m.active || secs < 20) continue;
        const rate = m.count / secs;
        if (rate > 0.3 || (rate < 0.03 && secs > 120)) {
            const want = m.diff * Math.max(rate, 0.005) / 0.1;
            const next = Math.max(MIN_MINER_DIFF, 2 ** Math.round(Math.log2(want)));
            if (next !== m.diff) { m.prevDiff = m.diff; m.changedAt = now; m.diff = next; send(m.sock, { id: null, method: 'mining.set_difficulty', params: [next] }); }
        }
        if (rate > 0.3 || secs > 120) { m.count = 0; m.since = now; }
    }
}, 10000);

setInterval(() => {
    let miners = 0; for (const up of upstreams) miners += up.miners.size;
    console.log(`upstreams=${upstreams.size} miners=${miners} local=${stats.local} low=${stats.low} stale=${stats.stale} forwarded=${stats.forwarded} accepted=${stats.accepted} rejected=${stats.rejected}`);
}, 30000);
