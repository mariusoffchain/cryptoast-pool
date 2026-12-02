#!/bin/bash
# Run on the relay as root. Updates the page and the aggregator only.
# Unlike install.sh it does NOT restart HAProxy or WireGuard, so the miners stay
# connected: this is the only update allowed while miners are on the pool.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
cp -r "$HERE/../../aggregator/." /opt/cryptoast/aggregator/
chown -R cryptoast:cryptoast /opt/cryptoast
cp "$HERE/cryptoast-aggregator.service" /etc/systemd/system/
systemctl daemon-reload
systemctl restart cryptoast-aggregator
sleep 2
systemctl is-active cryptoast-aggregator
