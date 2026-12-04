#!/bin/bash
# Idempotent VPS setup for the Cryptoast live relay. Run as root on Debian 12.
# Reads /etc/cryptoast/vps.env (copy vps.env.example there first).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
[ -f /etc/cryptoast/vps.env ] || { echo "missing /etc/cryptoast/vps.env (see vps.env.example)"; exit 1; }
source /etc/cryptoast/vps.env

render() { # render <template> <dest> : replaces __VAR__ with values from vps.env
    local src=$1 dst=$2 content
    content=$(cat "$src")
    for v in POOL_DOMAIN WG_VPS_ADDRESS WG_UMBREL_ADDRESS WG_LISTEN_PORT WG_UMBREL_PUBKEY POOL_UPSTREAM POOL_SV1_PORT POOL_SV2_PORT POOL_SV1_TLS_PORT POOL_API_PORT HAPROXY_MAX_CONN HAPROXY_MAX_CONN_PER_IP AGGREGATOR_PORT; do
        content=${content//__${v}__/${!v:-}}
    done
    printf '%s\n' "$content" > "$dst"
}

echo "== packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q haproxy wireguard nginx certbot python3-certbot-nginx rsync ufw curl jq socat ca-certificates gnupg
if ! command -v node >/dev/null || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt 22 ]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -q nodejs
fi

echo "== kernel and limits"
cat > /etc/sysctl.d/90-cryptoast.conf <<EOF
net.core.somaxconn = 4096
net.ipv4.tcp_max_syn_backlog = 4096
net.ipv4.ip_local_port_range = 10240 65000
net.ipv4.tcp_tw_reuse = 1
net.ipv4.ip_forward = 0
EOF
sysctl -q --system
mkdir -p /etc/systemd/system/haproxy.service.d
printf '[Service]\nLimitNOFILE=65536\n' > /etc/systemd/system/haproxy.service.d/limits.conf

echo "== firewall"
ufw --force reset >/dev/null
ufw default deny incoming
ufw default allow outgoing
ufw limit 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw allow "$POOL_SV1_PORT"/tcp
# SV2 is only opened to the public once it has been tested with real hardware (SV2_PUBLIC=true in vps.env)
if [ "${SV2_PUBLIC:-false}" = "true" ]; then ufw allow "$POOL_SV2_PORT"/tcp; fi
if [ -n "${POOL_SV1_TLS_PORT:-}" ]; then ufw allow "$POOL_SV1_TLS_PORT"/tcp; fi
ufw allow "$WG_LISTEN_PORT"/udp
ufw --force enable

echo "== wireguard"
mkdir -p /etc/wireguard && chmod 700 /etc/wireguard
[ -f /etc/wireguard/privatekey ] || { wg genkey | tee /etc/wireguard/privatekey | wg pubkey > /etc/wireguard/publickey; chmod 600 /etc/wireguard/privatekey; }
cat > /etc/wireguard/wg0.conf <<EOF
[Interface]
Address = $WG_VPS_ADDRESS
ListenPort = $WG_LISTEN_PORT
PrivateKey = $(cat /etc/wireguard/privatekey)
EOF
if [ -n "${WG_UMBREL_PUBKEY:-}" ]; then
cat >> /etc/wireguard/wg0.conf <<EOF

[Peer]
# Umbrel
PublicKey = $WG_UMBREL_PUBKEY
AllowedIPs = $WG_UMBREL_ADDRESS/32
PersistentKeepalive = 25
EOF
else
    echo "   WG_UMBREL_PUBKEY empty: tunnel configured without peer, re-run after filling it"
fi
chmod 600 /etc/wireguard/wg0.conf
systemctl enable -q wg-quick@wg0
# An existing tunnel is updated in place: a restart would cut every miner for a few seconds.
if ip link show wg0 >/dev/null 2>&1; then wg syncconf wg0 <(wg-quick strip wg0); else systemctl restart wg-quick@wg0; fi
echo "   VPS WireGuard public key: $(cat /etc/wireguard/publickey)"

echo "== haproxy"
haproxy_apply() { # reload keeps the established miner connections, restart only when HAProxy is not running
    haproxy -c -q -f /etc/haproxy/haproxy.cfg
    if systemctl is-active -q haproxy; then systemctl reload haproxy; else systemctl restart haproxy; fi
}
haproxy_tls() { # appended only once the certificate exists (first install: after certbot, below)
    [ -n "${POOL_SV1_TLS_PORT:-}" ] && [ -d "/etc/letsencrypt/live/$POOL_DOMAIN" ] || return 0
    grep -q "^frontend stratum_v1_tls" /etc/haproxy/haproxy.cfg && return 0
    install -d -m 700 /etc/haproxy/certs
    mkdir -p /etc/letsencrypt/renewal-hooks/deploy
    {
        echo '#!/bin/bash'
        echo '# HAProxy wants the certificate chain and the private key in one file; rebuilt at each renewal.'
        echo 'umask 077'
        echo "cat /etc/letsencrypt/live/$POOL_DOMAIN/fullchain.pem /etc/letsencrypt/live/$POOL_DOMAIN/privkey.pem > /etc/haproxy/certs/pool.pem"
        echo 'systemctl is-active -q haproxy && systemctl reload haproxy || true'
    } > /etc/letsencrypt/renewal-hooks/deploy/cryptoast-haproxy.sh
    chmod +x /etc/letsencrypt/renewal-hooks/deploy/cryptoast-haproxy.sh
    ( umask 077; cat "/etc/letsencrypt/live/$POOL_DOMAIN/fullchain.pem" "/etc/letsencrypt/live/$POOL_DOMAIN/privkey.pem" > /etc/haproxy/certs/pool.pem )
    render "$HERE/haproxy-tls.cfg" /etc/haproxy/haproxy-tls.part
    cat /etc/haproxy/haproxy-tls.part >> /etc/haproxy/haproxy.cfg
    rm -f /etc/haproxy/haproxy-tls.part
}
render "$HERE/haproxy.cfg" /etc/haproxy/haproxy.cfg
haproxy_tls
systemctl daemon-reload
systemctl enable -q haproxy
haproxy_apply

