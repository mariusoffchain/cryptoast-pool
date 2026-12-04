# Pool on the Umbrel (umbrelOS, Bitcoin Core app)

The Umbrel runs the pool and the node. It is never exposed to the internet:
miners reach it through the VPS relay over WireGuard, Marius's own miners use
the LAN address directly.

Verified on umbrelOS 2.0.1 (Debian 13) on 2026-12-02. Nothing is installed on
umbrelOS itself: `wg`, `crontab` and a persistent firewall are absent, and the
root filesystem is an overlay replaced by OS updates. The pool and a helper
container (`link`: WireGuard tunnel, firewall rules, exports copy) run from
`~/cryptoast-live` with Docker Compose. `docker` needs `sudo`, typed by Marius.

## 1. Bitcoin Core app settings (verified 2026-12-02)

| Item | Value |
| --- | --- |
| Node address on the Umbrel Docker network | `10.21.21.8` (`APP_BITCOIN_NODE_IP` in `~/umbrel/app-data/bitcoin/exports.sh`) |
| RPC | port 8332, also published on the host; `rpcallowip=10.21.0.0/16` and `127.0.0.1` |
| RPC user and password | `~/umbrel/app-data/bitcoin/.env` (`APP_BITCOIN_RPC_USER`, `APP_BITCOIN_RPC_PASS`), readable by user `umbrel` |
| ZMQ raw block | `tcp://10.21.21.8:28332`, not published on the host |

A container on the host network reaches both through the Docker bridge
(source `10.21.0.1`, inside `rpcallowip`).

## 2. Copy the code and prepare (no sudo)

```bash
# on the Mac, from the pool/ folder
rsync -az --delete --exclude node_modules --exclude DB --exclude dist --exclude regtest --exclude .git --exclude .env --exclude '*.log' --exclude 'tools/obs/*.local.*' --exclude 'tools/obs/Liens*' --exclude 'tools/obs/son' --exclude 'tools/obs/Live 24 h.json' ./ umbrel:cryptoast-pool/
ssh umbrel 'VPS_WG_PUBKEY=<relay public key> ~/cryptoast-pool/deploy/umbrel/prepare.sh'
```

`prepare.sh` creates `~/cryptoast-live` with `docker-compose.yml`, `.env`
(RPC user and password copied from the Bitcoin app, mode 600) and `link.env`
(relay endpoint and public key, LAN range). It never overwrites an existing env file.

## 3. Build and start (sudo, typed by Marius)

```bash
ssh -t umbrel 'sudo bash ~/cryptoast-pool/deploy/umbrel/install.sh'
```

Builds `cryptoast-link:live` and `cryptoast-pool:live` (about 5 min the first
time), starts `link`, and starts `pool` only when `REWARD_FALLBACK_ADDRESS` and
its pin are set in `.env`. Idempotent: run it again after any change. It writes
`~/cryptoast-live/install-report.txt` (container state and last log lines),
readable without sudo. `logs.sh` refreshes that report.

## 4. Declare the Umbrel on the relay

`~/cryptoast-live/link/PUBLIC-KEYS.txt` holds the two public keys created at the
first start of `link` (private keys stay in `link/`, root only):

- `wireguard …` → `WG_UMBREL_PUBKEY` in `/etc/cryptoast/vps.env` on the relay, then re-run `deploy/vps/install.sh`;
- `exports …` → one line in `/home/exports/.ssh/authorized_keys` on the relay:
  `command="/usr/local/bin/rrsync -wo /srv/cryptoast/exports",restrict ssh-ed25519 AAAA… umbrel-exports`.

Check: `cat ~/cryptoast-live/link/status.txt` (refreshed every 30 s) shows a
recent handshake, the `CRYPTOAST` rules and the last exports push; on the relay
`ping 10.66.0.2`.

What `link` does at each start: interface `wgcryptoast` (`10.66.0.2/24`, peer
`10.66.0.1`, the Umbrel initiates), chain `CRYPTOAST` in iptables and ip6tables
(ports 3333, 4444 and 2299 open to localhost, the LAN and the relay only; the
Umbrel has a global IPv6 address), then `rsync` of `DB/reward/` to the relay
every 5 min. The files in `host-alternative/` are the earlier host-based method
(wg-quick, cron), kept for a plain Debian host, never run on the Umbrel.

## 5. Configuration of the pool

