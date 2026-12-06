#!/usr/bin/env python3
"""Freeze the figures of the 24 h live into aggregator/public/bilan.json.

Inputs: the aggregator state (aggregator-state.json, 1 point per minute),
/data.json and /outputs.json of the public site and /api/reward/top of the pool,
all copied locally. Addresses stay masked.

    python3 scripts/bilan-live.py state.json data.json top.json outputs.json > aggregator/public/bilan.json
"""
import json, math, statistics, sys, collections
from datetime import datetime, timezone

TWO32 = 2 ** 32
START = int(datetime(2026, 12, 5, 9, tzinfo=timezone.utc).timestamp() * 1000)
END = START + 86_400_000

state, data, top, outputs = (json.load(open(p)) for p in sys.argv[1:5])
hist = [p for p in state['history'] if START <= p['t'] <= END]
difficulty = data['network']['difficulty']
mask = lambda a: a[:6] + '…' + a[-4:]
# the first minute after a hole in the history counts reconnections twice: kept for averages, left out of peaks
steady = [p for i, p in enumerate(hist) if i == 0 or p['t'] - hist[i - 1]['t'] <= 60_000]

# 5 minute averages over the whole live
buckets = collections.defaultdict(list)
for p in hist:
    if p['t'] < END:
        buckets[(p['t'] - START) // 300_000].append(p)
series = [{
    't': START + k * 300_000,
    'hashRate': round(statistics.mean(p['hashRate'] for p in v)),
    'miners': round(statistics.mean(p['miners'] for p in v)),
} for k, v in sorted(buckets.items())]

hours = []
for k in range(24):
    v = [p for p in hist if START + k * 3_600_000 <= p['t'] < START + (k + 1) * 3_600_000]
    w = [p for p in steady if START + k * 3_600_000 <= p['t'] < START + (k + 1) * 3_600_000]
    hours.append({'t': START + k * 3_600_000, 'avg': round(statistics.mean(p['hashRate'] for p in v)),
                  'max': max(p['hashRate'] for p in w), 'miners': max(p['miners'] for p in w),
                  'participants': v[-1]['participants']})

rates = [p['hashRate'] for p in hist]
peak = max(steady, key=lambda p: p['hashRate'])
peak5 = max(series, key=lambda p: p['hashRate'])
crowd = max(steady, key=lambda p: p['miners'])
work = hist[-1]['weight'] - hist[0]['weight']

machines = [m for m in state['machines'].values() if m.get('lastSeen', 0) >= START]
devices = collections.Counter()
for m in machines:
    devices[m.get('device') or 'Autre'] += m.get('count') or 1
names = collections.defaultdict(list)
for m in state['machines'].values():
    names[mask(m['address'])].append(m)
def label(addr):
    ms = names.get(addr)
    return max(ms, key=lambda m: m.get('best') or 0)['name'].split('(')[0] if ms else None
paid = {o['address']: o['value'] for o in outputs['outputs'] if not o.get('fallback')}

best = sorted((m for m in machines if (m.get('bestAt') or 0) >= START), key=lambda m: -m['best'])[:10]

out = {
    'start': START, 'end': END, 'difficulty': difficulty,
    'coinbaseValue': outputs['coinbaseValue'],
    'avgHashRate': round(statistics.mean(rates)), 'medianHashRate': round(statistics.median(rates)),
    'peak': {'t': peak['t'], 'hashRate': peak['hashRate']},
    'peak5': {'t': peak5['t'], 'hashRate': peak5['hashRate']},
    'minutesAbove': {str(th): sum(1 for r in rates if r >= th * 1e15) for th in (10, 100, 500)},
    'work': work, 'hashes': work * TWO32, 'preWorkShare': hist[0]['weight'] / hist[-1]['weight'],
    'probability': 1 - math.exp(-work / difficulty),
    'crowd': {'t': crowd['t'], 'miners': crowd['miners']},
    'avgMiners': round(statistics.mean(p['miners'] for p in hist)),
    'participants': {'start': hist[0]['participants'], 'end': hist[-1]['participants']},
    'machinesNamed': len(machines), 'addressesSeen': len({m['address'] for m in machines}),
    'sv2': sum(1 for m in machines if m.get('protocol') == 'sv2'),
    'devices': [{'device': d, 'count': c} for d, c in devices.most_common()],
    'bestShares': [{'name': m['name'].split('(')[0], 'device': m.get('device'), 'address': mask(m['address']),
                    'best': m['best'], 't': m['bestAt']} for m in best],
    'top': [{'address': r['address'], 'name': label(r['address']), 'sharePercent': r['sharePercent'],
             'value': paid.get(r['address'])} for r in top[:15]],
    'paidCount': data['reward']['paidParticipants'], 'registryCount': data['reward']['participants'],
    'blocksFound': len(data['pool']['blocksFound']),
    'series': series, 'hours': hours,
}
json.dump(out, sys.stdout, ensure_ascii=False, separators=(',', ':'))
