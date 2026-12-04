import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { address as bitcoinAddress, Block, networks } from 'bitcoinjs-lib';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BehaviorSubject, filter, shareReplay } from 'rxjs';
import * as zmq from 'zeromq';

import { BlockSubmittedEvent, poolEvents } from '../reward/pool-events';

import { RpcBlockService } from '../ORM/rpc-block/rpc-block.service';
import { IBlockchainInfo } from '../models/bitcoin-rpc/IBlockchainInfo';
import { IBlockTemplate } from '../models/bitcoin-rpc/IBlockTemplate';
import { IMiningInfo } from '../models/bitcoin-rpc/IMiningInfo';
import {
    BlockHeaderBitsTime,
    DifficultyAdjustment,
    EPOCH_BLOCK_LENGTH,
    calcDifficultyAdjustmentFromHeaders,
    parseBits,
} from './difficulty-adjustment';

type RpcBlockHeader = {
    height?: number;
    time?: number;
    bits?: string | number;
};

const DIFFICULTY_ADJ_CACHE_MS = 30_000;
/** Bound cluster lock waits so a stuck peer cannot hang the shared job pipeline forever. */
const WAIT_FOR_BLOCK_TIMEOUT_MS = 30_000;
const LOAD_BLOCK_TEMPLATE_TIMEOUT_MS = 30_000;
const ZMQ_RECONNECT_DELAY_MS = 5_000;
const ZMQ_FALLBACK_POLL_MS = 5_000;
const SUBMIT_BLOCK_ATTEMPTS = 10;
const SUBMIT_BLOCK_RETRY_DELAY_MS = 1_000;
const SUBMIT_BLOCK_TIMEOUT_MS = 60_000;

@Injectable()
export class BitcoinRpcService implements OnModuleInit {

    private blockHeight = 0;
    private client: AxiosInstance;
    private rpcRequestId = 0;
    private _newBlock$: BehaviorSubject<IMiningInfo> = new BehaviorSubject(undefined);
    public newBlock$ = this._newBlock$.pipe(filter(block => block != null), shareReplay({ refCount: true, bufferSize: 1 }));
    private difficultyAdjustmentCache: {
        atMs: number;
        tipHeight: number;
        value: DifficultyAdjustment | null;
    } | null = null;

    constructor(
        private readonly configService: ConfigService,
        private rpcBlockService: RpcBlockService
    ) {
    }

    async onModuleInit() {
        const url = this.configService.get('BITCOIN_RPC_URL');
        let user = this.configService.get('BITCOIN_RPC_USER');
        let pass = this.configService.get('BITCOIN_RPC_PASSWORD');
        const port = parseInt(this.configService.get('BITCOIN_RPC_PORT'));
        const timeout = parseInt(this.configService.get('BITCOIN_RPC_TIMEOUT'));

        const cookiefile = this.configService.get('BITCOIN_RPC_COOKIEFILE');

        if (cookiefile != undefined && cookiefile != '') {
            const cookie = fs.readFileSync(cookiefile).toString().trim().split(':');

            user = cookie[0];
            pass = cookie[1];
        }

        const baseURL = this.buildRpcUrl(url, port);
        this.client = axios.create({
            baseURL,
            timeout,
            auth: {
                username: user,
                password: pass
            }
        });

        this.callRpc('getrpcinfo').then(() => {
            console.log('Bitcoin RPC connected');
        }, () => {
            console.error('Could not reach RPC host');
        });

        if (this.configService.get('BITCOIN_ZMQ_HOST')) {
            console.log('Using ZMQ');
            // Don't await — reconnect loop runs for process lifetime.
            void this.runZmqListener();
            await this.pollMiningInfo();
            // ZMQ only speaks when a block arrives. If the node was not ready at startup, or a message is lost,
            // this poll gets the pool going again instead of waiting for the next block of the network.
            setInterval(() => void this.pollMiningInfo().catch(() => undefined), ZMQ_FALLBACK_POLL_MS);

        } else {
            setInterval(this.pollMiningInfo.bind(this), 500);
        }
    }