Fill in `~/cryptoast-live/.env`: `REWARD_FALLBACK_ADDRESS` read on the hardware
wallet screen, its pin (`echo -n <addr> | sha256sum`), the live window, Telegram
token and chat id. The pool refuses to start if the address or the pin is wrong.
Then run `install.sh` again.

Expected in the log: `Reward split enabled: fallback … N addresses loaded` (0 on a first
install, the addresses of the ledger after a restart inside the window),
`Stratum V2 listening on 4444`, `Stratum server is listening on port 3333`,
`[ALERT] 🚀 pool démarrée` (and the Telegram message).
Check: `curl -s localhost:2299/api/reward/health | jq .overall`.

Back up `~/cryptoast-live/DB/sv2-authority.privkey` off the Umbrel right after
the first start (the SV2 public key published on the page derives from it).

## Operations

| Action | Command |
| --- | --- |
| Logs | `cd ~/cryptoast-live && sudo docker compose logs -f --tail 200`, or `sudo bash ~/cryptoast-pool/deploy/umbrel/logs.sh` then read `install-report.txt` |
| Tunnel, firewall, last exports push | `cat ~/cryptoast-live/link/status.txt` |
| Kill switch (100 % to fallback) | `touch ~/cryptoast-live/DB/FORCE_FALLBACK` / `rm` it to resume |
| Health | `curl -s localhost:2299/api/reward/health \| jq` |
| Who is seen | `curl -s localhost:2299/api/reward/top?limit=20 \| jq` |
| Per-miner Telegram messages of Lido (connect, disconnect, struggling, best difficulty) | Off since 2026-12-02, only `blockFound` stays on. Stored in `DB/notification-settings.json`; on a fresh `DB` run again: `E='{"minerConnect":false,"minerDisconnect":false,"bestDifficulty":false,"blockFound":true,"minerStruggling":false}'; curl -X PUT -H 'content-type: application/json' localhost:2299/api/notifications/settings -d "{\"enabled\":true,\"discord\":{\"enabled\":false,\"events\":$E},\"telegram\":{\"enabled\":true,\"events\":$E}}"` |
| Restart | `sudo docker compose up -d pool` after a change of `.env` (a plain `restart` does not read `.env` again and also restarts the tunnel). The ledger is written on shutdown, exports survive, miners reconnect |
| Update code | rsync from the Mac (step 2), then `sudo bash ~/cryptoast-pool/deploy/umbrel/install.sh` |
| Raw block copy | `ls ~/cryptoast-live/DB/reward/blocks/`. The pool already retries `submitblock` 10 times when the node does not answer. By hand, a block is too large for a command-line argument: pipe it, `bitcoin-cli -stdin submitblock < file.hex` (inside the Bitcoin container, `docker exec -i <container> bitcoin-cli -stdin submitblock < file.hex`). « duplicate » means the node already has it |
| After a block | `DB/reward/blocks/settlement-<height>-….json` holds the split that block really carries: `entitlements` lists every address with `entitled`, `paidInBlock`, `owed` and `settle` (`paid-in-block`, `pay-by-hand`, `below-min-output` for OpenSats, `operator-own-part`), and `owedTotal` is what the fallback output must redistribute. Start the hand redistribution from this file, not from the final ledger, which keeps growing after the block. In fallback mode everybody is listed as owed |

## Redémarrage automatique en cas de gel (`watchdog/`)

L'Umbrel s'est figé une fois sans laisser de trace (2026-12-04) et seul un débranchement l'a relancé.
`watchdog/` lance un petit conteneur qui nourrit le watchdog matériel de la carte mère (`/dev/watchdog`, 30 s)
tant que l'API de la pool répond. La carte redémarre la machine toute seule si le système entier est bloqué,
ou si la pool ne répond plus depuis 150 s. Docker relance ensuite la pool, le tunnel et ce conteneur.

```bash
sudo docker compose -f ~/cryptoast-pool/deploy/umbrel/watchdog/docker-compose.yml up -d     # lancer
sudo docker compose -f ~/cryptoast-pool/deploy/umbrel/watchdog/docker-compose.yml down      # arrêter (désarme)
sudo docker logs --tail 30 cryptoast-watchdog                                                # journal
```

- Il ne s'arme qu'après une 1re réponse de la pool, et un arrêt propre le désarme.
- Après 3 redémarrages déclenchés en 1 h, il se contente d'observer, pour éviter une boucle.
- À arrêter avant toute maintenance qui laisse la pool éteinte plus de 2 min.
- Un redémarrage par le watchdog est brutal, comme un débranchement.
