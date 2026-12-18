# I1: core wallet API and CLI (integration of L1-L4)

Date: 2026-12-18. Host: Windows 11, Git Bash, Node v24.22.1, anvil 1.8.6, viem 2.45.3, `@0xbow/privacy-pools-v2-sdk@1.1.0`.
Lane ports: anvil `8549`, relayer `3104`, Twofold ASP `3204`, `NETWORK=anvil-fork-97-i1`, `EPOCH_BLOCKS=10000`.
Raw fork e2e record: `infra/chain97/.state/anvil-fork-97-i1/i1-fork-e2e.json`.
Raw DoH measurement: `packages/nym-transport/results/doh-quad9.json`.

---

## 1. Deliverables summary

| Area | Path | Status |
|---|---|---|
| Core wallet API (browser-safe, zero `node:*` imports) | `packages/core/src/` | Done: `TwofoldWallet`, `bsc-testnet` & `bsc-mainnet-readonly`, `deposit`/`spend`/`readonly` roles, SDK wired with `withRpcInteractor(YieldLocalRpcInteractor(mirror.rpcInteractor()))`, `withHttpClient(context.httpClient())`, `withAspDataProvider(mirror.aspDataProvider(asp))`, `withEncryptedStorage` on, `SILENT_LOGGER` (debug logging off), `EPOCH_BLOCKS = 10_000n`, upstream `ViemRPCInteractor` without `minFromBlock` |
| Local yield math (ERC-4626 / Zap / PPRouter) | `packages/core/src/yield-math.ts` | Done: exact `Floor`/`Ceil` rounding from global reads only; 112/112 fork equivalence checks, 0 wei mismatch; 0 amount-bearing `eth_call` sent upstream |
| `flow.ts` mirror mode default | `infra/chain97/flow.ts` | Done: `packages/chain-mirror/e2e/flow-mirror-mode.patch` applied; mirror mode enabled by default (`--no-mirror` opts out), `EPOCH_BLOCKS` default `10_000` |
| CLI wallet (one context per process) | `apps/cli/src/`, `apps/cli/bin/twofold.mjs` | Done: all deposit/spend/readonly flows, Node egress guard installed at process boot before anything else and sealed after tunnel ready, JSONL route log per context, exit IP collision refusal across deposit/spend |
| Quad9 DoH default & live measurement | `packages/nym-transport/src/backend.ts`, `egress-manifest.json`, `results/doh-quad9.json` | Done: switched default DoH from `1.1.1.1` to Quad9 `https://9.9.9.9/dns-query`; measured 12 live Nym tunnel setups |

---

## 2. Unit & typecheck results

| Package | Command | Result |
|---|---|---|
| `packages/nym-transport` | `node ./node_modules/vitest/vitest.mjs run` & `tsc -p tsconfig.json` | **64 passed** (5 files), `tsc` clean |
| `packages/chain-mirror` | `node ./node_modules/vitest/vitest.mjs run` | **50 passed** (3 files, regression) |
| `services/asp` | `node ./node_modules/vitest/vitest.mjs run` | **16 passed** (3 files, regression) |
| `packages/core` | `node ./node_modules/vitest/vitest.mjs run` & `tsc -p tsconfig.json` | **14 passed** (4 files), `tsc` clean |
| `apps/cli` | `node ./node_modules/vitest/vitest.mjs run` & `tsc -p tsconfig.json` | **4 passed** (1 file), `tsc` clean |

