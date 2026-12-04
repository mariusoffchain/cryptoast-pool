import { ConfigService } from '@nestjs/config';
import * as bitcoinjs from 'bitcoinjs-lib';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError, ValidatorOptions } from 'class-validator';
import * as crypto from 'crypto';
import { Socket } from 'net';
import { firstValueFrom, Subscription } from 'rxjs';
import { clearInterval } from 'timers';

import { AddressSettingsService } from '../ORM/address-settings/address-settings.service';
import { BlocksService } from '../ORM/blocks/blocks.service';
import { ClientStatisticsService } from '../ORM/client-statistics/client-statistics.service';
import { ClientEntity } from '../ORM/client/client.entity';
import { ClientService } from '../ORM/client/client.service';
import { BitcoinRpcService } from '../services/bitcoin-rpc.service';
import { NotificationService } from '../services/notification.service';
import { IJobTemplate, StratumV1JobsService } from '../services/stratum-v1-jobs.service';
import { eRequestMethod } from './enums/eRequestMethod';
import { eResponseMethod } from './enums/eResponseMethod';
import { eStratumErrorCode } from './enums/eStratumErrorCode';
import { MiningJob } from './MiningJob';
import { RewardSplitService } from '../reward/reward-split.service';
import { AuthorizationMessage } from './stratum-messages/AuthorizationMessage';
import { ConfigurationMessage } from './stratum-messages/ConfigurationMessage';
import { MiningSubmitMessage } from './stratum-messages/MiningSubmitMessage';
import { DifficultyUtils } from '../utils/difficulty.utils';
import { liveFeed } from '../services/live-feed';
import { StratumErrorMessage } from './stratum-messages/StratumErrorMessage';
import { SubscriptionMessage } from './stratum-messages/SubscriptionMessage';
import { EXTRANONCE1_SIZE_BYTES, EXTRANONCE2_SIZE_BYTES } from './stratum.constants';
import { SuggestDifficulty } from './stratum-messages/SuggestDifficultyMessage';
import { StratumV1ClientStatistics } from './StratumV1ClientStatistics';
import { ExternalSharesService } from '../services/external-shares.service';

const TRUE_DIFF_ONE = 2.695953529101131e67;
const BLOCKED_USER_AGENT_LOG_INTERVAL_MS = 60 * 1000;
const VALIDATION_ERROR_LOG_INTERVAL_MS = 60 * 1000;
/** Cap duplicate-share set so long blocks / stalled tips cannot grow forever. */
// Accepted shares remembered per connection until the next block of the network. Never trimmed while their
// jobs are still valid: an entry that leaves the set early could be sent again and credited again.
const MAX_SUBMISSION_HASHES = 20_000;
// BIP320: the only version bits a miner may roll.
const VERSION_ROLLING_MASK = 0x1fffe000;
// A block is refused by the network when its time is more than 2 h ahead.
const MAX_NTIME_AHEAD_SECONDS = 7000;
const MAX_TRACKED_JOBS = 1_000;
const MAX_CLIENT_DIFFICULTY = 1e13;

/** A difficulty chosen by the miner (suggest_difficulty, password d=) that the pool can honour. */
function isUsableDifficulty(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_CLIENT_DIFFICULTY;
}

/** Plain hexadecimal fields of the expected size, so that one share has one spelling. */
function isSubmissionWellFormed(submission: MiningSubmitMessage): boolean {
    const hex = (v: unknown, min: number, max: number) => typeof v === 'string' && v.length >= min && v.length <= max && /^[0-9a-fA-F]+$/.test(v);
    return hex(submission.nonce, 1, 8)
        && hex(submission.ntime, 1, 8)
        && (submission.versionMask == null || hex(submission.versionMask, 1, 8))
        && hex(submission.extraNonce2, EXTRANONCE2_SIZE_BYTES * 2, EXTRANONCE2_SIZE_BYTES * 2);
}
/** Drop connections that send a huge incomplete line (DoS / corrupt client). */
const MAX_INBOUND_BUFFER_CHARS = 256 * 1024;
const MAX_SOCKET_BUFFER_BYTES = 256 * 1024;
const SOCKET_WRITE_TIMEOUT_MS = 10_000;

export class StratumV1Client {
    private static blockedUserAgentLogState = new Map<string, { nextLogAt: number, suppressed: number }>();
    private static validationErrorLogState = new Map<string, { nextLogAt: number, suppressed: number, sample: string }>();

    private clientSubscription: SubscriptionMessage;
    private clientConfiguration: ConfigurationMessage;
    private clientAuthorization: AuthorizationMessage;
    private clientSuggestedDifficulty: SuggestDifficulty;
    private stratumSubscription: Subscription;
    private backgroundWork: NodeJS.Timeout[] = [];

    private statistics: StratumV1ClientStatistics;
    private stratumInitialized = false;
    private usedSuggestedDifficulty = false;
    /** At most one idle "struggling" alert per session — zombies get kicked instead. */
    private idleStruggleNotified = false;
    private sessionDifficulty: number = 100000;

