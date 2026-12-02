#!/bin/bash
# External watchdog, run every 60 s by cryptoast-healthcheck.timer.
# The pool cannot alert when it is down or unreachable: this script does, from the VPS.
# State file keeps the last status so Telegram only gets transitions (+ a reminder every 30 min).
set -u
source /etc/cryptoast/vps.env
STATE=/run/cryptoast-healthcheck.state
NOW=$(date +%s)
PROBLEMS=()

# 1. tunnel: last WireGuard handshake must be < 3 min old
HS=$(wg show wg0 latest-handshakes 2>/dev/null | awk '{print $2}' | head -1)
if [ -z "${HS:-}" ] || [ "$HS" -eq 0 ] || [ $((NOW - HS)) -gt 180 ]; then
    PROBLEMS+=("tunnel WireGuard sans handshake depuis $(( HS>0 ? NOW-HS : 999 )) s")
fi

# 2. stratum ports on the Umbrel through the tunnel
for p in "$POOL_SV1_PORT" "$POOL_SV2_PORT"; do
    if ! timeout 3 bash -c "</dev/tcp/$POOL_UPSTREAM/$p" 2>/dev/null; then
        PROBLEMS+=("port $p de la pool injoignable via le tunnel")
    fi
done
# 2b. Stratum V1 over TLS: the relay itself must accept a TLS handshake with the domain certificate
if [ -n "${POOL_SV1_TLS_PORT:-}" ]; then
    if ! echo | timeout 5 openssl s_client -connect "127.0.0.1:$POOL_SV1_TLS_PORT" -servername "$POOL_DOMAIN" -verify_return_error >/dev/null 2>&1; then
        PROBLEMS+=("port chiffré $POOL_SV1_TLS_PORT : poignée de main TLS refusée ou certificat invalide")
    fi
fi

# 3. pool health through the tunnel
HEALTH=$(curl -s -m 5 "http://$POOL_UPSTREAM:$POOL_API_PORT/api/reward/health" || true)
if [ -z "$HEALTH" ]; then
    PROBLEMS+=("API de la pool injoignable")
else
    OVERALL=$(echo "$HEALTH" | jq -r '.overall // "unknown"')
    MODE=$(echo "$HEALTH" | jq -r '.reward.mode // "?"')
    if [ "$OVERALL" = "down" ]; then
        PROBLEMS+=("pool en état down ($(echo "$HEALTH" | jq -r '[.checks | to_entries[] | select(.value.state=="bad") | .key + ": " + .value.detail] | join("; ")'))")
    fi
fi

# 4. public side: aggregator fresh, haproxy up
AGG=$(curl -s -m 5 "http://127.0.0.1:$AGGREGATOR_PORT/data.json" || true)
if [ -z "$AGG" ]; then
    PROBLEMS+=("agrégateur local injoignable")
else
    AGE=$(echo "$AGG" | jq -r '.ageSeconds // -1')
    if [ "$AGE" -lt 0 ]; then PROBLEMS+=("agrégateur sans aucune donnée de la pool"); elif [ "$AGE" -gt 60 ]; then PROBLEMS+=("agrégateur en retard de $AGE s"); fi
fi
systemctl is-active --quiet haproxy || PROBLEMS+=("haproxy arrêté")

# 5. exports copy freshness (only once the Umbrel has pushed at least once)
if [ -f /srv/cryptoast/exports/current.json ]; then
    EAGE=$(( NOW - $(stat -c %Y /srv/cryptoast/exports/current.json) ))
    [ "$EAGE" -gt 900 ] && PROBLEMS+=("copie des exports vieille de $EAGE s")
fi

if [ ${#PROBLEMS[@]} -eq 0 ]; then STATUS=ok; else STATUS=bad; fi
PREV_STATUS=ok; PREV_AT=0
[ -f "$STATE" ] && source "$STATE"

send() {
    [ -z "${TELEGRAM_BOT_TOKEN:-}" ] && { logger -t cryptoast-healthcheck "$1"; return; }
    curl -s -m 10 -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
        --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" >/dev/null || true
    logger -t cryptoast-healthcheck "$1"
}

if [ "$STATUS" = bad ] && { [ "$PREV_STATUS" = ok ] || [ $((NOW - PREV_AT)) -gt 1800 ]; }; then
    send "🔴 VPS healthcheck ${POOL_DOMAIN}
$(printf '%s\n' "${PROBLEMS[@]}")"
    PREV_AT=$NOW
elif [ "$STATUS" = ok ] && [ "$PREV_STATUS" = bad ]; then
    send "🟢 VPS healthcheck ${POOL_DOMAIN} : tout est rétabli (pool ${MODE:-?}, état ${OVERALL:-?})"
    PREV_AT=$NOW
fi
printf 'PREV_STATUS=%s\nPREV_AT=%s\n' "$STATUS" "$PREV_AT" > "$STATE"
