#!/bin/bash
# Run on the relay as root, once, when the pool closes for good.
#
# Keeps a last copy of the public state, stops the Telegram checks, closes the
# Stratum entries (the miners fall back to their next pool), stops the relays
# added during the live, then sends /dashboard and /capot to the results
# (POOL_CLOSED=on). nginx, the aggregator and the WireGuard tunnel keep running:
# the redirection to the article, /rejoindre and the registry of the live stay online.
# Nothing is deleted. The pool on the Umbrel is not touched.
#
#   DRY_RUN=1 bash close-pool.sh    prints the commands without running them
#
# To reopen: systemctl enable --now haproxy ; ufw allow 3333/tcp (and 3339, 3443,
# 4444) ; systemctl enable --now cryptoast-healthcheck.timer cryptoast-status-report.timer ;
# remove POOL_CLOSED from /etc/cryptoast/vps.env ; systemctl restart cryptoast-aggregator.
set -u
source /etc/cryptoast/vps.env
PORTS="3333 3339 3443 4444"
OUT=/root/cloture-$(date -u +%Y-%m-%d)
DRY=${DRY_RUN:-0}
run() { echo "+ $*"; [ "$DRY" = 1 ] || "$@" || echo "  (code $?)"; }

mkdir -p "$OUT"
[ "$DRY" = 1 ] || exec > >(tee -a "$OUT/rapport.txt") 2>&1
echo "== fermeture de la pool, $(date -u +%FT%TZ)"

# 1. last copy of the state, while the pool still answers
A="http://127.0.0.1:${AGGREGATOR_PORT:-8080}"
U="http://$POOL_UPSTREAM:${POOL_API_PORT:-2299}"
if [ "$DRY" != 1 ]; then
    curl -s -m 20 "$A/data.json" -o "$OUT/data.json"
    curl -s -m 20 "$A/outputs.json" -o "$OUT/outputs.json"
    curl -s -m 20 "$A/history.json?range=all" -o "$OUT/history.json"
    curl -s -m 30 "$U/api/reward/top?limit=500" -o "$OUT/top.json"
    curl -s -m 30 "$U/api/reward/health" -o "$OUT/health.json"
    curl -s -m 10 "http://127.0.0.1:8404/;csv" -o "$OUT/haproxy-stats.csv"
    cp /var/lib/cryptoast/aggregator-state.json /etc/haproxy/haproxy.cfg "$OUT/"
    ufw status > "$OUT/ufw-avant.txt"
fi
CONNS=$(curl -s -m 10 "$A/data.json" | jq -r '.miners.live // "?"')
HASH=$(curl -s -m 10 "$A/data.json" | jq -r '(.miners.hashRate // 0) / 1e12 | floor')
echo "avant : $CONNS connexions, $HASH TH/s"

# 2. the checks would report a closed pool as an outage every 10 min
for t in cryptoast-healthcheck.timer cryptoast-status-report.timer; do run systemctl disable --now "$t"; done
run systemctl stop cryptoast-memlog.timer

# 3. Stratum entries, then the relays that sat behind them
run systemctl disable --now haproxy
for u in tom-agg gg-agg big-diff-proxy tom-diff-proxy; do run systemctl stop "$u"; done
for p in $PORTS; do run ufw --force delete allow "$p/tcp"; done

# 4. the site
if ! grep -q '^POOL_CLOSED=' /etc/cryptoast/vps.env; then
    echo "+ POOL_CLOSED=on >> /etc/cryptoast/vps.env"
    [ "$DRY" = 1 ] || printf '\n# pool fermée : /dashboard et /capot renvoient au bilan de l%sarticle\nPOOL_CLOSED=on\n' "'" >> /etc/cryptoast/vps.env
fi
run systemctl restart cryptoast-aggregator
[ "$DRY" = 1 ] || sleep 3

# 5. what is left
echo "-- ports Stratum encore en écoute (rien attendu) :"
ss -ltn | grep -E ":(${PORTS// /|}) " || echo "aucun"
echo "-- /dashboard : $(curl -s -m 10 -o /dev/null -w '%{http_code} %{redirect_url}' "$A/dashboard")"
echo "-- /rejoindre : $(curl -s -m 10 -o /dev/null -w '%{http_code}' "$A/rejoindre")"
echo "-- services : haproxy $(systemctl is-active haproxy), agrégateur $(systemctl is-active cryptoast-aggregator), nginx $(systemctl is-active nginx)"

if [ "$DRY" != 1 ] && [ -n "${TELEGRAM_BOT_TOKEN:-}" ]; then
    curl -s -m 10 -X POST "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/sendMessage" \
        --data-urlencode "chat_id=$TELEGRAM_CHAT_ID" \
        --data-urlencode "text=Pool du live fermée à $(TZ=Europe/Paris date +'%H h %M'), heure de Paris. Ports Stratum fermés ($CONNS connexions, $HASH TH/s au moment de la coupure), alertes arrêtées. Rapport sur le relais : $OUT/rapport.txt" >/dev/null || true
fi
echo "== fin, $(date -u +%FT%TZ)"