    private entity: ClientEntity;
    private creatingEntity: Promise<void>;

    public extraNonceAndSessionId: string;
    public sessionStart: Date;
    public noFee: boolean;
    public hashRate: number = 0;

    private buffer: string = '';
    private connectionClosed = false;
    private destroyed = false;
    private lastSentMiningJobTimestamp: number = null;
    /** Serialize inbound JSON-RPC handling so concurrent `data` chunks cannot race. */
    private inboundChain: Promise<void> = Promise.resolve();
    private pendingSocketWriteBytes = 0;

    private miningSubmissionHashes = new Set<string>()
    /** Difficulty of each job sent on this connection, by job id. */
    private jobDifficulties = new Map<string, number>();
    /** Height at which miningSubmissionHashes was last cleared (same tip → keep dup set). */
    private submissionHashResetHeight: number | null = null;

    constructor(
        public readonly socket: Socket,
        private readonly stratumV1JobsService: StratumV1JobsService,
        private readonly bitcoinRpcService: BitcoinRpcService,
        private readonly clientService: ClientService,
        private readonly clientStatisticsService: ClientStatisticsService,
        private readonly notificationService: NotificationService,
        private readonly blocksService: BlocksService,
        private readonly configService: ConfigService,
        private readonly addressSettingsService: AddressSettingsService,
        private readonly externalSharesService: ExternalSharesService,
        private readonly rewardSplitService?: RewardSplitService
    ) {
        // Cryptoast live: starting difficulty for SV1 sessions (Lido default 100000). Small miners that do not send
        // mining.suggest_difficulty would otherwise be dropped after ABANDON_AFTER_SEC without a single share.
        const startDiff = Number(this.configService.get('SV1_START_DIFFICULTY'));
        if (Number.isFinite(startDiff) && startDiff > 0) {
            this.sessionDifficulty = startDiff;
        }

        this.socket.on('data', (data: Buffer) => {
            if (this.connectionClosed || this.destroyed) {
                return;
            }

            this.buffer += data.toString();
            if (this.buffer.length > MAX_INBOUND_BUFFER_CHARS) {
                console.error(
                    `Inbound buffer overflow (${this.buffer.length} chars) `
                    + `from ${this.extraNonceAndSessionId ?? 'uninitialized'}; closing`,
                );
                this.closeSocket();
                return;
            }

            const lines = this.buffer.split('\n');
            this.buffer = lines.pop() || '';

            const completeLines = lines.filter(l => l.length > 0);
            if (completeLines.length === 0) {
                return;
            }

            this.inboundChain = this.inboundChain
                .then(async () => {
                    for (const m of completeLines) {
                        if (this.connectionClosed || this.destroyed || this.socket.destroyed || this.socket.writableEnded) {
                            break;
                        }
                        try {
                            await this.handleMessage(m);
                        } catch (e) {
                            console.error(e);
                            this.closeSocket();
                            break;
                        }
                    }
                })
                .catch((e) => {
                    console.error(e);
                    this.closeSocket();
                });
        });


    }

    public async destroy() {
        if (this.destroyed) {
            return;
        }
        this.destroyed = true;
        this.connectionClosed = true;

        this.backgroundWork.forEach(work => {
            clearInterval(work);
        });
        this.backgroundWork.length = 0;

        if (this.stratumSubscription != null) {
            this.stratumSubscription.unsubscribe();
            this.stratumSubscription = null;
        }

        this.miningSubmissionHashes.clear();
        this.submissionHashResetHeight = null;

        if (this.extraNonceAndSessionId) {
            if (this.entity?.address && this.entity?.clientName) {
                try {
                    void this.notificationService.notifyMinerDisconnected(
                        this.entity.clientName,
                        this.entity.address,
                        this.entity.userAgent,
                        'sv1',
                    );
                } catch (e) {
                    console.error(`Disconnect notify failed for ${this.extraNonceAndSessionId}`, e);
                }
            }
            try {
                await this.clientService.delete(this.extraNonceAndSessionId);
            } catch (e) {
                console.error(`Failed to soft-delete session ${this.extraNonceAndSessionId}`, e);
            }
        }

        if (!this.socket.destroyed) {
            this.socket.destroy();
        }
    }

    private getRandomHexString() {
        const randomBytes = crypto.randomBytes(EXTRANONCE1_SIZE_BYTES);
        return randomBytes.toString('hex');
    }


