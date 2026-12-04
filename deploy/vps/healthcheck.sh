#!/bin/bash
# External watchdog, run every 60 s by cryptoast-healthcheck.timer.
# The pool cannot alert when it is down or unreachable: this script does, from the VPS.
# State file keeps the last status so Telegram only gets transitions (+ a reminder every 10 min),
# and the last share count, to catch a pool that answers but no longer counts shares.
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
    # early signs of the Umbrel running short of memory, before it stops answering
    LOAD=$(echo "$HEALTH" | jq -r '.system.loadAvg1 // 0 | floor')
    RSS=$(echo "$HEALTH" | jq -r '.system.rssMb // 0 | floor')
    [ "$LOAD" -ge 16 ] && PROBLEMS+=("Umbrel très chargé (charge $LOAD pour 8 cœurs)")
    [ "$RSS" -ge 1200 ] && PROBLEMS+=("mémoire de la pool anormalement haute ($RSS Mo)")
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
    SHARES=$(echo "$AGG" | jq -r '.pool.sharesAccepted // empty')
    LIVE=$(echo "$AGG" | jq -r '.miners.live // 0')
fi
systemctl is-active --quiet haproxy || PROBLEMS+=("haproxy arrêté")

# 5. exports copy freshness (only once the Umbrel has pushed at least once)
if [ -f /srv/cryptoast/exports/current.json ]; then
    EAGE=$(( NOW - $(stat -c %Y /srv/cryptoast/exports/current.json) ))
    [ "$EAGE" -gt 900 ] && PROBLEMS+=("copie des exports vieille de $EAGE s")
fi

PREV_STATUS=ok; PREV_AT=0; SHARES_LAST=; SHARES_AT=$NOW
[ -f "$STATE" ] && source "$STATE"

# 6. shares still counted: with machines connected, the count must move at least once in 3 min
STALLED=0
if [ -n "${SHARES:-}" ]; then
    if [ "$SHARES" != "${SHARES_LAST:-}" ]; then
        SHARES_LAST=$SHARES; SHARES_AT=$NOW
    elif [ "${LIVE:-0}" -gt 0 ] && [ $((NOW - SHARES_AT)) -ge 180 ]; then
        PROBLEMS+=("aucune share comptée depuis $(( (NOW - SHARES_AT) / 60 )) min alors que ${LIVE} machines sont connectées")
        STALLED=1
    fi
fi

if [ ${#PROBLEMS[@]} -eq 0 ]; then STATUS=ok; else STATUS=bad; fi
# what to do when the Umbrel itself no longer answers or no longer counts
HINT=
if [ -z "$HEALTH" ] || [ "$STALLED" = 1 ]; then
    HINT="
👉 Si ça dure plus de 2 min : débranche puis rebranche l'Umbrel. La pool repart seule et le registre est gardé."
fi

send() {
    [ -z "${TELEGRAM_BOT_TOKEN:-}" ] && { logger -t cryptoast-healthcheck "$1"; return; }
    curl -s -m 10 -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
        --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$1" >/dev/null || true
    logger -t cryptoast-healthcheck "$1"
}

if [ "$STATUS" = bad ] && { [ "$PREV_STATUS" = ok ] || [ $((NOW - PREV_AT)) -gt 600 ]; }; then
    send "🔴 VPS healthcheck ${POOL_DOMAIN}
$(printf '%s\n' "${PROBLEMS[@]}")${HINT}"
    PREV_AT=$NOW
elif [ "$STATUS" = ok ] && [ "$PREV_STATUS" = bad ]; then
    send "🟢 VPS healthcheck ${POOL_DOMAIN} : tout est rétabli (pool ${MODE:-?}, état ${OVERALL:-?})"
    PREV_AT=$NOW
fi
printf 'PREV_STATUS=%s\nPREV_AT=%s\nSHARES_LAST=%s\nSHARES_AT=%s\n' "$STATUS" "$PREV_AT" "${SHARES_LAST:-}" "$SHARES_AT" > "$STATE"
