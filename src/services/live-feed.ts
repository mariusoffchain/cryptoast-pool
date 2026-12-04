import { createHash } from 'crypto';
import * as bitcoinjs from 'bitcoinjs-lib';

import { MiningJob } from '../models/MiningJob';
import { TOTAL_EXTRANONCE_SIZE_BYTES } from '../models/stratum.constants';

/**
 * What the pool is doing right now, kept in memory for the public "under the hood" page:
 * the block template being mined, the coinbase sent to the miners, the jobs sent and the
 * shares accepted. Nothing here is used to mine or to pay: every call is wrapped so that a
 * failure in this view can never reach the Stratum code that feeds it.
 */

const MAX_RECENT_SHARES = 200;
const MAX_BEST_SHARES = 10;
const MAX_TIPS = 10;
const MAX_MACHINES = 2000;
const MACHINE_MAX_AGE_MS = 15 * 60_000;

export interface LiveShareInput {
    protocol: 'v1' | 'v2';
    sessionId: string;
    address: string;
    worker: string;
    device?: string;
    header: Buffer;
    /** sha256d of the header, as hashed (little-endian) */
    hash: Buffer;
    difficulty: number;
    jobDifficulty: number;
    block: boolean;
    /** version and time of the job before the miner rolled them */
    jobVersion: number;
    jobTime: number;
}

export interface LiveShare {
    at: number;
    /** opaque and stable for a connection: tells apart machines that share one address.worker */
    machineId: string;
    protocol: 'v1' | 'v2';
    address: string;
    worker: string;
    device: string | null;
    header: string;
    /** block hash order (big-endian), the way explorers show it */
    hash: string;
    difficulty: number;
    jobDifficulty: number;
    block: boolean;
    jobVersion: number;
    jobTime: number;
}

export interface LiveTemplateInput {
    height: number;
    previousBlockHash: string;
    version: number;
    bits: string;
    target: string;
    time: number;
    networkDifficulty: number;
    clearJobs: boolean;
    transactions: { fee?: number; weight?: number }[];
    keptTransactions: { fee?: number; weight?: number }[];
    templateCoinbaseValue: number;
    coinbaseValue: number;
}

function sum(list: { fee?: number; weight?: number }[], key: 'fee' | 'weight'): number {
    return list.reduce((s, t) => s + (Number(t[key]) || 0), 0);
}

function varint(n: number): Buffer {
    if (n < 0xfd) return Buffer.from([n]);
    if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
    const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}

function u32le(n: number): string {
    const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b.toString('hex');
}

function u64le(n: number): string {
    const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b.toString('hex');
}

