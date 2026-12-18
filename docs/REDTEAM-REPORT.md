# Twofold — Security Audit & Red-Team Remediation Report

**Audit Date:** 2026-12-18
**Target:** `twofold` (Nym Mixnet + Privacy Pools v2 dual-layer privacy wallet on BNB Smart Chain)
**Scope:** All 6 workspaces (`packages/nym-transport`, `packages/chain-mirror`, `services/asp`, `packages/core`, `apps/cli`, `apps/web`) and live static web deployment (`apps/web/dist`).
**Severity Breakdown Before Remediation:** 1 Browser Launch Blocker (P0), 0 Critical, 5 High, 8 Medium.
**Remediation Status:** All P0, High (5/5), and Medium (8/8) findings resolved with original counterexample and variant regression tests.

---

## Summary Table

| ID | Severity | Component | Summary | Status | Regression Test Suite |
|---|---|---|---|---|---|
| **P0-WEB** | P0 (Blocker) | `apps/web` | Production browser blank page (`ReferenceError: Buffer is not defined` in `vendor-crypto`) | **Fixed** | `apps/web/test/buffer-boot.test.tsx`, `apps/web/test/zero-external.test.ts` |
| **RT-01** | High | `packages/chain-mirror` | Stale write-once cache on `Mirror.viewingKey()` missed on-chain rotations; `ViewingKeySet`/`Note` non-root trust boundary under-documented | **Fixed** | `packages/chain-mirror/test/redteam-fixes.test.ts` |
| **RT-02** | High | `packages/chain-mirror` | ASP `checkSnapshot()` bypassed via truthy `drops`, duplicate-row length padding, `null` fields, and unchecked economic/attribution fields | **Fixed** | `packages/chain-mirror/test/redteam-fixes.test.ts` |
| **RT-03** | High | `apps/web`, `docs/` | Overclaimed unimplemented Service Worker / sha256 circuit cache; simulated UI log printed fake IndexedDB teardown; browser leak guard missing `allowSameOrigin: true` and `seal()` | **Fixed** | `apps/web/test/buffer-boot.test.tsx` |
| **RT-04** | High | `packages/nym-transport` | Port `9001` allowed arbitrary clearnet hosts across `fetch`/XHR; `NymTunnelContext.#send()` used `redirect: 'follow'` allowing 302 escape; Node guard omitted `dns.promises`, `dns.resolve*`, `dgram` | **Fixed** | `packages/nym-transport/test/redteam-fixes.test.ts` |
| **RT-05** | High | `services/asp` | `INDEX_CONFIRMATIONS=2` without reorg rollback; `/admin/*` lacked Bearer auth & startup guardrails; `sourceIp()` rejected Docker bridge CIDRs | **Fixed** | `services/asp/test/redteam-fixes.test.ts` |
| **RT-06** | Medium | `packages/chain-mirror`, `packages/core` | `TwofoldWallet.sync()` did not invoke `mirror.verify()`; `poolRootIsCurrent(0n, 0)` false-positive on 64-update ring-buffer wrap-around | **Fixed** | `packages/chain-mirror/test/redteam-fixes.test.ts`, `packages/core/test/redteam-fixes.test.ts` |
| **RT-07** | Medium | `packages/nym-transport`, `packages/core` | `EgressPolicy` allowed `eth_sendRawTransaction` in `readonly`, included relayer host in `deposit`, permitted `eth_call` with `from` / historical blocks, and did not check HTTP paths | **Fixed** | `packages/nym-transport/test/redteam-fixes.test.ts`, `packages/core/test/redteam-fixes.test.ts` |
| **RT-08** | Medium | `packages/core` | Unconditional `ppWETH.allowance` bypass broke direct ERC-20 share deposits; unguarded `totalAssets=0` with `totalSupply>0` could produce zero-slippage quotes | **Fixed** | `packages/core/test/redteam-fixes.test.ts`, `packages/core/test/yield-math.test.ts` |
| **RT-09** | Medium | `services/asp` | `ingestLabel()` used `sameTx.find()` on `Entrypoint.Deposited`, allowing multi-deposit transactions to inherit a clean depositor and bypass R2 denylist | **Fixed** | `services/asp/test/redteam-fixes.test.ts` |
| **RT-10** | Medium | `services/asp` | `latestRoot()` mapped RPC timeouts to `null`, causing `finishInflight()` to discard mined batches; `minAmounts` cache lacked TTL | **Fixed** | `services/asp/test/redteam-fixes.test.ts` |
| **RT-11** | Medium | `packages/nym-transport` | `createNymProvider()` checked `eth_chainId` once globally instead of per failover endpoint | **Fixed** | `packages/nym-transport/test/redteam-fixes.test.ts` |
| **RT-12** | Medium | `packages/core`, `apps/cli` | Exit-IP collision check lived only in CLI against single last exit (`deposit A -> deposit B -> spend A` bypassed) | **Fixed** | `packages/core/test/redteam-fixes.test.ts`, `apps/cli/test/cli.test.ts` |
| **RT-13** | Medium | `services/asp`, `packages/nym-transport`, `apps/web` | ASP default `EPOCH_BLOCKS=1000` disagreed with core `10000`; `doh-quad9.json` and built web bundle leaked local developer filesystem paths | **Fixed** | `services/asp/test/redteam-fixes.test.ts`, `packages/nym-transport/test/redteam-fixes.test.ts`, `apps/web/test/zero-external.test.ts` |