    private async handleMessage(message: string) {
        //console.log(`Received from ${this.extraNonceAndSessionId}`, message);

        // Parse the message and check if it's the initial subscription message
        let parsedMessage = null;
        try {
            parsedMessage = JSON.parse(message);
            } catch (e) {
            //console.log("Invalid JSON");
            this.closeSocket();
            return;
        }



        switch (parsedMessage.method) {
            case eRequestMethod.SUBSCRIBE: {
                const subscriptionMessage = plainToInstance(
                    SubscriptionMessage,
                    parsedMessage,
                );

                const validatorOptions: ValidatorOptions = {
                    whitelist: true,
                    //forbidNonWhitelisted: true,
                };

                const errors = await validate(subscriptionMessage, validatorOptions);

                if (errors.length === 0) {
                    if (this.isBlockedUserAgent(subscriptionMessage.userAgent)) {
                        this.logBlockedUserAgent(subscriptionMessage.userAgent);
                        this.closeSocket();
                        return;
                    }

                    if (this.sessionStart == null) {
                        this.sessionStart = new Date();
                        this.statistics = new StratumV1ClientStatistics(this.clientStatisticsService);
                        this.extraNonceAndSessionId = this.getRandomHexString();
                        console.log(`New client ID: : ${this.extraNonceAndSessionId}, ${this.socket.remoteAddress}:${this.socket.remotePort}`);
                    }

                    this.clientSubscription = subscriptionMessage;
                    const success = await this.write(JSON.stringify(this.clientSubscription.response(this.extraNonceAndSessionId)) + '\n');
                    if (!success) {
                        return;
                    }
                } else {
                    console.error('Subscription validation error');
                    const err = new StratumErrorMessage(
                        subscriptionMessage.id,
                        eStratumErrorCode.OtherUnknown,
                        'Subscription validation error',
                        errors).response();
                    console.error(err);
                    const success = await this.write(err);
                    if (!success) {
                        return;
                    }
                }

                break;
            }
            case eRequestMethod.CONFIGURE: {

                const configurationMessage = plainToInstance(
                    ConfigurationMessage,
                    parsedMessage,
                );

                const validatorOptions: ValidatorOptions = {
                    whitelist: true,
                    //forbidNonWhitelisted: true,
                };

                const errors = await validate(configurationMessage, validatorOptions);

                if (errors.length === 0) {
                    this.clientConfiguration = configurationMessage;
                    //const response = this.buildSubscriptionResponse(configurationMessage.id);
                    const success = await this.write(JSON.stringify(this.clientConfiguration.response()) + '\n');
                    if (!success) {
                        return;
                    }

                } else {
                    console.error('Configuration validation error');
                    const err = new StratumErrorMessage(
                        configurationMessage.id,
                        eStratumErrorCode.OtherUnknown,
                        'Configuration validation error',
                        errors).response();
                    console.error(err);
                    const success = await this.write(err);
                    if (!success) {
                        return;
                    }
                }

                break;
            }
            case eRequestMethod.AUTHORIZE: {

                const authorizationMessage = plainToInstance(
                    AuthorizationMessage,
                    parsedMessage,
                );

                const validatorOptions: ValidatorOptions = {
                    whitelist: true,
                    //forbidNonWhitelisted: true,
                };

                const errors = await validate(authorizationMessage, validatorOptions);

                if (errors.length === 0) {
                    this.clientAuthorization = authorizationMessage;
                    if (this.stratumInitialized == false && this.clientSuggestedDifficulty == null && isUsableDifficulty(this.clientAuthorization.startingDiff)) { // Cryptoast live: password d=<n> may also lower the difficulty (vardiff takes over after 5 shares)
                        this.sessionDifficulty = this.clientAuthorization.startingDiff;
                    }
                    const success = await this.write(JSON.stringify(this.clientAuthorization.response()) + '\n');
                    if (!success) {
                        return;
                    }
                } else {
                    console.error('Authorization validation error');
                    const err = new StratumErrorMessage(
                        authorizationMessage.id,
                        eStratumErrorCode.OtherUnknown,
                        'Authorization validation error',
                        errors).response();
                    console.error(err);
                    const success = await this.write(err);
                    if (!success) {
                        return;
                    }
                }

                break;
            }
            case eRequestMethod.SUGGEST_DIFFICULTY: {
                if (this.usedSuggestedDifficulty == true) {
                    return;
                }

                const suggestDifficultyMessage = plainToInstance(
                    SuggestDifficulty,
                    parsedMessage
                );

                const validatorOptions: ValidatorOptions = {
                    whitelist: true,
                    //forbidNonWhitelisted: true,
                };

                const errors = await validate(suggestDifficultyMessage, validatorOptions);

                if (errors.length === 0 && !isUsableDifficulty(suggestDifficultyMessage.suggestedDifficulty)) {
                    // zero, negative, not a number or absurdly large: keep the current difficulty
                    break;
                }
                if (errors.length === 0) {

                    this.clientSuggestedDifficulty = suggestDifficultyMessage;
                    this.sessionDifficulty = suggestDifficultyMessage.suggestedDifficulty;
                    const success = await this.write(JSON.stringify(this.clientSuggestedDifficulty.response(this.sessionDifficulty)) + '\n');
                    if (!success) {
                        return;
                    }
                    this.usedSuggestedDifficulty = true;
                } else {
                    console.error('Suggest difficulty validation error');
                    const err = new StratumErrorMessage(
                        suggestDifficultyMessage.id,
                        eStratumErrorCode.OtherUnknown,
                        'Suggest difficulty validation error',
                        errors).response();
                    console.error(err);
                    const success = await this.write(err);
                    if (!success) {
                        return;
                    }
                }
                break;
            }
            case eRequestMethod.SUBMIT: {

                if (this.stratumInitialized == false) {
                    console.log('Submit before initalized');
                    await this.socket.end();
                    return;
                }


                const miningSubmitMessage = plainToInstance(
                    MiningSubmitMessage,
                    parsedMessage,
                );

                const validatorOptions: ValidatorOptions = {
                    whitelist: true,
                    //forbidNonWhitelisted: true,
                };

                const errors = await validate(miningSubmitMessage, validatorOptions);

                if (errors.length === 0 && this.stratumInitialized == true) {
                    const result = await this.handleMiningSubmission(miningSubmitMessage);
                    if (result == true) {
                        const success = await this.write(JSON.stringify(miningSubmitMessage.response()) + '\n');
                        if (!success) {
                            return;
                        }
                    }


                } else {
                    this.logValidationError('Mining Submit validation error', errors);
                    const err = new StratumErrorMessage(
                        miningSubmitMessage.id,
                        eStratumErrorCode.OtherUnknown,
                        'Mining Submit validation error',
                        errors).response();
                    const success = await this.write(err);
                    if (!success) {
                        return;
                    }
                    this.closeSocket();
                    return;
                }
                break;
            }
            // default: {
            //     console.log("Invalid message");
            //     console.log(parsedMessage);
            //     await this.socket.end();
            //     return;
            // }
        }


        if (this.clientSubscription != null
            && this.clientAuthorization != null
            && this.stratumInitialized == false) {

            await this.initStratum();

        }
    }

