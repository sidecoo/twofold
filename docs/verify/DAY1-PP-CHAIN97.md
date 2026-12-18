# Day 1: Privacy Pools v2 on BSC testnet (chain 97)

Date: 2026-12-18. Host: Windows 11, Git Bash, Node 24.22.1, forge/anvil/cast 1.8.6, no docker.
Upstream: `0xbow-io/privacy-pools-v2-monorepo` @ `c06c4b9` (branch `sdk-1.2.0`). Client SDK:
`@0xbow/privacy-pools-v2-sdk@1.1.0` from npm (installed in `infra/chain97/`).
Machine-readable record: [`day1-chain97.json`](day1-chain97.json). Upstream patches: [`upstream-patches.diff`](upstream-patches.diff) (none).

## Result

| | Status |
|---|---|
| Local fork of chain 97: deploy, ASP, relayer, full flow with real Groth16 proofs | **Done.** Clean run passed all 8 steps (deposit, transfer, relayed withdraw, plus payment request and ragequit). Two later-stage runs also passed. |
| Public chain 97 | **Waiting for tBNB.** Deployer `0xF0e025a7F43aa6C66A245BD5D18Df4834D2a858b` holds 0 tBNB (checked 07:47 UTC). A forge dry run against public chain 97 succeeds and needs ~0.0042 tBNB for the deploy. |
| Upstream source patches | None. One Windows checkout fix (git symlink), see below. |
| SDK 1.1.0 vs c06c4b9 relayer and contracts | Compatible for every call used (details, transfer quote, withdrawal quote, relay transfer, relay withdrawal). |

## What is in the repo

`infra/chain97/` (every script reads `RPC_URL` and `NETWORK`; keys only from `KEYS_FILE`, outside the repo):

| File | Purpose |
|---|---|
| `common.sh` | shared settings, `key_of` (reads one key from `KEYS_FILE`, never echoes) |
| `anvil-fork.sh` | foreground anvil, fork of chain 97 via publicnode, chain id 97 |
| `fund-fork.sh` | fork only: 100 BNB to the four keys via `anvil_setBalance` |
| `deploy.sh` + `record-deployment.mjs` | upstream `DeployE2ELocal.s.sol:runLocal()`; writes `deployments/$NETWORK.json`; `DRY_RUN=1` simulates; off-fork pins gas price 0.1 gwei |
| `relayer.config.template.json` + `gen-relayer-config.mjs` + `start-relayer.sh` | renders the relayer config from the deployment record (native BNB only, symbol BNB); signer key only via `SIGNER_PRIVATE_KEY_EVM_97` env |
| `asp.ts` + `start-asp.sh` | upstream mock ASP with a deploy-block event snapshot; postman = DEPLOYER |
| `flow.ts` | the end-to-end flow with the npm SDK, times every step, proof and tx, writes `.state/$NETWORK/flow-*.json` |
| `distribute.ts` | public chain: tops RELAYER/ALICE/BOB up from DEPLOYER (refuses below 0.05 tBNB) |
| `probe-getlogs.ts` | read-only `eth_getLogs` range probe of public chain-97 RPCs |
| `lib/env.ts`, `tsconfig.json`, `package.json`, `README.md` | shared TS settings, typecheck config (`tsc` passes), deps |

## Step by step

### 1. Install and build (Windows native)

| Command | Result | Time |
|---|---|---|
| `npx pnpm@10.27.0 install --frozen-lockfile` (monorepo root) | ok, 1550 packages | 2 min 53 s |
| `forge build --skip test --skip '*/test/*'` (packages/contracts) | first failed: `lean-imt/LeanIMT.sol` not found (Windows symlink, see "Upstream patches"); ok after the junction | 91 s |
| `pnpm build:relayer-deps` | fails on Windows: the npm script quotes its turbo filters with `'...'`, which cmd.exe passes literally (`No package found with name ''@privacy-pools-v2/relayer...''`). Ran the same turbo command from bash instead: `pnpm exec turbo run build --only '--filter=@privacy-pools-v2/relayer^...' '--filter=!@privacy-pools-v2/circuits' '--filter=!@privacy-pools-v2/contracts'` | 6/6 ok; turbo 4 min 14 s (5 min 51 s incl. npx) |
| `pnpm exec nest build` (packages/relayer/relayer) | ok (webpack compile 138 s) | 6 min 54 s incl. npx |
| `npm install` in `infra/chain97` (SDK 1.1.0, viem 2.45.3, tsx 4.20.3) | ok; npm 11 skipped `esbuild`/`blake-hash` install scripts, both work without them | ≈3-4 min (not timed precisely) |

