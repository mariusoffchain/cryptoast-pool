import { isPayableAddress } from '../utils/payable-address.utils';

/**
 * Pure reward-split logic for the Cryptoast 24 h live.
 *
 * Rule (decided 2026-10-14): 100 % of the coinbase value is split pro rata
 * to the work each address contributed (sum of accepted share difficulty).
 * Whatever cannot be paid inside the coinbase (below the minimum output,
 * beyond the output cap, rounding remainder) goes to the fallback address.
 * The operator then donates what was below the minimum and pays by hand
 * what was beyond the cap, from the ledger.
 *
 * Everything here is deterministic and uses integer sats (BigInt) so that a
 * manual recomputation from the exported ledger yields the exact same list.
 */

export type RewardNetwork = 'mainnet' | 'testnet' | 'regtest';

export interface SplitConfig {
    fallbackAddress: string;
    network: RewardNetwork;
    /** Smallest coinbase output paid to a participant, in sats. */
    minOutput: number;
    /** Hard cap on coinbase outputs, fallback included. */
    maxOutputs: number;
}

export interface PayoutOutput {
    address: string;
    /** sats */
    value: number;
}

export interface ExcludedParticipant {
    address: string;
    weight: number;
    reason: 'invalid-address' | 'below-min-output' | 'over-max-outputs';
    /** sats that would have been paid in-coinbase and now sit on the fallback */
    owed: number;
}

export interface SplitResult {
    mode: 'split' | 'fallback';
    reason?: string;
    outputs: PayoutOutput[];
    /** total sats on the fallback output (remainder + owed to excluded) */
    fallbackValue: number;
    totalWeight: number;
    paidParticipants: number;
    excluded: ExcludedParticipant[];
}

/** Weights are scaled to integers before BigInt math. 1e6 keeps 6 decimals of difficulty. */
const WEIGHT_SCALE = 1_000_000;

export function isValidAddressForNetwork(address: string, network: RewardNetwork): boolean {
    return isPayableAddress(address, network);
}

export function assertSplitConfig(config: SplitConfig): void {
    if (!isValidAddressForNetwork(config.fallbackAddress, config.network)) {
        throw new Error(`Fallback address is not valid for ${config.network}: ${config.fallbackAddress}`);
    }
    if (!Number.isInteger(config.minOutput) || config.minOutput < 0) {
        throw new Error(`minOutput must be a non-negative integer, got ${config.minOutput}`);
    }
    if (!Number.isInteger(config.maxOutputs) || config.maxOutputs < 1) {
        throw new Error(`maxOutputs must be >= 1, got ${config.maxOutputs}`);
    }
}

/** The safe path: everything to the fallback address. Never throws on bad weights. */
export function fallbackOnly(coinbaseValue: number, config: SplitConfig, reason: string): SplitResult {
    return {
        mode: 'fallback',
        reason,
        outputs: [{ address: config.fallbackAddress, value: coinbaseValue }],
        fallbackValue: coinbaseValue,
        totalWeight: 0,
        paidParticipants: 0,
        excluded: [],
    };
}

/**
 * @param weights address -> cumulative accepted share difficulty during the live window
 * @param coinbaseValue block subsidy + fees, in sats (from getblocktemplate)
 */
