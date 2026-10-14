import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Subscription } from 'rxjs';

import { ClientService } from '../ORM/client/client.service';
import { BitcoinRpcService } from '../services/bitcoin-rpc.service';
import { StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import { StratumV1Service } from '../services/stratum-v1.service';
import { StratumV2Service } from '../services/stratum-v2.service';
import { TelegramService } from '../services/telegram.service';
import { BlockSubmittedEvent, poolEvents, RewardModeEvent } from './pool-events';
import { RewardSplitService } from './reward-split.service';

type CheckState = 'ok' | 'warn' | 'bad';

export interface HealthCheck {
    state: CheckState;
    detail: string;
    value?: number | string | boolean | null;
}

export interface HealthReport {
    time: string;
    overall: 'ok' | 'degraded' | 'down';
    uptimeSeconds: number;
    checks: Record<string, HealthCheck>;
    node: { height: number | null; headers: number | null; verificationProgress: number | null; initialBlockDownload: boolean | null; rpcLatencyMs: number | null };
    template: { height: number | null; ageSeconds: number | null; coinbaseValue: number | null; networkDifficulty: number | null; refreshedAt: string | null };
    reward: { enabled: boolean; mode: string; reason: string | null; forced: boolean; inWindow: boolean; participants: number; paidParticipants: number };
    exports: { currentAgeSeconds: number | null; ledgerAgeSeconds: number | null };
    miners: { connected: number; hashRate: number; liveV1: number; liveV2: number };
    system: { diskFreeMb: number | null; rssMb: number; loadAvg1: number };
}

export interface PoolEvent {
    time: string;
    kind: 'startup' | 'rewardMode' | 'blockSubmitted' | 'health' | 'alert-error';
    level: 'info' | 'warn' | 'error';
    message: string;
    data?: Record<string, unknown>;
}

const MAX_EVENTS = 500;

/**
 * Periodic health report (GET /api/reward/health), event feed
 * (GET /api/reward/events) and Telegram alerts on state changes.
 *
 * "Pool down" cannot be alerted from inside the pool: the VPS healthcheck
 * script does that from the outside (see docs/vps.md).
 */
@Injectable()
export class RewardWatchdogService implements OnModuleInit, OnModuleDestroy {

    private readonly bootAt = Date.now();
    private readonly intervalMs: number;
    private readonly templateMaxAgeMs: number;
    private readonly minDiskMb: number;
    private readonly alertChatId: string;
    private readonly alertToken: string;
    private readonly alertCooldownMs: number;
    private readonly alertPrefix: string;

    private timer: NodeJS.Timeout | null = null;
    private jobSub: Subscription | null = null;
    private lastJob: { height: number; at: number; coinbaseValue: number; networkDifficulty: number } | null = null;
    private lastReport: HealthReport | null = null;
    private lastStates = new Map<string, CheckState>();
    private lastAlertAt = new Map<string, number>();
    private events: PoolEvent[] = [];
    private warnedNoTelegram = false;

    constructor(
        private readonly configService: ConfigService,
        private readonly bitcoinRpcService: BitcoinRpcService,
        private readonly stratumV1JobsService: StratumV1JobsService,
        private readonly rewardSplitService: RewardSplitService,
        private readonly telegramService: TelegramService,
        private readonly clientService: ClientService,
        private readonly stratumV1Service: StratumV1Service,
        private readonly stratumV2Service: StratumV2Service,
    ) {
        this.intervalMs = parseInt(this.configService.get('REWARD_HEALTH_INTERVAL_SECONDS') || '30') * 1000;
        this.templateMaxAgeMs = parseInt(this.configService.get('REWARD_HEALTH_TEMPLATE_MAX_AGE_SECONDS') || '300') * 1000;
        this.minDiskMb = parseInt(this.configService.get('REWARD_HEALTH_MIN_DISK_MB') || '1024');
        this.alertToken = (this.configService.get('TELEGRAM_BOT_TOKEN') || '').trim();
        this.alertChatId = (this.configService.get('REWARD_ALERT_CHAT_ID') || this.configService.get('TELEGRAM_CHAT_ID') || '').trim();
        this.alertCooldownMs = parseInt(this.configService.get('REWARD_ALERT_COOLDOWN_SECONDS') || '600') * 1000;
        this.alertPrefix = this.configService.get('REWARD_ALERT_PREFIX') || this.configService.get('POOL_IDENTIFIER') || 'pool';
    }

    async onModuleInit() {
        this.jobSub = this.stratumV1JobsService.newMiningJob$.subscribe({
            next: job => {
                this.lastJob = { height: job.blockData.height, at: Date.now(), coinbaseValue: job.blockData.coinbasevalue, networkDifficulty: job.blockData.networkDifficulty };
            },
            error: () => undefined,
        });
        poolEvents.on('rewardMode', (e: RewardModeEvent) => void this.onRewardMode(e));
        poolEvents.on('blockSubmitted', (e: BlockSubmittedEvent) => void this.onBlockSubmitted(e));

        this.timer = setInterval(() => void this.tick(), this.intervalMs);
        // First report shortly after boot, once the first template is in.
        setTimeout(() => void this.tick().then(() => this.onStartup()), 5_000);
        console.log(`Reward watchdog: every ${this.intervalMs / 1000} s, template max age ${this.templateMaxAgeMs / 1000} s, telegram ${this.alertToken && this.alertChatId ? 'on' : 'off'}`);
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
        this.jobSub?.unsubscribe();
    }

    // ---- public read API ------------------------------------------------------

    public getHealth(): HealthReport | null {
        return this.lastReport;
    }

    public async getHealthNow(): Promise<HealthReport> {
        return this.tick();
    }

    public getEvents(limit = 100): PoolEvent[] {
        return this.events.slice(-Math.max(1, Math.min(limit, MAX_EVENTS))).reverse();
    }

    // ---- periodic check ---------------------------------------------------------

    private async tick(): Promise<HealthReport> {
        const now = Date.now();
        const checks: Record<string, HealthCheck> = {};

        // Node
        const t0 = Date.now();
        const chain = await this.bitcoinRpcService.getBlockchainInfo();
        const rpcLatencyMs = chain ? Date.now() - t0 : null;
        if (!chain) {
            checks.rpc = { state: 'bad', detail: 'nœud injoignable en RPC' };
            checks.nodeSync = { state: 'bad', detail: 'inconnu (RPC en échec)' };
        } else {
            checks.rpc = { state: rpcLatencyMs > 5000 ? 'warn' : 'ok', detail: `RPC ${rpcLatencyMs} ms`, value: rpcLatencyMs };
            const behind = (chain.headers ?? 0) - (chain.blocks ?? 0);
            if (chain.initialblockdownload) {
                checks.nodeSync = { state: 'bad', detail: `nœud en synchronisation initiale (${Math.round((chain.verificationprogress || 0) * 10000) / 100} %)`, value: chain.verificationprogress };
            } else if (behind > 1) {
                checks.nodeSync = { state: 'bad', detail: `nœud en retard de ${behind} blocs`, value: behind };
            } else {
                checks.nodeSync = { state: 'ok', detail: `hauteur ${chain.blocks}`, value: chain.blocks };
            }
        }

        // Template
        const templateAge = this.lastJob ? now - this.lastJob.at : null;
        if (this.lastJob == null) {
            checks.template = { state: now - this.bootAt > 120_000 ? 'bad' : 'warn', detail: 'aucun modèle de bloc reçu' };
        } else if (templateAge > this.templateMaxAgeMs) {
            checks.template = { state: 'bad', detail: `dernier modèle il y a ${Math.round(templateAge / 1000)} s`, value: Math.round(templateAge / 1000) };
        } else if (chain && this.lastJob.height < (chain.blocks ?? 0) + 1 && now - this.lastJob.at > 30_000) {
            checks.template = { state: 'warn', detail: `modèle hauteur ${this.lastJob.height}, nœud à ${chain.blocks}`, value: this.lastJob.height };
        } else {
            checks.template = { state: 'ok', detail: `hauteur ${this.lastJob.height}, il y a ${Math.round(templateAge / 1000)} s`, value: Math.round(templateAge / 1000) };
        }

        // Reward
        const reward = this.rewardSplitService.getStatus();
        if (!reward.enabled) {
            checks.reward = { state: 'warn', detail: 'répartition désactivée (paiement solo)' };
        } else if (reward.mode === 'pending') {
            checks.reward = { state: 'ok', detail: `en attente du 1er job (${reward.participants} adresses chargées)` };
        } else if (reward.mode === 'fallback') {
            checks.reward = { state: 'warn', detail: `mode repli (${reward.reason || 'sans raison'})`, value: reward.reason || null };
        } else {
            checks.reward = { state: 'ok', detail: `répartition, ${reward.paidParticipants} payés / ${reward.participants} vus`, value: reward.paidParticipants };
        }

        // Exports
        let currentAge: number | null = null;
        let ledgerAge: number | null = null;
        if (reward.enabled) {
            const info = this.rewardSplitService.getExportInfo();
            currentAge = this.fileAgeSeconds(path.join(info.snapshotDir, 'current.json'));
            ledgerAge = this.fileAgeSeconds(path.join(info.snapshotDir, 'ledger.csv'));
            const currentLimit = Math.max(120, (info.snapshotIntervalMs / 1000) * 3);
            const ledgerLimit = Math.max(120, (info.exportIntervalMs / 1000) * 2);
            const haveJob = reward.computedAt != null;
            if (!haveJob) {
                checks.exports = { state: 'warn', detail: 'pas encore de calcul de répartition' };
            } else if (currentAge == null || currentAge > currentLimit || ledgerAge == null || ledgerAge > ledgerLimit) {
                checks.exports = { state: 'bad', detail: `exports en retard (current ${currentAge ?? 'absent'} s, ledger ${ledgerAge ?? 'absent'} s)`, value: currentAge };
            } else {
                checks.exports = { state: 'ok', detail: `current ${currentAge} s, ledger ${ledgerAge} s`, value: currentAge };
            }
        }

        // Disk
        let diskFreeMb: number | null = null;
        try {
            const st = fs.statfsSync(this.rewardSplitService.getExportInfo().snapshotDir);
            diskFreeMb = Math.round((Number(st.bavail) * Number(st.bsize)) / 1_048_576);
            checks.disk = { state: diskFreeMb < this.minDiskMb ? 'bad' : diskFreeMb < this.minDiskMb * 3 ? 'warn' : 'ok', detail: `${diskFreeMb} Mo libres`, value: diskFreeMb };
        } catch (e) {
            checks.disk = { state: 'warn', detail: `espace disque inconnu (${(e as Error).message})` };
        }

        // Miners
        let connected = 0;
        let hashRate = 0;
        try {
            const agents = await this.clientService.getUserAgents();
            for (const a of agents) { connected += Number(a.count) || 0; hashRate += Number(a.totalHashRate) || 0; }
        } catch {
            // DB hiccup: not a health failure by itself
        }

        const states = Object.values(checks).map(c => c.state);
        const overall = states.includes('bad') ? (checks.rpc?.state === 'bad' || checks.template?.state === 'bad' ? 'down' : 'degraded') : states.includes('warn') ? 'degraded' : 'ok';

        const report: HealthReport = {
            time: new Date(now).toISOString(),
            overall,
            uptimeSeconds: Math.round((now - this.bootAt) / 1000),
            checks,
            node: { height: chain?.blocks ?? null, headers: chain?.headers ?? null, verificationProgress: chain?.verificationprogress ?? null, initialBlockDownload: chain?.initialblockdownload ?? null, rpcLatencyMs },
            template: { height: this.lastJob?.height ?? null, ageSeconds: templateAge == null ? null : Math.round(templateAge / 1000), coinbaseValue: this.lastJob?.coinbaseValue ?? null, networkDifficulty: this.lastJob?.networkDifficulty ?? null, refreshedAt: this.lastJob ? new Date(this.lastJob.at).toISOString() : null },
            reward: { enabled: reward.enabled, mode: reward.mode, reason: reward.reason || null, forced: reward.forced, inWindow: reward.inWindow, participants: reward.participants, paidParticipants: reward.paidParticipants },
            exports: { currentAgeSeconds: currentAge, ledgerAgeSeconds: ledgerAge },
            miners: { connected, hashRate, liveV1: this.stratumV1Service.liveConnections, liveV2: this.stratumV2Service.getClientCount() },
            system: { diskFreeMb, rssMb: Math.round(process.memoryUsage().rss / 1_048_576), loadAvg1: Math.round(os.loadavg()[0] * 100) / 100 },
        };
        this.lastReport = report;
        await this.alertOnTransitions(report);
        return report;
    }

    private fileAgeSeconds(file: string): number | null {
        try {
            return Math.round((Date.now() - fs.statSync(file).mtimeMs) / 1000);
        } catch {
            return null;
        }
    }

    // ---- alerts -----------------------------------------------------------------

    private async alertOnTransitions(report: HealthReport) {
        for (const [key, check] of Object.entries(report.checks)) {
            if (key === 'reward') continue; // handled by the rewardMode event
            const prev = this.lastStates.get(key);
            this.lastStates.set(key, check.state);
            if (prev === undefined) continue; // first observation: no alert, the startup message carries it
            if (check.state === 'bad' && prev !== 'bad') {
                this.pushEvent({ kind: 'health', level: 'error', message: `${key} : ${check.detail}`, data: { key, state: check.state } });
                await this.alert(`🔴 ${key}`, check.detail, key);
            } else if (check.state !== 'bad' && prev === 'bad') {
                this.pushEvent({ kind: 'health', level: 'info', message: `${key} rétabli : ${check.detail}`, data: { key, state: check.state } });
                await this.alert(`🟢 ${key} rétabli`, check.detail, `${key}:ok`, true);
            } else if (check.state === 'bad') {
                // still bad: repeat with cooldown
                await this.alert(`🔴 ${key} (toujours)`, check.detail, key);
            }
        }
    }

    private async onStartup() {
        const r = this.lastReport;
        const reward = this.rewardSplitService.getStatus();
        const lines = [
            `état ${r?.overall ?? '?'}, hauteur ${r?.node.height ?? '?'}, modèle ${r?.template.height ?? '?'}`,
            `répartition ${reward.enabled ? reward.mode : 'désactivée'}${reward.reason ? ' (' + reward.reason + ')' : ''}, repli ${reward.fallbackAddress}`,
            `fenêtre ${reward.windowStart ?? '∅'} → ${reward.windowEnd ?? '∅'}, ${reward.participants} adresses chargées`,
        ];
        this.pushEvent({ kind: 'startup', level: 'info', message: 'pool démarrée', data: { overall: r?.overall, mode: reward.mode } });
        if (String(this.configService.get('REWARD_ALERT_STARTUP') || 'true').toLowerCase() !== 'false') {
            await this.alert('🚀 pool démarrée', lines.join('\n'), 'startup', true);
        }
    }

    private async onRewardMode(e: RewardModeEvent) {
        const text = `${e.mode === 'fallback' ? 'REPLI' : 'répartition'}${e.reason ? ' (' + e.reason + ')' : ''}, ${e.outputs} sorties, ${e.participants} participants payés`;
        this.pushEvent({ kind: 'rewardMode', level: e.mode === 'fallback' ? 'error' : 'info', message: text, data: { ...e } });
        if (e.previousMode == null && e.mode === 'split') {
            return; // first computation after boot, covered by the startup message
        }
        await this.alert(e.mode === 'fallback' ? '🟠 passage en mode REPLI' : '🟢 retour en mode répartition', text, `mode:${e.mode}`, true);
    }

    private async onBlockSubmitted(e: BlockSubmittedEvent) {
        const paid = e.coinbaseOutputs.filter(o => o.address && o.value > 0);
        const total = paid.reduce((a, o) => a + o.value, 0);
        const text = `hauteur ${e.height ?? '?'}\nhash ${e.hash ?? '?'}\nréponse du nœud : ${e.response}\ncoinbase : ${paid.length} sorties, ${(total / 1e8).toFixed(8)} BTC\ncopie brute : ${e.file ?? 'non écrite'}`;
        this.pushEvent({ kind: 'blockSubmitted', level: 'info', message: `bloc soumis, hauteur ${e.height ?? '?'}, réponse ${e.response}`, data: { ...e } });
        await this.alert('🏆 BLOC TROUVÉ ET SOUMIS', text, `block:${e.hash}`, true);
    }

    private pushEvent(e: Omit<PoolEvent, 'time'>) {
        this.events.push({ time: new Date().toISOString(), ...e });
        if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    }

    /** Telegram alert with per-key cooldown. Logs when Telegram is not configured. Never throws. */
    private async alert(title: string, text: string, key: string, force = false): Promise<void> {
        const now = Date.now();
        const last = this.lastAlertAt.get(key) || 0;
        if (!force && now - last < this.alertCooldownMs) {
            return;
        }
        this.lastAlertAt.set(key, now);
        const line = `[ALERT] ${title} — ${text.replace(/\n/g, ' | ')}`;
        if (!this.alertToken || !this.alertChatId) {
            if (!this.warnedNoTelegram) {
                console.warn('Telegram alerts off: set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID (or REWARD_ALERT_CHAT_ID)');
                this.warnedNoTelegram = true;
            }
            console.log(line);
            return;
        }
        console.log(line);
        try {
            const res = await this.telegramService.send(
                { event: 'test', title: `${title} · ${this.alertPrefix}`, action: text },
                { botToken: this.alertToken, chatId: this.alertChatId },
            );
            if (res.ok === false) {
                this.pushEvent({ kind: 'alert-error', level: 'warn', message: `envoi Telegram raté : ${res.error}` });
            }
        } catch (e) {
            this.pushEvent({ kind: 'alert-error', level: 'warn', message: `envoi Telegram raté : ${(e as Error).message}` });
        }
    }
}