---

## Detailed Findings & Remediation Evidence

### P0-WEB — Browser Blank Page (`Uncaught ReferenceError: Buffer is not defined`)
- **Root Cause:** Production Vite builds split `@0xbow/privacy-pools-v2-sdk` and `viem` into `vendor-crypto`, which references Node's global `Buffer` during module evaluation. Without a browser polyfill installed before `vendor-crypto` evaluates, real browsers threw `ReferenceError: Buffer is not defined` on boot (previously undetected because Node's `globalThis.Buffer` leaked into jsdom).
- **Fix:**
  - Added `buffer` (`^6.0.3`) to `apps/web/package.json` and created `apps/web/src/lib/buffer-polyfill.ts` mounting `Buffer` and `global` onto `globalThis`.
  - Split `apps/web/src/main.tsx` into a polyfill bootstrapper that statically imports `buffer-polyfill.ts` and dynamically imports `apps/web/src/bootstrap.tsx` only after `globalThis.Buffer` is installed.
  - Configured `apps/web/vite.config.ts` so `buffer`, `base64-js`, `ieee754`, `preload-helper`, and `buffer-polyfill.ts` compile into a self-contained `vendor-polyfills` chunk; verified `dist/assets/index-*.js` imports `vendor-polyfills` with zero static `import` of `vendor-crypto`.
- **Verification:** `apps/web/test/buffer-boot.test.tsx` deletes `globalThis.Buffer`, runs `ensureBrowserBufferPolyfill()`, mounts `<App />`, and executes EIP-712 + `EgressPolicy` crypto helpers cleanly; `apps/web/test/zero-external.test.ts` verifies the built `dist/` entry chunk order.

### RT-01 — Chain Mirror Keystore Viewing-Key Rotation & Trust Boundary
- **Root Cause:** `Mirror.viewingKey()` delegated to `answerMapping()`, which returns cached entries immediately without syncing (valid for write-once mappings, invalid for rotatable `ViewingKeySet`).
- **Fix:** Rewrote `Mirror.viewingKey()` in `packages/chain-mirror/src/mirror.ts` to always sync to head and verify `Keystore.currentRoot()` before returning the latest mirrored viewing key. Documented explicitly in `mirror.ts` and `THREAT-MODEL.md` that `Keystore.currentRoot()` does not commit to `ViewingKeySet` or `Note` logs, and that EIP-712 signed payment requests (F7) or multi-RPC cross-checks mitigate forged event injection by a hostile RPC.
- **Verification:** `packages/chain-mirror/test/redteam-fixes.test.ts` verifies immediate visibility across consecutive `ViewingKeySet` rotations without any `AuthPolicy` root change.