export function computeSplit(weights: Map<string, number>, coinbaseValue: number, config: SplitConfig): SplitResult {
    assertSplitConfig(config);
    if (!Number.isInteger(coinbaseValue) || coinbaseValue <= 0) {
        throw new Error(`coinbaseValue must be a positive integer, got ${coinbaseValue}`);
    }

    const excluded: ExcludedParticipant[] = [];
    const valid: { address: string; weight: bigint; rawWeight: number }[] = [];

    for (const [address, rawWeight] of weights) {
        if (!Number.isFinite(rawWeight) || rawWeight <= 0) {
            continue;
        }
        if (!isValidAddressForNetwork(address, config.network)) {
            excluded.push({ address, weight: rawWeight, reason: 'invalid-address', owed: 0 });
            continue;
        }
        valid.push({ address, weight: BigInt(Math.round(rawWeight * WEIGHT_SCALE)), rawWeight });
    }

    const totalWeight = valid.reduce((acc, p) => acc + p.weight, 0n);
    if (totalWeight === 0n) {
        return fallbackOnly(coinbaseValue, config, 'no-shares');
    }

    const reward = BigInt(coinbaseValue);
    const amounts = valid
        .map(p => ({ address: p.address, rawWeight: p.rawWeight, value: (p.weight * reward) / totalWeight }))
        // Deterministic order: largest first, then address for ties.
        .sort((a, b) => (a.value === b.value ? (a.address < b.address ? -1 : 1) : (a.value > b.value ? -1 : 1)));

    // One slot is always reserved for the fallback output.
    const participantSlots = config.maxOutputs - 1;
    const minOutput = BigInt(config.minOutput);

    const paid: PayoutOutput[] = [];
    let fallbackValue = reward;

    for (const entry of amounts) {
        if (entry.address === config.fallbackAddress) {
            // The operator's own miners are paid through the fallback output.
            continue;
        }
        if (entry.value < minOutput) {
            excluded.push({ address: entry.address, weight: entry.rawWeight, reason: 'below-min-output', owed: Number(entry.value) });
            continue;
        }
        if (paid.length >= participantSlots) {
            excluded.push({ address: entry.address, weight: entry.rawWeight, reason: 'over-max-outputs', owed: Number(entry.value) });
            continue;
        }
        paid.push({ address: entry.address, value: Number(entry.value) });
        fallbackValue -= entry.value;
    }

    const outputs: PayoutOutput[] = [...paid];
    if (fallbackValue > 0n) {
        outputs.push({ address: config.fallbackAddress, value: Number(fallbackValue) });
    }

    const result: SplitResult = {
        mode: 'split',
        outputs,
        fallbackValue: Number(fallbackValue),
        totalWeight: Number(totalWeight) / WEIGHT_SCALE,
        paidParticipants: paid.length,
        excluded,
    };

    const check = validateOutputs(result.outputs, coinbaseValue, config);
    if (!check.ok) {
        // Should be unreachable; kept as a belt-and-braces guard before any job is built.
        return fallbackOnly(coinbaseValue, config, `self-check failed: ${check.reason}`);
    }
    return result;
}

/** Final gate run on every output list before it reaches MiningJob. */
export function validateOutputs(outputs: PayoutOutput[], coinbaseValue: number, config: SplitConfig): { ok: boolean; reason?: string } {
    if (outputs.length === 0) {
        return { ok: false, reason: 'no outputs' };
    }
    if (outputs.length > config.maxOutputs) {
        return { ok: false, reason: `${outputs.length} outputs > max ${config.maxOutputs}` };
    }
    const seen = new Set<string>();
    let sum = 0n;
    for (const out of outputs) {
        if (!Number.isInteger(out.value) || out.value <= 0) {
            return { ok: false, reason: `non-positive or non-integer value for ${out.address}` };
        }
        if (!isValidAddressForNetwork(out.address, config.network)) {
            return { ok: false, reason: `invalid ${config.network} address ${out.address}` };
        }
        if (seen.has(out.address)) {
            return { ok: false, reason: `duplicate output for ${out.address}` };
        }
        seen.add(out.address);
        if (out.address !== config.fallbackAddress && out.value < config.minOutput) {
            return { ok: false, reason: `output ${out.value} below minOutput for ${out.address}` };
        }
        sum += BigInt(out.value);
    }
    if (sum !== BigInt(coinbaseValue)) {
        return { ok: false, reason: `outputs sum ${sum} != coinbaseValue ${coinbaseValue}` };
    }
    return { ok: true };
}

export interface Entitlement {
    address: string;
    weight: number;
    /** sats this address is due for a reward of `coinbaseValue`, with the pro rata of computeSplit */
    entitled: number;
    /** false: the address cannot be written in a transaction, and is left out of the pro rata like in computeSplit */
    payable: boolean;
}

/**
 * What each address of a ledger is due for a given reward, whatever was or was not paid in the block.
 * Same integer pro rata and same order as computeSplit, so that the amounts match the outputs of a split.
 */
export function entitlementsOf(weights: Iterable<[string, number]>, coinbaseValue: number, config: SplitConfig): Entitlement[] {
    const rows: { address: string; rawWeight: number; weight: bigint; payable: boolean }[] = [];
    for (const [address, rawWeight] of weights) {
        if (!Number.isFinite(rawWeight) || rawWeight <= 0) {
            continue;
        }
        const payable = isValidAddressForNetwork(address, config.network);
        rows.push({ address, rawWeight, weight: payable ? BigInt(Math.round(rawWeight * WEIGHT_SCALE)) : 0n, payable });
    }
    const totalWeight = rows.reduce((acc, r) => acc + r.weight, 0n);
    const reward = BigInt(Math.max(0, Math.floor(coinbaseValue)));
    return rows
        .map(r => ({ address: r.address, weight: r.rawWeight, entitled: totalWeight > 0n ? Number((r.weight * reward) / totalWeight) : 0, payable: r.payable }))
        .sort((a, b) => (a.entitled === b.entitled ? (a.address < b.address ? -1 : 1) : b.entitled - a.entitled));
}
