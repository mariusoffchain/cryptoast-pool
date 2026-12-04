#!/bin/bash
# Hourly status of the pool, sent to Telegram without sound by cryptoast-status-report.timer.
# The alerts stay in healthcheck.sh: this one only tells how things are going.
set -u
source /etc/cryptoast/vps.env
STATE=/var/lib/cryptoast-status-report.state
NOW=$(date +%s)

AGG=$(curl -s -m 5 "http://127.0.0.1:$AGGREGATOR_PORT/data.json" || true)
HEALTH=$(curl -s -m 5 "http://$POOL_UPSTREAM:$POOL_API_PORT/api/reward/health" || true)
[ -z "$AGG" ] && exit 0

ACC=$(echo "$AGG" | jq -r '.pool.sharesAccepted // 0')
REJ=$(echo "$AGG" | jq -r '.pool.sharesRejected // 0')
LIVE=$(echo "$AGG" | jq -r '.miners.live // 0')
ADDR=$(echo "$AGG" | jq -r '.reward.participants // 0')
MODE=$(echo "$AGG" | jq -r '.reward.mode // "?"')
PHS=$(echo "$AGG" | jq -r '(.miners.hashRate // 0) / 1e15 | . * 100 | round / 100')

PREV_ACC=; PREV_REJ=; PREV_AT=$NOW
[ -f "$STATE" ] && source "$STATE"
SINCE=
if [ -n "$PREV_ACC" ] && [ "$ACC" -ge "$PREV_ACC" ] && [ "$REJ" -ge "$PREV_REJ" ]; then
    DA=$((ACC - PREV_ACC)); DR=$((REJ - PREV_REJ)); MIN=$(( (NOW - PREV_AT) / 60 ))
    PCT=$(awk -v a="$DA" -v r="$DR" 'BEGIN { if (a + r > 0) printf "%.2f", 100 * r / (a + r); else print "0" }')
    SINCE="
Shares en $MIN min : $DA acceptées, $DR rejetées ($PCT %)"
fi

if [ -z "$HEALTH" ]; then
    UMBREL="
Umbrel : la pool ne répond pas"
else
    UP=$(echo "$HEALTH" | jq -r '.uptimeSeconds // 0')
    UMBREL="
Umbrel : charge $(echo "$HEALTH" | jq -r '.system.loadAvg1 // "?"'), pool $(echo "$HEALTH" | jq -r '.system.rssMb // "?"') Mo, en marche depuis $((UP / 3600)) h $(( (UP % 3600) / 60 )) min, état $(echo "$HEALTH" | jq -r '.overall // "?"')"
fi

TEXT="📊 Pool à $(TZ=Europe/Paris date +'%H h %M')
$LIVE machines, $PHS PH/s, $ADDR adresses au registre (mode $MODE)$SINCE$UMBREL"

if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ "${1:-}" != "--dry-run" ]; then
    curl -s -m 10 -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
        --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" --data-urlencode "text=$TEXT" \
        --data-urlencode "disable_notification=true" >/dev/null || true
    printf 'PREV_ACC=%s\nPREV_REJ=%s\nPREV_AT=%s\n' "$ACC" "$REJ" "$NOW" > "$STATE"
else
    echo "$TEXT"
fi