    private async runZmqListener(): Promise<void> {
        while (true) {
            const sock = new zmq.Subscriber;
            try {
                sock.connectTimeout = 1000;
                sock.events.on('connect', () => {
                    console.log('ZMQ Connected');
                });
                sock.events.on('connect:retry', () => {
                    console.log('ZMQ Unable to connect, Retrying');
                });

                sock.connect(this.configService.get('BITCOIN_ZMQ_HOST'));
                sock.subscribe('rawblock');
                await this.listenForNewBlocks(sock);
                console.warn('ZMQ subscription ended; reconnecting');
            } catch (e) {
                console.error('ZMQ listener error:', (e as Error).message);
            } finally {
                try {
                    sock.close();
                } catch {
                    // ignore close races
                }
            }
            await new Promise(r => setTimeout(r, ZMQ_RECONNECT_DELAY_MS));
        }
    }

    private async listenForNewBlocks(sock: zmq.Subscriber) {
        for await (const [_topic, _msg] of sock) {
            console.log("New Block");
            await this.pollMiningInfo();
        }
    }

    public async pollMiningInfo() {
        const miningInfo = await this.getMiningInfo();
        if (miningInfo != null && miningInfo.blocks > this.blockHeight) {
            console.log("block height change");
            this._newBlock$.next(miningInfo);
            this.blockHeight = miningInfo.blocks;
        }
    }

