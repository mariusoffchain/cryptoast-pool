import { computeSplit, fallbackOnly, SplitConfig, validateOutputs } from './reward-split';

// regtest bech32 addresses (bcrt1...)
const FALLBACK = 'bcrt1quqdsdwwuujcrk95ur6wf6kwhjpajkmjmx8cy36'; // p2wpkh
const A = 'bcrt1qft5p2uhsdcdc3l2ua4ap5qqfg4pjaqlp250x7us7a8qqhrxrxfsqseac85'; // p2wsh
const B = 'bcrt1qsn57m9drscflq5nl76z6ny52hck5w4x5x00mg3'; // p2wpkh
const C = 'bcrt1pgu9p5wepdayc9gdpgy0zun80cwtymz560avtsg3wrvucn8wvtpmse7dew0'; // p2tr
const MAINNET = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';

const config: SplitConfig = {
    fallbackAddress: FALLBACK,
    network: 'regtest',
    minOutput: 5000,
    maxOutputs: 250,
};

const REWARD = 312_500_000 + 12_345; // subsidy + fees

describe('computeSplit', () => {
    it('pays pro rata and sends the rounding remainder to the fallback', () => {
        const weights = new Map([[A, 1], [B, 1], [C, 1]]);
        const r = computeSplit(weights, REWARD, config);
        expect(r.mode).toBe('split');
        expect(r.outputs.length).toBe(4);
        const sum = r.outputs.reduce((s, o) => s + o.value, 0);
        expect(sum).toBe(REWARD);
        const each = Math.floor(REWARD / 3);
        expect(r.outputs.filter(o => o.address !== FALLBACK).every(o => o.value === each)).toBe(true);
        expect(r.fallbackValue).toBe(REWARD - 3 * each);
        expect(r.paidParticipants).toBe(3);
    });

    it('is deterministic and ordered largest first, address as tie-break', () => {
        const weights = new Map([[C, 5], [A, 5], [B, 90]]);
        const r1 = computeSplit(weights, REWARD, config);
        const r2 = computeSplit(new Map([...weights].reverse()), REWARD, config);
        expect(r1).toEqual(r2);
        expect(r1.outputs[0].address).toBe(B);
        expect(r1.outputs[1].address).toBe(C); // 'bcrt1p…' sorts before 'bcrt1q…'
        expect(r1.outputs[2].address).toBe(A);
    });

    it('weights by difficulty, not by count (1 % of work = 1 % of reward)', () => {
        const weights = new Map([[A, 99], [B, 1]]);
        const r = computeSplit(weights, 100_000_000, config);
        expect(r.outputs.find(o => o.address === A).value).toBe(99_000_000);
        expect(r.outputs.find(o => o.address === B).value).toBe(1_000_000);
        expect(r.outputs.find(o => o.address === FALLBACK)).toBeUndefined();
        expect(r.fallbackValue).toBe(0);
    });

    it('falls back entirely when nobody has shares', () => {
        const r = computeSplit(new Map(), REWARD, config);
        expect(r.mode).toBe('fallback');
        expect(r.reason).toBe('no-shares');
        expect(r.outputs).toEqual([{ address: FALLBACK, value: REWARD }]);
    });

    it('excludes below-minimum participants and keeps their sats on the fallback', () => {
        const weights = new Map([[A, 1_000_000], [B, 1]]);
        const r = computeSplit(weights, 1_000_000_000, config);
        expect(r.outputs.map(o => o.address)).toEqual([A, FALLBACK]);
        expect(r.excluded).toEqual([{ address: B, weight: 1, reason: 'below-min-output', owed: 999 }]);
        expect(r.fallbackValue).toBe(1_000_000_000 - r.outputs[0].value);
    });

    it('caps the number of outputs, reserving one slot for the fallback', () => {
        const weights = new Map([[A, 3], [B, 2], [C, 1]]);
        const r = computeSplit(weights, REWARD, { ...config, maxOutputs: 3 });
        expect(r.outputs.length).toBe(3);
        expect(r.outputs.map(o => o.address)).toEqual([A, B, FALLBACK]);
        expect(r.excluded[0]).toMatchObject({ address: C, reason: 'over-max-outputs' });
        expect(r.outputs.reduce((s, o) => s + o.value, 0)).toBe(REWARD);
    });

    it('ignores addresses from another network and never pays them', () => {
        const weights = new Map([[A, 1], [MAINNET, 1]]);
        const r = computeSplit(weights, REWARD, config);
        expect(r.outputs.map(o => o.address)).toEqual([A]);
        expect(r.outputs[0].value).toBe(REWARD);
        expect(r.excluded[0]).toMatchObject({ address: MAINNET, reason: 'invalid-address' });
    });

    it('merges the operator address into the fallback output', () => {
        const weights = new Map([[A, 1], [FALLBACK, 1]]);
        const r = computeSplit(weights, 1_000_000, config);
        expect(r.outputs).toEqual([
            { address: A, value: 500_000 },
            { address: FALLBACK, value: 500_000 },
        ]);
    });

    it('ignores zero, negative and NaN weights', () => {
        const weights = new Map([[A, 0], [B, -5], [C, NaN]]);
        expect(computeSplit(weights, REWARD, config).mode).toBe('fallback');
    });

    it('does not lose precision on large weights (BigInt path)', () => {
        const weights = new Map([[A, 1e12 + 1], [B, 1e12]]);
        const r = computeSplit(weights, REWARD, config);
        expect(r.outputs.reduce((s, o) => s + o.value, 0)).toBe(REWARD);
        expect(r.outputs[0].value).toBeGreaterThanOrEqual(r.outputs[1].value);
    });

    it('refuses a fallback address from the wrong network', () => {
        expect(() => computeSplit(new Map(), REWARD, { ...config, fallbackAddress: MAINNET })).toThrow(/Fallback address/);
    });

    it('refuses a non-integer coinbase value', () => {
        expect(() => computeSplit(new Map(), 1.5, config)).toThrow(/coinbaseValue/);
    });
});

describe('validateOutputs', () => {
    it('accepts a correct list', () => {
        expect(validateOutputs([{ address: A, value: 1 }, { address: FALLBACK, value: REWARD - 1 }], REWARD, { ...config, minOutput: 1 }).ok).toBe(true);
    });
    it('rejects a sum above the coinbase value', () => {
        expect(validateOutputs([{ address: FALLBACK, value: REWARD + 1 }], REWARD, config).ok).toBe(false);
    });
    it('rejects a sum below the coinbase value', () => {
        expect(validateOutputs([{ address: FALLBACK, value: REWARD - 1 }], REWARD, config).ok).toBe(false);
    });
    it('rejects duplicates, wrong network, too many outputs, dust', () => {
        expect(validateOutputs([{ address: A, value: 1 }, { address: A, value: REWARD - 1 }], REWARD, { ...config, minOutput: 1 }).ok).toBe(false);
        expect(validateOutputs([{ address: MAINNET, value: REWARD }], REWARD, config).ok).toBe(false);
        expect(validateOutputs([{ address: A, value: 1 }, { address: FALLBACK, value: REWARD - 1 }], REWARD, { ...config, minOutput: 1, maxOutputs: 1 }).ok).toBe(false);
        expect(validateOutputs([{ address: A, value: 10 }, { address: FALLBACK, value: REWARD - 10 }], REWARD, config).ok).toBe(false);
    });
    it('fallbackOnly always validates', () => {
        const r = fallbackOnly(REWARD, config, 'test');
        expect(validateOutputs(r.outputs, REWARD, config).ok).toBe(true);
    });
});
