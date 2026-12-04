# VPS relay for pool.offchain.media

The VPS is a dumb relay: it never holds the pool, the ledger, the fallback
address or any Bitcoin secret. It owns 1 WireGuard key, 1 TLS certificate and
the public page.

```
miners ──3333/4444──▶ HAProxy (TCP) ──WireGuard 10.66.0.1→10.66.0.2──▶ Umbrel pool
browsers ──443──────▶ nginx ──▶ aggregator :8080 ──WireGuard──▶ Umbrel /api/*
Umbrel ──rsync over WireGuard (ssh user "exports", rrsync)──▶ /srv/cryptoast/exports
```

Target: Debian 12, 2 vCPU, 4 GB (Hetzner CX22 or similar). Everything below is
done by `install.sh` as root; variables are in `/etc/cryptoast/vps.env`.

## Steps

1. Create the VPS with your SSH public key only, note its public IPv4.
2. DNS: `pool.offchain.media A <IPv4>` with the Cloudflare proxy OFF (grey cloud).
   Stratum is raw TCP and cannot go through the proxy.
3. Copy `deploy/vps` and `aggregator` to the VPS, keeping the layout `install.sh` expects (`rsync -az --relative deploy/vps aggregator root@<ip>:/root/cryptoast-pool/`), then work in `/root/cryptoast-pool/deploy/vps`.
4. `mkdir -p /etc/cryptoast && cp vps.env.example /etc/cryptoast/vps.env` and fill it in (Umbrel WireGuard pubkey comes from step 5 of `deploy/umbrel/README.md`; you can run install first and add it later).
5. `bash install.sh` (idempotent, re-run after editing vps.env).
6. Print the VPS WireGuard public key (`wg show wg0 public-key`) and put it in the Umbrel `wg0.conf`.
7. Once the tunnel is up: `curl http://10.66.0.2:2299/api/reward/health` from the VPS must answer.
8. `curl -I https://pool.offchain.media/` → 200, `nc -vz pool.offchain.media 3333` → open.

## What install.sh does

- apt: haproxy, wireguard, nginx, certbot, python3-certbot-nginx, rsync, ufw, nodejs (from NodeSource 22.x), curl, jq
- ufw: default deny in; allow 22/tcp (rate limited), 80, 443, 3333, 4444/tcp, 51820/udp
- sysctl: higher `net.core.somaxconn`, `net.ipv4.ip_local_port_range`, file limits for haproxy
- WireGuard `wg0`: 10.66.0.1/24, peer = Umbrel 10.66.0.2/32, keepalive 25 s
- HAProxy: `haproxy.cfg` (TCP mode, 20 connections per source IP, 2 000 total, 10 min inactivity)
- nginx: `nginx-pool.conf` → aggregator on 127.0.0.1:8080, Let's Encrypt via certbot
- aggregator: `/opt/cryptoast/aggregator` (node, no dependencies), systemd `cryptoast-aggregator.service`
- healthcheck: `healthcheck.sh` every 60 s (systemd timer), Telegram alert when the pool stops answering or the tunnel drops
- exports: user `exports`, `/srv/cryptoast/exports`, `rrsync` restricted key (the Umbrel pushes every 5 min)

## Day-2 commands

```bash
systemctl status haproxy wg-quick@wg0 nginx cryptoast-aggregator cryptoast-healthcheck.timer
journalctl -u cryptoast-aggregator -f
echo "show stat" | socat stdio /run/haproxy/admin.sock | cut -d, -f1,2,5,8   # live connections
wg show                                   # tunnel handshake age
ls -la /srv/cryptoast/exports/            # ledger copies from the Umbrel
```

## Teardown (after the live)

`certbot delete`, `ufw disable`, destroy the VPS, remove the DNS record. Nothing of value stays on it except the exports copy: download it first.

## Updating while miners are connected

`install.sh` restarts WireGuard and HAProxy: every miner is disconnected for a few
seconds and reconnects on its own (observed on 2026-12-02 with one machine). Never
re-run it during the live. For a change of the page or the aggregator only:

```bash
rsync -az --relative deploy/vps aggregator root@<ip>:/root/cryptoast-pool/
ssh root@<ip> bash /root/cryptoast-pool/deploy/vps/update-aggregator.sh
```