Nothing Linux-only was needed. Upstream's own e2e helpers use `process.kill(-pid)` process groups (POSIX), but we do not use them; our scripts run each service in the foreground.

### 2. Fork chain 97

`./anvil-fork.sh` (`anvil --fork-url https://bsc-testnet-rpc.publicnode.com --chain-id 97 --no-rate-limit --retries 10 --timeout 60000`), then `./fund-fork.sh`. Clean run forked at block **149155470**.

### 3. Deploy

`./deploy.sh` with DEPLOYER. `runLocal()` works on chain 97 **unchanged**:
- it builds its `SystemConfig` locally (`_buildLocalConfig`, every role = deployer) and never calls `_configForChain` / `_assetsForChain` / `_governanceForChain`, so `ChainConfigRegistry` and `ChainAssetRegistry` (which only know Sepolia, Arbitrum, Base, ...) are never consulted;
- `DeploymentVerifier.validateSystemConfig` / `verifyDeployment` contain no chain-id checks;
- `_resolveAnnouncer()` only requires chain id 31337 when the canonical ERC-5564 Announcer has no code; on chain 97 it has code (709 bytes), so it is reused;
- PoseidonT3/T4 resolve at their canonical CREATE2 addresses; forge additionally deploys the `LeanIMT` library through the Arachnid CREATE2 factory (present on chain 97).

So no chain-97 script variant was needed; `deploy.sh` calls upstream directly. 40 transactions, **32,195,075 gas**, 56-64 s on the fork with a warm compile (133 s on the first run, 56 s of it compiling).

Deployed addresses (identical on all three fork runs: same deployer, nonce 0; a public deploy done **before** `distribute.ts` will land on the same addresses, as the dry run below confirms):

| Contract | Address |
|---|---|
| AccessRouter | `0xD77E352cB435f430C74F31f6BD340c7Ee533a7E8` |
| Keystore (proxy) | `0xe00207ff03b227002fA45e2BB35A96C0e86A1D11` |
| ASPRegistry (proxy) | `0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2` |
| PoolVault (proxy) | `0x4e824723d59eB8392B577dc5114da4ddB46D59Fe` |
| Entrypoint (proxy) | `0x03Fd87856Ee08E65852182877f667586E392bF6B` |
| PrivacyPoolRelay | `0xE3577ad752a752D910FDf157A483BCe0043E1729` |
| LeanIMT library (CREATE2) | `0x5e41591fa585570de027d77c07fe36a68e6aaa64` |
| ERC-5564 Announcer (existing) | `0x55649E01B5Df198D18D95b5cc5051630cfD45564` |
| PoseidonT3 / T4 (existing) | `0x3333333C0A88F9BE4fd23ed0536F9B6c427e3B93` / `0x4443338EF595F44e0121df4C21102677B142ECF0` |
| Roles (admin, ops, upgrader, pauser, entrypoint manager, postman) | DEPLOYER `0xF0e025a7F43aa6C66A245BD5D18Df4834D2a858b` |

Deploy block (clean run): **149155471** (last deploy tx 149155510). All 40 tx hashes with gas: `day1-chain97.json` (kind `tx`, what `deploy: ...`). Native BNB enabled on the Entrypoint: `minAmount 1`, `vettingFeeBPS 0`, `maxRelayFee uint256.max`.

Public chain 97 dry run (`NETWORK=bsc-testnet RPC_URL=https://bsc-testnet-rpc.publicnode.com DRY_RUN=1 ./deploy.sh`): simulation succeeds, same addresses, **41,962,446 gas estimated = 0.0042 tBNB at 0.1 gwei**. Forge's own fee estimate on chain 97 is 1 wei (base fee 0) although the RPC answers `eth_maxPriorityFeePerGas` = 0.1 gwei; validators would not accept that, so `deploy.sh` pins `--with-gas-price/--priority-gas-price 100000000` off-fork.

### 4. Mock ASP and relayer

