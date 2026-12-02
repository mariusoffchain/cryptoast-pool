#!/usr/bin/env node
/**
 * Simulated Stratum V1 miner for regtest end-to-end tests and load tests.
 *
 * Does real sha256d hashing in pure Node, so it is slow (~1 MH/s). Use a low
 * suggested difficulty on regtest (every share is then a block) or a hash
 * budget per client for load tests.
 *
 * Usage:
 *   node sim-miner.js --host 127.0.0.1 --port 3333 --address bcrt1q... [--worker w1]
 *                     [--tls] [--reconnect]
 *                     [--diff 0.001] [--clients 1] [--hashes-per-tick 20000] [--duration 60] [--password x] [--no-suggest]
 *
 * Load mode (many connections, little CPU):
 *   node sim-miner.js --addresses miners.txt --clients 300 --load --duration 1800
 *   --load sets hashes-per-tick to 200, connect-interval to 50 ms and share-interval
 *   to 20 s: each client stops hashing after a share and resumes share-interval
 *   seconds later (± 50 % jitter), so 300 clients submit ~15 shares/s in total
 *   while staying connected and receiving every job.
 *
 * With --clients N, N connections are opened; address can contain "{i}" to
 * derive one address per client from a list file (--addresses file.txt, one per line).
 */
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const crypto = require('node:crypto');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (a.startsWith('--')) acc.push([a.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']);
    return acc;
}, []));

const HOST = args.host || '127.0.0.1';
const PORT = parseInt(args.port || '3333');
const DIFF = parseFloat(args.diff || '0.001');
const CLIENTS = parseInt(args.clients || '1');
const LOAD = args.load === 'true';
const PASSWORD = args.password || 'x';
const SUGGEST = args['no-suggest'] !== 'true'; // --no-suggest: behave like a miner that never sends mining.suggest_difficulty // e.g. --password d=100 to test the starting-difficulty hint
const HASHES_PER_TICK = parseInt(args['hashes-per-tick'] || (LOAD ? '200' : '20000'));
const CONNECT_INTERVAL = parseInt(args['connect-interval'] || (LOAD ? '50' : '20'));
const SHARE_INTERVAL = parseFloat(args['share-interval'] || (LOAD ? '20' : '0'));
const DURATION = parseFloat(args.duration || '0');
const QUIET = args.quiet === 'true';
const USER_AGENT = args['user-agent'] || 'cryptoast-sim/0.1';

let addresses = [];
if (args.addresses) {
    addresses = fs.readFileSync(args.addresses, 'utf8').split('\n').map(l => l.trim()).filter(Boolean);
} else if (args.address) {
    addresses = [args.address];
} else {
    console.error('need --address or --addresses');
    process.exit(2);
}

const TRUE_DIFF_ONE = BigInt('0x00000000FFFF0000000000000000000000000000000000000000000000000000');

function sha256d(buf) {
    return crypto.createHash('sha256').update(crypto.createHash('sha256').update(buf).digest()).digest();
}

function swapWords(buf) {
    const out = Buffer.alloc(buf.length);
    for (let i = 0; i < buf.length; i += 4) {
        out[i] = buf[i + 3]; out[i + 1] = buf[i + 2]; out[i + 2] = buf[i + 1]; out[i + 3] = buf[i];
    }
    return out;
}

const stats = { accepted: 0, rejected: 0, hashes: 0, connected: 0, errors: 0, jobs: 0, reconnects: 0 };

class SimClient {
    constructor(index, address) {
        this.index = index;
        this.address = address;
        this.worker = (args.worker || 'sim') + (CLIENTS > 1 ? index : '');
        this.id = 1;
        this.pending = new Map();
        this.buffer = '';
        this.extranonce1 = null;
        this.extranonce2Size = 8;
        this.difficulty = 1;
        this.target = TRUE_DIFF_ONE;
        this.job = null;
        this.nonce = 0;
        this.en2 = BigInt(index) << 32n;
        this.running = false;
        this.pausedUntil = 0;
        this.jobsReceived = 0;
    }

    log(...m) { if (!QUIET) console.log(`[${this.worker}]`, ...m); }

    connect() {
        this.socket = (args.tls === 'true' ? tls.connect : net.createConnection)({ host: HOST, port: PORT, servername: HOST }, () => {
            stats.connected++;
            this.send('mining.subscribe', [USER_AGENT]).then(result => {
                this.extranonce1 = result[1];
                this.extranonce2Size = result[2];
                // pools do not always answer suggest_difficulty, so do not wait for it
                if (SUGGEST) this.socket.write(JSON.stringify({ id: this.id++, method: 'mining.suggest_difficulty', params: [DIFF] }) + '\n');
                return this.send('mining.authorize', [`${this.address}.${this.worker}`, PASSWORD]);
            })
                .then(ok => { this.log('authorized', ok); this.running = true; this.mineTick(); })
                .catch(err => { stats.errors++; this.log('setup error', err); });
        });
        this.socket.on('data', d => this.onData(d));
        this.socket.on('error', e => { stats.errors++; this.log('socket error', e.message); });
        this.socket.on('close', () => {
            if (this.running || this.extranonce1) stats.connected--;
            this.running = false; this.log('closed');
            // --reconnect: behave like real hardware, come back 5 to 15 s after a drop (endurance tests)
            if (args.reconnect === 'true') {
                setTimeout(() => {
                    this.extranonce1 = null; this.job = null; this.buffer = ''; this.pending.clear();
                    stats.reconnects++; this.connect();
                }, 5000 + Math.random() * 10000);
            }
        });
    }