    private async waitForBlock(blockHeight: number): Promise<IBlockTemplate> {
        const deadline = Date.now() + WAIT_FOR_BLOCK_TIMEOUT_MS;
        while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 100));

            const block = await this.rpcBlockService.getBlock(blockHeight);
            if (block != null && block.data != null) {
                console.log(`promise loop resolved, block height ${blockHeight}`);
                return Promise.resolve(JSON.parse(block.data));
            }
            console.log(`promise loop, block height ${blockHeight}`);
        }
        throw new Error(`Timed out waiting for block template at height ${blockHeight}`);
    }

    public async getBlockTemplate(blockHeight: number): Promise<IBlockTemplate> {
        let result: IBlockTemplate;
        try {
            const block = await this.rpcBlockService.getBlock(blockHeight);
            const completeBlock = block?.data != null;

            // If the block has already been loaded, and the same instance is fetching the template again, we just need to refresh it.
            if (completeBlock && block.lockedBy == process.env.NODE_APP_INSTANCE) {
                result = await this.loadBlockTemplate(blockHeight);
            }
            else if (completeBlock) {
                return Promise.resolve(JSON.parse(block.data));
            } else if (!completeBlock) {
                if (process.env.NODE_APP_INSTANCE != null) {
                    // There is a unique constraint on the block height so if another process tries to lock, it'll throw
                    try {
                        await this.rpcBlockService.lockBlock(blockHeight, process.env.NODE_APP_INSTANCE);
                    } catch (e) {
                        result = await this.waitForBlock(blockHeight);
                    }
                }
                result = await this.loadBlockTemplate(blockHeight);
            } else {
                //wait for block
                result = await this.waitForBlock(blockHeight);
            }
        } catch (e) {
            console.error('Error getblocktemplate:', e.message);
            throw new Error('Error getblocktemplate');
        }
        console.log(`getblocktemplate tx count: ${result.transactions.length}`);
        return result;
    }

    private async loadBlockTemplate(blockHeight: number) {

        let blockTemplate: IBlockTemplate;
        const deadline = Date.now() + LOAD_BLOCK_TEMPLATE_TIMEOUT_MS;
        while (blockTemplate == null) {
            if (Date.now() >= deadline) {
                throw new Error(`Timed out loading block template at height ${blockHeight}`);
            }
            blockTemplate = await this.callRpc<IBlockTemplate>('getblocktemplate', [
                {
                    rules: ['segwit'],
                    mode: 'template',
                    capabilities: ['serverlist', 'proposal']
                }
            ]);
            if (blockTemplate == null) {
                await new Promise(r => setTimeout(r, 250));
            }
        }


        await this.rpcBlockService.saveBlock(blockHeight, JSON.stringify(blockTemplate));

        return blockTemplate;
    }

    public async getMiningInfo(): Promise<IMiningInfo> {
        try {
            return await this.callRpc<IMiningInfo>('getmininginfo');
        } catch (e) {
            console.error('Error getmininginfo', e.message);
            return null;
        }

    }

    public async getBlockchainInfo(): Promise<IBlockchainInfo | null> {
        try {
            return await this.callRpc<IBlockchainInfo>('getblockchaininfo');
        } catch (e) {
            console.error('Error getblockchaininfo', e.message);
            return null;
        }
    }

    /**
     * Difficulty-epoch progress / avg block time from local bitcoind headers.
     * Used by Umbrel / self-hosted dashboards (no mempool.space).
     */
    public async getDifficultyAdjustment(
        tipHeight?: number,
    ): Promise<DifficultyAdjustment | null> {
        const height =
            tipHeight ??
            (await this.getMiningInfo())?.blocks ??
            (await this.getBlockchainInfo())?.blocks;
        if (height == null || !Number.isFinite(height) || height < 1) {
            return null;
        }

        const cached = this.difficultyAdjustmentCache;
        if (
            cached &&
            cached.tipHeight === height &&
            Date.now() - cached.atMs < DIFFICULTY_ADJ_CACHE_MS
        ) {
            return cached.value;
        }

        try {
            const blocksInEpoch = height % EPOCH_BLOCK_LENGTH;
            const epochStartHeight = height - blocksInEpoch;
            const previousEpochStartHeight = epochStartHeight - EPOCH_BLOCK_LENGTH;

            const tip = await this.getHeaderBitsTime(height);
            const epochStart = await this.getHeaderBitsTime(epochStartHeight);
            if (!tip || !epochStart) {
                return null;
            }

            let previousEpochStart: BlockHeaderBitsTime | null = null;
            if (previousEpochStartHeight >= 0) {
                previousEpochStart = await this.getHeaderBitsTime(previousEpochStartHeight);
            }

            const value = calcDifficultyAdjustmentFromHeaders(
                tip,
                epochStart,
                previousEpochStart,
            );
            this.difficultyAdjustmentCache = {
                atMs: Date.now(),
                tipHeight: height,
                value,
            };
            return value;
        } catch (e) {
            console.error('Error getDifficultyAdjustment', (e as Error).message);
            return null;
        }
    }

    private async getHeaderBitsTime(height: number): Promise<BlockHeaderBitsTime | null> {
        const hash = await this.callRpc<string>('getblockhash', [height]);
        if (!hash) {
            return null;
        }
        const header = await this.callRpc<RpcBlockHeader>('getblockheader', [hash]);
        if (header?.time == null || header.bits == null) {
            return null;
        }
        return {
            height: header.height ?? height,
            time: Number(header.time),
            bits: parseBits(header.bits),
        };
    }

    public async SUBMIT_BLOCK(hexdata: string): Promise<string> {
        let response: string = 'unknown';
        // Keep a copy of the raw block on disk *before* the RPC call: if the node
        // hangs or the process dies, the block can still be resubmitted by hand.
        const archive = this.archiveRawBlock(hexdata);
        try {
            response = await this.submitBlockWithRetry(hexdata);
            if (response == null) {
                response = 'SUCCESS!';
            }
            console.log(`BLOCK SUBMISSION RESPONSE: ${response}`);
            console.log(hexdata);
            console.log(JSON.stringify(response));
        } catch (e) {
            const detail = (e as any)?.response?.data ?? (e as any)?.message ?? e;
            response = typeof detail === 'string' ? detail : JSON.stringify(detail);
            console.log(`BLOCK SUBMISSION RESPONSE ERROR: ${response}`);
        }
        try {
            if (archive.file) {
                fs.writeFileSync(archive.file + '.json', JSON.stringify({ time: new Date().toISOString(), hash: archive.hash, height: archive.height, response: String(response), coinbaseOutputs: archive.coinbaseOutputs }));
            }
            const event: BlockSubmittedEvent = { hash: archive.hash, height: archive.height, response: String(response), file: archive.file, coinbaseOutputs: archive.coinbaseOutputs, at: Date.now() };
            poolEvents.emit('blockSubmitted', event);
        } catch (e) {
            console.error('block submit event failed', (e as Error).message);
        }
        return response;

    }

    /** Writes DB/reward/blocks/<time>-<height>-<hash>.hex. Never throws. */
    private archiveRawBlock(hexdata: string): { file: string | null; hash: string | null; height: number | null; coinbaseOutputs: { address: string | null; value: number }[] } {
        let hash: string | null = null;
        let height: number | null = null;
        const coinbaseOutputs: { address: string | null; value: number }[] = [];
        try {
            const block = Block.fromHex(hexdata);
            hash = block.getId();
            const netName = String(this.configService.get('NETWORK') || 'mainnet').toLowerCase();
            const net = netName === 'regtest' ? networks.regtest : netName.startsWith('testnet') || netName === 'signet' ? networks.testnet : networks.bitcoin;
            for (const out of block.transactions?.[0]?.outs ?? []) {
                let addr: string | null = null;
                try { addr = bitcoinAddress.fromOutputScript(out.script, net); } catch { addr = null; }
                coinbaseOutputs.push({ address: addr, value: Number(out.value) });
            }
            // BIP34: coinbase scriptSig starts with the serialized height.
            const script = block.transactions?.[0]?.ins?.[0]?.script;
            if (script && script.length > 1) {
                const n = script[0];
                if (n >= 1 && n <= 4 && script.length > n) {
                    height = script.readUIntLE(1, n);
                }
            }
        } catch (e) {
            console.error('archiveRawBlock: cannot parse block', (e as Error).message);
        }
        try {
            const dir = path.join(this.configService.get('REWARD_SNAPSHOT_DIR') || './DB/reward', 'blocks');
            fs.mkdirSync(dir, { recursive: true });
            const stamp = new Date().toISOString().replace(/[:.]/g, '-');
            const file = path.join(dir, `${stamp}-${height ?? 'h'}-${hash ?? 'unparsed'}.hex`);
            fs.writeFileSync(file, hexdata + '\n');
            console.log(`raw block archived: ${file}`);
            return { file, hash, height, coinbaseOutputs };
        } catch (e) {
            console.error('archiveRawBlock: cannot write file', (e as Error).message);
            return { file: null, hash, height, coinbaseOutputs };
        }
    }

    /**
     * submitblock with its own long timeout. Retries only when the node did not answer (connection refused,
     * reset, timeout, 503): an answer from the node, accepted or rejected, is final. A block that went through
     * on a timed-out attempt comes back as « duplicate » on the next one.
     */
    private async submitBlockWithRetry(hexdata: string): Promise<string> {
        for (let attempt = 1; ; attempt++) {
            try {
                const response = await this.client.post('', {
                    jsonrpc: '1.0',
                    id: ++this.rpcRequestId,
                    method: 'submitblock',
                    params: [hexdata],
                }, { timeout: SUBMIT_BLOCK_TIMEOUT_MS });
                if (response.data.error != null) {
                    throw response.data.error;
                }
                return response.data.result;
            } catch (e) {
                const noAnswer = (e as any)?.isAxiosError === true && ((e as any).response == null || (e as any).response.status === 503);
                if (!noAnswer || attempt >= SUBMIT_BLOCK_ATTEMPTS) {
                    throw e;
                }
                console.error(`submitblock attempt ${attempt} got no answer from the node (${(e as any).code ?? (e as any).message}), retrying`);
                await new Promise(r => setTimeout(r, SUBMIT_BLOCK_RETRY_DELAY_MS));
            }
        }
    }

    private async callRpc<T>(method: string, params: unknown[] = []): Promise<T> {
        const response = await this.client.post('', {
            jsonrpc: '1.0',
            id: ++this.rpcRequestId,
            method,
            params
        });

        if (response.data.error != null) {
            throw response.data.error;
        }

        return response.data.result;
    }

    private buildRpcUrl(url: string, port: number): string {
        const normalizedUrl = /^https?:\/\//i.test(url) ? url : `http://${url}`;
        const rpcUrl = new URL(normalizedUrl);
        if (Number.isFinite(port) && port > 0) {
            rpcUrl.port = port.toString();
        }
        return rpcUrl.toString();
    }
}