    private async initStratum() {
        this.stratumInitialized = true;

        if (this.isBlockedUserAgent(this.clientSubscription.userAgent)) {
            this.logBlockedUserAgent(this.clientSubscription.userAgent);
            this.closeSocket();
            return;
        }

        switch (this.clientSubscription.userAgent) {
            case 'cpuminer': {
                this.sessionDifficulty = 0.1;
            }
        }

        if (this.clientSuggestedDifficulty == null) {
            //console.log(`Setting difficulty to ${this.sessionDifficulty}`)
            const setDifficulty = JSON.stringify(new SuggestDifficulty().response(this.sessionDifficulty));
            const success = await this.write(setDifficulty + '\n');
            if (!success) {
                return;
            }
        }

        this.stratumSubscription = this.stratumV1JobsService.newMiningJob$.subscribe({
            next: (jobTemplate) => {
                // Jobs stay off the inbound queue (MiningJob build can be heavy); share
                // state mutations are still serialized via resetSubmissionHashesIfNewBlock.
                Promise.resolve()
                    .then(async () => {
                        if (this.destroyed || this.connectionClosed) {
                            return;
                        }
                        this.resetSubmissionHashesIfNewBlock(jobTemplate);
                        await this.sendNewMiningJob(jobTemplate);
                    })
                    .catch((e) => {
                        console.error(e);
                        this.closeSocket();
                    });
            },
            error: (e) => {
                console.error(`Job stream error for ${this.extraNonceAndSessionId}`, e);
                this.closeSocket();
            },
        });

        this.backgroundWork.push(
            setInterval(() => {
                Promise.resolve().then(() => this.checkDifficulty()).catch(e => console.error(`Difficulty check failed for ${this.extraNonceAndSessionId}`, e));
            }, 60 * 1000)
        );

    }

    private resetSubmissionHashesIfNewBlock(jobTemplate: IJobTemplate): void {
        if (!jobTemplate.blockData.clearJobs) {
            return;
        }
        // Only wipe the dup set on a real tip change. Replaying clearJobs for the
        // same height (subscribe replay / difficulty refresh) must not forget shares.
        if (this.submissionHashResetHeight === jobTemplate.blockData.height) {
            return;
        }
        this.miningSubmissionHashes.clear();
        this.submissionHashResetHeight = jobTemplate.blockData.height;
    }

