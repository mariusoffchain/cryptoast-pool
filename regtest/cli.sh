#!/bin/sh
# bitcoin-cli wrapper for the private regtest node
DIR="$(cd "$(dirname "$0")" && pwd)"
exec /opt/homebrew/opt/bitcoin/bin/bitcoin-cli -conf="$DIR/bitcoin.conf" -datadir="$DIR/data" "$@"
