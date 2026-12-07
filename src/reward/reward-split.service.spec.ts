import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { StratumV2Client } from '../models/StratumV2Client';
import { RewardSplitService } from './reward-split.service';

const FALLBACK = 'bcrt1quqdsdwwuujcrk95ur6wf6kwhjpajkmjmx8cy36';
const FALLBACK_PIN = 'c0fe6d02c2bd5f0ea6b5f5f6ce6a4f2d4f0d4f1c1d3b6d7c0f9b2a3b4c5d6e7f'; // wrong on purpose in 1 test
const MINER = 'bcrt1qsn57m9drscflq5nl76z6ny52hck5w4x5x00mg3';
const TESTNET = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx';

function makeService(env: Record<string, string>, repo: any = { find: async () => [], query: async () => undefined }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reward-spec-'));
    const config = {
        REWARD_SPLIT_ENABLED: 'true',
        NETWORK: 'regtest',
        REWARD_FALLBACK_ADDRESS: FALLBACK,
        REWARD_MIN_OUTPUT: '5000',
        REWARD_MAX_OUTPUTS: '250',
        REWARD_FORCE_FALLBACK_FILE: path.join(dir, 'FORCE_FALLBACK'),
        REWARD_SNAPSHOT_DIR: dir,
        REWARD_EXPORT_INTERVAL_SECONDS: '3600',
        ...env,
    };
    const configService = { get: (k: string) => config[k] } as any;
    const service = new RewardSplitService(configService, repo);
    return { service, dir, config };
}

