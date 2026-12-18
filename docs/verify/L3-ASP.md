# L3 ASP: verification record

Date 2026-12-18. Code: `services/asp/` (standalone package `@twofold/asp`, SDK 1.1.0, viem 2.45.3).
Fork: anvil, chain 97, NETWORK `anvil-fork-97-l3`, ports anvil 8547, relayer 3102, ASP 3202. Raw logs: `.work/asp-e2e/` (or `$TWOFOLD_WORK_DIR`).

## Endpoints

| Route | Answer |
|---|---|
| `GET /association-set/root` | `{root}` decimal, `0` while the set is empty |
| `GET /association-set/leaves` | `{leaves}` decimal, published leaves only, tree order |
| `GET /public-key` | `{publicKey}` X25519, derived from the ASP key file |
| `GET /:chainId/public/event-snapshot/payload` | snapshot of everything indexed up to an epoch-aligned block (never below the deploy block); rows: deposits, transacts, ragequits, leaves, keystoreLeaves; parsed by the SDK's `HttpASPDataProvider` with no drops |
| `GET /:chainId/public/note-events?since&until` | `{events, lastSyncedBlock}`; 400 unless `since` is a multiple of `epochBlocks` and `until + 1` is a multiple (inclusive whole epochs, the L1 rule); a missing bound is open |
| `GET /rules` | version, epoch size, batch mode (`demo: true` flag in demo mode), rule texts, parameters, denylist |
| `GET /decisions[?sinceBatch=n]` | batch summaries and per-leaf decisions: leaf hash, decision, rule id, batch time. No label, commitment, address or block |
| `GET /health` | status, chain, indexed block, head, published leaf count and root |
| `GET /labels/:n/status` | 404 (as every unknown route and every non-GET) |
| `/admin/*` | 404 unless `ADMIN_ENABLED=1` (test harness only): `run-batch`, `approve-label` (day-1 flow compatibility), `state` |

`chainId` in the path or query that differs from the deployment gives 404/400, and so does a different `entrypoint` query. Yield feeds (`ppusdc-rate-history`, `yield-deposits`) are not served (404): the SDK only reads them for the "earned" display, and a 404 means "not enabled" (L4 note).

## Behaviour

- Indexer: `eth_getLogs` over PoolVault, Entrypoint, ASPRegistry and Keystore addresses, chunks of `LOGS_CHUNK` (10,000), 2 blocks behind the head. Persisted as append-only `events.jsonl` (torn last line ignored).
- Vetting: each `LabelRegistered` ciphertext is decrypted with the ASP key; label, commitment and leaf are recomputed with the SDK's own services; the commitment must match a pool `Deposited` event in the same transaction. Ciphertexts that do not decrypt or do not match are counted (`ignored`), not queued. Only leaf, block, depositor, asset and value are kept (no label).
- Batches: scheduled at 00/06/12/18 UTC, demo mode every 10 minutes (`BATCH_MODE=demo`, flagged in `/rules` and `/health`), manual for tests. A slot missed while down runs once at start. One `ASPRegistry.updateASPRoot` per batch with the postman key. Leaves approved in one batch are sorted by value, so order carries no deposit order.
- Rules v1, evaluated at batch time: R1 at least 15 confirmations (the deposit block counts as the first; otherwise the deposit stays pending, no decision logged); R2 depositor not on the denylist (`DENYLIST`, `DENYLIST_FILE`); R3 value at least the pool minimum read from `Entrypoint.assets(asset)`.
- Crash safety: the batch is written to `asp-state.json` as `inflight` before the root is sent, finished idempotently on restart (root on chain: commit; root not on chain: dropped and redone).
- Access log `access.log`: `{t, route class, ip}` only; one proxy hop (`TRUST_PROXY=1`, loopback peer: rightmost `X-Forwarded-For`). Console logs hold route class, status and time only.

## Tests

`npx vitest run` in `services/asp`: 16 tests pass (3 files): rules and slot arithmetic; batches with real SDK ciphertexts (R1-R3, deferral, leaf sorting, log without depositor or label, restart persistence, crash after the log write, root never reached chain); HTTP surface (all routes, 404s, scope refusals, epoch 400s, SDK `HttpASPDataProvider` parsing note-events and snapshot, access log content). `tsc --noEmit` clean.

## Day-1 flow on the fork (`scripts/e2e-day1.sh`)

`infra/chain97/flow.ts` unmodified, against this ASP (manual batches, `ADMIN_ENABLED=1`, 1 block per second from `scripts/mine.mjs` so deposits gather 15 confirmations). All 8 steps passed, 276 s: register, deposit (proof 8.9 s), ASP approval (50.5 s, mostly waiting for 15 confirmations), relayed transfer, Bob discovery, relayed withdrawal, payment request, ragequit. Note: the SDK's own scan sent one unaligned `note-events` request, which got 400 and fell back to the chain; the L2 mirror sends aligned ranges.

## After the flow (`scripts/verify-fork.sh`, `scripts/verify-r3.sh`)

| Check | Result |
|---|---|
| Restart keeps approvals | root and leaf equal before and after restart and equal `ASPRegistry.latestASPRoot()`; decision log unchanged (2 lines) |
| Epoch-misaligned request | `since=1001&until=1999` and `since=1000&until=1000`: 400; `since=1000&until=1999`: 200; no bounds: 200 |
| `/labels/123456789/status` | 404 |
| R2 (denylist = Alice, fresh index re-read from the deploy block) | both Alice deposits rejected, rule R2, no root published, leaves empty |
| R3 (pool minimum raised to 0.05 BNB on this fork, fresh index) | 0.1 BNB deposit approved and published (registry root equals served root), 0.005 BNB deposit rejected R3 |
| Memory | working set 175-176 MB after restart, snapshot and a full re-index (Windows, run through `tsx`); container limit 200 MB with `--max-old-space-size=160` |

Memory is close to the limit. If the container gets killed, the first lever is running compiled JavaScript instead of `tsx` (saves the loader); the SDK import (snarkjs, circomlibjs) is the bulk.

## Deployment files (not deployed)

`services/asp/Dockerfile` and `compose.yaml` (ASP 127.0.0.1:8702, 200 MB; relayer 127.0.0.1:8701, 400 MB; secrets as files, `TRUST_PROXY=1`). The compose file lists the files the host must supply (`asp.key`, `postman.key`, `relayer.key`, deployment and relayer config JSON). The image and compose were not built here (no docker on this host).

## Open

- Postman key on the public deployment is the deployer key (holds `POSTMAN_ROLE`); a separate postman key needs a role grant by the deployer.
- Fork-only: reorgs deeper than the 2-block index lag are not handled (BSC fast finality makes this unlikely on chain 97).
- `/decisions` publishes the batch time of the slot (not the minute of the run) for scheduled and demo modes.