# JSON, CSS and JS are compressed (nginx only compresses HTML by default)
echo "gzip_types application/json text/css text/javascript image/svg+xml; gzip_min_length 512;" > /etc/nginx/conf.d/cryptoast-gzip.conf
echo "== aggregator"
install -d /opt/cryptoast/aggregator
cp -r "$HERE/../../aggregator/." /opt/cryptoast/aggregator/
id -u cryptoast >/dev/null 2>&1 || useradd -r -s /usr/sbin/nologin -d /opt/cryptoast cryptoast
chown -R cryptoast:cryptoast /opt/cryptoast
cp "$HERE/cryptoast-aggregator.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q cryptoast-aggregator
systemctl restart cryptoast-aggregator

echo "== exports receiver (Umbrel pushes with rsync over ssh)"
id -u exports >/dev/null 2>&1 || useradd -m -s /bin/bash exports
install -d -o exports -g exports -m 750 /srv/cryptoast/exports
install -d -o exports -g exports -m 700 /home/exports/.ssh
# Debian 12 ships rrsync in /usr/bin; older releases only as a doc script
if [ -x /usr/bin/rrsync ]; then ln -sf /usr/bin/rrsync /usr/local/bin/rrsync; fi
RRSYNC=$(ls /usr/share/doc/rsync/scripts/rrsync* 2>/dev/null | head -1 || true)
if [ -n "$RRSYNC" ]; then
    [ -x /usr/local/bin/rrsync ] || { if [[ "$RRSYNC" == *.gz ]]; then gunzip -c "$RRSYNC" > /usr/local/bin/rrsync; else cp "$RRSYNC" /usr/local/bin/rrsync; fi; chmod +x /usr/local/bin/rrsync; }
fi
touch /home/exports/.ssh/authorized_keys; chown exports:exports /home/exports/.ssh/authorized_keys; chmod 600 /home/exports/.ssh/authorized_keys
echo "   add the Umbrel key as: command=\"/usr/local/bin/rrsync -wo /srv/cryptoast/exports\",restrict ssh-ed25519 AAAA... umbrel-exports"
# the aggregator reads the exports copy to publish the ledger after the live
usermod -a -G exports cryptoast || true

echo "== healthcheck"
cp "$HERE/healthcheck.sh" /usr/local/bin/cryptoast-healthcheck.sh && chmod +x /usr/local/bin/cryptoast-healthcheck.sh
cp "$HERE/cryptoast-healthcheck.service" "$HERE/cryptoast-healthcheck.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now cryptoast-healthcheck.timer

echo "== hourly status report"
cp "$HERE/status-report.sh" /usr/local/bin/cryptoast-status-report.sh && chmod +x /usr/local/bin/cryptoast-status-report.sh
cp "$HERE/cryptoast-status-report.service" "$HERE/cryptoast-status-report.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now cryptoast-status-report.timer

echo "== nginx + certificate"
render "$HERE/nginx-pool.conf" /etc/nginx/sites-available/pool
ln -sf /etc/nginx/sites-available/pool /etc/nginx/sites-enabled/pool
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable -q nginx
systemctl reload nginx
if [ -d "/etc/letsencrypt/live/$POOL_DOMAIN" ]; then
    # the render above rewrote the site without its TLS block: put the existing certificate back
    certbot install --nginx -n --cert-name "$POOL_DOMAIN" --redirect && systemctl reload nginx
else
    if getent hosts "$POOL_DOMAIN" >/dev/null; then
        if certbot --nginx -n --agree-tos -m "$LETSENCRYPT_EMAIL" -d "$POOL_DOMAIN" --redirect; then
            haproxy_tls; haproxy_apply
        else
            echo "   certbot failed (DNS not propagated yet?), re-run install.sh later"
        fi
    else
        echo "   $POOL_DOMAIN does not resolve yet: certificate skipped, re-run install.sh after the DNS record"
    fi
fi

echo "== done"
echo "VPS WireGuard public key (put it in the Umbrel wg0.conf): $(cat /etc/wireguard/publickey)"
systemctl --no-pager --quiet is-active haproxy wg-quick@wg0 nginx cryptoast-aggregator && echo "services: all active"