describe('RewardSplitService window and guards', () => {
    const created: RewardSplitService[] = [];
    afterEach(async () => {
        for (const s of created.splice(0)) await s.onModuleDestroy();
    });

    it('refuses to start when the fallback pin does not match', async () => {
        const { service } = makeService({ REWARD_FALLBACK_ADDRESS_PIN: FALLBACK_PIN });
        await expect(service.onModuleInit()).rejects.toThrow(/PIN/);
    });

    it('refuses to start with a fallback address from another network', async () => {
        const { service } = makeService({ REWARD_FALLBACK_ADDRESS: TESTNET });
        await expect(service.onModuleInit()).rejects.toThrow(/not a valid regtest/);
    });

    it('ignores shares outside the window and falls back when nothing was recorded', async () => {
        const { service } = makeService({ REWARD_WINDOW_START: '2020-01-01T00:00:00Z', REWARD_WINDOW_END: '2020-01-02T00:00:00Z' });
        created.push(service);
        await service.onModuleInit();
        service.recordShare(MINER, 'w1', 'v1', 1000);
        expect(service.getStatus().participants).toBe(0);
        expect(service.getStatus().inWindow).toBe(false);
        const outputs = service.getPayouts(5_000_000_000, MINER);
        expect(outputs).toEqual([{ address: FALLBACK, value: 5_000_000_000 }]);
        expect(service.getStatus().mode).toBe('fallback');
        expect(service.getStatus().reason).toMatch(/outside window/);
    });

    it('records shares inside the window and splits', async () => {
        const start = new Date(Date.now() - 60_000).toISOString();
        const end = new Date(Date.now() + 60_000).toISOString();
        const { service } = makeService({ REWARD_WINDOW_START: start, REWARD_WINDOW_END: end });
        created.push(service);
        await service.onModuleInit();
        service.recordShare(MINER, 'w1', 'v1', 1000);
        service.recordShare(MINER.toUpperCase(), 'w2', 'v2', 1000); // same address, normalised
        expect(service.getStatus().participants).toBe(1);
        const outputs = service.getPayouts(5_000_000_000, MINER);
        expect(outputs).toEqual([{ address: MINER, value: 5_000_000_000 }]);
        expect(service.getStatus().mode).toBe('split');
        expect(service.getAddressStatus(MINER).workers.length).toBe(2);
    });

    it('keeps paying recorded shares after the window closes', async () => {
        const { service } = makeService({});
        created.push(service);
        await service.onModuleInit();
        service.recordShare(MINER, 'w1', 'v1', 50);
        (service as any).windowEnd = Date.now() - 1; // window closes
        service.recordShare(MINER, 'w1', 'v1', 50); // ignored
        expect(service.getStatus().totalWeight).toBe(50);
        const outputs = service.getPayouts(100_000, MINER);
        expect(outputs).toEqual([{ address: MINER, value: 100_000 }]);
    });

    it('honours the FORCE_FALLBACK file within 1 s', async () => {
        const { service, config } = makeService({});
        created.push(service);
        await service.onModuleInit();
        service.recordShare(MINER, 'w1', 'v1', 10);
        expect(service.getPayouts(100_000, MINER)[0].address).toBe(MINER);
        fs.writeFileSync(config.REWARD_FORCE_FALLBACK_FILE, '');
        await new Promise(r => setTimeout(r, 1100));
        const outputs = service.getPayouts(100_000, MINER);
        expect(outputs).toEqual([{ address: FALLBACK, value: 100_000 }]);
        expect(service.getStatus().forced).toBe(true);
        fs.unlinkSync(config.REWARD_FORCE_FALLBACK_FILE);
    });

    it('writes each ledger row once when a flush fails halfway', async () => {
        const written: Array<{ clientName: string; weight: number }> = [];
        let calls = 0;
        const repo = {
            find: async () => [],
            query: async (_sql: string, p: any[]) => {
                if (++calls === 2) throw new Error('SQLITE_BUSY');
                written.push({ clientName: p[1], weight: p[4] });
            },
        };
        const { service } = makeService({}, repo);
        created.push(service);
        await service.onModuleInit();
        service.recordShare(MINER, 'w1', 'v1', 100);
        service.recordShare(MINER, 'w2', 'v1', 200);
        service.recordShare(MINER, 'w3', 'v1', 300);
        const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await service.flush(); // w1 written, w2 fails, w3 not reached
        error.mockRestore();
        await service.flush();
        expect(written.sort((a, b) => a.weight - b.weight)).toEqual([
            { clientName: 'w1', weight: 100 },
            { clientName: 'w2', weight: 200 },
            { clientName: 'w3', weight: 300 },
        ]);
    });

    it('with a sliding window, only the last hours count and old buckets drop out', async () => {
        const other = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
        const now = Date.now();
        const old = now - 30 * 3_600_000;
        const recent = now - 3_600_000;
        const row = (address: string, bucket: number, weight: number) => ({ address, clientName: 'w1', protocol: 'v1', bucket, weight, count: 1, firstSeen: bucket, lastSeen: bucket + 1000 });
        const repo = { find: async () => [row(MINER, old, 900), row(other, recent, 100)], query: async () => undefined };
        const { service } = makeService({ REWARD_SLIDING_WINDOW_HOURS: '24' }, repo);
        created.push(service);
        await service.onModuleInit();
        // the 30-hour-old row is ignored at load
        expect(service.getStatus().participants).toBe(1);
        expect(service.getStatus().slidingWindowHours).toBe(24);
        expect(service.getAddressStatus(other).sharePercent).toBe(100);
        service.recordShare(MINER, 'w1', 'v1', 100);
        expect(service.getAddressStatus(MINER).sharePercent).toBe(50);
        // 23 h later the recent row of `other` is out, the share of MINER is still in
        service.prune(now + 23.5 * 3_600_000);
        expect(service.getStatus().participants).toBe(1);
        expect(service.getAddressStatus(MINER).sharePercent).toBe(100);
        expect(service.getAddressStatus(MINER).workers.length).toBe(1);
        // 25 h later nothing is left: the split falls back
        service.prune(now + 25 * 3_600_000);
        expect(service.getStatus().participants).toBe(0);
        expect(service.getPayouts(5_000_000_000, MINER)).toEqual([{ address: FALLBACK, value: 5_000_000_000 }]);
    });

    it('without a sliding window, every share since the start keeps counting', async () => {
        const old = Date.now() - 30 * 3_600_000;
        const repo = { find: async () => [{ address: MINER, clientName: 'w1', protocol: 'v1', bucket: old, weight: 900, count: 1, firstSeen: old, lastSeen: old }], query: async () => undefined };
        const { service } = makeService({}, repo);
        created.push(service);
        await service.onModuleInit();
        service.prune(Date.now() + 100 * 3_600_000);
        expect(service.getStatus().participants).toBe(1);
        expect(service.getStatus().slidingWindowHours).toBe(null);
    });

    it('rejects an invalid window date at construction', () => {
        expect(() => makeService({ REWARD_WINDOW_START: 'not-a-date' })).toThrow(/Invalid date/);
    });
});

