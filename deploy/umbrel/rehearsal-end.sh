#!/bin/bash
# End of a rehearsal: puts the saved .env back and restarts the pool on the real
# live window. Started by rehearsal.sh through systemd-run, or by hand with sudo:
#   sudo bash ~/cryptoast-pool/deploy/umbrel/rehearsal-end.sh
set -eu
OWNER=${OWNER:-${SUDO_USER:-umbrel}}
HOME_DIR=$(getent passwd "$OWNER" | cut -d: -f6)
LIVE=${LIVE:-$HOME_DIR/cryptoast-live}
cd "$LIVE"
[ -f .env.before-rehearsal ] || { echo "no rehearsal in progress"; exit 0; }
cp -p .env .env.rehearsal-last
mv .env.before-rehearsal .env
docker compose up -d --force-recreate pool
sleep 25
{
    echo "rehearsal ended at $(date -u +%FT%TZ)"
    grep -E "^REWARD_WINDOW" .env
    docker compose ps -a
    echo "--- pool log"; docker compose logs --no-color --tail 60 pool 2>&1
} > rehearsal-end-report.txt 2>&1
chown "$OWNER": rehearsal-end-report.txt