### RT-02 — ASP `checkSnapshot()` Validation Bypasses
- **Root Cause:** `checkSnapshot()` skipped completeness counts when `snapshot.drops.*` flags were truthy, used array `.length` instead of unique ID sets (allowing duplicate rows to mask omissions), ignored `null` required fields, and omitted economic/attribution fields (`depositedValue`, `asset`, `depositAddress`, `withdrawnValue`, `caller`, `ragequitter`). `aspDataProvider().getEventSnapshot()` returned the raw ASP object.
- **Fix:** Hardened `packages/chain-mirror/src/snapshot.ts` to reject any truthy `drops` entry, forbid `null`/`undefined` on required fields, enforce 1-to-1 bijections via uniqueness sets across all five event arrays, and validate economic and attribution fields against `PoolState`. Updated `Mirror.aspDataProvider().getEventSnapshot()` in `packages/chain-mirror/src/mirror.ts` to return `this.exportSnapshot()` after asserting consistency.
- **Verification:** `packages/chain-mirror/test/redteam-fixes.test.ts` tests `drops` bypass, duplicate-row padding, null required fields, 7 forged economic/attribution field mutations, and stripping of injected ASP fields.

### RT-03 — Web App Honesty & Browser Leak Guard Configuration
- **Root Cause:** `docs/SPEC.md`, `THREAT-MODEL.md`, `docs/ROUTING-REPORT.md`, `visibility.json`, and `apps/web` claimed an active Service Worker offline shell and sha256-pinned circuit cache; `handleSwitchContext()` logged simulated tunnel teardown and IndexedDB wipes; `armBrowserLeakGuard()` omitted `allowSameOrigin: true` and never called `guard.seal()`.
- **Fix:**
  - Updated `apps/web/src/lib/core-bridge.ts` (`armBrowserLeakGuard`) to pass `allowSameOrigin: true` and immediately call `guard.seal()` (temporarily unsealing only during an explicit live Nym probe and re-sealing on `ctx.ready()`).
  - Updated `apps/web/src/App.tsx`, `ContextConsole.tsx`, `captures.ts`, `docs/SPEC.md`, `THREAT-MODEL.md`, `visibility.json`, and `docs/ROUTING-REPORT.md` to state honestly that `apps/web` is a static same-origin console without a Service Worker cache yet (Service Worker offline shell listed as next milestone), and that UI profile switching does not tear down tunnels or wipe IndexedDB.
- **Verification:** `apps/web/test/buffer-boot.test.tsx` asserts sealed guard blocks cross-origin `:9001` and `validator.nymtech.net` fetches and confirms UI context switches emit no fabricated teardown messages.

### RT-04 — Nym Transport Guard Port `9001` Lockdown & HTTP Redirect Escape
- **Root Cause:** `guard-common.ts` allowed any arbitrary clearnet host on port `9001` across all layers (`fetch`, XHR, `sendBeacon`, `EventSource`, `net`), `NymTunnelContext.#send()` passed `redirect: 'follow'` allowing a 302 from an allowlisted host to escape to arbitrary or plain-HTTP hosts, and `guard-node.ts` did not patch `dns.promises.lookup`, `dns.resolve*`, or `dgram.createSocket`.
- **Fix:**
  - Restricted `tunnelPorts` in `packages/nym-transport/src/guard-common.ts` strictly to `TUNNEL_SOCKET_LAYERS` (`WebSocket` with `wss:` only, `net.connect`, `tls.connect`) and bound them to allowlisted `tunnelHosts` / setup-recorded gateway hosts (`Guard.allowTunnelHost()`).
  - Changed `NymTunnelContext.#send()` in `packages/nym-transport/src/context.ts` to `redirect: 'manual'` and throw `EgressRefused` on any 3xx or `opaqueredirect` response.
  - Extended `packages/nym-transport/src/guard-node.ts` to intercept `dns.promises.lookup`, `dns.resolve*`, `dns.promises.resolve*`, and `dgram.createSocket`.
- **Verification:** `packages/nym-transport/test/redteam-fixes.test.ts` covers browser & Node port-9001 lockdown, DNS/UDP guard blocking, and 301/302/307 redirect refusal.

