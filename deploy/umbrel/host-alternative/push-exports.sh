#!/bin/bash
# Copy the ledger exports to the VPS every 5 min (cron on the Umbrel).
# The VPS side restricts the key to rrsync -wo /srv/cryptoast/exports.
set -eu
SRC=${SRC:-/home/umbrel/cryptoast-live/DB/reward/}
KEY=${KEY:-/home/umbrel/.ssh/umbrel-exports}
VPS=${VPS:-10.66.0.1}
exec rsync -az --timeout=60 -e "ssh -i $KEY -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10" "$SRC" "exports@$VPS:/"