- `./start-asp.sh` → `asp.ts`: upstream `startEvmMockAsp` (imported from `packages/mock-asp/src`), postman key = DEPLOYER from `KEYS_FILE`, entrypoint scope enforced, **plus** `EvmDeploymentSnapshotSource(deploymentBlock)`. Upstream's `start:evm` CLI omits that snapshot source, which makes SDK discovery fall back to a from-genesis `eth_getLogs` scan that neither the fork nor any public chain-97 RPC can serve. Fork mode (retry + `evm_mine` nudge) only when `NETWORK=anvil*`; on public chain 97 a root update is one plain tx.
- `./start-relayer.sh`: renders `.state/$NETWORK/relayer.config.json` (chain 97, PrivacyPoolRelay, PoolVault, Entrypoint, fee receiver = RELAYER, flat fee 21000 wei, 10 bps, quote TTL 120 s, native `0xeeee...eeee` ticker BNB quoter `Native`), sets `RELAYER_ALERTS_DISABLED=true` and `SIGNER_PRIVATE_KEY_EVM_97`, runs `node dist/main.js`. The config schema requires `signer_private_key` in the file, so the file carries an all-zero placeholder (invalid key → fails closed if the env override is missing); this is the same pattern upstream uses in `relayer.config.testnet.json`. `/v1/details/evm/97` reports `relayerAddress = 0x4Aa9...35cB` (RELAYER), `relay = 0xE357...1729`.
- Both up 30 s after start (relayer boot dominates).

### 5. Flow (`./node_modules/.bin/tsx flow.ts`)

Session wiring: `PoolSessionBuilder.fromConfig({ chainId: 97, deployment: {poolAddress, entrypointAddress, keystoreAddress, aspRegistryAddress, relaySwapsAddress: 0x0}, deploymentBlock, aspUrl, relayers: [relayerInfoFromDetails(/v1/details)], protocolKeys, circuitArtifactsDir: packages/circuits/build, walletInteractor: viem })` `.withRpcInteractor(new ViemRPCInteractor({ publicClient, chunkSize: LOGS_CHUNK (10,000), minFromBlock: deploymentBlock }))` `.withGroth16Prover(TimedProver)`. Protocol keys come from `CryptoService.deriveKeysFromSignature` over an EIP-712 `Twofold/KeyDerivation` signature, so they are deterministic per EOA (a re-run finds the keystores already registered).

Clean run (fresh fork, fresh deploy, nothing registered), `flow-2026-12-18T07-44-26-854Z`: **all steps passed**, 130.3 s in-process, 157.4 s wall (27 s is `tsx` + SDK module load).

| Step | Result | Step time | Proofs (snarkjs fullProve) | Tx (gas) |
|---|---|---|---|---|
| setup: `/v1/details`, key derivation, 2 sessions | ok | 1.1 s | | |
| 1a. Alice registers keystore | ok (2 txs: setAuthPolicy, viewing key) | 1.9 s | | `0x993e0494…84fd4a` (192,432), `0x881f15d3…df97dbe` (50,693) |
| 1b. Bob registers keystore | ok, sent by Bob (his only txs) | 1.5 s | | `0xc38f11de…ea8609` (226,044), `0x5576f34e…282e43` (50,693) |
| 2. Alice deposits 0.1 BNB | ok | 3.5 s | deposit 1.85 s | `0x879c0e88…9fa0de` (493,477) |
| 3. ASP approves label, root on-chain, Alice's note ACTIVE | ok | 19.2 s (≈21 s of it is `anvil_mine 70`, see below) | | root `0x3447dd21…40432e` (102,188) |
| 4. Alice → Bob 0.04 BNB inside the pool, **relayed** (`prepareTransfer` + `relayTransfer`) | ok, tx.from = relayer, fee 0.00099 BNB | 6.4 s | transact_1x2 2.46 s + transact_1x2 2.73 s | `0x0f2be350…78aae10` (783,890) |
| 5. fresh Bob session finds the 0.04 note with his viewing key | ok, ACTIVE | 22.7 s (finality mine) | | |
| 6. Bob withdraws 0.03 BNB via relayer to a fresh address | ok: recipient `0x2656…C0ad` got exactly 0.03 BNB; Bob nonce 2→2; tx.from = relayer; fee 0.00125 BNB | 4.1 s | transact_1x1 2.83 s | `0x58abcc0d…cc57bed3` (706,583) |
| 7. payment request: Bob requests 0.01, Alice pays (relayed), Bob's session finds it by tag | ok | 26.4 s | transact_1x2 2.39 s + 2.95 s | `0xf8ebe0d5…f0b920c71` (782,726) |
| 8. ragequit: Alice deposits 0.005 BNB, never approved, exits without the ASP | ok, note EXITED, +0.004523 BNB after gas | 23.6 s | deposit 0.37 s, ragequit 1.08 s | deposit `0x5cb74a28…a8d070f` (514,134), ragequit `0x59db0522…a035ec329` (476,829) |
| summary | Alice ACTIVE 0.04802 BNB, Bob's fresh session ACTIVE 0.00875 BNB (change of his note) | 19.8 s | | |

