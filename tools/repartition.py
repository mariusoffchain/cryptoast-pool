#!/usr/bin/env python3
"""
Manual redistribution for the Cryptoast live pool.

Recomputes the reward split from the exported ledger with the exact same rule
as the pool (pool/src/reward/reward-split.ts) and writes a "send to many" CSV
for Sparrow. Used when the block was paid 100 % to the fallback address (--out),
and to settle what stayed on the fallback address for participants left out of
the coinbase (--out-excluded): shares beyond the output cap are paid by hand,
shares below the minimum output are added up for 1 donation.

Usage
  python3 repartition.py --totals DB/reward/totals.json --amount 312500000 \
      --fallback bc1q... --network mainnet --out payouts.csv
  python3 repartition.py --ledger DB/reward/ledger.csv ...      (same, from the CSV)
  python3 repartition.py --totals ... --compare DB/reward/current.json
      → recomputes with current.json's coinbaseValue and checks the lists match
  python3 repartition.py --totals ... --compare DB/reward/current.json --out-excluded exclus.csv
      → after a block paid by the coinbase: who is still owed, and the donation total

Notes
  --amount is the total to distribute in sats, i.e. what landed on the fallback
  address minus the mining fee you will pay (Sparrow does not subtract the fee
  from many outputs). The fallback share itself is never written to the CSV:
  it simply stays in the wallet as change.
  --unit btc (default) writes amounts with 8 decimals; --unit sats writes
  integers. Set Sparrow's display unit accordingly and check the total shown
  by Sparrow against the total printed here BEFORE signing.
"""
import argparse
import csv
import hashlib
import json
import math
import sys

WEIGHT_SCALE = 1_000_000

# ---------------------------------------------------------------- addresses

BECH32_CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
HRP = {"mainnet": "bc", "testnet": "tb", "regtest": "bcrt"}
BASE58_PREFIXES = {"mainnet": {0, 5}, "testnet": {111, 196}, "regtest": {111, 196}}


def _bech32_polymod(values):
    gen = [0x3B6A57B2, 0x26508E6D, 0x1EA119FA, 0x3D4233DD, 0x2A1462B3]
    chk = 1
    for v in values:
        b = chk >> 25
        chk = ((chk & 0x1FFFFFF) << 5) ^ v
        for i in range(5):
            chk ^= gen[i] if ((b >> i) & 1) else 0
    return chk


def _bech32_hrp_expand(hrp):
    return [ord(x) >> 5 for x in hrp] + [0] + [ord(x) & 31 for x in hrp]


def _convertbits(data, frombits, tobits, pad=True):
    acc, bits, ret = 0, 0, []
    maxv = (1 << tobits) - 1
    for value in data:
        acc = (acc << frombits) | value
        bits += frombits
        while bits >= tobits:
            bits -= tobits
            ret.append((acc >> bits) & maxv)
    if pad:
        if bits:
            ret.append((acc << (tobits - bits)) & maxv)
    elif bits >= frombits or ((acc << (tobits - bits)) & maxv):
        return None
    return ret


def _valid_bech32(address, hrp_expected):
    if address != address.lower() and address != address.upper():
        return False
    address = address.lower()
    pos = address.rfind("1")
    if pos < 1 or pos + 7 > len(address) or len(address) > 90:
        return False
    hrp, data = address[:pos], address[pos + 1:]
    if hrp != hrp_expected or any(c not in BECH32_CHARSET for c in data):
        return False
    values = [BECH32_CHARSET.index(c) for c in data]
    const = _bech32_polymod(_bech32_hrp_expand(hrp) + values)
    witver = values[0]
    if witver > 16:
        return False
    if witver == 0 and const != 1:
        return False
    if witver != 0 and const != 0x2BC830A3:  # bech32m
        return False
    prog = _convertbits(values[1:-6], 5, 8, False)
    if prog is None or len(prog) < 2 or len(prog) > 40:
        return False
    if witver == 0 and len(prog) not in (20, 32):
        return False
    return True


def _valid_base58(address, prefixes):
    n = 0
    for c in address:
        if c not in BASE58_ALPHABET:
            return False
        n = n * 58 + BASE58_ALPHABET.index(c)
    raw = n.to_bytes(25, "big") if n < (1 << 200) else None
    if raw is None:
        return False
    pad = len(address) - len(address.lstrip("1"))
    raw = b"\x00" * pad + raw.lstrip(b"\x00")
    if len(raw) != 25:
        return False
    body, checksum = raw[:-4], raw[-4:]
    if hashlib.sha256(hashlib.sha256(body).digest()).digest()[:4] != checksum:
        return False
    return body[0] in prefixes


