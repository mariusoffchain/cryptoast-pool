import { coinbaseReserve, fitTemplateForCoinbase, MAX_BLOCK_WEIGHT, maxCoinbaseOutputs } from './template-fit.utils';

const tx = (weight: number, fee: number, sigops = 4) => ({ data: '', txid: '', hash: '', depends: [], weight, fee, sigops });

describe('fitTemplateForCoinbase', () => {
    it('keeps a template that leaves enough room', () => {
        const txs = [tx(1000, 10), tx(1000, 10)];
        const fit = fitTemplateForCoinbase(txs, 312_500_020, 250);
        expect(fit.dropped).toBe(0);
        expect(fit.transactions).toBe(txs);
        expect(fit.coinbasevalue).toBe(312_500_020);
    });

    it('drops the last transactions of a full template and their fees', () => {
        // Bitcoin Core fills the block up to 4 000 000 - 8 000 weight units.
        const txs = Array.from({ length: 998 }, () => tx(4000, 100));
        const fit = fitTemplateForCoinbase(txs, 312_500_000 + 998 * 100, 250);
        const reserve = coinbaseReserve(250).weight;
        const expectedDropped = Math.ceil((998 * 4000 + reserve - MAX_BLOCK_WEIGHT) / 4000);
        expect(fit.dropped).toBe(expectedDropped);
        expect(fit.transactions).toEqual(txs.slice(0, 998 - expectedDropped));
        expect(fit.coinbasevalue).toBe(312_500_000 + (998 - expectedDropped) * 100);
        expect(fit.weight + reserve).toBeLessThanOrEqual(MAX_BLOCK_WEIGHT);
    });

    it('also respects the sigop limit', () => {
        const txs = Array.from({ length: 10 }, () => tx(100, 1, 8000));
        const fit = fitTemplateForCoinbase(txs, 1000, 250);
        expect(fit.sigops + coinbaseReserve(250).sigops).toBeLessThanOrEqual(80_000);
        expect(fit.dropped).toBe(1);
    });

    it('reserves more than a real 250-output taproot coinbase weighs', () => {
        // 4 + 1 + 36 + 1 + 47 (height, identifier, extranonce) + 4 + 1 + 250 * 43 + 47 + 4 bytes, plus 36 of witness.
        const real = (4 + 1 + 36 + 1 + 47 + 4 + 1 + 250 * 43 + 47 + 4) * 4 + 36;
        expect(coinbaseReserve(250).weight).toBeGreaterThan(real + 332);
    });
});

describe('maxCoinbaseOutputs', () => {
    it('is 1 when the split is off', () => {
        expect(maxCoinbaseOutputs({ REWARD_SPLIT_ENABLED: 'false' } as any)).toBe(1);
    });
    it('follows REWARD_MAX_OUTPUTS', () => {
        expect(maxCoinbaseOutputs({ REWARD_SPLIT_ENABLED: 'true', REWARD_MAX_OUTPUTS: '400' } as any)).toBe(400);
    });
});