### RT-05 — Twofold ASP Reorg Handling, `/admin/*` Authentication, and Docker Proxy CIDRs
- **Root Cause:** `INDEX_CONFIRMATIONS` defaulted to `2` with no block-hash continuity verification; `/admin/*` had no authentication or non-loopback/production guardrails; `sourceIp()` only trusted loopback peers, breaking Docker bridge deployments (`172.16.0.0/12`).
- **Fix:**
  - Raised default `INDEX_CONFIRMATIONS` to `15` in `services/asp/src/config.ts` and `services/asp/compose.yaml`, added `headBlockHash` per chunk in `services/asp/src/index-store.ts`, and added block-hash continuity checking + rollback (`rollbackLastChunk()`, `asp.onReorg()`) in `services/asp/src/indexer.ts` and `services/asp/src/asp.ts`.
  - Required `ADMIN_TOKEN` / `ADMIN_TOKEN_FILE` (>= 16 chars) with `timingSafeEqual` Bearer check on `/admin/*`, refused any proxied request (`X-Forwarded-For`, `CF-Connecting-IP`, `Forwarded`, `X-Real-IP`), and refused startup if `ADMIN_ENABLED=1` on non-loopback `ASP_HOST` or `NODE_ENV=production`.
  - Implemented CIDR matching (`matchesTrustedProxy`, `extractSourceIp`) in `services/asp/src/server.ts` supporting loopback, Docker bridge (`172.16.0.0/12`, `10.0.0.0/8`, `192.168.0.0/16`), `::ffff:` IPv4-mapped IPv6 addresses, and `CF-Connecting-IP` / rightmost `X-Forwarded-For`.
- **Verification:** `services/asp/test/redteam-fixes.test.ts`.

### RT-06 — Mandatory `mirror.verify()` in `wallet.sync()` & Ring-Buffer Wrap-Around Fix
- **Root Cause:** `TwofoldWallet.sync()` did not call `mirror.verify()`, and `Mirror.poolRootIsCurrent(0n, 0)` returned `true` whenever `currentRootIndex()` wrapped around after `rootHistorySize` (64) updates.
- **Fix:** Added `roots(uint256)` (`0xc2b40ae4`) to `packages/nym-transport/egress-manifest.json` and `packages/chain-mirror/src/abi.ts`; updated `Mirror.poolRootIsCurrent()` to query `roots(index)` and require `onchainRoot === 0n` when `count === 0` and `onchainRoot === root` otherwise; wired `await mirror.verify()` inside `TwofoldWallet.sync()` before `session.discoverNotes()`.
- **Verification:** `packages/chain-mirror/test/redteam-fixes.test.ts` (64-update and 65-update wrap-around tests) and `packages/core/test/redteam-fixes.test.ts`.

### RT-07 — Strict `EgressPolicy` Hardening Across Roles, `eth_call`, and HTTP Paths
- **Root Cause:** `readonly` role did not block `TX_METHODS`; `createProfileEgressPolicy()` allowlisted the relayer host in `deposit` role; `eth_call` did not forbid `from` or historical block numbers; `checkHttp()` ignored URL path/query.
- **Fix:** Hardened `packages/nym-transport/src/egress.ts` (`readonly` blocks all `TX_METHODS`, `eth_call` rejects `from` and non-tag block parameters, `checkHttp` rejects `/labels/:id/status` and unaligned `/note-events?since&until`) and `packages/core/src/egress.ts` (omits and denies relayer hosts in `deposit` role).
- **Verification:** `packages/nym-transport/test/redteam-fixes.test.ts` and `packages/core/test/redteam-fixes.test.ts`.

### RT-08 — Scoped `ppWETH.allowance` Interception & Vault Zero-Quote Protection
- **Root Cause:** `YieldLocalRpcInteractor` unconditionally returned `MAX_UINT256` for `ppShare.allowance(owner, entrypoint)`, breaking direct ERC-20 share deposits; `readVaultMathState()` did not guard against poisoned `totalAssets=0` with `totalSupply>0`.
- **Fix:** Scoped the local `allowance` bypass strictly to `withNativeYieldDepositAllowanceBypass(vault, work)` invoked only inside `TwofoldWallet.yieldDeposit()`; added vault state invariant checks (`totalSupply > 0 && totalAssets === 0` throws `YieldMathError`) and non-zero `quotedUnderlyingOut` / `minUnderlyingOut` checks in `TwofoldWallet.yieldWithdraw()`.
- **Verification:** `packages/core/test/redteam-fixes.test.ts` and `packages/core/test/yield-math.test.ts`.

