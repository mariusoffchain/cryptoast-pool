import * as bitcoinjs from 'bitcoinjs-lib';

import { LiveFeed } from './live-feed';

const NET = bitcoinjs.networks.regtest;
const A = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
const FALLBACK = 'bcrt1q6rhpng9evdsfnn833a4f4vej0asu6dk5srld6x';

function coinbaseJob() {
    const tx = new bitcoinjs.Transaction();
    tx.version = 2;
    tx.addInput(Buffer.alloc(32, 0), 0xffffffff, 0xffffffff);
    const height = bitcoinjs.script.number.encode(950_000);
    tx.ins[0].script = Buffer.concat([Buffer.from([height.length]), height, Buffer.from('Cryptoast'), Buffer.alloc(12, 0)]);
    tx.ins[0].witness = [Buffer.alloc(32, 0)];
    tx.addOutput(bitcoinjs.address.toOutputScript(A, NET), 250_000_000);
    tx.addOutput(bitcoinjs.address.toOutputScript(FALLBACK, NET), 62_500_000);
    tx.addOutput(bitcoinjs.script.compile([bitcoinjs.opcodes.OP_RETURN, Buffer.concat([Buffer.from('aa21a9ed', 'hex'), Buffer.alloc(32, 7)])]), 0);
    return { tx, job: { cloneCoinbaseTransaction: () => bitcoinjs.Transaction.fromBuffer(tx.toBuffer()) } as any };
}

function share(feed: LiveFeed, difficulty: number, sessionId = 's1') {
    feed.noteShare({
        protocol: 'v1', sessionId, address: A, worker: 'w', device: 'bitaxe',
        header: Buffer.alloc(80, 1), hash: Buffer.alloc(32, 2), difficulty, jobDifficulty: 1,
        block: false, jobVersion: 0x20000000, jobTime: 1_700_000_000,
    });
}

describe('LiveFeed', () => {

    it('cuts the coinbase into fields that rebuild the transaction a miner hashes', () => {
        const feed = new LiveFeed(NET);
        const { tx, job } = coinbaseJob();
        feed.noteJob('v1', job, 950_000);
        const c = feed.snapshot({ full: true, fallbackAddress: FALLBACK, shares: 10 }).coinbase;
        const f = c.fields;
        const rebuilt = f.version + f.inputCount + f.previousOutput + f.scriptLength + f.height + f.tag
            + '00'.repeat(f.extranonceBytes) + f.sequence + f.outputCount
            + c.outputs.map(o => o.valueHex + o.scriptLengthHex + o.scriptHex).join('') + f.locktime;
        // @ts-ignore non-witness serialization, the one coinb1 and coinb2 come from
        expect(rebuilt).toBe(tx.__toBuffer().toString('hex'));
        expect(f.tagText).toBe('Cryptoast');
        expect(c.outputs.map(o => o.role)).toEqual(['payout', 'fallback', 'witness']);
        expect(c.outputs[0].address).toBe(A);
        expect(c.outputsTotal).toBe(312_500_000);
    });

    it('truncates addresses and payout scripts unless full addresses are allowed', () => {
        const feed = new LiveFeed(NET);
        feed.noteJob('v2', coinbaseJob().job, 950_000);
        share(feed, 5);
        const snap = feed.snapshot({ full: false, fallbackAddress: FALLBACK, shares: 10 });
        expect(snap.coinbase.outputs[0].address).toBe(`${A.slice(0, 6)}…${A.slice(-4)}`);
        expect(snap.coinbase.outputs[0].scriptHex).toContain('…');
        expect(snap.coinbase.outputs[2].scriptHex).not.toContain('…');
        expect(snap.shares[0].address).toContain('…');
        expect(JSON.stringify(snap)).not.toContain(A);
    });

    it('keeps the best shares in order, per tip, and the last share of each machine', () => {
        const feed = new LiveFeed(NET);
        const tpl = { height: 10, previousBlockHash: 'aa', version: 1, bits: '1d00ffff', target: 'ff', time: 1, networkDifficulty: 1, transactions: [], keptTransactions: [], templateCoinbaseValue: 1, coinbaseValue: 1 };
        feed.noteTemplate({ ...tpl, clearJobs: true });
        for (const d of [3, 50, 7, 1, 20]) share(feed, d);
        share(feed, 2, 's2');
        let snap = feed.snapshot({ full: true, fallbackAddress: null, shares: 3 });
        expect(snap.best.map(s => s.difficulty)).toEqual([50, 20, 7, 3, 2, 1]);
        expect(snap.shares.map(s => s.difficulty)).toEqual([2, 20, 1]);
        expect(snap.machines).toHaveLength(2);
        expect(new Set(snap.machines.map(m => m.machineId)).size).toBe(2);
        expect(snap.machines[0].machineId).toMatch(/^[0-9a-f]{8}$/);
        expect(snap.shares[0].hash).toBe('02'.repeat(32));

        feed.noteTemplate({ ...tpl, height: 11, previousBlockHash: 'bb', clearJobs: true });
        snap = feed.snapshot({ full: true, fallbackAddress: null, shares: 3 });
        expect(snap.tips.map(t => t.height)).toEqual([10, 9]);
        expect(snap.bestOnTip).toEqual([]);
        expect(snap.best).toHaveLength(6);
    });

    it('never throws into the Stratum code', () => {
        const feed = new LiveFeed(NET);
        expect(() => feed.noteShare({ header: null } as any)).not.toThrow();
        expect(() => feed.noteTemplate(null as any)).not.toThrow();
    });
});
