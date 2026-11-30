# Pool on the Umbrel (umbrelOS, Bitcoin Core app)

The Umbrel runs the pool and the node. It is never exposed to the internet:
miners reach it through the VPS relay over WireGuard, Marius's own miners use
the LAN address directly.

Everything here needs `sudo` typed by Marius. Items marked **to verify** are
assumptions to confirm during the Umbrel session (planned 2026-12-01).

## 1. Read the Bitcoin Core app settings

```bash
cat ~/umbrel/app-data/bitcoin/exports.sh      # APP_BITCOIN_RPC_USER / PASS / PORT, ZMQ ports (to verify: path)
grep -E "rpc|zmq" ~/umbrel/app-data/bitcoin/data/bitcoin/bitcoin.conf
```

Needed: RPC user, password, port (8332), `zmqpubrawblock` port (28332 on Umbrel, **to verify**),
and that RPC/ZMQ are reachable from the host network (`curl -u user:pass --data-binary '{"method":"getblockchaininfo"}' http://127.0.0.1:8332/`).
If `zmqpubrawblock` is missing, add it to the app's `bitcoin.conf` and restart the app.
Raise `maxconnections` only if the node has headroom.

## 2. Docker image

Copy the code from the Mac (no git remote needed), then build on the Umbrel:

```bash
# on the Mac, from the pool/ folder
rsync -az --delete --exclude node_modules --exclude DB --exclude dist --exclude regtest --exclude .git --exclude .env --exclude '*.log' ./ umbrel:cryptoast-pool/
# on the Umbrel
cd ~/cryptoast-pool && sudo docker build -t cryptoast-pool:live .
```

With a git remote instead: `git clone <remote>/cryptoast-pool.git ~/cryptoast-pool && cd ~/cryptoast-pool && git checkout cryptoast`.

## 3. Configuration

```bash
mkdir -p ~/cryptoast-live/DB
cp deploy/umbrel/.env.mainnet.example ~/cryptoast-live/.env   # then edit
cp deploy/umbrel/docker-compose.yml ~/cryptoast-live/
```

Fill in `.env`: RPC settings from step 1, `REWARD_FALLBACK_ADDRESS` read on the
hardware wallet screen, its pin (`echo -n <addr> | sha256sum`), the live window,
Telegram token and chat id. The pool refuses to start if the address or the pin is wrong.

## 4. Run

```bash
cd ~/cryptoast-live && sudo docker compose up -d && sudo docker compose logs -f
```

Expected in the log: `Reward split enabled: fallback … 0 addresses loaded`,
`Stratum V2 listening on 4444`, `Stratum server is listening on port 3333`,
`[ALERT] 🚀 pool démarrée` (and the Telegram message).
Check: `curl -s localhost:2299/api/reward/health | jq .overall`.

Back up `~/cryptoast-live/DB/sv2-authority.privkey` off the Umbrel right after
the first start (the SV2 public key published on the page derives from it).

## 5. WireGuard to the VPS

```bash
sudo apt install -y wireguard-tools        # to verify on umbrelOS
sudo mkdir -p /etc/wireguard && cd /etc/wireguard
wg genkey | sudo tee privatekey | wg pubkey | sudo tee publickey
sudo cp ~/cryptoast-pool/deploy/umbrel/wg0.conf.example /etc/wireguard/wg0.conf   # fill PrivateKey, VPS pubkey and IP
sudo systemctl enable --now wg-quick@wg0
wg show       # handshake must appear within 30 s
curl http://10.66.0.1:8404/ -m 3 >/dev/null && echo "tunnel ok"   # haproxy stats on the VPS side
```

Give the Umbrel public key to the VPS (`WG_UMBREL_PUBKEY` in `/etc/cryptoast/vps.env`, re-run `install.sh`).

## 6. Firewall (belt and braces)

The Umbrel sits behind the home router, and the tunnel only accepts the VPS
(`AllowedIPs`). `firewall.sh` additionally limits 3333, 4444 and 2299 to the LAN
and the tunnel. Run it with `sudo`; it is not persistent across reboots unless
added to a `@reboot` cron (**to verify**: umbrelOS uses iptables or nftables).

## 7. Exports copy to the VPS

```bash
ssh-keygen -t ed25519 -f ~/.ssh/umbrel-exports -N "" -C umbrel-exports
cat ~/.ssh/umbrel-exports.pub        # → add to /home/exports/.ssh/authorized_keys on the VPS with the rrsync restriction
crontab -e   # add:  */5 * * * * /home/umbrel/cryptoast-pool/deploy/umbrel/push-exports.sh >> /home/umbrel/cryptoast-live/push-exports.log 2>&1
```

## Operations

| Action | Command |
| --- | --- |
| Logs | `cd ~/cryptoast-live && sudo docker compose logs -f --tail 200` |
| Kill switch (100 % to fallback) | `touch ~/cryptoast-live/DB/FORCE_FALLBACK` / `rm` it to resume |
| Health | `curl -s localhost:2299/api/reward/health \| jq` |
| Who is seen | `curl -s localhost:2299/api/reward/top?limit=20 \| jq` |
| Restart | `sudo docker compose restart` (ledger and exports survive, miners reconnect) |
| Update code | rsync from the Mac (step 2), then `sudo docker build -t cryptoast-pool:live . && cd ~/cryptoast-live && sudo docker compose up -d` |
| Raw block copy | `ls ~/cryptoast-live/DB/reward/blocks/` then `bitcoin-cli submitblock "$(cat file.hex)"` if ever needed |
