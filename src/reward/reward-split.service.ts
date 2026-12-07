import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Repository } from 'typeorm';

import { BlockSubmittedEvent, poolEvents, RewardModeEvent } from './pool-events';
import { computeSplit, entitlementsOf, fallbackOnly, isValidAddressForNetwork, PayoutOutput, RewardNetwork, SplitConfig, SplitResult, validateOutputs } from './reward-split';
import { ShareLedgerEntity } from './share-ledger.entity';

/** CSV field with doubled quotes; control characters would break the line structure. */
function csvField(value: string): string {
    return '"' + String(value ?? '').replace(/[\u0000-\u001f]/g, ' ').replace(/"/g, '""') + '"';
}

const BUCKET_MS = 5 * 60 * 1000;
// A job stays minable for 5 minutes: keep the splits of the last 10 to recognise the one a found block carries.
const RECENT_SPLIT_MS = 10 * 60 * 1000;
const RECENT_SPLIT_MAX = 500;

interface LedgerKey {
    address: string;
    clientName: string;
    protocol: string;
}

interface PendingIncrement extends LedgerKey {
    bucket: number;
    weight: number;
    count: number;
    firstSeen: number;
    lastSeen: number;
}

export interface RewardStatus {
    enabled: boolean;
    /** pending = no job computed yet since boot */
    mode: 'split' | 'fallback' | 'disabled' | 'pending';
    reason?: string;
    forced: boolean;
    network: RewardNetwork;
    fallbackAddress: string;
    minOutput: number;
    maxOutputs: number;
    windowStart: string | null;
    windowEnd: string | null;
    /** only the shares of the last N hours count, null when every share since windowStart counts */
    slidingWindowHours: number | null;
    inWindow: boolean;
    coinbaseValue: number | null;
    totalWeight: number;
    participants: number;
    paidParticipants: number;
    excludedCount: number;
    computedAt: string | null;
    ledgerSha256: string | null;
}

/**
 * Keeps the live share ledger, computes the coinbase payout list for every
 * job and exports snapshots so the split can be verified or redone by hand.
 *
 * Any failure inside this service degrades to a single output on the
 * fallback address. It never throws into the stratum path.
 */
@Injectable()
export class RewardSplitService implements OnModuleInit, OnModuleDestroy {

    public readonly enabled: boolean;
    private readonly config: SplitConfig;
    private readonly windowStart: number | null;
    private readonly windowEnd: number | null;
    private readonly slidingMs: number | null;
    private readonly forceFallbackFile: string;
    private readonly snapshotDir: string;
    private readonly exportIntervalMs: number;

    private totals = new Map<string, number>();
    private workers = new Map<string, PendingIncrement>();
    private pending = new Map<string, PendingIncrement>();
    // With a sliding window, the 5-min buckets still inside it: totals and workers are rebuilt from them as old ones expire.
    private buckets = new Map<string, PendingIncrement>();
    private ledgerVersion = 0;

    private cache: { version: number; coinbaseValue: number; at: number; result: SplitResult } | null = null;
    private lastResult: SplitResult | null = null;
    private lastCoinbaseValue: number | null = null;
    private lastComputedAt: number | null = null;
    private lastMode: string | null = null;
    private forcedCache: { at: number; value: boolean } = { at: 0, value: false };
    private recentSplits: { at: number; coinbaseValue: number; result: SplitResult; weights: [string, number][] }[] = [];
    private readonly onBlockSubmitted = (e: BlockSubmittedEvent) => this.writeSettlement(e);

    private timers: NodeJS.Timeout[] = [];

    constructor(
        private readonly configService: ConfigService,
        @InjectRepository(ShareLedgerEntity)
        private readonly ledgerRepository: Repository<ShareLedgerEntity>,
    ) {
        this.enabled = String(this.configService.get('REWARD_SPLIT_ENABLED')).toLowerCase() === 'true';
        const network = (this.configService.get('NETWORK') || 'mainnet') as RewardNetwork;
        this.config = {
            fallbackAddress: this.normalizeAddress(this.configService.get('REWARD_FALLBACK_ADDRESS') || ''),
            network,
            minOutput: parseInt(this.configService.get('REWARD_MIN_OUTPUT') || '2100'),
            maxOutputs: parseInt(this.configService.get('REWARD_MAX_OUTPUTS') || '51'),
        };
        this.windowStart = this.parseDate(this.configService.get('REWARD_WINDOW_START'));
        this.windowEnd = this.parseDate(this.configService.get('REWARD_WINDOW_END'));
        const slidingHours = parseFloat(this.configService.get('REWARD_SLIDING_WINDOW_HOURS') || '');
        this.slidingMs = slidingHours > 0 ? slidingHours * 3_600_000 : null;
        this.forceFallbackFile = this.configService.get('REWARD_FORCE_FALLBACK_FILE') || './DB/FORCE_FALLBACK';
        this.snapshotDir = this.configService.get('REWARD_SNAPSHOT_DIR') || './DB/reward';
        this.exportIntervalMs = parseInt(this.configService.get('REWARD_EXPORT_INTERVAL_SECONDS') || '300') * 1000;
    }

    async onModuleInit() {
        if (!this.enabled) {
            console.log('Reward split disabled (REWARD_SPLIT_ENABLED != true), solo payout per miner');
            return;
        }
        // Refuse to start with a bad fallback: this is a configuration error, not a runtime one.
        if (!isValidAddressForNetwork(this.config.fallbackAddress, this.config.network)) {
            throw new Error(`REWARD_FALLBACK_ADDRESS is missing or not a valid ${this.config.network} address`);
        }
        const pin = (this.configService.get('REWARD_FALLBACK_ADDRESS_PIN') || '').toLowerCase();
        if (pin) {
            const actual = crypto.createHash('sha256').update(this.config.fallbackAddress).digest('hex');
            if (actual !== pin) {
                throw new Error(`REWARD_FALLBACK_ADDRESS does not match REWARD_FALLBACK_ADDRESS_PIN (sha256 ${actual})`);
            }
        } else if (this.config.network === 'mainnet') {
            // A typo in the address would send the fallback output, up to the whole reward, to someone else.
            throw new Error('REWARD_FALLBACK_ADDRESS_PIN is required on mainnet (sha256 of the fallback address)');
        } else {
            console.warn('REWARD_FALLBACK_ADDRESS_PIN not set: fallback address is not pinned');
        }
        fs.mkdirSync(this.snapshotDir, { recursive: true });
        await this.loadFromDatabase();
        poolEvents.on('blockSubmitted', this.onBlockSubmitted);
        // Write the ledger files right away: after a restart the exports must not look stale for a whole interval.
        void this.exportAll();
        this.timers.push(setInterval(() => void this.flush(), 10_000));
        this.timers.push(setInterval(() => void this.exportAll(), this.exportIntervalMs));
        this.timers.push(setInterval(() => this.writeSnapshot(), 30_000));
        if (this.slidingMs != null) {
            this.timers.push(setInterval(() => this.prune(Date.now()), 60_000));
        }
        console.log(`Reward split enabled: fallback ${this.config.fallbackAddress}, min ${this.config.minOutput} sats, max ${this.config.maxOutputs} outputs, window ${this.isoOrNull(this.windowStart)} → ${this.isoOrNull(this.windowEnd)}${this.slidingMs != null ? `, last ${this.slidingMs / 3_600_000} h only` : ''}, ${this.totals.size} addresses loaded`);
    }

    async onModuleDestroy() {
        this.timers.forEach(t => clearInterval(t));
        this.timers = [];
        poolEvents.off('blockSubmitted', this.onBlockSubmitted);
        // A write may be running, and shares may arrive while it runs: flush until nothing is left.
        for (let pass = 0; pass < 5 && (this.flushInProgress || this.pending.size > 0); pass++) {
            await this.flush();
        }
        await this.exportAll();
    }

    // ---- recording ---------------------------------------------------------

    public recordShare(address: string, clientName: string, protocol: 'v1' | 'v2', difficulty: number): void {
        if (!this.enabled) {
            return;
        }
        try {
            const now = Date.now();
            if (!this.inWindow(now) || !Number.isFinite(difficulty) || difficulty <= 0) {
                return;
            }
            const addr = this.normalizeAddress(address);
            const name = (clientName || '').slice(0, 128);
            const bucket = now - (now % BUCKET_MS);
            const key = `${addr}\u0000${name}\u0000${bucket}`;
            const inc = this.pending.get(key);
            if (inc) {
                inc.weight += difficulty; inc.count += 1; inc.lastSeen = now;
            } else {
                this.pending.set(key, { address: addr, clientName: name, protocol, bucket, weight: difficulty, count: 1, firstSeen: now, lastSeen: now });
            }
            if (this.slidingMs != null) {
                const b = this.buckets.get(key);
                if (b) {
                    b.weight += difficulty; b.count += 1; b.lastSeen = now; b.protocol = protocol;
                } else {
                    this.buckets.set(key, { address: addr, clientName: name, protocol, bucket, weight: difficulty, count: 1, firstSeen: now, lastSeen: now });
                }
            }
            this.totals.set(addr, (this.totals.get(addr) || 0) + difficulty);
            const wkey = `${addr}\u0000${name}`;
            const w = this.workers.get(wkey);
            if (w) {
                w.weight += difficulty; w.count += 1; w.lastSeen = now; w.protocol = protocol;
            } else {
                this.workers.set(wkey, { address: addr, clientName: name, protocol, bucket: 0, weight: difficulty, count: 1, firstSeen: now, lastSeen: now });
            }
            this.ledgerVersion++;
        } catch (e) {
            console.error('recordShare failed', e);
        }
    }

    // ---- payouts -------------------------------------------------------------

    /**
     * Coinbase outputs for a job. Always returns a list that passed validateOutputs.
     * @param minerAddress used only when the split is disabled (solo payout)
     */
    public getPayouts(coinbaseValue: number, minerAddress: string): PayoutOutput[] {
        if (!this.enabled) {
            return [{ address: minerAddress, value: coinbaseValue }];
        }
        let result: SplitResult;
        try {
            if (this.isForced()) {
                result = fallbackOnly(coinbaseValue, this.config, 'forced by FORCE_FALLBACK file');
            } else if (!this.inWindow(Date.now())) {
                result = this.totals.size === 0
                    ? fallbackOnly(coinbaseValue, this.config, 'outside window, no shares')
                    : this.compute(coinbaseValue);
            } else {
                result = this.compute(coinbaseValue);
            }
            const check = validateOutputs(result.outputs, coinbaseValue, this.config);
            if (!check.ok) {
                result = fallbackOnly(coinbaseValue, this.config, `validation failed: ${check.reason}`);
            }
        } catch (e) {
            console.error('Reward split failed, falling back', e);
            result = fallbackOnly(coinbaseValue, this.config, `exception: ${(e as Error).message}`);
        }
        this.lastResult = result;
        this.lastCoinbaseValue = coinbaseValue;
        this.lastComputedAt = Date.now();
        this.rememberSplit(coinbaseValue, result);
        const modeKey = `${result.mode}:${result.reason || ''}`;
        if (modeKey !== this.lastMode) {
            const line = `REWARD MODE ${result.mode.toUpperCase()}${result.reason ? ' (' + result.reason + ')' : ''} outputs=${result.outputs.length} participants=${result.paidParticipants}`;
            if (result.mode === 'fallback') console.error(line); else console.log(line);
            const event: RewardModeEvent = { mode: result.mode, reason: result.reason, outputs: result.outputs.length, participants: result.paidParticipants, previousMode: this.lastMode, at: Date.now() };
            this.lastMode = modeKey;
            try { poolEvents.emit('rewardMode', event); } catch (e) { console.error('rewardMode event failed', e); }
        }
        return result.outputs;
    }

    private compute(coinbaseValue: number): SplitResult {
        const now = Date.now();
        if (this.cache && this.cache.coinbaseValue === coinbaseValue && (this.cache.version === this.ledgerVersion || now - this.cache.at < 5_000)) {
            return this.cache.result;
        }
        const result = computeSplit(this.totals, coinbaseValue, this.config);
        this.cache = { version: this.ledgerVersion, coinbaseValue, at: now, result };
        return result;
    }

    private rememberSplit(coinbaseValue: number, result: SplitResult): void {
        const last = this.recentSplits[this.recentSplits.length - 1];
        if (last && last.result === result && last.coinbaseValue === coinbaseValue) {
            return;
        }
        const now = Date.now();
        this.recentSplits.push({ at: now, coinbaseValue, result, weights: [...this.totals.entries()] });
        while (this.recentSplits.length > RECENT_SPLIT_MAX || (this.recentSplits.length > 1 && now - this.recentSplits[0].at > RECENT_SPLIT_MS)) {
            this.recentSplits.shift();
        }
    }

    /**
     * When a block is submitted, write down the split its coinbase really carries: who was paid in the block and
     * who is still owed what. The ledger keeps growing after the block, so the hand redistribution must start
     * from this file and not from the final ledger.
     */
    private writeSettlement(e: BlockSubmittedEvent): void {
        if (!this.enabled) {
            return;
        }
        try {
            const key = (outputs: { address: string | null; value: number }[]) => outputs
                .filter(o => o.address && o.value > 0)
                .map(o => `${this.normalizeAddress(o.address)}:${o.value}`)
                .sort()
                .join('|');
            const inBlock = key(e.coinbaseOutputs);
            const match = [...this.recentSplits].reverse().find(s => key(s.result.outputs) === inBlock) || null;
            const paid = new Map<string, number>();
            for (const o of e.coinbaseOutputs) {
                if (o.address && o.value > 0) {
                    const address = this.normalizeAddress(o.address);
                    paid.set(address, (paid.get(address) || 0) + o.value);
                }
            }
            // Rights are frozen with the split the block carries: the same pro rata as the split, for every
            // address of the ledger at that moment. In fallback mode nobody is paid in the block, so everybody
            // is still owed their part: an empty list here would hide that debt.
            const weights = match ? match.weights : [...this.totals.entries()];
            const reward = match ? match.coinbaseValue : e.coinbaseOutputs.reduce((sum, o) => sum + (o.value > 0 ? o.value : 0), 0);
            const entitlements = entitlementsOf(weights, reward, this.config).map(x => {
                // The fallback output also carries what is owed to others: it does not count as a payment to a miner.
                const paidInBlock = x.address === this.config.fallbackAddress ? 0 : (paid.get(x.address) || 0);
                const owed = Math.max(0, x.entitled - paidInBlock);
                return {
                    ...x,
                    paidInBlock,
                    owed,
                    settle: owed === 0 ? 'paid-in-block'
                        : x.address === this.config.fallbackAddress ? 'operator-own-part'
                        : !x.payable ? 'invalid-address'
                        : x.entitled < this.config.minOutput ? 'below-min-output'
                        : 'pay-by-hand',
                };
            });
            const settlement = {
                time: new Date(e.at).toISOString(),
                height: e.height,
                hash: e.hash,
                nodeResponse: e.response,
                network: this.config.network,
                fallbackAddress: this.config.fallbackAddress,
                minOutput: this.config.minOutput,
                maxOutputs: this.config.maxOutputs,
                // false: the coinbase matches no split of the last 10 min; rights are then computed from the ledger at submission.
                matched: match != null,
                splitComputedAt: match ? new Date(match.at).toISOString() : null,
                mode: match ? match.result.mode : null,
                reason: match ? (match.result.reason || null) : null,
                coinbaseValue: reward,
                totalWeight: weights.reduce((sum, [, w]) => sum + w, 0),
                paidInBlock: e.coinbaseOutputs.filter(o => o.address && o.value > 0),
                fallbackOutput: paid.get(this.config.fallbackAddress) || 0,
                owedTotal: entitlements.reduce((sum, x) => sum + (x.settle === 'operator-own-part' ? 0 : x.owed), 0),
                entitlements,
                ledgerAtSubmission: {
                    time: new Date().toISOString(),
                    ledgerSha256: this.ledgerHash(),
                    totals: [...this.totals.entries()].sort((x, y) => y[1] - x[1]).map(([address, weight]) => ({ address, weight })),
                },
            };
            const dir = path.join(this.snapshotDir, 'blocks');
            fs.mkdirSync(dir, { recursive: true });
            const name = `settlement-${e.height ?? 'unknown'}-${(e.hash || 'nohash').slice(-12)}-${e.at}.json`;
            fs.writeFileSync(path.join(dir, name), JSON.stringify(settlement, null, 1));
            console.log(`Block settlement written: ${name} (matched=${settlement.matched})`);
        } catch (err) {
            console.error('writeSettlement failed', err);
        }
    }

    private isForced(): boolean {
        const now = Date.now();
        if (now - this.forcedCache.at > 1_000) {
            this.forcedCache = { at: now, value: fs.existsSync(this.forceFallbackFile) };
        }
        return this.forcedCache.value;
    }

    // ---- status / exports ----------------------------------------------------

    /** Export paths and intervals, for the watchdog. */
    public getExportInfo() {
        return { snapshotDir: this.snapshotDir, exportIntervalMs: this.exportIntervalMs, snapshotIntervalMs: 30_000 };
    }

    public getStatus(): RewardStatus {
        const r = this.lastResult;
        return {
            enabled: this.enabled,
            mode: !this.enabled ? 'disabled' : (r ? r.mode : 'pending'),
            reason: r?.reason,
            forced: this.enabled && this.isForced(),
            network: this.config.network,
            fallbackAddress: this.config.fallbackAddress,
            minOutput: this.config.minOutput,
            maxOutputs: this.config.maxOutputs,
            windowStart: this.isoOrNull(this.windowStart),
            windowEnd: this.isoOrNull(this.windowEnd),
            slidingWindowHours: this.slidingMs != null ? this.slidingMs / 3_600_000 : null,
            inWindow: this.inWindow(Date.now()),
            coinbaseValue: this.lastCoinbaseValue,
            totalWeight: r ? r.totalWeight : this.sumTotals(),
            participants: this.totals.size,
            paidParticipants: r ? r.paidParticipants : 0,
            excludedCount: r ? r.excluded.length : 0,
            computedAt: this.isoOrNull(this.lastComputedAt),
            ledgerSha256: this.enabled ? this.ledgerHash() : null,
        };
    }

    public getOutputs(truncate: boolean): { address: string; value: number; sharePercent: number }[] {
        const r = this.lastResult;
        if (!r || !this.lastCoinbaseValue) {
            return [];
        }
        return r.outputs.map(o => ({
            address: truncate ? this.truncate(o.address) : o.address,
            value: o.value,
            sharePercent: Math.round((o.value / this.lastCoinbaseValue) * 10000) / 100,
        }));
    }

    public getAddressStatus(address: string) {
        const addr = this.normalizeAddress(address);
        const weight = this.totals.get(addr) || 0;
        const total = this.sumTotals();
        const out = this.lastResult?.outputs.find(o => o.address === addr);
        const excluded = this.lastResult?.excluded.find(e => e.address === addr);
        const workers = [...this.workers.values()].filter(w => w.address === addr).map(w => ({ clientName: w.clientName, protocol: w.protocol, weight: w.weight, count: w.count, firstSeen: new Date(w.firstSeen).toISOString(), lastSeen: new Date(w.lastSeen).toISOString() }));
        return {
            address: addr,
            known: weight > 0,
            weight,
            sharePercent: total > 0 ? Math.round((weight / total) * 10000) / 100 : 0,
            projectedValue: out ? out.value : 0,
            excludedReason: excluded?.reason || null,
            owed: excluded?.owed || 0,
            workers,
        };
    }

    public getTopAddresses(limit: number, truncate: boolean) {
        const total = this.sumTotals();
        return [...this.totals.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([address, weight]) => ({ address: truncate ? this.truncate(address) : address, weight, sharePercent: total > 0 ? Math.round((weight / total) * 10000) / 100 : 0 }));
    }

    private writeSnapshot(): void {
        if (!this.enabled || !this.lastResult || !this.lastCoinbaseValue) {
            return;
        }
        try {
            const snapshot = {
                time: new Date().toISOString(),
                network: this.config.network,
                mode: this.lastResult.mode,
                reason: this.lastResult.reason || null,
                coinbaseValue: this.lastCoinbaseValue,
                fallbackAddress: this.config.fallbackAddress,
                minOutput: this.config.minOutput,
                maxOutputs: this.config.maxOutputs,
                windowStart: this.isoOrNull(this.windowStart),
                windowEnd: this.isoOrNull(this.windowEnd),
                slidingWindowHours: this.slidingMs != null ? this.slidingMs / 3_600_000 : null,
                totalWeight: this.lastResult.totalWeight,
                participants: this.totals.size,
                paidParticipants: this.lastResult.paidParticipants,
                outputs: this.lastResult.outputs,
                excluded: this.lastResult.excluded,
                ledgerSha256: this.ledgerHash(),
            };
            const json = JSON.stringify(snapshot);
            const current = path.join(this.snapshotDir, 'current.json');
            fs.writeFileSync(current + '.tmp', json);
            fs.renameSync(current + '.tmp', current);
            const day = snapshot.time.slice(0, 10).replace(/-/g, '');
            fs.appendFileSync(path.join(this.snapshotDir, `snapshots-${day}.ndjson`), json + '\n');
        } catch (e) {
            console.error('writeSnapshot failed', e);
        }
    }

    public async exportAll(): Promise<void> {
        if (!this.enabled) {
            return;
        }
        try {
            await this.flush();
            const rows = [...this.workers.values()].sort((a, b) => b.weight - a.weight);
            const csv = ['address,clientName,protocol,weight,count,firstSeen,lastSeen']
                .concat(rows.map(w => [w.address, csvField(w.clientName), w.protocol, w.weight, w.count, new Date(w.firstSeen).toISOString(), new Date(w.lastSeen).toISOString()].join(',')))
                .join('\n') + '\n';
            const file = path.join(this.snapshotDir, 'ledger.csv');
            fs.writeFileSync(file + '.tmp', csv);
            fs.renameSync(file + '.tmp', file);
            const totals = [...this.totals.entries()].sort((a, b) => b[1] - a[1]).map(([address, weight]) => ({ address, weight }));
            const totalsFile = path.join(this.snapshotDir, 'totals.json');
            fs.writeFileSync(totalsFile + '.tmp', JSON.stringify({ time: new Date().toISOString(), ledgerSha256: this.ledgerHash(), totals }));
            fs.renameSync(totalsFile + '.tmp', totalsFile);
            this.writeSnapshot();
        } catch (e) {
            console.error('exportAll failed', e);
        }
    }

    // ---- persistence ---------------------------------------------------------

    private async loadFromDatabase(): Promise<void> {
        const rows = await this.ledgerRepository.find();
        const now = Date.now();
        for (const row of rows) {
            if (!this.inWindow(row.bucket) && !this.inWindow(row.lastSeen)) {
                continue;
            }
            if (this.slidingMs != null) {
                if (this.expired(row.bucket, now)) {
                    continue;
                }
                this.buckets.set(`${row.address}\u0000${row.clientName}\u0000${row.bucket}`, { address: row.address, clientName: row.clientName, protocol: row.protocol, bucket: row.bucket, weight: row.weight, count: row.count, firstSeen: row.firstSeen, lastSeen: row.lastSeen });
            }
            this.totals.set(row.address, (this.totals.get(row.address) || 0) + row.weight);
            const wkey = `${row.address}\u0000${row.clientName}`;
            const w = this.workers.get(wkey);
            if (w) {
                w.weight += row.weight; w.count += row.count;
                w.firstSeen = Math.min(w.firstSeen, row.firstSeen); w.lastSeen = Math.max(w.lastSeen, row.lastSeen);
            } else {
                this.workers.set(wkey, { address: row.address, clientName: row.clientName, protocol: row.protocol, bucket: 0, weight: row.weight, count: row.count, firstSeen: row.firstSeen, lastSeen: row.lastSeen });
            }
        }
        this.ledgerVersion++;
    }

    private flushInProgress: Promise<void> | null = null;
    public async flush(): Promise<void> {
        if (!this.enabled) {
            return;
        }
        if (this.flushInProgress) {
            // Do not start a second writer, but let the caller wait for the one that is running.
            await this.flushInProgress;
            return;
        }
        if (this.pending.size === 0) {
            return;
        }
        this.flushInProgress = this.writePending();
        try {
            await this.flushInProgress;
        } finally {
            this.flushInProgress = null;
        }
    }

    private async writePending(): Promise<void> {
        const batch = [...this.pending];
        this.pending = new Map();
        let written = 0;
        try {
            for (; written < batch.length; written++) {
                const inc = batch[written][1];
                await this.ledgerRepository.query(
                    `INSERT INTO share_ledger (address, clientName, bucket, protocol, weight, count, firstSeen, lastSeen)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(address, clientName, bucket) DO UPDATE SET
                       weight = weight + excluded.weight,
                       count = count + excluded.count,
                       protocol = excluded.protocol,
                       lastSeen = MAX(lastSeen, excluded.lastSeen)`,
                    [inc.address, inc.clientName, inc.bucket, inc.protocol, inc.weight, inc.count, inc.firstSeen, inc.lastSeen],
                );
            }
        } catch (e) {
            // Rows before `written` are already in the database: re-queueing them would count them twice.
            console.error(`share ledger flush failed after ${written} of ${batch.length} rows, re-queueing the rest`, e);
            for (const [k, inc] of batch.slice(written)) {
                const cur = this.pending.get(k);
                if (cur) { cur.weight += inc.weight; cur.count += inc.count; } else { this.pending.set(k, inc); }
            }
        }
    }

    /** A bucket leaves the sliding window once its whole 5 min are older than the window. */
    private expired(bucket: number, now: number): boolean {
        return this.slidingMs != null && bucket + BUCKET_MS <= now - this.slidingMs;
    }

    /**
     * Drops the buckets that left the sliding window and rebuilds totals and workers from the others.
     * The database keeps every row: only what the split reads changes.
     */
    public prune(now: number): void {
        if (this.slidingMs == null) {
            return;
        }
        let removed = 0;
        for (const [key, b] of this.buckets) {
            if (this.expired(b.bucket, now)) {
                this.buckets.delete(key);
                removed++;
            }
        }
        if (removed === 0) {
            return;
        }
        const totals = new Map<string, number>();
        const workers = new Map<string, PendingIncrement>();
        for (const b of this.buckets.values()) {
            totals.set(b.address, (totals.get(b.address) || 0) + b.weight);
            const wkey = `${b.address}\u0000${b.clientName}`;
            const w = workers.get(wkey);
            if (w) {
                w.weight += b.weight; w.count += b.count;
                w.firstSeen = Math.min(w.firstSeen, b.firstSeen);
                if (b.lastSeen >= w.lastSeen) { w.lastSeen = b.lastSeen; w.protocol = b.protocol; }
            } else {
                workers.set(wkey, { ...b, bucket: 0 });
            }
        }
        this.totals = totals;
        this.workers = workers;
        this.ledgerVersion++;
    }

    // ---- helpers -------------------------------------------------------------

    private inWindow(t: number): boolean {
        if (this.windowStart != null && t < this.windowStart) return false;
        if (this.windowEnd != null && t > this.windowEnd) return false;
        return true;
    }

    private parseDate(v: string | undefined): number | null {
        if (!v) return null;
        const t = Date.parse(v);
        if (Number.isNaN(t)) throw new Error(`Invalid date in reward window config: ${v}`);
        return t;
    }

    private isoOrNull(t: number | null): string | null {
        return t == null ? null : new Date(t).toISOString();
    }

    private sumTotals(): number {
        let s = 0;
        for (const v of this.totals.values()) s += v;
        return s;
    }

    private ledgerHash(): string {
        const h = crypto.createHash('sha256');
        for (const [address, weight] of [...this.totals.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
            h.update(`${address}:${weight}\n`);
        }
        return h.digest('hex');
    }

    public normalizeAddress(address: string): string {
        const a = (address || '').trim();
        return /^(bc1|tb1|bcrt1)/i.test(a) ? a.toLowerCase() : a;
    }

    private truncate(address: string): string {
        return address.length <= 12 ? address : `${address.slice(0, 6)}…${address.slice(-4)}`;
    }
}