`packages/core/test/mainnet.live.test.ts` (live through Nym against 0xbow's BNB mainnet ASP/relayer/RPC and `createNymProvider` against BSC testnet) is configured under `vitest.live.config.ts` (`npm run test:live`) and kept out of default `npm test`.

---

## 3. Chain-97 fork end-to-end integration (`packages/core/e2e/run-fork.sh`)

> **Test-only transport note:** Local loopback services (`127.0.0.1:8549`, `:3104`, `:3204`) cannot be reached through the Nym mixnet, so the fork e2e harness injects `createDirectTestBackend` (explicitly marked test-only in `packages/nym-transport/src/backend.ts`, with `allowLoopbackHttp: true`) into real `TunnelContext` instances with strict `EgressPolicy` and `MemoryRouteLog`.

Deployment on `anvil-fork-97-i1` (deploy block `149189506`, core 40 txs / 32,195,075 gas, swaps 9 txs / 7,129,592 gas, yield 20 txs / 23,376,428 gas):
- PoolVault `0x4e824723d59eB8392B577dc5114da4ddB46D59Fe`, Entrypoint `0x03Fd87856Ee08E65852182877f667586E392bF6B`, Keystore `0xe00207ff03b227002fA45e2BB35A96C0e86A1D11`, ASPRegistry `0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2`, PrivacyPoolRelay `0xE3577ad752a752D910FDf157A483BCe0043E1729`, ERC-5564 Announcer `0x55649E01B5Df198D18D95b5cc5051630cfD45564`.
- Native yield (simulated mock Aave): share `0x3406996c6D760B6725cd13D769B3ff168Ccdfa37`, zap `0x3d930f5c6cD0F1A834574A74a5b8D303915ce03B`, router `0xBa0Add24bcc1cE96d00cC2239Dac973455eE90aC`, MockWETH9 `0xf8EB0aA702Fc1B07fFB6F37fB8c3b3878d98A726`.

Total e2e wall time (all 12 steps): **358.6 s** (includes anvil `anvil_mine 70` finality waits and localhost relayer throttler pacing).

### 3.1 Flows, transactions and proofs

| Step | Flow & Context | Time | Proof(s) | Tx hash(es) & gas |
|---|---|---|---|---|
| 1 | Register keystores: Alice & Bob (`deposit`) | 5.2 s | — | Alice `0x993e0494…84fd4a` (192,432), `0x881f15d3…df97dbe` (50,693); Bob `0xc38f11de…ea8609` (226,044), `0x5576f34e…282e43` (50,693) |
| 2 | Alice deposits 0.15 BNB (`deposit`) | 3.7 s | `deposit` 1.15 s | `0xffe8cc11cd38d0253ceeac6bde1c5528e961bcf31af8c910639b63b29cca888a` (493,441) |
| 3 | Twofold ASP approval + local `approvalStatus` (`spend`) | 29.5 s | — | ASP root `0x916b450bd1ccda45675fe4893c1ee89f2c238ea2b59fd9c8bdd9a087d845aba4` (102,308); local membership verified (`rootVerified: true`, `setSize: 1`, `exitCollisionCheckPassed: true`, `verifyMirror()` ok) |
| 4 | Private transfer Alice -> Bob 0.04 BNB (`spend`, relayed) | 32.8 s | `transact_1x2` 3.04 s + 3.17 s | `0xcb6f1e0236e1684246abc66d4553c4edacafcea2c1465efb8beb386a9ee8a635` (783,878, `tx.from = relayer`) |
| 5 | Stealth payment (`relay-and-announce`) + ERC-5564 scan & key recovery (`spend`) | 8.2 s | `transact_1x1` 3.05 s | `0xdcbea387211d89dc2d74720e664c17a08e04e03cf3f6eeb07c2449c8bf207c25` (718,387, `tx.from = relayer`); stealth `0x26e1…f8e9` received exact 0.015 BNB, recipient recovered matching private key via mirror epoch-aligned passthrough logs |
| 6 | EIP-712 signed payment request: create, tamper rejection, Keystore verify & pay (`spend`) | 51.1 s | `transact_1x2` 2.19 s + 2.26 s | `0xb98742e2bdfb6ba607442de1d9483dde19504fa7f3f2c3c4b6cb2c606d6b8947` (782,678, `tx.from = relayer`); tampered memo rejected (`InvalidPaymentRequestError`), verified Bob displayed before pay, Bob discovered 0.01 BNB note |
| 7 | Relayed withdrawal to fresh address (`spend`, Bob) | 10.7 s | `transact_1x1` 2.22 s | `0xc69fdea24dfb19fc38eb31a501dbc2eafb7bc3afdacd928cfae51869b0e8a1a6` (712,625, `tx.from = relayer`); fresh `0x84BF…1B17` received exact 0.02 BNB; Bob nonce `2 -> 2` |
| 8 | Cold `register-and-withdrawal` (unfunded Dave: 0 BNB, 0 nonce, unregistered Keystore) (`spend`) | 62.8 s | `transact_1x2` 2.30 s + 2.55 s (fund), `transact_1x1` 2.17 s (cold withdraw) | Fund note `0x99b9cc5271072b364771bb30a26c44ee3189928c7326d1f5f775a03f6880fb7e` (777,726); atomic cold register+withdraw `0x2885d75006251c4d07a1de2235b5b4a1db7c9accb8e71437da926ef635dd55f8` (921,859, `tx.from = relayer`); Dave `0xBC32…01CD` balance `0`, nonce `0`, Keystore now registered; fresh `0xFf0F…6820` got exact 0.015 BNB |
| 9 | Native BNB yield: local math equivalence + deposit & relayed withdraw (simulated yield) | 30.7 s | `deposit` 0.34 s, `transact_1x1` 2.91 s | **112/112** local vs contract equivalence checks (0 mismatches across 7 functions × 8 amounts × pre/post-deposit); deposit `0x47de6434253c12e70e5698d160995016bfa98266c8cd15971aac516d8740473d` (748,917); ASP root `0xb05f27cb…605555` (85,208); relayed withdraw `0xa6e2ee2ef3c815b7775918ed5841a95d71ef21bb6ebbd4dc6693e354675bc303` (887,548, `tx.from = relayer`); recipient got `0.044999954999999998` native BNB, 0 wrapped BNB, Alice nonce unchanged |
| 10 | Ragequit unapproved 0.005 BNB deposit (`deposit`) | 26.7 s | `deposit` 0.73 s, `ragequit` 1.35 s | Deposit `0xe639bd08853a33de3717df87f4187325777375d49ee486bd5e1ff3cf615a6378` (535,184); ragequit `0x19d77391ce58b722533527e3e583f5cd487a3205ad87b7286e86bc878a15ddae` (481,968); note status `EXITED`, `verifyMirror()` passed |
| 11 | Route-log + egress audit + planted targeted reads | <0.1 s | — | See §3.2 |
| 12 | CLI separate-process check (`deposit` & `spend`) | 97.2 s | — | Independent processes with Node guard, JSONL route logs (`24` lines deposit, `3` lines spend), distinct exits `198.51.100.41` vs `198.51.100.42` passed, same exit collision rejected, encrypted vault on disk (`ppv2-enc`, scrypt N=131072 + XChaCha20-Poly1305) |

### 3.2 Route-log and egress audit

| Metric | Measured value |
|---|---|
| Total wire requests across all 10 chain-interactive flows | **1,054** (1,057 route log entries including exit-IP echo) |
| User-specific / amount-bearing / unaligned upstream requests | **0** |
| Legitimate-path refusals by strict `EgressPolicy` | **0** |
| Planted targeted reads refused (`EgressRefused`) | **4 / 4**: `PoolVault.commitments(c)` (`0x49ce8997`), `Keystore.nullifyingKeys(alice)` (`0x696f0061`), `PPYieldToken.previewRedeem(amount)` (`0x4cdad506`), unaligned `eth_getLogs` (`fromBlock: 0x123`) |
| Direct probe to Twofold ASP `/labels/123456789/status` | **HTTP 404** (never called by wallet) |

### 3.3 Shape histogram (G8)

| Shape | Count | Flows |
|---|---|---|
| `1x1` | 4 | `stealth` (1), `withdraw` (1), `cold-register-withdraw` (1), `yield-withdraw` (1) |
| `1x2` | 2 | `transfer` (1), `payment-request` (1) |
| **Total spends** | **6** | **Single-label spends: 6 / 6 (100%)** |

---

## 4. Quad9 DoH (`https://9.9.9.9/dns-query`) live Nym measurement

Measured with `packages/nym-transport/scripts/measure-doh.ts` (12 sequential fresh Node processes over the live Nym mainnet mixnet: tunnel setup, exit IP echo via `api.ipify.org`, then `eth_chainId` / `eth_blockNumber` / `eth_getBalance` on BSC testnet via `bsc-testnet-rpc.publicnode.com`). Raw log: `packages/nym-transport/results/doh-quad9.json`.

| Metric | Value |
|---|---|
| DoH resolver | `https://9.9.9.9/dns-query` (Quad9, IP-literal; separated from Cloudflare app origin) |
| Attempted / Succeeded / Failed | **12 / 9 / 3** (75.0% end-to-end success; tunnel handshake itself succeeded 12/12) |
| Setup time (successful runs, min / median / max) | **8,473 ms / 12,348 ms / 14,521 ms** |
| First request (`api.ipify.org`, min / median / max across 9 ok runs) | **5,048 ms / 6,913 ms / 12,689 ms** |
| Distinct exit IPs across 9 successful runs | 9/9 distinct (`57.129.141.157`, `128.127.180.221`, `93.127.214.16`, `193.24.209.226`, `185.100.86.119`, `138.226.252.47`, `152.53.80.130`, `217.28.130.27`, `172.232.238.161`) |
| Failure causes (3 runs, all at first request after handshake) | Runs 4 & 7: `DNS resolver https://9.9.9.9/dns-query returned Query Refused` (some Nym IPR exit IPs are refused by Quad9); Run 11: `operation timed out` (8,006 ms) |

---

## 5. Fixes made in other packages during integration

1. **`packages/nym-transport/src/backend.ts`, `egress-manifest.json`, `test/context.test.ts`**:
   - Changed `DEFAULT_DOH_ENDPOINTS` from `https://1.1.1.1/dns-query` to Quad9 `https://9.9.9.9/dns-query` and updated the manifest and unit test.
   - Added explicitly labelled test-only `createDirectTestBackend` (`backend.ts`) and opt-in `allowLoopbackHttp?: boolean` (`types.ts`, `context.ts`) restricted strictly to loopback addresses (`127.0.0.1`, `localhost`, `::1`) so local chain-97 fork tests can run through `TunnelContext` + `EgressPolicy` + `RouteLog` without weakening HTTPS enforcement for any non-loopback host.
2. **`packages/nym-transport/src/egress.ts`, `test/egress.test.ts`**:
   - Added `eth_fillTransaction` to `TX_METHODS` (allowed in `deposit` context only; still strictly refused in `spend` context). Viem 2.45.3 calls `eth_fillTransaction` inside `walletClient.sendTransaction` before falling back to `eth_getTransactionCount`/`eth_estimateGas`.
3. **`infra/chain97/flow.ts`**:
   - Applied `packages/chain-mirror/e2e/flow-mirror-mode.patch`, made mirror mode the default (`--no-mirror` opts out), and updated default `EPOCH_BLOCKS` to `10_000`.
4. **SDK 1.1.0 native yield privacy finding (handled locally in `packages/core/src/yield-math.ts`)**:
   - `EvmPoolSessionYieldDeposit.prepareYieldDeposit` calls `PoolSessionDeposit.prepareDeposit` on the `ppWETH` share token, which issues a redundant `ppWETH.allowance(owner, entrypoint)` RPC read before discarding `approvalTxs` in native mode. `YieldLocalRpcInteractor` answers `allowance(owner, entrypoint)` locally (`MAX_UINT256`) only for registered yield vaults when `spender === entrypoint`, preventing the owner address from leaking upstream while keeping `allowance` refused on all other targets.

---

## 6. Open problems / known limits

1. **Quad9 `Query Refused` on some Nym exit IPs**: 2 of 12 live Nym runs got `Query Refused` from `9.9.9.9` at the first DNS query (after tunnel handshake succeeded). A second IP-literal non-Cloudflare DoH fallback (e.g., `9.9.9.11` or `149.112.112.112`) or retrying tunnel setup with a different IPR on DNS `Query Refused` is planned for the next reliability milestone.
2. **Upstream relayer localhost throttler (`5 req / 60s`)**: NestJS `ThrottlerGuard` applies the 5/60s `relay` limit to all endpoints per IP; rapid sequential test flows from `127.0.0.1` require pacing (`fork-e2e.ts` paces at 4/62s). Over Nym, separate contexts use distinct exit IPs.
3. **Deposit context relayer isolation**: `TwofoldWallet.create` skips `/v1/details` and injects a refusing stub relayer in `deposit` contexts so deposit sessions send 0 requests to the relayer (strengthening SPEC G3).
4. **Mainnet read-only live test**: `packages/core/test/mainnet.live.test.ts` is wired and typechecked for on-demand execution (`npm run test:live`), not executed in default offline unit tests.
5. **Yield is simulated**: the fork yield pool uses upstream `MockAavePool` and `MockWETH9` (simulated yield source, as specified in SPEC §2.1).
