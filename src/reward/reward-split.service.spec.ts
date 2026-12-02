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
