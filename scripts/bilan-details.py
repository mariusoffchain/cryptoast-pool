#!/usr/bin/env python3
"""Add the detailed figures of the live to aggregator/public/bilan.json and write the public registry.

Inputs, all local copies:
  bilan.json     produced by scripts/bilan-live.py
  pool.sqlite    the pool database (share_ledger), rebuilt from a read-only dump
  snapshot.json  the split computed right after the live ended (exports, snapshots-20261206.ndjson)
  state.json...  1 or more aggregator states (1 point per minute), merged on time

    python3 scripts/bilan-details.py bilan.json pool.sqlite snapshot.json registre.csv state1.json [state2.json ...] > bilan.new.json

registre.csv is the registry of the live with masked addresses, rebuilt from the 5 minute rows of
the database. The pool summed the same shares one by one in memory, so totals can differ in the
last decimals and its fingerprint cannot be recomputed from the rows: the file gets its own SHA-256.
"""
import collections, csv, hashlib, json, math, sqlite3, statistics, sys

TWO32 = 2 ** 32
bilan_path, db_path, snap_path, csv_path, *state_paths = sys.argv[1:]
B = json.load(open(bilan_path))
snap = json.load(open(snap_path))
LS, LE = B['start'], B['end']
OPEN = LS - 27 * 3_600_000  # the registry opened on Friday at 7 h, Paris time
DIFF = B['difficulty']
mask = lambda a: a[:6] + '…' + a[-4:]

merged = {}
for p in state_paths:
    for h in json.load(open(p))['history']:
        merged[h['t']] = h
hist = [merged[t] for t in sorted(merged) if t >= OPEN]
machines = {}
for p in state_paths:
    for m in json.load(open(p))['machines'].values():
        machines[(m['address'], m['name'].lower())] = m
device = lambda a, n: (machines.get((a, n.lower())) or {}).get('device') or 'Autre'

# ---- the registry, rebuilt from the database
db = sqlite3.connect(db_path)
rows = db.execute('SELECT address, clientName, protocol, bucket, weight, count FROM share_ledger WHERE bucket >= ? AND bucket < ?', (OPEN, LE)).fetchall()
totals = collections.Counter()
for a, n, p, b, w, c in rows:
    totals[a] += w
total = sum(totals.values())

# ---- who did the work during the live
live = [r for r in rows if LS <= r[3] < LE]
work = sum(r[4] for r in live)
by_dev, by_proto, workers = collections.Counter(), collections.Counter(), {}
for a, n, p, b, w, c in live:
    by_dev[device(a, n)] += w
    by_proto[p] += w
    x = workers.setdefault((a, n), {'w': 0, 'proto': p})
    x['w'] += w
first_seen = dict(((a, n), t) for a, n, t in db.execute('SELECT address, clientName, MIN(bucket) FROM share_ledger WHERE bucket >= ? GROUP BY address, clientName', (OPEN,)))
by_addr = collections.Counter()
for (a, n), x in workers.items():
    by_addr[a] += x['w']
ranked = [w for _, w in by_addr.most_common()]
devices = [{'device': d, 'share': w / work} for d, w in by_dev.most_common() if w / work >= 0.005]
devices.append({'device': 'Autres', 'share': sum(w for w in by_dev.values() if w / work < 0.005) / work})
top_workers = [{
    'name': n.split('(')[0], 'device': device(a, n), 'address': mask(a), 'share': x['w'] / work,
    'since': first_seen[(a, n)],
} for (a, n), x in sorted(workers.items(), key=lambda kv: -kv[1]['w'])[:15]]

# ---- new addresses in the registry, hour by hour
first_addr = dict(db.execute('SELECT address, MIN(bucket) FROM share_ledger WHERE bucket >= ? AND bucket < ? GROUP BY address', (OPEN, LE)))
arrivals = collections.Counter((t - LS) // 3_600_000 if t >= LS else -1 for t in first_addr.values())

# ---- the week-end, 5 minute averages, and the chances of the live
buckets = collections.defaultdict(list)
for h in hist:
    buckets[(h['t'] - OPEN) // 300_000].append(h)
weekend = [{'t': OPEN + k * 300_000, 'hashRate': round(statistics.mean(h['hashRate'] for h in v)),
            'miners': round(statistics.mean(h['miners'] for h in v)), 'participants': v[-1]['participants']}
           for k, v in sorted(buckets.items())]
w0 = max((h for h in hist if h['t'] <= LS), key=lambda h: h['t'])['weight']
chance = []
for s in B['series']:
    inside = [h for h in hist if s['t'] <= h['t'] < s['t'] + 300_000]
    chance.append({'t': s['t'], 'cumulative': 1 - math.exp(-(inside[-1]['weight'] - w0) / DIFF),
                   'perHour': 1 - math.exp(-s['hashRate'] * 3600 / (DIFF * TWO32))})

# ---- the transaction the block would have carried, and the public registry
paid = {o['address']: o['value'] for o in snap['outputs']}
excluded = {e['address']: e for e in snap['excluded']}
fallback = snap['fallbackAddress']
owed = collections.defaultdict(lambda: [0, 0])
for e in snap['excluded']:
    owed[e['reason']][0] += 1
    owed[e['reason']][1] += e.get('owed', 0)
STATUS = {'over-max-outputs': 'hors du bloc, à payer à la main', 'below-min-output': 'sous la part minimale, don à OpenSats'}
with open(csv_path, 'w', newline='') as f:
    out = csv.writer(f)
    out.writerow(['rang', 'adresse', 'travail', 'part_pourcent', 'sats', 'statut'])
    for i, (a, w) in enumerate(totals.most_common(), 1):
        e = excluded.get(a)
        sats = paid.get(a) if a in paid else (e or {}).get('owed', 0)
        status = 'dans le bloc' if a in paid else STATUS.get((e or {}).get('reason'), (e or {}).get('reason', ''))
        out.writerow([i, mask(a), f'{w:.0f}', f'{w / total * 100:.4f}', sats, status])

top = []
for r in B['top']:
    full = next((a for a in totals if mask(a) == r['address']), None)
    top.append({**r, 'value': paid.get(full)})

B.update({
    'coinbaseValue': snap['coinbaseValue'],
    'top': top,
    'payout': {
        'time': snap['time'], 'coinbaseValue': snap['coinbaseValue'],
        'outputs': [{'address': mask(o['address']), 'value': o['value'], 'fallback': o['address'] == fallback} for o in snap['outputs']],
        'overMax': {'count': owed['over-max-outputs'][0], 'owed': owed['over-max-outputs'][1]},
        'belowMin': {'count': owed['below-min-output'][0], 'owed': owed['below-min-output'][1]},
    },
    'registry': {'poolSha256': snap['ledgerSha256'], 'csvSha256': hashlib.sha256(open(csv_path, 'rb').read()).hexdigest(),
                 'participants': len(totals), 'totalWeight': total, 'csv': '/registre-live.csv'},
    'workDevices': devices,
    'workProtocol': {p: w / work for p, w in by_proto.items()},
    'workers': top_workers,
    'concentration': {'top1': ranked[0] / work, 'top2': sum(ranked[:2]) / work, 'top10': sum(ranked[:10]) / work,
                      'addresses': len(ranked), 'workers': len(workers)},
    'sharesAccepted': sum(r[5] for r in live),
    'arrivals': {'before': arrivals.pop(-1, 0), 'hours': [arrivals.get(k, 0) for k in range(24)]},
    'weekend': weekend,
    'chance': chance,
})
json.dump(B, sys.stdout, ensure_ascii=False, separators=(',', ':'))
