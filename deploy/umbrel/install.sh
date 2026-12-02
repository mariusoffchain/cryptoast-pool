#!/bin/bash
# Run on the Umbrel with sudo, after prepare.sh. Idempotent.
#   sudo bash ~/cryptoast-pool/deploy/umbrel/install.sh
# Builds the two images, starts `link` (tunnel, firewall, exports copy), and
# starts the pool only when the fallback address is set in .env.
set -eu
OWNER=${SUDO_USER:-umbrel}
HOME_DIR=$(getent passwd "$OWNER" | cut -d: -f6)
CODE=${CODE:-$HOME_DIR/cryptoast-pool}
LIVE=${LIVE:-$HOME_DIR/cryptoast-live}
REPORT=$LIVE/install-report.txt

[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
[ -f "$LIVE/.env" ] && [ -f "$LIVE/link.env" ] || { echo "run prepare.sh first"; exit 1; }

echo "== 1/4 image du tunnel"
docker build -q -t cryptoast-link:live "$CODE/deploy/umbrel/link"
echo "== 2/4 image de la pool (plusieurs minutes la première fois)"
docker build -t cryptoast-pool:live "$CODE" 2>&1 | tee "$LIVE/build.log" | grep -E "^#[0-9]+ (DONE|ERROR|CACHED)|ERROR|naming to" || true
docker image inspect cryptoast-pool:live >/dev/null

cd "$LIVE"
echo "== 3/4 tunnel, pare-feu, copie des exports"
docker compose up -d link
sleep 8

echo "== 4/4 pool"
if grep -q -E "^REWARD_FALLBACK_ADDRESS=.+" .env && grep -q -E "^REWARD_FALLBACK_ADDRESS_PIN=.+" .env; then
    docker compose up -d pool
    sleep 20
else
    echo "   adresse de repli absente de .env : la pool n'est pas démarrée"
fi

{
    echo "report at $(date -u +%FT%TZ)"
    docker compose ps -a
    echo "--- link log"; docker compose logs --no-color --tail 40 link 2>&1
    echo "--- pool log"; docker compose logs --no-color --tail 120 pool 2>&1
} > "$REPORT" 2>&1
chown "$OWNER": "$REPORT" "$LIVE/build.log"
docker compose ps -a
echo "== terminé, rapport dans $REPORT"