Full hashes, blocks and gas: `day1-chain97.json`. Relayer-side request times: relay transfer 681 ms, relay withdrawal 637 ms, quotes 4-31 ms.

Proof times on this host (8 proofs per run): deposit 0.37-3.05 s, transact_1x1 2.83-4.51 s, transact_1x2 2.39-5.39 s, ragequit 1.08-1.73 s (lower bound = clean run 3, upper = run 2; the host had < 1 GB of free RAM during the session).

What the flow proves for the privacy story: Bob's address sends only his keystore registration; the transfer that pays him and the withdrawal that cashes him out are both submitted by the relayer, and the withdrawal goes to an address with no history. The relayed transfer also keeps Alice's address off the transfer tx.

Runs: run 1 (fresh fork) stopped at step 3 because of a flow bug (see SDK notes: `discoverNotes()` return value); fixed, run 2 (same deployment, keystores already registered) passed every step; run 3 is the clean run above.

### 6. Re-runnable commands

See `infra/chain97/README.md`. Local fork end to end: `./anvil-fork.sh &`, `./fund-fork.sh`, `./deploy.sh`, `./start-asp.sh &`, `./start-relayer.sh &`, `tsx flow.ts`. Public: `NETWORK=bsc-testnet RPC_URL=https://bsc-testnet-rpc.publicnode.com`, `./deploy.sh` (first, to keep the fork's addresses), `tsx distribute.ts`, the two services, `tsx flow.ts` (deposit defaults to 0.01 tBNB off-fork).

### 7. Public chain 97

`cast balance 0xF0e025a7F43aa6C66A245BD5D18Df4834D2a858b --rpc-url https://bsc-testnet-rpc.publicnode.com` → **0** (07:47 UTC), below the 0.05 threshold, so no public deploy or flow was run. `distribute.ts` against public chain 97 exits 2 ("waiting for testnet BNB"); it was exercised on the fork (topped ALICE to 0.03 and BOB to 0.002). Budget once funded: deploy ≈ 0.0042, RELAYER 0.01, ALICE 0.03, BOB 0.002 → 0.05 tBNB covers it.

## Upstream patches

None to source (`upstream-patches.diff` documents this). Windows checkout fix only: `packages/contracts/lib/lean-imt` is a git symlink (mode 120000 → `../node_modules/@zk-kit/lean-imt.sol`); with `core.symlinks=false` git writes a 36-byte text file and forge cannot resolve `lean-imt/...`. A `--remappings lean-imt/=node_modules/@zk-kit/lean-imt.sol/` override does not work because forge drops the trailing slash of a target ending in `.sol`. Replaced the file with a directory junction (`mklink /J`); `git status` shows ` D packages/contracts/lib/lean-imt`. Not needed on Linux (Oracle).

## Incompatibilities and findings

SDK 1.1.0 (npm, 2026-11-20) vs c06c4b9 relayer (package 1.1.0) and contracts:
- Every endpoint used worked with no schema or version errors: `/v1/details/evm/97`, `/v1/quote/evm/97/transfer`, `/v1/quote/evm/97/receive` (withdrawal quote), `/v1/relay/evm/97/transfer`, `/v1/relay/evm/97/withdrawal`. Not exercised yet: `register-and-withdrawal`, `relay-and-announce` (stealth), `batch`, swaps. No fallback to the vendor `evm-sdk` build was needed.
- Chain id: `DEPLOYMENTS` only lists Sepolia (11155111); passing `deployment` explicitly works for 97. `DeploymentAddresses.relaySwapsAddress` is required; the zero address is accepted (the SDK's own Sepolia entry uses it).
- `discoverNotes()` returns only notes found in that scan. A note the session already holds (Alice's own deposit) changes PENDING → ACTIVE silently; read it from `exportAccount()`. Run 1 failed on this.
- `prepareTransfer()` / `prepareFulfillPaymentRequest()` build a self-submit proof and fetch relayer quotes; `relayTransfer()` then builds a second, relay-bound proof. A relayed transfer therefore costs two transact proofs (~2.5-5 s each). Optimisation for the wallet: get the transfer quote directly and call `relayTransfer` with our own `RelayTransferParams`.
- Key derivation: the SDK ships no canonical EIP-712 payload for `deriveKeysFromSignature` (`APP_IDENTIFIER = "TODO-privacy-pools-v2"`). Twofold uses its own typed data; keys are therefore app-specific (another PPv2 wallet would derive different keys from the same EOA). Decide before the demo.
- Mock ASP: upstream `start:evm` has no event-snapshot source (see step 4); its association set is in memory only, so restarting the ASP loses approved labels while the registry keeps the old root (subsequent spends then fail with a leaves/root mismatch).
- Relayer: `signer_private_key` is mandatory in the config file even when the env override is set (placeholder used). Alerts need `RELAYER_ALERTS_DISABLED=true` or a Pub/Sub topic; Telegram webhook logs a warning and stays off.

Chain-id assumptions: none on the `runLocal()` path (step 3). `run()`/`fullDeploy()` would revert on chain 97 (no registry entries, Canon Guard factory per chain) and are not used. `_resolveAnnouncer` would only revert on 97 if the canonical announcer were missing.

`eth_getLogs` on public chain 97 (`probe-getlogs.ts`, 2026-12-18):

| RPC | Limit observed | SDK `getLogsPaginated` |
|---|---|---|
| `bsc-testnet-rpc.publicnode.com` | `to - from ≤ 10,000` (a 10,001-block inclusive range passes); larger → `-32602 query exceeds max block range 10000`, above 50,000 → `-32701`; an `address` filter is mandatory | ok with chunk 10,000 (25,000 blocks in 0.8 s) |
| `97.rpc.thirdweb.com` | `to - from ≤ 1,000`; larger → `-32005 Log response size exceeded` | ok with chunk 1,000 (2,500 blocks in 5.9 s) |
| `data-seed-prebsc-1-s1.bnbchain.org:8545` | every range → `-32005 limit exceeded` | fails after bisecting to 1-block ranges (14 s): never use for reads |

The SDK's chunks are `[start, start + chunk - 1]`, so chunk 10,000 fits publicnode exactly. Publicnode keeps only ~10,000 blocks (~75 min) of **state** (`4444 pruned history unavailable` beyond), which also bounds how long an anvil fork of it stays usable.

Fork-only effects (do not carry over to public chain 97):
- `anvil_mine 70` takes 21.5 s on the fork (each block round-trips upstream); anvil reports `finalized = latest - 64`, and discovery only settles SPENT/EXITED below `finalized`, so steps 3, 5, 7, 8 each spend ~20 s mining. On public chain 97, `finalized` is at the head (fast finality), so these steps should take a few seconds.
- anvil answers `eth_gasPrice` / `eth_maxPriorityFeePerGas` with 1 gwei (`--gas-price` does not change it); chain 97 uses 0.1 gwei, so relayer fees on the fork (0.00099 / 0.00125 BNB) are ~10× what they will be on public chain 97.

## Open problems

1. **tBNB**: deployer needs ≥ 0.05 tBNB, then run the public deploy and flow (commands above).
2. **ASP persistence**: the mock ASP keeps its association set in memory. For the Oracle service it needs to persist leaves (or rebuild them from its own approval log) before anything public depends on it.
3. **anvil died once** (first fork, exit 1 with no message, the second the relayer booted; Windows had < 1 GB free RAM). Not reproduced in the two later forks. If it recurs on this host, run anvil with `--state` dumps or on Oracle.
4. Relayed transfers cost two proofs (SDK prepare path); consider building `RelayTransferParams` directly.
5. Key-derivation payload is ours, not a PPv2 standard (see findings).
6. Not yet exercised: `register-and-withdrawal` (fully gasless onboarding for a recipient who never registers), stealth `relay-and-announce`, batch withdraw, and the Nym transport (`withHttpClient` / custom viem transport) on this deployment.