## Three ways in (2026-12-02)

| Way in | Address | Where it is decrypted |
| --- | --- | --- |
| Stratum V2 | `stratum2+tcp://<domain>:4444/<authority key>` | on the pool (Umbrel), HAProxy only forwards TCP; open when `SV2_PUBLIC=true` |
| Stratum V1 over TLS | `stratum+ssl://<domain>:3443` | on the relay: HAProxy holds the Let's Encrypt certificate (`/etc/haproxy/certs/pool.pem`, rebuilt by `/etc/letsencrypt/renewal-hooks/deploy/cryptoast-haproxy.sh`), then plain V1 through the WireGuard tunnel; on when `POOL_SV1_TLS_PORT` is set |
| Stratum V1 | `stratum+tcp://<domain>:3333` | not encrypted between the miner and the relay |

`install.sh` now reloads HAProxy and updates WireGuard in place when they already
run (checked on 2026-12-02: a connected miner kept its session through a re-run).
Test of the TLS port: `node tools/sim-miner.js --host <domain> --port 3443 --tls --address <addr> --diff 0.0005 --duration 25`.

## Public site (2026-12-02)

The aggregator serves 4 pages and the JSON they read. Nothing else is public.

| Path | What it shows |
| --- | --- |
| `/` | home page: Twitch player (loaded from 30 min before the live to 30 min after, when `TWITCH_CHANNEL` is set), countdown, chances, main figures |
| `/rejoindre` | settings to copy into a miner, the rule, the calculator |
| `/dashboard` | charts, every coinbase output, ledger fingerprints, block template, state of the node |
| `/verifier` | one address: share, rank, amount, live sessions; `?exemple=bloc`, `petite` or `avant` shows made-up figures |
| `/data.json` | figures refreshed at each poll (10 s) |
| `/outputs.json` | every coinbase output if the block fell now, truncated addresses |
| `/history.json` | chart points: last 24 h before the live, the window once it is open, at most 300 points |
| `/address/<address>` | what `/verifier` shows, cached 10 s per address |

The charts, the share counters taken when the window opens, the best share of the
live and the ledger fingerprints are kept in `/var/lib/cryptoast/aggregator-state.json`
(systemd `StateDirectory`), so `update-aggregator.sh` can be run during the live
without emptying the charts. If the file cannot be written the aggregator still
runs, the charts just restart empty.

The best share of the live is tracked by the aggregator, session by session, because
the pool only keeps an all-time best that includes the rehearsals. A session opened
before the window only counts once its best difficulty rises during the window.

## Reconnect at the start of the live (2026-12-03)

The pool keeps the best share of each connection since it opened, so a machine connected
before the live would stay at 0 in the live ranking until it beats its own record of the
rehearsals. `cryptoast-reset-debut.timer` drops every miner connection on the relay at
09:00:02 UTC on the start day (`ss -K` on ports 3333, 3443 and 4444); the miners reconnect
by themselves with new sessions. Tested on 2026-12-03 with a Braiins Mini Miner (SV2) and an
Avalon Q (SV1 over TLS): both back within 20 s. Log in `/root/reset-debut.log`.

```bash
install -m 755 deploy/vps/cryptoast-reset-debut.sh /usr/local/bin/
cp deploy/vps/cryptoast-reset-debut.service deploy/vps/cryptoast-reset-debut.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now cryptoast-reset-debut.timer
```

Change the date in the timer if `LIVE_START` moves.

Disabled on 2026-12-04: share counting opened that morning (`COUNT_START`, `REWARD_WINDOW_START`
= 2026-12-04T06:00:00Z) and the pool restart dropped every connection at that time, so the
ranking already restarts from the opening of the ledger.

## Share counting before the live (2026-12-04)

`COUNT_START` in `/etc/cryptoast/vps.env` must equal `REWARD_WINDOW_START` of the pool. The site
then treats the ledger as open (shares, ranking, best share, cumulative chances) while `LIVE_START`
still drives the countdown, the Twitch player and the live clock of OBS.

## Machine names

Machine names (after the dot of the username) are public in the dashboard ranking. Names with
a link are masked, and so are names containing a word listed in `/etc/cryptoast/noms-masques.txt`
(1 word per line, read every minute, no restart needed).