def is_valid_address(address, network):
    if not address or network not in HRP:
        return False
    if address.lower().startswith(HRP[network] + "1"):
        return _valid_bech32(address, HRP[network])
    if any(address.lower().startswith(h + "1") for h in HRP.values()):
        return False
    return _valid_base58(address, BASE58_PREFIXES[network])


def normalize(address):
    a = (address or "").strip()
    return a.lower() if a.lower().startswith(("bc1", "tb1", "bcrt1")) else a


# ---------------------------------------------------------------- split (port of computeSplit)

def js_round(x):
    """JavaScript Math.round for non-negative numbers (half up)."""
    return math.floor(x + 0.5)


def compute_split(weights, amount, fallback, network, min_output, max_outputs):
    if not is_valid_address(fallback, network):
        raise SystemExit(f"fallback address is not valid for {network}: {fallback}")
    if amount <= 0:
        raise SystemExit("amount must be positive")
    excluded, valid = [], []
    for address, raw in weights.items():
        if not isinstance(raw, (int, float)) or raw <= 0 or math.isinf(raw):
            continue
        if not is_valid_address(address, network):
            excluded.append({"address": address, "weight": raw, "reason": "invalid-address", "owed": 0})
            continue
        valid.append((address, js_round(raw * WEIGHT_SCALE), raw))
    total = sum(w for _, w, _ in valid)
    if total == 0:
        return {"mode": "fallback", "reason": "no-shares", "outputs": [{"address": fallback, "value": amount}],
                "fallbackValue": amount, "totalWeight": 0, "paidParticipants": 0, "excluded": []}
    amounts = [(address, raw, (w * amount) // total) for address, w, raw in valid]
    # same order as the pool: largest first, then address
    amounts.sort(key=lambda e: (-e[2], e[0]))
    slots = max_outputs - 1
    paid, fallback_value = [], amount
    for address, raw, value in amounts:
        if address == fallback:
            continue
        if value < min_output:
            excluded.append({"address": address, "weight": raw, "reason": "below-min-output", "owed": value})
            continue
        if len(paid) >= slots:
            excluded.append({"address": address, "weight": raw, "reason": "over-max-outputs", "owed": value})
            continue
        paid.append({"address": address, "value": value})
        fallback_value -= value
    outputs = list(paid)
    if fallback_value > 0:
        outputs.append({"address": fallback, "value": fallback_value})
    assert sum(o["value"] for o in outputs) == amount
    return {"mode": "split", "reason": None, "outputs": outputs, "fallbackValue": fallback_value,
            "totalWeight": total / WEIGHT_SCALE, "paidParticipants": len(paid), "excluded": excluded}


# ---------------------------------------------------------------- inputs

def load_totals(path):
    with open(path) as f:
        data = json.load(f)
    return {normalize(t["address"]): float(t["weight"]) for t in data["totals"]}, data.get("ledgerSha256")


def load_ledger(path):
    weights = {}
    with open(path, newline="") as f:
        for row in csv.DictReader(f):
            a = normalize(row["address"])
            weights[a] = weights.get(a, 0.0) + float(row["weight"])
    return weights, None


def ledger_hash(weights):
    h = hashlib.sha256()
    for address in sorted(weights):
        h.update(f"{address}:{format_js_number(weights[address])}\n".encode())
    return h.hexdigest()


def format_js_number(x):
    """Mimic JavaScript Number → string for the ledger hash (integers without .0)."""
    if float(x).is_integer():
        return str(int(x))
    return repr(float(x))


# ---------------------------------------------------------------- main

def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = p.add_mutually_exclusive_group(required=True)
    src.add_argument("--totals", help="totals.json exported by the pool")
    src.add_argument("--ledger", help="ledger.csv exported by the pool")
    p.add_argument("--amount", type=int, help="total to distribute, in sats (required unless --compare)")
    p.add_argument("--fallback", help="fallback address (required unless --compare)")
    p.add_argument("--network", default="mainnet", choices=["mainnet", "testnet", "regtest"])
    p.add_argument("--min-output", type=int, default=2100)
    p.add_argument("--max-outputs", type=int, default=51)
    p.add_argument("--compare", help="current.json to compare against (uses its coinbaseValue and config)")
    p.add_argument("--out", help="CSV for Sparrow send-to-many (address,amount,label)")
    p.add_argument("--out-excluded", help="CSV of the shares beyond the output cap, to pay by hand; prints the total below the minimum output")
    p.add_argument("--unit", default="btc", choices=["btc", "sats"])
    p.add_argument("--json", action="store_true", help="print the full result as JSON")
    args = p.parse_args()

    weights, exported_hash = load_totals(args.totals) if args.totals else load_ledger(args.ledger)
    computed_hash = ledger_hash(weights)
    if exported_hash and exported_hash != computed_hash:
        print(f"WARNING: ledger hash mismatch, file {exported_hash} vs recomputed {computed_hash}", file=sys.stderr)

    fallback, amount, min_output, max_outputs, network = args.fallback, args.amount, args.min_output, args.max_outputs, args.network
    current = None
    if args.compare:
        with open(args.compare) as f:
            current = json.load(f)
        fallback = fallback or current["fallbackAddress"]
        amount = amount or current["coinbaseValue"]
        min_output, max_outputs, network = current["minOutput"], current["maxOutputs"], current["network"]
    if not fallback or not amount:
        p.error("--amount and --fallback are required (or use --compare)")
    fallback = normalize(fallback)

    result = compute_split(weights, amount, fallback, network, min_output, max_outputs)

    participants = [o for o in result["outputs"] if o["address"] != fallback]
    total_paid = sum(o["value"] for o in participants)
    print(f"mode {result['mode']}{' (' + result['reason'] + ')' if result['reason'] else ''}")
    print(f"amount {amount} sats, {len(participants)} participants paid {total_paid} sats, fallback keeps {result['fallbackValue']} sats")
    print(f"{len(result['excluded'])} excluded, total weight {result['totalWeight']}, ledger sha256 {computed_hash}")
    for e in result["excluded"]:
        print(f"  excluded {e['address']} {e['reason']} owed {e['owed']} sats")

    compare_failed = False
    if current is not None:
        if current.get("mode") == "fallback":
            print(f"COMPARE SKIPPED: {args.compare} was written in fallback mode ({current.get('reason')}), "
                  "the pool paid everything to the fallback; the list above is what the manual redistribution must pay")
        else:
            mine = [(o["address"], o["value"]) for o in result["outputs"]]
            theirs = [(normalize(o["address"]), o["value"]) for o in current["outputs"]]
            if mine == theirs:
                print(f"COMPARE OK: identical to {args.compare} ({len(mine)} outputs, {amount} sats)")
            else:
                compare_failed = True
                print(f"COMPARE MISMATCH against {args.compare}")
                for i, (a, b) in enumerate(zip(mine, theirs)):
                    if a != b:
                        print(f"  #{i}: computed {a} vs file {b}")
                if len(mine) != len(theirs):
                    print(f"  length {len(mine)} vs {len(theirs)}")

    if compare_failed and (args.out or args.out_excluded):
        # A payment file must never come out of a computation that disagrees with the pool,
        # and one written by an earlier run is left untouched.
        print("NO FILE WRITTEN: the computation does not match the pool, fix the mismatch first")
        args.out = None
        args.out_excluded = None

    if args.out:
        with open(args.out, "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(["address", "amount", "label"])
            for o in participants:
                amt = str(o["value"]) if args.unit == "sats" else f"{o['value'] / 1e8:.8f}"
                w.writerow([o["address"], amt, "cryptoast-live"])
        print(f"wrote {args.out}: {len(participants)} lines, unit {args.unit}, total {total_paid} sats = {total_paid / 1e8:.8f} BTC")
        print("Check the total shown by Sparrow against this total before signing.")

    if args.out_excluded:
        over = [e for e in result["excluded"] if e["reason"] == "over-max-outputs"]
        below = [e for e in result["excluded"] if e["reason"] == "below-min-output"]
        invalid = [e for e in result["excluded"] if e["reason"] == "invalid-address"]
        with open(args.out_excluded, "w", newline="") as f:
            w = csv.writer(f)
            w.writerow(["address", "amount", "label"])
            for e in over:
                amt = str(e["owed"]) if args.unit == "sats" else f"{e['owed'] / 1e8:.8f}"
                w.writerow([e["address"], amt, "cryptoast-live"])
        over_total, below_total = sum(e["owed"] for e in over), sum(e["owed"] for e in below)
        print(f"wrote {args.out_excluded}: {len(over)} lines beyond the output cap, unit {args.unit}, total {over_total} sats = {over_total / 1e8:.8f} BTC")
        print(f"below the minimum output: {len(below)} addresses, {below_total} sats = {below_total / 1e8:.8f} BTC, to donate in 1 payment")
        if invalid:
            print(f"{len(invalid)} invalid addresses carry no payable share")

    if args.json:
        print(json.dumps(result, indent=2))
    if compare_failed:
        sys.exit(1)


if __name__ == "__main__":
    main()
