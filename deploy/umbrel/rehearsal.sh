#!/bin/bash
# Rehearsal on mainnet with a temporary reward window. Run on the Umbrel with sudo:
#   sudo bash ~/cryptoast-pool/deploy/umbrel/rehearsal.sh [minutes, default 60]
# It saves .env, sets the window to "now → now + minutes", rebuilds and restarts the
# pool (install.sh), then schedules rehearsal-end.sh 10 min after the window closes:
# that script puts the saved .env back and restarts the pool on the real live window.
# The operator types the password once and can leave.
set -eu
OWNER=${SUDO_USER:-umbrel}
HOME_DIR=$(getent passwd "$OWNER" | cut -d: -f6)
CODE=${CODE:-$HOME_DIR/cryptoast-pool}
LIVE=${LIVE:-$HOME_DIR/cryptoast-live}
MIN=${1:-60}

[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }
cd "$LIVE"
# The live ledger is open since 2026-12-04: a rehearsal window would reload the ledger without the shares already counted.
[ "${ALLOW_REHEARSAL:-}" = "yes" ] || { echo "registre du live ouvert : répétition refusée (ALLOW_REHEARSAL=yes pour forcer, hors live seulement)"; exit 1; }
[ ! -f .env.before-rehearsal ] || { echo "une répétition est déjà en cours (.env.before-rehearsal existe)"; exit 1; }

cp -p .env .env.before-rehearsal
START=$(date -u +%FT%TZ)
END=$(date -u -d "+$MIN minutes" +%FT%TZ)
sed -i -e "s|^REWARD_WINDOW_START=.*|REWARD_WINDOW_START=$START|" -e "s|^REWARD_WINDOW_END=.*|REWARD_WINDOW_END=$END|" .env
echo "== fenêtre d'essai : $START → $END"

bash "$CODE/deploy/umbrel/install.sh"

# copy of the SV2 authority key readable by the operator account, to be pulled off the Umbrel
install -m 600 -o "$OWNER" -g "$OWNER" DB/sv2-authority.privkey "$LIVE/sv2-authority.privkey.backup"

systemctl reset-failed cryptoast-rehearsal-end.service 2>/dev/null || true
systemd-run --quiet --unit cryptoast-rehearsal-end --on-active="$((MIN + 10))m" \
    --setenv=OWNER="$OWNER" --setenv=CODE="$CODE" --setenv=LIVE="$LIVE" --setenv=HOME=/root \
    /bin/bash "$CODE/deploy/umbrel/rehearsal-end.sh"
echo "== retour automatique à la fenêtre du live dans $((MIN + 10)) min (unité cryptoast-rehearsal-end)"
grep -E "^REWARD_WINDOW" .env.before-rehearsal | sed 's/^/   fenêtre du live gardée : /'
