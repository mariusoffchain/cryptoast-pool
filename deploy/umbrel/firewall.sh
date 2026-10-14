#!/bin/bash
# Limit the pool ports on the Umbrel host to the LAN and the WireGuard peer.
# Run with sudo. Idempotent (flushes its own chain first). Adjust LAN if needed.
set -eu
LAN=${LAN:-192.168.0.0/24}
WG_PEER=${WG_PEER:-10.66.0.1/32}
PORTS="3333 4444 2299"
iptables -N CRYPTOAST 2>/dev/null || iptables -F CRYPTOAST
for p in $PORTS; do
    iptables -A CRYPTOAST -p tcp --dport "$p" -s 127.0.0.0/8 -j ACCEPT
    iptables -A CRYPTOAST -p tcp --dport "$p" -s "$LAN" -j ACCEPT
    iptables -A CRYPTOAST -p tcp --dport "$p" -s "$WG_PEER" -j ACCEPT
    iptables -A CRYPTOAST -p tcp --dport "$p" -j DROP
done
iptables -C INPUT -j CRYPTOAST 2>/dev/null || iptables -I INPUT 1 -j CRYPTOAST
iptables -S CRYPTOAST
