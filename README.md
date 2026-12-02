# Lido

NestJS + TypeScript solo Bitcoin stratum mining server. Fork of [Public Pool](https://github.com/benjamin-wilson/public-pool) with Stratum V1 + V2, Discord/Telegram alerts, and Umbrel packaging.

Companion dashboard: [`lido-ui`](https://github.com/KevinGuest/lido-ui) · Umbrel app: [`lido-app`](https://github.com/KevinGuest/lido-app)

## Cryptoast live fork (branch `cryptoast`)

This branch adds a coinbase reward split for a public 24 h solo-mining live
(2026-12-05, 10:00 Europe/Paris). 100 % of the coinbase is split pro rata to accepted share
difficulty; whatever cannot be paid in the coinbase goes to a single fallback
address controlled by the operator. From there, shares below the minimum output
are pooled and donated to OpenSats, and shares beyond the output cap are paid by
hand from the exported ledger (`tools/repartition.py --out-excluded`).

| Piece | Where |
| --- | --- |
| Pure split rule, self-validated before every job | `src/reward/reward-split.ts` (+ `.spec.ts`) |
| Ledger (`share_ledger`, 5 min buckets, never pruned), exports, kill switch | `src/reward/reward-split.service.ts` |
| Health, events, Telegram alerts | `src/reward/reward-watchdog.service.ts` |
| Raw copy of every submitted block | `DB/reward/blocks/*.hex` (+ `.json` with decoded coinbase) |
| Manual redistribution (Sparrow send-to-many CSV) | `tools/repartition.py` |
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
to pay 100 % to the fallback address within 1 s; delete it to resume the split.

Configuration: see the "Cryptoast live" block at the end of `.env.example`.
`SV1_START_DIFFICULTY` sets the starting difficulty of SV1 sessions (Lido default 100000);
the password `d=<n>` may raise or lower it, `mining.suggest_difficulty` always wins, and
sessions without any share for 180 s are dropped by Lido's vardiff.
The pool refuses to start if `REWARD_FALLBACK_ADDRESS` is not valid for
`NETWORK` or does not match `REWARD_FALLBACK_ADDRESS_PIN`.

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
