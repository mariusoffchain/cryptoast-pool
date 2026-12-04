import { AddressType, getAddressInfo, validate } from 'bitcoin-address-validation';
import * as bitcoinjs from 'bitcoinjs-lib';
import * as ecc from 'tiny-secp256k1';

// Taproot scripts need the curve library. Idempotent, also done in main.ts.
bitcoinjs.initEccLib(ecc);

export function bitcoinjsNetwork(name: string): bitcoinjs.networks.Network {
    if (name === 'regtest') {
        return bitcoinjs.networks.regtest;
    }
    if (name === 'testnet' || name === 'signet') {
        return bitcoinjs.networks.testnet;
    }
    return bitcoinjs.networks.bitcoin;
}

/** Output script of a payout address, or an empty buffer for a type the pool does not pay. Throws on a malformed address. */
export function paymentScript(address: string, network: bitcoinjs.networks.Network): Buffer {
    switch (getAddressInfo(address).type) {
        case AddressType.p2wpkh:
            return bitcoinjs.payments.p2wpkh({ address, network }).output;
        case AddressType.p2pkh:
            return bitcoinjs.payments.p2pkh({ address, network }).output;
        case AddressType.p2sh:
            return bitcoinjs.payments.p2sh({ address, network }).output;
        case AddressType.p2tr:
            return bitcoinjs.payments.p2tr({ address, network }).output;
        case AddressType.p2wsh:
            return bitcoinjs.payments.p2wsh({ address, network }).output;
        default:
            return Buffer.alloc(0);
    }
}

/**
 * True only if the coinbase can really pay this address. The address library alone accepts shapes
 * (pay-to-anchor, taproot keys off the curve, witness programs of odd lengths) that make the script
 * builder throw, and one such address in the payout list would stop job creation for every miner.
 */
export function isPayableAddress(address: string, networkName: string): boolean {
    try {
        if (typeof address !== 'string' || !validate(address, networkName as any)) {
            return false;
        }
        const script = paymentScript(address, bitcoinjsNetwork(networkName));
        return script != null && script.length > 0;
    } catch {
        return false;
    }
}