describe('StratumV2Client address validation', () => {
    const isValid = (network: string, address: string) => {
        const client = Object.create(StratumV2Client.prototype);
        client.configService = { get: (k: string) => (k === 'NETWORK' ? network : undefined) };
        return (client as any).isValidAddress(address);
    };

    it('accepts an address of the configured network', () => {
        expect(isValid('regtest', MINER)).toBe(true);
        expect(isValid('testnet', TESTNET)).toBe(true);
    });

    it('refuses an address of another network or garbage', () => {
        expect(isValid('regtest', TESTNET)).toBe(false);
        expect(isValid('mainnet', MINER)).toBe(false);
        expect(isValid('mainnet', 'bc1qgarbage')).toBe(false);
        expect(isValid('mainnet', '')).toBe(false);
    });
});

describe('RewardSplitService block settlement and exports', () => {
    const { poolEvents } = require('./pool-events');
    const A = 'bcrt1qsn57m9drscflq5nl76z6ny52hck5w4x5x00mg3';
    const B = 'bcrt1quajperm67xnqgjpp6hatzk5q4f42w4l69dhe2u';
    const C = 'bcrt1qhp35ztuauch6upclzpwft0gyndy5zswydvjxve';
    const created: RewardSplitService[] = [];
    afterEach(async () => {
        for (const s of created.splice(0)) await s.onModuleDestroy();
    });
    const settlements = (dir: string) => {
        const blocks = path.join(dir, 'blocks');
        return fs.existsSync(blocks) ? fs.readdirSync(blocks).filter(f => f.startsWith('settlement-')).map(f => JSON.parse(fs.readFileSync(path.join(blocks, f), 'utf8'))) : [];
    };

    it('writes who was paid in the block and who is still owed, from the split of that block', async () => {
        // 3 outputs = 2 miners + the fallback: the smallest of the 3 miners is paid by hand
        const { service, dir } = makeService({ REWARD_MAX_OUTPUTS: '3', REWARD_MIN_OUTPUT: '1' });
        created.push(service);
        await service.onModuleInit();
        service.recordShare(A, 'w', 'v1', 600);
        service.recordShare(B, 'w', 'v1', 300);
        service.recordShare(C, 'w', 'v1', 100);
        const outputs = service.getPayouts(1_000_000, A);
        expect(outputs.map(o => o.address).sort()).toEqual([A, B, FALLBACK].sort());

        // the ledger moves on after the job was sent: a newcomer must not appear in the settlement of this block
        service.recordShare('bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85', 'late', 'v1', 5000);
        service.getPayouts(1_000_500, A);

        poolEvents.emit('blockSubmitted', { hash: 'ab'.repeat(32), height: 123, response: 'SUCCESS!', file: null, at: Date.now(), coinbaseOutputs: [...outputs, { address: null, value: 0 }] });
        const [s] = settlements(dir);
        expect(s.matched).toBe(true);
        expect(s.coinbaseValue).toBe(1_000_000);
        expect(s.paidInBlock.map(o => o.address).sort()).toEqual([A, B, FALLBACK].sort());
        const byAddress = Object.fromEntries(s.entitlements.map(x => [x.address, x]));
        expect(byAddress[A]).toMatchObject({ entitled: 600_000, paidInBlock: 600_000, owed: 0, settle: 'paid-in-block' });
        expect(byAddress[C]).toMatchObject({ entitled: 100_000, paidInBlock: 0, owed: 100_000, settle: 'pay-by-hand' });
        expect(s.entitlements).toHaveLength(3);
        expect(s.owedTotal).toBe(100_000);
        expect(s.fallbackOutput).toBe(100_000);
        expect(s.ledgerAtSubmission.totals).toHaveLength(4);
    });

    it('says so when the coinbase matches no recent split', async () => {
        const { service, dir } = makeService({});
        created.push(service);
        await service.onModuleInit();
        service.recordShare(A, 'w', 'v1', 600);
        poolEvents.emit('blockSubmitted', { hash: 'cd'.repeat(32), height: 124, response: 'SUCCESS!', file: null, at: Date.now(), coinbaseOutputs: [{ address: FALLBACK, value: 1_000_000 }] });
        const [s] = settlements(dir);
        expect(s.matched).toBe(false);
        expect(s.entitlements).toEqual([expect.objectContaining({ address: A, entitled: 1_000_000, paidInBlock: 0, owed: 1_000_000, settle: 'pay-by-hand' })]);
        expect(s.ledgerAtSubmission.totals).toEqual([{ address: A, weight: 600 }]);
    });

    it('lists everybody as owed when the block was mined in fallback mode', async () => {
        const { service, dir, config } = makeService({ REWARD_MIN_OUTPUT: '1' });
        created.push(service);
        await service.onModuleInit();
        service.recordShare(A, 'w', 'v1', 750);
        service.recordShare(B, 'w', 'v1', 250);
        fs.writeFileSync(config.REWARD_FORCE_FALLBACK_FILE, '');
        const outputs = service.getPayouts(100_000, A);
        expect(outputs).toEqual([{ address: FALLBACK, value: 100_000 }]);
        poolEvents.emit('blockSubmitted', { hash: 'ef'.repeat(32), height: 125, response: 'SUCCESS!', file: null, at: Date.now(), coinbaseOutputs: outputs });
        const [s] = settlements(dir);
        expect(s.matched).toBe(true);
        expect(s.mode).toBe('fallback');
        expect(s.owedTotal).toBe(100_000);
        expect(s.entitlements.map(x => [x.address, x.owed, x.settle])).toEqual([[A, 75_000, 'pay-by-hand'], [B, 25_000, 'pay-by-hand']]);
    });

    it('waits for a write in progress and writes what arrived meanwhile before stopping', async () => {
        const written: number[] = [];
        let release: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const repo = {
            find: async () => [],
            query: async (_sql: string, params: any[]) => { if (written.length === 0) { await gate; } written.push(params[4]); },
        };
        const { service } = makeService({}, repo);
        await service.onModuleInit();
        service.recordShare(A, 'w', 'v1', 100);
        const first = service.flush();
        service.recordShare(B, 'w', 'v1', 200);
        const stopping = service.onModuleDestroy();
        release();
        await Promise.all([first, stopping]);
        expect(written.sort()).toEqual([100, 200]);
    });

    it('writes worker names so that they cannot shift the columns of ledger.csv', async () => {
        const { service, dir } = makeService({});
        created.push(service);
        await service.onModuleInit();
        service.recordShare(A, 'w",v1,999999999999,1,x,y,"', 'v1', 10);
        await service.exportAll();
        const line = fs.readFileSync(path.join(dir, 'ledger.csv'), 'utf8').trim().split('\n')[1];
        expect(line.startsWith(`${A},"w"",v1,999999999999,1,x,y,""",v1,10,1,`)).toBe(true);
    });
});
