# Helper container next to the pool on the Umbrel: WireGuard tunnel to the VPS,
# firewall rules for the pool ports, copy of the ledger exports to the VPS.
# trixie matches the iptables (nf_tables) version of umbrelOS 2.
FROM debian:trixie-slim
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        wireguard-tools iproute2 iptables rsync openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