### RT-09 — Multi-Deposit Transaction Pairing in ASP `ingestLabel()`
- **Root Cause:** `sameTx.find(r => r.k === "entry" && ...)` always matched the first `Entrypoint.Deposited` in a batched transaction, allowing a sanctioned depositor to inherit an earlier clean depositor's identity and bypass R2.
- **Fix:** Implemented 1-to-1 log-index positional + net-amount (`entry.value - entry.fee === deposit.value`) pairing in `matchEntrypointDeposit()` (`services/asp/src/asp.ts` and `services/asp/src/snapshot.ts`).
- **Verification:** `services/asp/test/redteam-fixes.test.ts` (distinct-amount and identical-amount multi-deposit same-tx denylist tests).

### RT-10 — ASP `latestRoot()` Error Handling & `minAmounts` TTL
- **Root Cause:** `latestRoot()` swallowed all exceptions as `null`, causing `finishInflight()` to discard an already-mined batch on transient RPC timeout; `minAmounts` cached on-chain minimums indefinitely.
- **Fix:** Updated `latestRoot()` in `services/asp/src/asp.ts` to return `null` only on contract-level empty-root reverts and rethrow RPC/network errors; persisted `inflight.txId` immediately after `sendTransaction`; added a 60s TTL to `minAmounts`.
- **Verification:** `services/asp/test/redteam-fixes.test.ts`.

### RT-11 — Per-Endpoint `eth_chainId` Verification on Failover in `createNymProvider()`
- **Root Cause:** `createNymProvider()` checked `eth_chainId` once across all endpoints, allowing a misconfigured failover RPC on a different chain to serve requests after the primary failed.
- **Fix:** Tracked per-transport `checked` booleans in `packages/nym-transport/src/provider.ts` so every failover endpoint must pass `eth_chainId` before forwarding any request.
- **Verification:** `packages/nym-transport/test/redteam-fixes.test.ts`.

### RT-12 — Core Exit-IP Isolation & Rolling CLI Exit History
- **Root Cause:** Exit-IP separation was only enforced in the CLI against the single most recent exit IP of the opposite role (`deposit A -> deposit B -> spend A` bypassed).
- **Fix:** Added `forbiddenExitIps` / `assertExitIsolation()` enforcement inside `TwofoldWallet` before every sensitive write operation (`packages/core/src/wallet.ts`), and upgraded `apps/cli/src/state.ts` & `runner.ts` to persist a bounded rolling history (last 20 exits per role) and check all historical opposite-role exits.
- **Verification:** `packages/core/test/redteam-fixes.test.ts` and `apps/cli/test/cli.test.ts`.

### RT-13 — Unified `EPOCH_BLOCKS=10000` & Local Filesystem Path Sanitization
- **Root Cause:** `services/asp` defaulted `EPOCH_BLOCKS` to `1000` while `@twofold/core` and docs used `10000`; `packages/nym-transport/results/doh-quad9.json` contained raw local Windows stack-trace paths that propagated into `apps/web/dist/`.
- **Fix:** Unified ASP default `EPOCH_BLOCKS` to `10000` (`services/asp/src/config.ts`, `compose.yaml`); stripped all local stack paths from `doh-quad9.json`, `scripts/measure-doh.ts`, and `THREAT-MODEL.md`; added automated regex assertions preventing private paths in `doh-quad9.json`, `evidence.json`, and built `apps/web/dist/`.
- **Verification:** `services/asp/test/redteam-fixes.test.ts`, `packages/nym-transport/test/redteam-fixes.test.ts`, `apps/web/test/zero-external.test.ts`.

---

## Final Verification Matrix (All 6 Workspaces)

| Workspace | Typecheck | Unit & Regression Tests | Result |
|---|---:|---:|---|
| `packages/nym-transport` | `tsc -p tsconfig.json` (0 errors) | 72 passed (6 files) | **PASS** |
| `packages/chain-mirror` | `tsc -p tsconfig.json` (0 errors) | 58 passed (4 files) | **PASS** |
| `services/asp` | `tsc -p tsconfig.json` (0 errors) | 25 passed (4 files) | **PASS** |
| `packages/core` | `tsc -p tsconfig.json` (0 errors) | 20 passed (5 files) | **PASS** |
| `apps/cli` | `tsc -p tsconfig.json` (0 errors) | 4 passed (1 file) | **PASS** |
| `apps/web` | `tsc -p tsconfig.json --noEmit` (0 errors) + `vite build` | 17 passed (4 files) | **PASS** |
| **Total** | **6 / 6 clean** | **196 passed, 0 failed** | **PASS** |
