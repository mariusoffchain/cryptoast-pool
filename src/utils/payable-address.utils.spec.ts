import * as bitcoinjs from 'bitcoinjs-lib';

import { computeSplit, validateOutputs } from '../reward/reward-split';
import { isPayableAddress, paymentScript } from './payable-address.utils';

const FALLBACK = 'bc1qz02ep22jlt4cm9kyp43529eh7e75p3uwzc3tsr';

describe('isPayableAddress', () => {
    it('accepts the address types the coinbase can pay', () => {
        for (const a of [
            FALLBACK,
            FALLBACK.toUpperCase(),
            'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3', // p2wsh
            'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr', // p2tr
            '1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', // p2pkh
            '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', // p2sh
        ]) {
            expect(isPayableAddress(a, 'mainnet')).toBe(true);
            expect(paymentScript(a, bitcoinjs.networks.bitcoin).length).toBeGreaterThan(0);
        }
    });

    it('refuses addresses the address library accepts but the script builder cannot encode', () => {
        for (const a of [
            'bc1pfeessrawgf', // pay-to-anchor
            'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', // other network
            'not-an-address',
            '',
        ]) {
            expect(isPayableAddress(a, 'mainnet')).toBe(false);
        }
    });

    it('keeps an unpayable address out of the split instead of breaking every job', () => {
        const config = { fallbackAddress: FALLBACK, network: 'mainnet' as const, minOutput: 2100, maxOutputs: 51 };
        const result = computeSplit(new Map([['bc1pfeessrawgf', 1000], ['1BvBMSEYstWetqTFn5Au4m4GFg7xJaNVN2', 1000]]), 314_000_000, config);
        expect(result.outputs.map(o => o.address)).not.toContain('bc1pfeessrawgf');
        expect(result.excluded).toEqual([expect.objectContaining({ address: 'bc1pfeessrawgf', reason: 'invalid-address' })]);
        expect(validateOutputs(result.outputs, 314_000_000, config).ok).toBe(true);
        for (const o of result.outputs) {
            expect(paymentScript(o.address, bitcoinjs.networks.bitcoin).length).toBeGreaterThan(0);
        }
    });
});
