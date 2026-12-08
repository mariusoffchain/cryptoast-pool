# Lido

NestJS + TypeScript solo Bitcoin stratum mining server. Fork of [Public Pool](https://github.com/benjamin-wilson/public-pool) with Stratum V1 + V2, Discord/Telegram alerts, and Umbrel packaging.

Companion dashboard: [`lido-ui`](https://github.com/KevinGuest/lido-ui) · Umbrel app: [`lido-app`](https://github.com/KevinGuest/lido-app)

## Cryptoast live fork (branch `cryptoast`)

This branch is a modified version of [Lido](https://github.com/KevinGuest/lido), changed by
Marius Farashi (Offchain Media) between 2026-10 and 2026-12 and distributed under the same
GPL-3.0 licence. It adds a coinbase reward split for a public 24 h mining live
(2026-12-05, 10:00 Europe/Paris; shares are counted from 2026-12-04, 07:00).

100 % of the coinbase is split pro rata to accepted share difficulty. The 50 largest parts
are paid in the block itself (`REWARD_MAX_OUTPUTS=51`, fallback output included). Whatever
cannot be paid in the coinbase goes to a single fallback address controlled by the operator:
parts below the minimum output are pooled and donated to OpenSats, parts beyond the 50
addresses are paid by hand. Each submitted block gets a settlement file
(`DB/reward/blocks/settlement-<height>-….json`): for every address of the ledger when the
block's split was computed, what it was entitled to, what the block paid it and what it is
still owed (`entitlements`, `owedTotal`). In fallback mode the block pays nobody, so the
file lists everybody as owed. The hand redistribution starts from that file, because the
ledger keeps growing after the block.

What happened during the live, what was changed and why, with a technical appendix, is in
[`docs/bilan-du-live.md`](docs/bilan-du-live.md) (in French).

After `REWARD_WINDOW_END` no new share is counted, and a block found later is still split
on the ledger as it stood at the end. Create the kill-switch file to send later blocks to
the fallback address instead.

Limits worth knowing before pointing a machine at it:

- Stratum V1 miners rebuild the whole coinbase. With 50 payouts it is about 2.3 KB.
  NerdMiner 1.8.3 only reads 255 bytes of it and cannot mine here. Bitaxe (ESP-Miner
  2.15.4) copies it onto an 8 KB task stack, which is why the cap is 50 and not higher.
- Bitcoin Core reserves about 8 000 weight units for the coinbase. The pool drops the last
  transactions of the template until the heaviest coinbase it may build fits
  (`src/utils/template-fit.utils.ts`).
- Several machines may share one `address.worker`: they are listed as one row with their
  summed hashrate.
- The ledger lives in the memory of 1 process and is written to SQLite every 10 s and on
  shutdown. Run a single process: with a cluster each worker would split on its own shares.
- The API has no accounts. Requests that change something (notification settings, key
  rotation, share injection) are only accepted from the machine itself.

| Piece | Where |
| --- | --- |
| Pure split rule, self-validated before every job | `src/reward/reward-split.ts` (+ `.spec.ts`) |
| Ledger (`share_ledger`, 5 min buckets, never pruned), exports, kill switch | `src/reward/reward-split.service.ts` |
| Health, events, Telegram alerts | `src/reward/reward-watchdog.service.ts` |
| Room for the coinbase in the block template | `src/utils/template-fit.utils.ts` |
| Address check shared by authorization, split and coinbase | `src/utils/payable-address.utils.ts` |
| Raw copy of every submitted block | `DB/reward/blocks/*.hex` (+ `.json` with decoded coinbase) |
| Split carried by a found block, and what is still owed | `DB/reward/blocks/settlement-*.json` |
| Manual redistribution from a ledger (Sparrow send-to-many CSV) | `tools/repartition.py` |
| Simulated miner (e2e and load tests) | `tools/sim-miner.js` |
| Publish the ledger after the live (truncated addresses, served under `/exports/`) | `tools/publish-ledger.js` |
| Public aggregator and pages (VPS) | `aggregator/` |
| Deployment (VPS relay, Umbrel) | `deploy/vps/`, `deploy/umbrel/` |

Endpoints (prefix `/api`):

| Endpoint | Purpose |
| --- | --- |
| `GET /reward` | mode, config, projected outputs (addresses truncated unless `REWARD_API_FULL_ADDRESSES=true`) |
| `GET /reward/top?limit=50` | largest contributors |
| `GET /reward/address/:address` | "is my address seen?" with per-worker detail |
| `GET /reward/health` (`?now=1`) | node, template age, reward mode, exports, disk; `overall` ok / degraded / down |
| `GET /reward/events?limit=100` | startup, mode changes, blocks submitted, health transitions |

Kill switch: create the file `REWARD_FORCE_FALLBACK_FILE` (default `DB/FORCE_FALLBACK`)
to pay 100 % to the fallback address; delete it to resume the split. It applies to jobs built
after the file appears: jobs already sent keep their split until the next template, at most
60 s later.

Configuration: see the "Cryptoast live" block at the end of `.env.example`.
`SV1_START_DIFFICULTY` sets the starting difficulty of SV1 sessions (Lido default 100000);
the password `d=<n>` may raise or lower it before the first job, `mining.suggest_difficulty`
wins when it is sent, and sessions without any share for 180 s are dropped by Lido's vardiff.
A share is validated and credited at the difficulty its job was sent with, so a difficulty
change only applies to later jobs.
The pool refuses to start if `REWARD_FALLBACK_ADDRESS` is not valid for
`NETWORK` or does not match `REWARD_FALLBACK_ADDRESS_PIN`. The pin is required on mainnet.

Tests: `npm test -- src/reward` (unit) and, on regtest,
`node tools/sim-miner.js --addresses regtest/miners.txt --clients 3 --diff 0.0005 --duration 40`
then compare the coinbase of the found block with `DB/reward/blocks/*.json`.

## Installation

```bash
npm install
```

Copy `.env.example` to `.env` and fill in Bitcoin RPC (and optional alert) settings. Requires Node.js `>=22.12.0`.

## Running the app

```bash
# development
npm run start

# watch mode
npm run start:dev

# production build
npm run build
npm run start:prod
```

## Test

```bash
npm run test
npm run test:cov
```

## Web interface

See sibling [`lido-ui`](https://github.com/KevinGuest/lido-ui). Useful pool endpoints:

| Endpoint | Purpose |
| --- | --- |
| `GET /api/client` | List all workers |
| `GET /api/info/sv2` | Stratum V2 authority public key |
| `GET /api/widgets/workers` | Umbrel workers widget |

## Stratum V2

Optional dual-stack Mining Protocol listener (Noise + standard/extended channels) on `STRATUM_V2_PORT` (default `4444`). Enable with `ENABLE_STRATUM_V2=true`. Stratum V1 on `STRATUM_PORT` is unchanged.

See `.env.example` for `SV2_AUTHORITY_PRIVKEY`, `SV2_START_DIFFICULTY`, and `SV2_TARGET_SHARES_PER_MINUTE`.

Miners need the pool authority public key for Noise auth. Lido exposes it at `GET /api/info/sv2` (`authorityPublicKey`) and shows it in the Connect dialog’s SV2 tab. If `SV2_AUTHORITY_PRIVKEY` is unset, a key is generated and persisted under `DB/sv2-authority.privkey` so the pubkey survives restarts. Set `SV2_AUTHORITY_ROTATABLE=false` on public/shared pools so the rotate API/UI stays off.

`GET /api/info/sv2` also returns process-local `rejectedSharesByCode` (SubmitSharesError breakdown; not persisted across restarts).

**Not included (parked):** Job Declaration (JDP), Template Distribution (TDP), and `SET_CUSTOM_MINING_JOB` / work selection. Clients that set `REQUIRES_WORK_SELECTION` are rejected at `SetupConnection` with `unsupported-feature-flags`. Extranonce allocation is already unique per channel (process-namespaced); revisit only if multi-process collisions or proxy sub-allocation appear.

### SRI interop

Use the Stratum Reference Implementation as a conformance oracle against this pool. Maintainer checklist and commands: [`scripts/sv2-sri-interop.md`](scripts/sv2-sri-interop.md).

## Alerts

Optional Discord and Telegram notifications for blocks found, struggling miners, and pool digests. Configure via `.env` (`DISCORD_*`, `TELEGRAM_*`) or the UI Settings page when running with `lido-ui`. See `.env.example`.

## Deployment

Image: `ghcr.io/kevinguest/lido` (published by `.github/workflows/publish.yml`).

Umbrel pulls this as the `server` service together with `ghcr.io/kevinguest/lido-ui` — not upstream `benjamin-wilson/public-pool`.

### PM2

```bash
pm2 start dist/main.js
```

When running in PM2 cluster mode, start the PM2 daemon with OS-level connection scheduling. The environment variable must be present when the PM2 daemon starts, not only in the worker configuration:

```bash
NODE_CLUSTER_SCHED_POLICY=none pm2 start ecosystem.config.js
```

Cluster-mode connection dropping requires Node.js `22.12.0` or newer.

`STRATUM_MAX_CONNECTIONS_PER_LISTENER` is enforced per worker and Stratum port. Size it using the busiest port: `worker count * limit`. For example, 28 workers with the default limit of `10000` allow up to `280000` connections on one port.

## Docker

Build:

```bash
docker build -t lido .
```

Run (Stratum V1 + API; enable SV2 in `.env` and publish `4444` if needed):

```bash
docker container run --name lido --rm \
  -p 3333:3333 -p 2299:2299 \
  -v .env:/public-pool/.env \
  lido
```

Container paths still use `/public-pool` (historical WORKDIR).

### Docker Compose

```bash
docker compose build
docker compose up -d
```

Binds to `127.0.0.1` by default. To expose Stratum on the host:

```diff
    ports:
-      - "127.0.0.1:3333:3333/tcp"
+      - "3333:3333/tcp"
```

To reach Bitcoin RPC from Docker, add to `bitcoin.conf`:

```
rpcallowip=172.16.0.0/12
```