    private async sendNewMiningJob(jobTemplate: IJobTemplate) {

        let payoutInformation;
        const devFeeAddress = this.configService.get('DEV_FEE_ADDRESS');
        //50Th/s
        this.noFee = false;
        if (this.entity) {
            this.hashRate = this.statistics.hashRate;
            this.noFee = this.hashRate != 0 && this.hashRate < 50000000000000;
        }
        if (this.rewardSplitService?.enabled) {
            // Live reward split: same output list for every miner, validated, with fallback.
            payoutInformation = this.rewardSplitService.getPayouts(jobTemplate.blockData.coinbasevalue, this.clientAuthorization.address);
        } else if (this.noFee || devFeeAddress == null || devFeeAddress.length < 1) {
            payoutInformation = [
                { address: this.clientAuthorization.address, percent: 100 }
            ];

        } else {
            payoutInformation = [
                { address: devFeeAddress, percent: 1.5 },
                { address: this.clientAuthorization.address, percent: 98.5 }
            ];
        }

        const networkConfig = this.configService.get('NETWORK');
        let network;

        if (networkConfig === 'mainnet') {
            network = bitcoinjs.networks.bitcoin;
        } else if (networkConfig === 'testnet') {
            network = bitcoinjs.networks.testnet;
        } else if (networkConfig === 'regtest') {
            network = bitcoinjs.networks.regtest;
        } else {
            throw new Error('Invalid network configuration');
        }

        const job = new MiningJob(
            this.configService,
            network,
            this.stratumV1JobsService.getNextId(),
            payoutInformation,
            jobTemplate
        );

        this.stratumV1JobsService.addJob(job);
        // A share is validated and credited at the difficulty its job was sent with, and only for jobs sent to this connection.
        this.jobDifficulties.set(job.jobId, this.sessionDifficulty);
        if (this.jobDifficulties.size > MAX_TRACKED_JOBS) {
            this.jobDifficulties.delete(this.jobDifficulties.keys().next().value);
        }


        const success = await this.write(job.response(jobTemplate));
        if (!success) {
            return;
        }
        liveFeed.noteJob('v1', job, jobTemplate.blockData.height);
        this.lastSentMiningJobTimestamp = jobTemplate.block.timestamp;


        //console.log(`Sent new job to ${this.clientAuthorization.worker}.${this.extraNonceAndSessionId}. (clearJobs: ${jobTemplate.blockData.clearJobs}, fee?: ${!this.noFee})`)

    }


    private async ensureClientEntity() {
        if (this.entity != null) {
            return;
        }

        if (this.creatingEntity == null) {
            this.creatingEntity = (async () => {
                const returningWorker = await this.clientService.hasWorkerHistory(
                    this.clientAuthorization.address,
                    this.clientAuthorization.worker,
                );
                this.entity = await this.clientService.insert({
                    sessionId: this.extraNonceAndSessionId,
                    address: this.clientAuthorization.address,
                    clientName: this.clientAuthorization.worker,
                    userAgent: this.clientSubscription.userAgent,
                    protocol: 'sv1',
                    startTime: new Date(),
                    bestDifficulty: 0
                });
                // Drop stale sessions for this worker after reconnect / app update.
                await this.clientService.softDeleteOtherSessions(
                    this.clientAuthorization.address,
                    this.clientAuthorization.worker,
                    this.extraNonceAndSessionId,
                );
                // First-seen → connect. Known worker after disconnect → reconnect
                // (reconnect no-ops on app update — no prior disconnect this process).
                if (!returningWorker) {
                    try {
                        void this.notificationService.notifyMinerConnected(
                            this.clientAuthorization.worker,
                            this.clientAuthorization.address,
                            'sv1',
                            this.entity?.userAgent || this.clientSubscription?.userAgent,
                        );
                    } catch (e) {
                        console.error('Connect notify failed', e);
                    }
                } else {
                    try {
                        void this.notificationService.notifyMinerReconnected(
                            this.clientAuthorization.worker,
                            this.clientAuthorization.address,
                            'sv1',
                            this.entity?.userAgent || this.clientSubscription?.userAgent,
                        );
                    } catch (e) {
                        console.error('Reconnect notify failed', e);
                    }
                }
            })();
        }

        await this.creatingEntity;
    }

    private async handleMiningSubmission(submission: MiningSubmitMessage) {

        const jobDifficulty = this.jobDifficulties.get(submission.jobId);
        const job = jobDifficulty == null ? null : this.stratumV1JobsService.getJobById(submission.jobId);

        // a miner may submit a job that doesn't exist anymore if it was removed by a new block notification (or expired, 5 min)
        if (job == null) {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.JobNotFound,
                'Job not found').response();
            //console.log(err);
            const success = await this.write(err);
            if (!success) {
                return false;
            }
            await this.recordRejectedShare();
            return false;
        }
        const jobTemplate = this.stratumV1JobsService.getJobTemplateById(job.jobTemplateId);

