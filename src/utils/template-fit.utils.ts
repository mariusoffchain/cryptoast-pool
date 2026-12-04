import { IBlockTemplateTx } from '../models/bitcoin-rpc/IBlockTemplate';

export const MAX_BLOCK_WEIGHT = 4_000_000;
export const MAX_BLOCK_SIGOPS_COST = 80_000;

// Largest standard output: P2TR or P2WSH, 8 (value) + 1 (script length) + 34 (script).
const MAX_OUTPUT_BYTES = 43;
// Witness commitment output: 8 + 1 + 38.
const COMMITMENT_OUTPUT_BYTES = 47;
// Version, input count, prevout, script length, scriptSig (100 bytes at most), sequence,
// output count varint (3 bytes above 252 outputs), locktime.
const COINBASE_FIXED_BYTES = 4 + 1 + 36 + 1 + 100 + 4 + 3 + 4;
// Segwit marker and flag, witness stack count, item length, 32-byte reserved value.
const COINBASE_WITNESS_WEIGHT = 2 + 1 + 1 + 32;
// Block header and transaction count varint.
const HEADER_WEIGHT = (80 + 3) * 4;
// MiningJob checks the final weight with the placeholder coinbase still in the block: keep room for it.
const PLACEHOLDER_COINBASE_WEIGHT = 400;
// A P2PKH output carries 1 legacy sigop, counted 4 times.
const MAX_OUTPUT_SIGOPS_COST = 4;

/** Weight and sigop cost of the heaviest coinbase the pool can build with `maxOutputs` payout outputs. */
export function coinbaseReserve(maxOutputs: number): { weight: number; sigops: number } {
    const outputs = Math.max(1, maxOutputs);
    const bytes = COINBASE_FIXED_BYTES + outputs * MAX_OUTPUT_BYTES + COMMITMENT_OUTPUT_BYTES;
    return { weight: bytes * 4 + COINBASE_WITNESS_WEIGHT + HEADER_WEIGHT + PLACEHOLDER_COINBASE_WEIGHT, sigops: outputs * MAX_OUTPUT_SIGOPS_COST };
}

/**
 * Bitcoin Core leaves only about 8 000 weight units for the coinbase (-blockreservedweight).
 * A coinbase that pays hundreds of addresses is heavier, and the block would be invalid.
 * Drop transactions from the end of the template until the heaviest possible coinbase fits.
 * Dropping from the end is safe: a transaction only depends on transactions listed before it.
 */
export function fitTemplateForCoinbase(transactions: IBlockTemplateTx[], coinbasevalue: number, maxOutputs: number) {
    const reserve = coinbaseReserve(maxOutputs);
    let weight = 0;
    let sigops = 0;
    for (const tx of transactions) {
        weight += tx.weight;
        sigops += tx.sigops;
    }
    let keep = transactions.length;
    let value = coinbasevalue;
    while (keep > 0 && (weight + reserve.weight > MAX_BLOCK_WEIGHT || sigops + reserve.sigops > MAX_BLOCK_SIGOPS_COST)) {
        const tx = transactions[--keep];
        weight -= tx.weight;
        sigops -= tx.sigops;
        value -= tx.fee;
    }
    return {
        transactions: keep === transactions.length ? transactions : transactions.slice(0, keep),
        coinbasevalue: value,
        dropped: transactions.length - keep,
        weight,
        sigops,
    };
}

/** Payout outputs the coinbase may carry, from the pool configuration. */
export function maxCoinbaseOutputs(env: NodeJS.ProcessEnv = process.env): number {
    if (String(env.REWARD_SPLIT_ENABLED).toLowerCase() !== 'true') {
        return 1;
    }
    const n = parseInt(env.REWARD_MAX_OUTPUTS || '250');
    return Number.isFinite(n) && n > 0 ? n : 250;
}
