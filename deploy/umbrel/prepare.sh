#!/bin/bash
# Run on the Umbrel as user umbrel, WITHOUT sudo. Creates ~/cryptoast-live with
# the compose file and the two env files. Never overwrites an existing env file.
# Usage: VPS_WG_PUBKEY=<key> ./prepare.sh
set -eu
SRC=$(cd "$(dirname "$0")" && pwd)
LIVE=${LIVE:-$HOME/cryptoast-live}
BTC_ENV=${BTC_ENV:-$HOME/umbrel/app-data/bitcoin/.env}

mkdir -p "$LIVE/DB"
cp "$SRC/docker-compose.yml" "$LIVE/docker-compose.yml"

if [ ! -f "$LIVE/.env" ]; then
    ( umask 077
      # shellcheck disable=SC1090
      . "$BTC_ENV"
      sed -e "s|^BITCOIN_RPC_USER=.*|BITCOIN_RPC_USER='${APP_BITCOIN_RPC_USER}'|" \
          -e "s|^BITCOIN_RPC_PASSWORD=.*|BITCOIN_RPC_PASSWORD='${APP_BITCOIN_RPC_PASS}'|" \
          "$SRC/.env.mainnet.example" > "$LIVE/.env" )
    echo ".env created (RPC user and password copied from the Bitcoin app)"
else
    echo ".env kept as is"
fi
chmod 600 "$LIVE/.env"

if [ ! -f "$LIVE/link.env" ]; then
    sed -e "s|^VPS_WG_PUBKEY=.*|VPS_WG_PUBKEY=${VPS_WG_PUBKEY:?VPS_WG_PUBKEY missing}|" "$SRC/link.env.example" > "$LIVE/link.env"
    echo "link.env created"
else
    echo "link.env kept as is"
fi

echo "still empty in .env: $(grep -E '^[A-Z_]+=$' "$LIVE/.env" | tr -d '=' | tr '\n' ' ')"