        if (jobTemplate == null) {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.JobNotFound,
                'Job Template not found').response();
            //console.log(err);
            const success = await this.write(err);
            if (!success) {
                return false;
            }
            await this.recordRejectedShare();
            return false;
        }

        if (!isSubmissionWellFormed(submission)) {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.OtherUnknown,
                'Malformed share').response();
            const success = await this.write(err);
            if (!success) {
                return false;
            }
            await this.recordRejectedShare();
            return false;
        }

        const versionMask = parseInt(submission.versionMask, 16);
        const nonce = parseInt(submission.nonce, 16);
        const timestamp = parseInt(submission.ntime, 16);

        // Work that could never become a valid block is not a share: version bits outside the rolling mask,
        // or a time before the job's or too far ahead of it.
        const jobTime = jobTemplate.block.timestamp;
        if (((versionMask >>> 0) & ~VERSION_ROLLING_MASK) !== 0 || timestamp < jobTime || timestamp > jobTime + MAX_NTIME_AHEAD_SECONDS) {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.OtherUnknown,
                'Invalid version bits or ntime').response();
            const success = await this.write(err);
            if (!success) {
                return false;
            }
            await this.recordRejectedShare();
            return false;
        }

        const header = job.buildHeaderBuffer(
            jobTemplate,
            versionMask,
            nonce,
            this.extraNonceAndSessionId,
            submission.extraNonce2,
            timestamp
        );
        const { submissionDifficulty } = this.calculateDifficulty(header);

        // The 80 header bytes identify the work itself: the same share written differently, or sent under another job id, is the same key.
        const submissionHash = header.toString('hex');
        if (this.miningSubmissionHashes.has(submissionHash)) {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.DuplicateShare,
                'Duplicate share').response();
            const success = await this.write(err);
            if (!success) {
                return false;
            }
            await this.recordRejectedShare();
            return false;
        }

        // The exact integer comparison decides, the float one is kept as a second chance to submit.
        const { hashBuffer } = DifficultyUtils.calculateDifficulty(header);
        const isBlockCandidate = DifficultyUtils.meetsCompactTarget(hashBuffer, jobTemplate.block.bits >>> 0)
            || submissionDifficulty >= jobTemplate.blockData.networkDifficulty;

        if (submissionDifficulty >= jobDifficulty || isBlockCandidate) {
            // The set is only emptied when the network finds a block. Full before that: refuse, never forget.
            if (this.miningSubmissionHashes.size >= MAX_SUBMISSION_HASHES && !isBlockCandidate) {
                const err = new StratumErrorMessage(
                    submission.id,
                    eStratumErrorCode.OtherUnknown,
                    'Too many shares on this block, raise the difficulty').response();
                const success = await this.write(err);
                if (!success) {
                    return false;
                }
                await this.recordRejectedShare();
                return false;
            }
            this.miningSubmissionHashes.add(submissionHash);
            // Credited as soon as it is accepted: neither a dead socket nor a slow database can lose valid work.
            this.rewardSplitService?.recordShare(this.clientAuthorization.address, this.clientAuthorization.worker, 'v1', jobDifficulty);
            liveFeed.noteShare({
                protocol: 'v1',
                sessionId: this.extraNonceAndSessionId,
                address: this.clientAuthorization.address,
                worker: this.clientAuthorization.worker,
                device: this.clientSubscription?.userAgent,
                header,
                hash: hashBuffer,
                difficulty: submissionDifficulty,
                jobDifficulty,
                block: isBlockCandidate,
                jobVersion: jobTemplate.block.version,
                jobTime: jobTemplate.block.timestamp,
            });

            // A block is submitted before anything is written back: a dead miner socket must not lose it.
            if (isBlockCandidate) {
                console.log('!!! BLOCK FOUND !!!');
                const updatedJobBlock = job.copyAndUpdateBlock(
                    jobTemplate,
                    versionMask,
                    nonce,
                    this.extraNonceAndSessionId,
                    submission.extraNonce2,
                    timestamp
                );
                const blockHex = updatedJobBlock.toHex(false);
                const result = await this.bitcoinRpcService.SUBMIT_BLOCK(blockHex);
                const height = jobTemplate.blockData.height;
                const alreadyRecorded = await this.blocksService.existsByHeight(height);
                await this.blocksService.save({
                    height,
                    minerAddress: this.clientAuthorization.address,
                    worker: this.clientAuthorization.worker,
                    sessionId: this.extraNonceAndSessionId,
                    blockData: blockHex
                });

                if (!alreadyRecorded) {
                    await this.notificationService.notifySubscribersBlockFound(
                        this.clientAuthorization.address,
                        height,
                        updatedJobBlock,
                        result,
                        this.clientAuthorization.worker,
                        this.entity?.userAgent || this.clientSubscription?.userAgent,
                        'sv1',
                    );
                }
                //success
                if (result == null) {
                    await this.addressSettingsService.resetBestDifficultyAndShares();
                }
            }
            const success = await this.write(JSON.stringify(submission.response()) + '\n');
            if (!success) {
                return false;
            }
            await this.ensureClientEntity();
            try {
                await this.statistics.addShares(this.entity, jobDifficulty);
                const now = new Date();
                // only update every minute
                if (this.entity.updatedAt == null || now.getTime() - this.entity.updatedAt.getTime() > 1000 * 60) {
                    await this.clientService.heartbeat(this.entity.address, this.entity.clientName, this.entity.sessionId, this.hashRate, now);
                    this.entity.updatedAt = now;
                }

            } catch (e) {
                console.log(e);
            }

            if (submissionDifficulty > this.entity.bestDifficulty) {
                await this.clientService.updateBestDifficultyIfHigher(this.extraNonceAndSessionId, submissionDifficulty);
                this.entity.bestDifficulty = submissionDifficulty;
                // Only notify on address all-time highs — session resets on reconnect / SV1↔SV2.
                const addressBest = await this.addressSettingsService.updateBestDifficultyIfHigher(
                    this.clientAuthorization.address,
                    submissionDifficulty,
                    this.entity.userAgent,
                );
                if ((addressBest?.affected ?? 0) > 0) {
                    void this.notificationService.notifyBestDifficulty(
                        this.clientAuthorization.worker,
                        this.clientAuthorization.address,
                        submissionDifficulty,
                        this.entity.userAgent,
                        'sv1',
                    );
                }
            }


            const externalShareSubmissionEnabled: boolean = this.configService.get('EXTERNAL_SHARE_SUBMISSION_ENABLED')?.toLowerCase() == 'true';
            const minimumDifficulty: number = parseFloat(this.configService.get('MINIMUM_DIFFICULTY')) || 1000000000000.0; // 1T
            if (externalShareSubmissionEnabled && submissionDifficulty >= minimumDifficulty) {
                // Submit share to API if enabled
                this.externalSharesService.submitShare({
                    worker: this.clientAuthorization.worker,
                    address: this.clientAuthorization.address,
                    userAgent: this.clientSubscription.userAgent,
                    header: header.toString('hex'),
                    externalPoolName: this.configService.get('POOL_IDENTIFIER') || 'Public-Pool'
                });
            }

        } else {
            const err = new StratumErrorMessage(
                submission.id,
                eStratumErrorCode.LowDifficultyShare,
                'Difficulty too low').response();

            const success = await this.write(err);
            if (!success) {
                return false;
            }

            await this.recordRejectedShare();
            return false;
        }

        //await this.checkDifficulty();
        return false;

    }

    private async recordRejectedShare() {
        if (!this.clientAuthorization || !this.statistics) {
            return;
        }
        try {
            await this.ensureClientEntity();
            if (this.entity) {
                await this.statistics.addRejected(this.entity);
            }
        } catch (e) {
            console.log(e);
        }
    }

    private async checkDifficulty() {
        if (this.destroyed || this.connectionClosed || this.statistics == null) {
            return;
        }

        const suggestion = this.statistics.getSuggestedDifficulty(this.sessionDifficulty);
        if (suggestion == null) {
            return;
        }

        // Half-open / moved-away miner: drop session → disconnect alert, not struggle spam.
        if (suggestion.reason === 'abandoned') {
            console.log(
                `Abandoning idle client ${this.extraNonceAndSessionId} `
                + `(no share activity; likely left without clean disconnect)`,
            );
            this.closeSocket();
            return;
        }

        const targetDiff = suggestion.difficulty;

        if (targetDiff != this.sessionDifficulty) {
            const previous = this.sessionDifficulty;
            //console.log(`Adjusting ${this.extraNonceAndSessionId} difficulty from ${this.sessionDifficulty} to ${targetDiff}`);
            this.sessionDifficulty = targetDiff;

            if (
                suggestion.reason === 'idle' &&
                targetDiff < previous &&
                !this.idleStruggleNotified
            ) {
                this.idleStruggleNotified = true;
                void this.notificationService.notifyMinerStruggling(
                    this.clientAuthorization?.worker || this.entity?.clientName || 'unknown',
                    this.clientAuthorization?.address || this.entity?.address || '',
                    previous,
                    targetDiff,
                    this.entity?.userAgent || this.clientSubscription?.userAgent,
                    'sv1',
                );
            }

            const data = JSON.stringify({
                id: null,
                method: eResponseMethod.SET_DIFFICULTY,
                params: [targetDiff]
            }) + '\n';


            const written = await this.write(data);
            if (!written) {
                return;
            }

            let jobTemplate: IJobTemplate;
            try {
                jobTemplate = await firstValueFrom(this.stratumV1JobsService.newMiningJob$);
            } catch (e) {
                console.error(`Failed to fetch job template for difficulty change: ${this.extraNonceAndSessionId}`, e);
                return;
            }
            const nextTimestamp = Math.max(
                jobTemplate.block.timestamp,
                Math.floor(Date.now() / 1000),
                (this.lastSentMiningJobTimestamp ?? 0) + 1
            );
            // We need to clear jobs so the difficulty takes effect, but avoid mutating or
            // re-sending the shared cached template with byte-identical work.
            const refreshedJobTemplate: IJobTemplate = {
                ...jobTemplate,
                block: Object.assign(new bitcoinjs.Block(), jobTemplate.block, {
                    timestamp: nextTimestamp
                }),
                blockData: { ...jobTemplate.blockData, clearJobs: true }
            };
            await this.sendNewMiningJob(refreshedJobTemplate);

        }
    }

    private calculateDifficulty(header: Buffer): { submissionDifficulty: number, submissionHash: string } {

        const hashResult = bitcoinjs.crypto.hash256(header);

        const target = this.le256todouble(hashResult);
        const submissionDifficulty = target === 0 ? Number.POSITIVE_INFINITY : TRUE_DIFF_ONE / target;
        return { submissionDifficulty, submissionHash: hashResult.toString('hex') };
    }


    private le256todouble(target: Buffer): number {

        let number = 0;
        for (let i = target.length - 1; i >= 0; i--) {
            number = number * 256 + target[i];
        }

        return number;
    }

    private isBlockedUserAgent(userAgent: string): boolean {
        const blockedUserAgents = this.configService.get<string>('NON_COMPLIANT_USER_AGENTS')
            || this.configService.get<string>('BLOCKED_USER_AGENTS')
            || this.configService.get<string>('COMPLIANT_HEADERS');
        if (!blockedUserAgents || blockedUserAgents.trim() === '') {
            return false;
        }

        const blockedList = blockedUserAgents.split(',').map(ua => ua.trim().toLowerCase());
        const userAgentLower = userAgent.toLowerCase();

        return blockedList.some(blocked => blocked.length > 0 && userAgentLower.includes(blocked));
    }

    private logBlockedUserAgent(userAgent: string) {
        const now = Date.now();
        const logState = StratumV1Client.blockedUserAgentLogState.get(userAgent);

        if (logState != null && now < logState.nextLogAt) {
            logState.suppressed += 1;
            return;
        }

        const suppressed = logState?.suppressed ?? 0;
        const suffix = suppressed > 0 ? ` (${suppressed} similar connections suppressed)` : '';
        console.log(`Blocked non-compliant connection from userAgent: ${userAgent}${suffix}`);
        StratumV1Client.blockedUserAgentLogState.set(userAgent, {
            nextLogAt: now + BLOCKED_USER_AGENT_LOG_INTERVAL_MS,
            suppressed: 0
        });
    }

    private logValidationError(label: string, errors: ValidationError[]) {
        const now = Date.now();
        const signature = this.getValidationErrorSignature(errors);
        const sample = this.getValidationErrorSample(errors);
        const key = `${label}:${signature}`;
        const logState = StratumV1Client.validationErrorLogState.get(key);

        if (logState != null && now < logState.nextLogAt) {
            logState.suppressed += 1;
            return;
        }

        const suppressed = logState?.suppressed ?? 0;
        const suffix = suppressed > 0 ? ` (${suppressed} similar validation errors suppressed)` : '';
        console.warn(`${label}: ${signature}${sample}${suffix}`);
        StratumV1Client.validationErrorLogState.set(key, {
            nextLogAt: now + VALIDATION_ERROR_LOG_INTERVAL_MS,
            suppressed: 0,
            sample
        });
    }

    private getValidationErrorSignature(errors: ValidationError[]): string {
        if (errors.length === 0) {
            return 'unknown';
        }

        return errors.map(error => {
            const constraints = Object.keys(error.constraints ?? {}).sort().join('|') || 'invalid';
            return `${error.property}:${constraints}`;
        }).join(';');
    }

    private getValidationErrorSample(errors: ValidationError[]): string {
        const values = errors
            .map(error => error.value)
            .filter(value => value != null)
            .map(value => String(value).replace(/[\r\n]/g, '').slice(0, 64));

        if (values.length === 0) {
            return '';
        }

        return ` sample=${values.join(',')}`;
    }

    private closeSocket() {
        this.connectionClosed = true;
        if (!this.socket.destroyed) {
            this.socket.destroy();
        }
        void this.destroy();
    }

    private async write(message: string): Promise<boolean> {
        try {
            if (this.destroyed || this.connectionClosed || this.socket.destroyed || this.socket.writableEnded) {
                void this.destroy();
                return false;
            }

            const payloadBytes = Buffer.byteLength(message);
            const socketBufferedBytes = Number.isFinite(this.socket.writableLength)
                ? this.socket.writableLength
                : 0;
            const bufferedBytes = Math.max(socketBufferedBytes, this.pendingSocketWriteBytes);
            if (bufferedBytes + payloadBytes > MAX_SOCKET_BUFFER_BYTES) {
                console.error(
                    `SV1 socket buffer would reach ${bufferedBytes + payloadBytes} bytes `
                    + `for ${this.extraNonceAndSessionId}; closing`,
                );
                this.closeSocket();
                return false;
            }

            this.pendingSocketWriteBytes += payloadBytes;
            try {
                await new Promise<void>((resolve, reject) => {
                    let completed = false;
                    const timer = setTimeout(() => {
                        finish(new Error(`SV1 socket write timed out after ${SOCKET_WRITE_TIMEOUT_MS}ms`));
                    }, SOCKET_WRITE_TIMEOUT_MS);

                    const finish = (error?: Error): void => {
                        if (completed) {
                            return;
                        }
                        completed = true;
                        clearTimeout(timer);
                        if (error) {
                            reject(error);
                        } else {
                            resolve();
                        }
                    };

                    const ok = this.socket.write(message, (error?: Error | null) => {
                        if (error) {
                            finish(error);
                        } else {
                            finish();
                        }
                    });
                    if (!ok) {
                        this.socket.once('drain', () => finish());
                    }
                });
                return true;
            } finally {
                this.pendingSocketWriteBytes = Math.max(0, this.pendingSocketWriteBytes - payloadBytes);
            }
        } catch (error) {
            console.error(`Error occurred while writing to socket: ${this.extraNonceAndSessionId}`, error);
            this.closeSocket();
            return false;
        }
    }

}
