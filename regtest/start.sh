#!/bin/sh
# start the private regtest node (daemon)
DIR="$(cd "$(dirname "$0")" && pwd)"
exec /opt/homebrew/opt/bitcoin/bin/bitcoind -conf="$DIR/bitcoin.conf" -datadir="$DIR/data" -daemon
