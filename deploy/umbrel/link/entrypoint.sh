#!/bin/bash
# Runs as root in the host network namespace (NET_ADMIN). Nothing is installed
# on umbrelOS itself: the interface and the rules live in the kernel and are
# rebuilt at each start, the keys live in /state (~/cryptoast-live/link).
set -eu

IFACE=${WG_IFACE:-wgcryptoast}
WG_ADDRESS=${WG_ADDRESS:-10.66.0.2/24}
WG_PEER=${WG_PEER:-10.66.0.1}
VPS_ENDPOINT=${VPS_ENDPOINT:?VPS_ENDPOINT missing (ip:port)}
VPS_WG_PUBKEY=${VPS_WG_PUBKEY:?VPS_WG_PUBKEY missing}
LAN=${LAN:-192.168.0.0/24}
PORTS=${PORTS:-3333 4444 2299}
PUSH_INTERVAL=${PUSH_INTERVAL:-300}
STATE=/state
EXPORTS=/exports

log() { echo "$(date -u +%FT%TZ) $*"; }

umask 077
mkdir -p "$STATE"
[ -s "$STATE/wg-privatekey" ] || wg genkey > "$STATE/wg-privatekey"
[ -s "$STATE/exports-key" ] || ssh-keygen -q -t ed25519 -N "" -C umbrel-exports -f "$STATE/exports-key"
{
    echo "wireguard $(wg pubkey < "$STATE/wg-privatekey")"
    echo "exports $(cat "$STATE/exports-key.pub")"
} > "$STATE/PUBLIC-KEYS.txt"
chmod 755 "$STATE"; chmod 644 "$STATE/PUBLIC-KEYS.txt"

tunnel_up() {
    ip link del "$IFACE" 2>/dev/null || true
    ip link add "$IFACE" type wireguard
    wg set "$IFACE" private-key "$STATE/wg-privatekey" \
        peer "$VPS_WG_PUBKEY" endpoint "$VPS_ENDPOINT" allowed-ips "$WG_PEER/32" persistent-keepalive 25
    ip address add "$WG_ADDRESS" dev "$IFACE"
    ip link set "$IFACE" up
    log "tunnel $IFACE up, peer $VPS_ENDPOINT"
}

firewall() {
    iptables -N CRYPTOAST 2>/dev/null || iptables -F CRYPTOAST
    ip6tables -N CRYPTOAST 2>/dev/null || ip6tables -F CRYPTOAST
    for p in $PORTS; do
        iptables -A CRYPTOAST -p tcp --dport "$p" -s 127.0.0.0/8 -j ACCEPT
        iptables -A CRYPTOAST -p tcp --dport "$p" -s "$LAN" -j ACCEPT
        iptables -A CRYPTOAST -p tcp --dport "$p" -s "$WG_PEER/32" -j ACCEPT
        iptables -A CRYPTOAST -p tcp --dport "$p" -j DROP
        ip6tables -A CRYPTOAST -p tcp --dport "$p" -s ::1/128 -j ACCEPT
        ip6tables -A CRYPTOAST -p tcp --dport "$p" -j DROP
    done
    iptables -C INPUT -j CRYPTOAST 2>/dev/null || iptables -I INPUT 1 -j CRYPTOAST
    ip6tables -C INPUT -j CRYPTOAST 2>/dev/null || ip6tables -I INPUT 1 -j CRYPTOAST
    log "firewall: ports $PORTS limited to localhost, $LAN and $WG_PEER"
}

status() {
    {
        echo "at $(date -u +%FT%TZ)"
        wg show "$IFACE" | grep -v -i "private key" || echo "no interface"
        echo "--- iptables"; iptables -S CRYPTOAST 2>&1; iptables -S INPUT 2>&1 | head -3
        echo "--- ip6tables"; ip6tables -S CRYPTOAST 2>&1
        echo "--- last push: ${LAST_PUSH:-never}"
    } > "$STATE/status.txt" 2>&1
    chmod 644 "$STATE/status.txt"
}

push() {
    [ -d "$EXPORTS" ] && [ -n "$(ls -A "$EXPORTS" 2>/dev/null)" ] || { LAST_PUSH="nothing to push yet"; return 0; }
    if rsync -az --timeout=60 \
        -e "ssh -i $STATE/exports-key -o UserKnownHostsFile=$STATE/known_hosts -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o BatchMode=yes" \
        "$EXPORTS/" "exports@$WG_PEER:/" 2>&1; then
        LAST_PUSH="ok $(date -u +%FT%TZ)"
    else
        LAST_PUSH="FAILED $(date -u +%FT%TZ)"; log "exports push failed"
    fi
}

trap 'log "stopping (tunnel and rules stay in place until the next start)"; exit 0' TERM INT

tunnel_up
firewall
LAST_PUSH=never
n=0
while true; do
    ip link show "$IFACE" >/dev/null 2>&1 || { log "interface gone, rebuilding"; tunnel_up; }
    iptables -C INPUT -j CRYPTOAST 2>/dev/null || { log "rules gone, rebuilding"; firewall; }
    if [ $((n % PUSH_INTERVAL)) -eq 0 ]; then push; fi
    status
    sleep 30 & wait $!
    n=$((n + 30))
done
