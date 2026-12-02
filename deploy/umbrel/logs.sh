#!/bin/bash
# Run on the Umbrel with sudo: writes the state and the last log lines of both
# containers to ~/cryptoast-live/install-report.txt (readable without sudo).
#   sudo bash ~/cryptoast-pool/deploy/umbrel/logs.sh [lines]
set -eu
OWNER=${SUDO_USER:-umbrel}
LIVE=${LIVE:-$(getent passwd "$OWNER" | cut -d: -f6)/cryptoast-live}
cd "$LIVE"
{
    echo "report at $(date -u +%FT%TZ)"
    docker compose ps -a
    echo "--- link log"; docker compose logs --no-color --tail 40 link 2>&1
    echo "--- pool log"; docker compose logs --no-color --tail "${1:-300}" pool 2>&1
} > install-report.txt 2>&1
chown "$OWNER": install-report.txt
echo "écrit dans $LIVE/install-report.txt"
