#!/usr/bin/env python3
"""Add the minute-by-minute hashrate of the week-end to bilan.json.

The 5 minute averages of `series` and `weekend` flatten the record: the 6 minutes around 531 PH/s fall across
2 buckets and the curve stops at 525 PH/s. `minutes` keeps every reading of the aggregator (1 per minute), written
as 1 array from the opening of the ledger, with null where a reading is missing. 2 kinds of readings are left out.
The first minute after a hole in the history, as for the peaks: it counts reconnections twice. And the minute of a
restart, when the hashrate counter starts again from 0 while the machines are still connected: a reading under 30 %
of the median of the 10 minutes around it. None of those falls inside the live.

    python3 scripts/bilan-minutes.py bilan.json state.json [state-later.json ...] > bilan-new.json
"""
import json, statistics, sys

bilan = json.load(open(sys.argv[1]))
merged = {}
for path in sys.argv[2:]:
    for p in json.load(open(path))['history']:
        merged[p['t']] = p
hist = [merged[t] for t in sorted(merged)]
steady = {p['t']: p['hashRate'] for i, p in enumerate(hist) if i == 0 or p['t'] - hist[i - 1]['t'] <= 60_000}

STEP = 60_000
t0 = bilan['weekend'][0]['t']
t1 = bilan['weekend'][-1]['t'] + 300_000
rates = [steady.get(t) for t in range(t0, t1, STEP)]
restarts = set()
for i, v in enumerate(rates):
    around = [w for w in rates[max(0, i - 10):i] + rates[i + 1:i + 11] if w is not None]
    if v is not None and around and v < 0.3 * statistics.median(around):
        restarts.add(i)
assert not any(bilan['start'] <= t0 + i * STEP < bilan['end'] for i in restarts), 'a reading of the live would be left out'
bilan['minutes'] = {'t0': t0, 'step': STEP, 'hashRate': [None if i in restarts else v for i, v in enumerate(rates)]}
print(f'{len(restarts)} restart readings left out', file=sys.stderr)

live = [steady[t] for t in range(bilan['start'], bilan['end'], STEP) if t in steady]
assert max(live) == bilan['peak']['hashRate'] == steady[bilan['peak']['t']], 'the minutes do not reach the recorded peak'
json.dump(bilan, sys.stdout, ensure_ascii=False, separators=(',', ':'))