export function maskAddress(address: string | null): string | null {
    if (!address) return null;
    return address.length <= 12 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Keeps the opcode, the push length and the first and last bytes of a payout script. */
function maskScript(hex: string): string {
    return hex.length <= 20 ? hex : `${hex.slice(0, 10)}…${hex.slice(-4)}`;
}

export class LiveFeed {

    private startedAt = Date.now();
    private template: (ReturnType<LiveFeed['summarizeTemplate']>) | null = null;
    private tips: { height: number; hash: string; at: number }[] = [];
    private latestJob: { job: MiningJob; protocol: 'v1' | 'v2'; at: number; height: number } | null = null;
    private jobs = { v1: 0, v2: 0, lastAt: 0 };
    private recent: LiveShare[] = [];
    private best: LiveShare[] = [];
    private bestOnTip: LiveShare[] = [];
    private machines = new Map<string, LiveShare>();
    private sharesSeen = { v1: 0, v2: 0 };

    /** Without a network given, NETWORK is read when needed: the .env file is loaded after this module. */
    constructor(private readonly fixedNetwork?: bitcoinjs.networks.Network) { }

    private get network(): bitcoinjs.networks.Network {
        return this.fixedNetwork ?? networkOf(process.env.NETWORK);
    }

    public noteTemplate(t: LiveTemplateInput): void {
        try {
            if (t.clearJobs && (this.template == null || this.template.previousBlockHash !== t.previousBlockHash)) {
                // the tip moved: the network (or this pool) found the block before the one mined now
                this.tips.unshift({ height: t.height - 1, hash: t.previousBlockHash, at: Date.now() });
                this.tips.length = Math.min(this.tips.length, MAX_TIPS);
                this.bestOnTip = [];
            }
            this.template = this.summarizeTemplate(t);
        } catch (e) {
            console.error('live feed: template not recorded:', (e as Error).message);
        }
    }

    private summarizeTemplate(t: LiveTemplateInput) {
        const feesTotal = sum(t.transactions, 'fee');
        const feesKept = sum(t.keptTransactions, 'fee');
        return {
            at: Date.now(),
            height: t.height,
            previousBlockHash: t.previousBlockHash,
            version: t.version,
            bits: t.bits,
            target: t.target,
            time: t.time,
            networkDifficulty: t.networkDifficulty,
            transactions: t.transactions.length,
            transactionsKept: t.keptTransactions.length,
            transactionsWeight: sum(t.keptTransactions, 'weight'),
            fees: feesKept,
            feesGivenUp: feesTotal - feesKept,
            subsidy: t.templateCoinbaseValue - feesTotal,
            coinbaseValue: t.coinbaseValue,
        };
    }

    public noteJob(protocol: 'v1' | 'v2', job: MiningJob, height: number): void {
        try {
            this.jobs[protocol]++;
            this.jobs.lastAt = Date.now();
            this.latestJob = { job, protocol, at: this.jobs.lastAt, height };
        } catch (e) {
            console.error('live feed: job not recorded:', (e as Error).message);
        }
    }

    public noteShare(s: LiveShareInput): void {
        try {
            this.sharesSeen[s.protocol]++;
            const key = `${s.protocol}|${s.sessionId}`;
            const share: LiveShare = {
                at: Date.now(),
                machineId: createHash('sha256').update(key).digest('hex').slice(0, 8),
                protocol: s.protocol,
                address: s.address,
                worker: s.worker,
                device: s.device || null,
                header: s.header.toString('hex'),
                hash: Buffer.from(s.hash).reverse().toString('hex'),
                difficulty: s.difficulty,
                jobDifficulty: s.jobDifficulty,
                block: s.block,
                jobVersion: s.jobVersion >>> 0,
                jobTime: s.jobTime >>> 0,
            };
            this.recent.push(share);
            if (this.recent.length > MAX_RECENT_SHARES) this.recent.shift();
            this.best = this.insertBest(this.best, share);
            this.bestOnTip = this.insertBest(this.bestOnTip, share);

            this.machines.delete(key);
            this.machines.set(key, share);
            if (this.machines.size > MAX_MACHINES) this.machines.delete(this.machines.keys().next().value);
        } catch (e) {
            console.error('live feed: share not recorded:', (e as Error).message);
        }
    }

    private insertBest(list: LiveShare[], share: LiveShare): LiveShare[] {
        if (list.length >= MAX_BEST_SHARES && share.difficulty <= list[list.length - 1].difficulty) return list;
        return [...list, share].sort((a, b) => b.difficulty - a.difficulty).slice(0, MAX_BEST_SHARES);
    }

    /** The coinbase of the latest job, cut into the fields a miner hashes, with the extranonce left blank. */
    private coinbaseView(full: boolean, fallbackAddress: string | null) {
        if (this.latestJob == null) return null;
        const tx = this.latestJob.job.cloneCoinbaseTransaction();
        const input = tx.ins[0];
        const script = input.script;
        const heightLength = script[0];
        const extranonceStart = script.length - TOTAL_EXTRANONCE_SIZE_BYTES;
        const tag = script.subarray(1 + heightLength, extranonceStart);

        const outputs = tx.outs.map(o => {
            const scriptHex = o.script.toString('hex');
            if (o.script[0] === bitcoinjs.opcodes.OP_RETURN) {
                const witness = scriptHex.startsWith('6a24aa21a9ed');
                return { role: witness ? 'witness' : 'data', value: o.value, address: null, valueHex: u64le(o.value), scriptLengthHex: varint(o.script.length).toString('hex'), scriptHex };
            }
            let address: string | null = null;
            try { address = bitcoinjs.address.fromOutputScript(o.script, this.network); } catch { /* unknown script type */ }
            const role = fallbackAddress && address === fallbackAddress ? 'fallback' : 'payout';
            return {
                role,
                value: o.value,
                address: full ? address : maskAddress(address),
                valueHex: u64le(o.value),
                scriptLengthHex: varint(o.script.length).toString('hex'),
                scriptHex: full ? scriptHex : maskScript(scriptHex),
            };
        });

        return {
            at: this.latestJob.at,
            protocol: this.latestJob.protocol,
            height: this.latestJob.height,
            sizeBytes: tx.byteLength(false),
            weight: tx.weight(),
            outputsTotal: tx.outs.reduce((s, o) => s + o.value, 0),
            fields: {
                version: u32le(tx.version),
                inputCount: '01',
                previousOutput: input.hash.toString('hex') + u32le(input.index),
                scriptLength: varint(script.length).toString('hex'),
                height: script.subarray(0, 1 + heightLength).toString('hex'),
                tag: tag.toString('hex'),
                tagText: tag.toString('latin1').replace(/[^\x20-\x7e]/g, ''),
                extranonceBytes: TOTAL_EXTRANONCE_SIZE_BYTES,
                sequence: u32le(input.sequence),
                outputCount: varint(tx.outs.length).toString('hex'),
                locktime: u32le(tx.locktime),
            },
            outputs,
        };
    }

    public snapshot(opts: { full: boolean; fallbackAddress: string | null; shares: number }) {
        const now = Date.now();
        for (const [key, share] of this.machines) {
            if (now - share.at > MACHINE_MAX_AGE_MS) this.machines.delete(key);
        }
        const coinbase = this.coinbaseView(opts.full, opts.fallbackAddress);
        const view = (s: LiveShare) => ({ ...s, address: opts.full ? s.address : maskAddress(s.address) });
        const t = this.template;
        return {
            time: new Date(now).toISOString(),
            startedAt: new Date(this.startedAt).toISOString(),
            template: t && {
                ...t,
                // header, transaction count and every transaction, the coinbase included
                blockWeight: coinbase ? 4 * (80 + varint(t.transactionsKept + 1).length) + t.transactionsWeight + coinbase.weight : null,
            },
            tips: this.tips,
            jobs: { ...this.jobs },
            sharesSeen: { ...this.sharesSeen },
            coinbase,
            shares: this.recent.slice(-opts.shares).reverse().map(view),
            best: this.best.map(view),
            bestOnTip: this.bestOnTip.map(view),
            machines: [...this.machines.values()].sort((a, b) => b.at - a.at).map(view),
        };
    }
}

function networkOf(name: string | undefined): bitcoinjs.networks.Network {
    if (name === 'testnet') return bitcoinjs.networks.testnet;
    if (name === 'regtest') return bitcoinjs.networks.regtest;
    return bitcoinjs.networks.bitcoin;
}

export const liveFeed = new LiveFeed();