    send(method, params) {
        const id = this.id++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject, method });
            this.socket.write(JSON.stringify({ id, method, params }) + '\n');
        });
    }

    onData(data) {
        this.buffer += data.toString();
        let idx;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, idx); this.buffer = this.buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            if (msg.method === 'mining.notify') this.onNotify(msg.params);
            else if (msg.method === 'mining.set_difficulty') this.setDifficulty(msg.params[0]);
            else if (msg.id != null && this.pending.has(msg.id)) {
                const p = this.pending.get(msg.id); this.pending.delete(msg.id);
                if (p.method === 'mining.submit') {
                    if (msg.result === true) stats.accepted++; else { stats.rejected++; this.log('rejected', JSON.stringify(msg.error)); }
                } else if (msg.error) p.reject(msg.error); else p.resolve(msg.result);
            }
        }
    }

    setDifficulty(d) {
        this.log('difficulty set by pool', d);
        this.difficulty = d;
        // target = diff1 / d, computed with 1e9 fixed point to keep BigInt math
        this.target = (TRUE_DIFF_ONE * 1000000000n) / BigInt(Math.round(d * 1e9));
        this.log('difficulty', d);
    }

    onNotify(p) {
        const [jobId, prevHash, coinb1, coinb2, branches, version, nbits, ntime, clean] = p;
        this.job = {
            jobId,
            prevHash: swapWords(Buffer.from(prevHash, 'hex')),
            coinb1: Buffer.from(coinb1, 'hex'), coinb2: Buffer.from(coinb2, 'hex'),
            branches: branches.map(b => Buffer.from(b, 'hex')),
            version: parseInt(version, 16), nbits: parseInt(nbits, 16), ntime: parseInt(ntime, 16),
        };
        this.nonce = 0;
        this.en2 += 1n;
        this.jobsReceived++;
        stats.jobs++;
        this.prepareHeader();
    }

    prepareHeader() {
        const j = this.job;
        const en2 = this.en2.toString(16).padStart(this.extranonce2Size * 2, '0');
        this.en2Hex = en2;
        const coinbase = Buffer.concat([j.coinb1, Buffer.from(this.extranonce1 + en2, 'hex'), j.coinb2]);
        let root = sha256d(coinbase);
        for (const b of j.branches) root = sha256d(Buffer.concat([root, b]));
        const h = Buffer.alloc(80);
        h.writeInt32LE(j.version, 0);
        j.prevHash.copy(h, 4);
        root.copy(h, 36);
        h.writeUInt32LE(j.ntime, 68);
        h.writeUInt32LE(j.nbits, 72);
        this.header = h;
    }

    mineTick() {
        if (!this.running) return;
        if (this.pausedUntil > Date.now()) {
            setTimeout(() => this.mineTick(), 250);
            return;
        }
        if (this.job) {
            const h = this.header;
            for (let i = 0; i < HASHES_PER_TICK; i++) {
                h.writeUInt32LE(this.nonce >>> 0, 76);
                const hash = sha256d(h);
                stats.hashes++;
                // hash as big-endian number = reversed bytes
                const num = BigInt('0x' + Buffer.from(hash).reverse().toString('hex'));
                if (num <= this.target) {
                    this.submit(this.nonce >>> 0);
                }
                this.nonce = (this.nonce + 1) >>> 0;
                if (this.nonce === 0) { this.en2 += 1n; this.prepareHeader(); }
            }
        }
        setImmediate(() => this.mineTick());
    }

    submit(nonce) {
        const j = this.job;
        const nonceHex = nonce.toString(16).padStart(8, '0');
        const ntimeHex = j.ntime.toString(16).padStart(8, '0');
        this.send('mining.submit', [`${this.address}.${this.worker}`, j.jobId, this.en2Hex, ntimeHex, nonceHex]);
        this.log('share', j.jobId, nonceHex);
        // move to a fresh extranonce2 so we never resubmit the same solution
        this.en2 += 1n; this.nonce = 0; this.prepareHeader();
        if (SHARE_INTERVAL > 0) {
            this.pausedUntil = Date.now() + SHARE_INTERVAL * 1000 * (0.5 + Math.random());
        }
    }
}

const clients = [];
for (let i = 0; i < CLIENTS; i++) {
    const c = new SimClient(i, addresses[i % addresses.length]);
    clients.push(c);
    setTimeout(() => c.connect(), i * CONNECT_INTERVAL);
}

const started = Date.now();
const timer = setInterval(() => {
    const s = (Date.now() - started) / 1000;
    console.log(`t=${s.toFixed(0)}s connected=${stats.connected} accepted=${stats.accepted} rejected=${stats.rejected} errors=${stats.errors} reconnects=${stats.reconnects} jobs=${stats.jobs} hashrate=${(stats.hashes / s / 1000).toFixed(0)} kH/s`);
}, 5000);

if (DURATION > 0) {
    setTimeout(() => {
        clearInterval(timer);
        console.log(JSON.stringify({ ...stats, seconds: DURATION }));
        for (const c of clients) { c.running = false; c.socket?.destroy(); }
        process.exit(stats.accepted > 0 ? 0 : 1);
    }, DURATION * 1000);
}
