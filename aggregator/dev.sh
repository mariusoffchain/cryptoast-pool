#!/bin/sh
# Local development: aggregator against the regtest pool on this Mac, live window = now ± 12 h
DIR="$(cd "$(dirname "$0")" && pwd)"
export POOL_UPSTREAM=127.0.0.1 POOL_API_PORT=2299 AGGREGATOR_PORT=8080 AGGREGATOR_POLL_SECONDS=5
export POOL_DOMAIN=pool.offchain.media
export LIVE_START="$(date -u -v-1H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '-1 hour' +%Y-%m-%dT%H:%M:%SZ)"
export LIVE_END="$(date -u -v+23H +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '+23 hour' +%Y-%m-%dT%H:%M:%SZ)"
export EXPORTS_DIR="$DIR/../DB/reward"
exec node "$DIR/server.js"
