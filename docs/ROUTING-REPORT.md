# Twofold — Nym Routing Report

**Project:** Twofold (`twofold`) — Dual-layer privacy wallet for BNB Smart Chain (Nym Mixnet + Privacy Pools v2)
**Report Date:** 2026-12-18
**Template Alignment:** [Nym Routing Report Specification](https://nym.com/docs/developers/routing-report) (Part 1: Outbound Flows, Part 2: Source IP, Part 3: Bypass Check, Part 4: Latency)
**Environment & Scope Labels:** `testnet` (BSC testnet chain 97, opBNB testnet chain 5611), `self-operated` (Twofold ASP & relayer), `simulated` (fork yield source `MockAavePool` / `MockWETH9`), `read-only` (BNB Smart Chain mainnet chain 56 inspection against 0xbow contracts; zero mainnet funds moved).
**Direct Client IP Redaction:** All direct client IP addresses in this report are replaced with RFC 5737 documentation addresses (`203.0.113.7` for live direct baselines; `198.51.100.41` / `198.51.100.42` for local fork CLI echo fixtures).

---

## Executive Summary

| Verification Dimension | Measured Result | Raw Evidence Source |
|---|---|---|
| Post-install clearnet application traffic | **0 requests** (browser NetLog confirms zero non-tunnel destinations after tunnel ready) | `packages/nym-probe/results/browser-probe.json`, `docs/verify/DAY1-NYM.md` |
| Dual-context separation (Deposit vs Spend) | Distinct `clientId`, distinct IndexedDB store, distinct Entry Gateway (`:9001`), distinct Exit IP; same-exit collision hard-refused (`ExitIpCollisionError`) | `packages/nym-transport/results/live-two-contexts.json`, `packages/nym-transport/results/l1-browser-verify.json` |
| Fork E2E wire audit (all 10 interactive Privacy Pools v2 flows) | **1,054 wire requests** (1,057 route-log entries incl. exit-IP echo), **0 user-specific/amount-bearing/unaligned reads**, **0 legitimate-path refusals** | `docs/verify/I1-CORE-CLI.md` §3.2 |
| SDK default wiring vs Twofold local mirror | Default SDK leaks **53 targeted reads** (49 in run 2) + 5 ASP cursor requests + `ppWETH.allowance(owner, entrypoint)` → Twofold **0 targeted leaks** | `docs/verify/L2-MIRROR.md` §5, `docs/verify/I1-CORE-CLI.md` §5 |
| Planted bypass / targeted-read probes refused | **4 / 4** planted RPC/log leaks refused (`EgressRefused`), **2 / 2** planted direct `fetch` leaks refused by sealed Node guard, ASP `/labels/:n/status` returns **HTTP 404** | `docs/verify/I1-CORE-CLI.md` §3.2, `packages/nym-transport/results/live-two-contexts.json` |
| Live Nym + Quad9 DoH (`https://9.9.9.9/dns-query`) | **12 / 12** tunnel handshakes succeeded; **9 / 12** (75.0%) end-to-end ok; median setup **12,348 ms**; **9 / 9** distinct exit IPs; 2 Quad9 `Query Refused`, 1 timeout | `packages/nym-transport/results/doh-quad9.json` |
| Nym IPR Exit Attribution | **4 / 4** Day-1 exits + all L1/I1 exits verified against `validator.nymtech.net/api/v1/nym-nodes/described` (`declared_role.exit_ipr = true`) | `docs/verify/DAY1-NYM.md` §2, §5b |

---

## Part 1 — Outbound Flows

Every network call originates from `@twofold/nym-transport` (`MixHttpClient`, `viemTransport`, `MixWebSocket`), which records a per-request route log (`t`, `ctx`, `tunnelId`, `kind`, `method`, `host`, `pathClass`, `rpcMethod`, `bytesOut`, `status`, `bytesIn`, `ms`). Query strings and high-entropy path segments (≥16 hex chars, >4 digits, or >40 chars) are stripped to `:id` before logging so no account address, commitment, or API token can enter logs.

### 1.1 Complete Flow & Destination Matrix

| Flow | Destination Host | Purpose | Route | Context | Who Sees What (`visibility.json`) | Clearnet Reason (Required for Clearnet) |
|---|---|---|---|---|---|---|
| **F0 Static Bundle Load** | App origin (`twofold` static bundle, Cloudflare Pages) | Same-origin HTML/JS/CSS bundle & WASM assets | **clearnet** | `load` | `app_origin` sees user IP on initial load / browser reload | Bootstrap: static app cannot reach Nym before WASM code is delivered. Zero external CDNs/fonts/scripts; offline Service Worker cache for zero-request reloads is planned for the next milestone. |
| **F0b Tunnel setup** | `validator.nymtech.net` (`92.39.63.14:443`) | Nym topology, mixnode descriptors, and IPR discovery (`nym-api`) | **clearnet** | `setup` | `nym_bootstrap` sees user IP & Nym usage | Unavoidable Nym client bootstrap before tunnel initialization. Sealed immediately after `ready()`. |
| **F0b Tunnel outer socket** | Dynamic Nym entry gateway (`wss://<gateway>:9001`) | Single encrypted Sphinx outer socket for the context (`mix-tunnel`) | **clearnet** | `setup` / active | `nym_bootstrap` sees user IP & gateway connection; no destination or payload | Required entry transport into the 3-hop Nym mixnet. |
| **DNS** | `9.9.9.9` (`https://9.9.9.9/dns-query`, Quad9 IP-literal) | Pinned DNS-over-HTTPS resolution inside the tunnel (separated from Cloudflare app origin) | **mixnet** | `deposit` / `spend` / `readonly` | `doh_resolver` + `nym_exit` see queried hostnames from exit IP only (never user IP) | — |
| **Context check** | `api.ipify.org` | Exit-IP echo per context to verify `depositExit !== spendExit` before sensitive ops | **mixnet** | `deposit` / `spend` / `readonly` | `nym_exit` sees SNI `api.ipify.org` | — |
| **F1 Sync / Mirror** | `bsc-testnet-rpc.publicnode.com` (fallback `97.rpc.thirdweb.com`) | Bulk epoch-aligned (`EPOCH_BLOCKS = 10,000`) `eth_getLogs`, `eth_blockNumber`, `eth_getBlockByNumber`, global root getters (`currentRoot`, `isKnownRoot`, `latestASPRoot`) | **mixnet** | `deposit` / `spend` | `rpc_provider` sees bulk epoch reads & exit IP only (0 notes, 0 addresses, 0 nullifiers) | — |
| **F1 Sync / ASP** | Twofold ASP (`self-operated`, chain 97) | Public `/association-set/root`, `/association-set/leaves`, `/public-key`, `/97/public/event-snapshot/payload`, `/rules`, `/decisions` | **mixnet** | `deposit` / `spend` | `operator` sees bulk public fetches from exit IP; `/labels/:n/status` disabled (HTTP 404) | — |
| **F2 Live heads** | `wss://bsc-testnet-rpc.publicnode.com` | `eth_subscribe newHeads` block stream over `MixWebSocket` | **mixnet** | `deposit` / `spend` | `rpc_provider` sees subscription from exit IP only | — |
| **F3 Deposit** | `bsc-testnet-rpc.publicnode.com` | Keystore registration (first time) & `Entrypoint.deposit` (`eth_sendRawTransaction` / `eth_fillTransaction`) | **mixnet** | `deposit` only | `public` sees on-chain deposit; `operator` decrypts ASP deposit payload (`deposit ↔ label`). Relayer is blocked (`0` relayer requests in deposit context). | — |
| **F4 Approval** | Twofold ASP + BSC RPC | Downloads full root-verified leaf set, recomputes LeanIMT root locally, checks membership locally | **mixnet** | `deposit` / `spend` | `operator` does not learn which label is checked | — |
| **F5 Private transfer** | Twofold Relayer (`self-operated`, chain 97) | `GET /v1/details/evm/97`, quote, `POST` relayed transfer (0 user gas; `eth_sendRawTransaction` refused in spend context) | **mixnet** | `spend` only | `operator` sees relay payload & spend exit IP (distinct from deposit exit IP); `counterparty` sees note | — |
| **F6 Stealth payment** | Twofold Relayer + BSC RPC | Atomic `relay-and-announce` (ERC-5564); recipient scans `Announcement` via epoch-aligned mirror passthrough | **mixnet** | `spend` only | `public` sees one-time stealth address + ephemeral pubkey; recipient link hidden | — |
| **F7 Payment request** | Local EIP-712 + Twofold Relayer | Recipient signs EIP-712 request; payer verifies against mirrored Keystore (0 RPC calls) then executes F5 | **mixnet** | `spend` only | Zero additional remote endpoints beyond F5 | — |
| **F8 Relayed & cold withdraw** | Twofold Relayer | Relayed `withdrawal` or atomic `register-and-withdrawal` for unfunded cold account (0 balance, 0 nonce) | **mixnet** | `spend` only | `public` sees withdrawal recipient & amount; `operator` sees spend exit IP only | — |
| **F9 Ragequit** | `bsc-testnet-rpc.publicnode.com` | Owner-signed public exit for unapproved deposits (`PoolVault.ragequit`) | **mixnet** | `deposit` only | `public` sees ragequit & commitment join to originating deposit (honest limit documented) | — |
| **F12 Mainnet read-only** | `bsc-rpc.publicnode.com`, `api-v2.0xbow.io`, `v2.fastrelay.xyz` (`v2-tor.fastrelay.xyz`) | Live read-only inspection of 0xbow BNB Chain mainnet pool (chain 56): ASP leaves, root, pool stats, sample quote | **mixnet** | `readonly` | `rpc_provider` / 0xbow see exit IP only; zero user keys or funds involved | — |
| **F13 Native yield** | BSC RPC + Twofold Relayer | Simulated yield (`MockAavePool` / `ppWETH`); all `previewDeposit`/`previewRedeem`/`quote`/`quoteWithdraw` and `ppWETH.allowance` answered locally (`YieldLocalRpcInteractor`) | **mixnet** | `deposit` (deposit) / `spend` (withdraw) | 0 amount-bearing `eth_call`s leave device; 112/112 fork equivalence checks passed | — |
| **EIP-1193 dApp provider** | `opbnb-testnet-rpc.bnbchain.org`, `bsc-testnet-rpc.publicnode.com` | Reusable `createNymProvider()` for BSC/opBNB dApps (`dapp` egress mode; still refuses user-specific Privacy Pools selectors) | **mixnet** | `dapp` | `rpc_provider` sees exit IP only | — |

### 1.2 Manifest Hosts & Coverage Notes

All allowed hosts are explicitly declared in `packages/nym-transport/egress-manifest.json` (`9` mixnet hosts + `2` clearnet bootstrap entries) plus runtime self-operated ASP and relayer hosts added via `createProfileEgressPolicy()`.

- **Verified over live Nym mainnet mixnet (2026-12-18):** `validator.nymtech.net`, dynamic entry gateways (`:9001`), `9.9.9.9`, `api.ipify.org`, `bsc-testnet-rpc.publicnode.com`, `97.rpc.thirdweb.com`, `opbnb-testnet-rpc.bnbchain.org`, `bsc-rpc.publicnode.com`, `api-v2.0xbow.io`, `v2.fastrelay.xyz`, `v2-tor.fastrelay.xyz`.
- **Verified on local chain-97 fork (`anvil-fork-97-i1`, test-only loopback backend `createDirectTestBackend`):** Full 12-step Privacy Pools v2 flow (F1, F3–F9, F13) against local Twofold ASP (`127.0.0.1:3204`) and local relayer (`127.0.0.1:3104`) through real `TunnelContext` + strict `EgressPolicy` + `MemoryRouteLog`. Local loopback services cannot be dialed from external Nym IPR exits; live BSC Testnet (chain 97) contract deployment and smoke transactions are completed (`infra/chain97/deployments/bsc-testnet.json`, blocks `149,224,487–149,225,832`), and public Oracle hosting (`services/asp/compose.yaml`) is live for always-on public chain-97 ASP/relayer endpoints (`twofold-asp.sidecoo.com`, `twofold-relay.sidecoo.com`).
- **Not yet contacted (coverage gap explicitly disclosed):** F11 external price feed API (no third-party price oracle was added to avoid introducing an unverified host; testnet BNB has zero monetary value).

---

## Part 2 — Source IP Verification

Direct host IP is redacted to RFC 5737 `203.0.113.7` across all tables.

### 2.1 Dual-Context Isolation (Live Nym Mainnet — Node & Browser)

Twofold enforces **one Nym tunnel identity per context** (`twofold-<role>-<24-hex>`). In the browser, `mix-tunnel` persists keys in IndexedDB under `wasm-client-storage-<clientId>` (verified in `l1-browser-verify.json` V1: omitting `clientId` reuses `smolmix-wasm` and pins the same entry gateway `nym-exit.nl-11.silentriver.foo:9001` across reloads). Twofold therefore generates a fresh random `clientId` per context and wipes `wasm-client-storage-<clientId>` on `close(true)` (`V3`: `dbsAfterWipe: []`).

#### Live Node Dual-Context Capture (`packages/nym-transport/results/live-two-contexts.json`)

| Field | Deposit Context (BSC Testnet 97) | Spend Context (opBNB Testnet 5611) |
|---|---|---|
| Direct Host IP (redacted) | `203.0.113.7` | `203.0.113.7` |
| `clientId` | `twofold-deposit-a08ea8c283b1e56a71f26ea7` | `twofold-spend-37f4288356f3a7e17cbbce27` |
| `tunnelId` | `t-d4bcd4db3141` | `t-af22d6585494` |
| Entry Gateway (outer `:9001` socket) | `gw-de-03.nym.aethergate.org` (`152.53.149.191:9001`) | `nym-exit.ch-11.spectredao.net` (`185.191.239.7:9001`) |
| Observed Exit IP (`api.ipify.org`) | **`194.29.186.163`** | **`38.45.82.85`** |
| Outer Sockets Observed | Only `92.39.63.14:443` (nym-api) & `152.53.149.191:9001` | Only `92.39.63.14:443` (nym-api) & `185.191.239.7:9001` |
| Exit IP Collision Check | `depositExit !== spendExit` (**PASS**) | `exitIp !== directIp` (**PASS**) |

#### Live Browser Dual-Context Capture (`packages/nym-transport/results/l1-browser-verify.json` V2 & V3)

| Field | Deposit Context (Incognito A) | Spend Context (Incognito B) |
|---|---|---|
| `clientId` | `twofold-deposit-429259acbcc52149a89bae7e` | `twofold-spend-c4eef79213bc2ba3999e1654` |
| IndexedDB Store | `wasm-client-storage-twofold-deposit-4292…` (wiped to `[]` on close) | `wasm-client-storage-twofold-spend-c4ee…` (wiped to `[]` on close) |
| Entry Gateways Seen in NetLog (`:9001`) | `wss://gw-us-03.nym.aethergate.org:9001` | `wss://nym-exit.ua22.bhsysmx.st:9001` |
| Observed Exit IP (`api.ipify.org`) | **`128.127.180.251`** | **`213.109.107.54`** |
| Setup Time | `17,439 ms` | `14,842 ms` |

#### Fork CLI Collision Guard (`docs/verify/I1-CORE-CLI.md` Step 12)

- Deposit CLI process exit echo fixture: `198.51.100.41` (24 JSONL route-log lines).
- Spend CLI process exit echo fixture: `198.51.100.42` (3 JSONL route-log lines) → accepted (`exitIpsDifferent: true`).
- Simulated collision (`spendExit === depositExit`): hard-rejected before any RPC/relayer call (`ExitIpCollisionError`, `sameExitRejected: true`).

### 2.2 Exit IP Attribution Against Nym Directory (`validator.nymtech.net`)

Every Day-1 exit IP was cross-checked at run time against `GET https://validator.nymtech.net/api/v1/nym-nodes/described` (`906` described nodes, `644` with `declared_role.exit_ipr = true`):

| Run | Observed Exit IP | Nym Node ID | Declared Hostname | `exit_ipr` | Attribution |
|---|---|---|---|---|---|
| `probe-2` | `185.254.197.121` | `3476` | `nym-exit.ua11.bhsysmx.st` | `true` | Attributed |
| `sdk-probe-1` | `138.226.252.51` | `3400` | `nym-exit.ca05.bhsysmx.st` | `true` | Attributed |
| `sdk-probe-2` | `145.223.69.243` | `1877` | `mix-fsf.testnet25.capetown` | `true` | Attributed |
| `browser-probe` | `94.16.119.148` | `2683` | `gw-de-02.nym.aethergate.org` | `true` | Attributed |

Across the 9 successful live Quad9 DoH runs (`packages/nym-transport/results/doh-quad9.json`), **9 of 9** produced distinct Nym exit IPs:
`57.129.141.157`, `128.127.180.221`, `93.127.214.16`, `193.24.209.226`, `185.100.86.119`, `138.226.252.47`, `152.53.80.130`, `217.28.130.27`, `172.232.238.161`.

### 2.3 Server-Side IP Logging & Proxy Hygiene

- **Twofold ASP (`services/asp`)**: Logs `{ t, routeClass, ip }` to `access.log` with `TRUST_PROXY=1`, supporting trusted proxy CIDRs (loopback + Docker bridge `172.16.0.0/12`, `10.0.0.0/8`, `192.168.0.0/16`) and `CF-Connecting-IP` / rightmost `X-Forwarded-For`. Unit-verified in `services/asp` (25/25 tests pass).
- **Twofold Relayer**: Runs with `TRUST_PROXY=1` (Express `app.set('trust proxy', 1)` for 1 Cloudflare Tunnel hop) and `ChainScopedThrottlerGuard` enforcing per-client-IP, per-chain isolated in-app rate limits (`details` & `/ping`: `60 req/60s` matching 0xbow prod, `quote`: `20 req/60s`, `relay`: `5 req/60s` — fixing Consensys Diligence Audit `#011`). In `deposit` contexts, `TwofoldWallet.create` injects a refusing stub relayer so deposit exits appear **0 times** on relayer logs.

---

## Part 3 — Bypass Checks & Leak Prevention

### 3.1 Three-Layer Defense Architecture

| Layer | Mechanism | Enforcement Target | Verification Status (2026-12-18) |
|---|---|---|---|
| **Layer 1: Local Mirror + Strict Egress Policy** | `@twofold/chain-mirror` (`IRPCInteractor`) + `YieldLocalRpcInteractor` + `@twofold/nym-transport` `createEgressPolicy({ mode: 'strict' })` | Blocks user-specific selectors (`commitments`, `spentNullifiers`, `nullifyingKeys`, `viewingKeys`), amount-bearing yield `eth_call`s, `ppWETH.allowance`, unaligned `eth_getLogs`, batch RPC, non-HTTPS, custom headers, and deposit-context relayer calls **before any socket is touched** | **Verified (unit + fork E2E):** 1,054 wire requests, **0 leaks**, **4 / 4** planted leaks refused (`EgressRefused`), ASP `/labels/:n/status` HTTP 404 |
| **Layer 2: In-Process Runtime Guard + Browser CSP** | Node `installNodeGuard()` (patches `fetch`, `net.connect`, `tls.connect`, `dns.lookup`, sealed after `ready()`); Browser `installBrowserGuard()` (patches `fetch`, `XHR`, `WebSocket`, `EventSource`, `sendBeacon`) + strict `<meta http-equiv="Content-Security-Policy">` (`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; connect-src 'self' https://validator.nymtech.net wss:`) | Blocks accidental third-party requests, CDNs, external fonts, or raw clearnet fetches bypassing `@twofold/nym-transport` | **Verified:** Node live test refused **2 / 2** planted direct `fetch` calls (`EgressRefused`); `apps/web` static audit test verifies **0** external CDN/font/script URLs in built `dist/` |
| **Layer 3: Browser NetLog & Outer Socket Audit** | Chrome `--log-net-log` capture (`packages/nym-probe/browser/run.mjs`) + Node `diagnostics_channel` / outer socket inspection (`live-two-contexts.json`) | Negative proof that no unexpected TCP/WSS/DNS sockets leave the device after tunnel setup | **Verified:** Browser NetLog recorded **0** destinations after tunnel ready (`browser-probe.json`); Node outer sockets strictly limited to `92.39.63.14:443` and entry gateway `:9001`. Container `iptables` DROP harness (C5) is specified in `ROUTING-REPORT-DESIGN.md` §4.2 and planned for Linux container CI. |

### 3.2 Planted Leak Probes (Observed Failures as Expected)

| # | Planted Leak Probe | Layer Caught | Exact Recorded Outcome |
|---|---|---|---|
| 1 | `PoolVault.commitments(c)` (`0x49ce8997`) | L1 EgressPolicy | **REFUSED** — `egress refused: eth_call: selector 0x49ce8997 is a user-specific pool/keystore read` |
| 2 | `Keystore.nullifyingKeys(alice)` (`0x696f0061`) | L1 EgressPolicy | **REFUSED** — `egress refused: eth_call: selector 0x696f0061 is a user-specific pool/keystore read` |
| 3 | `PPYieldToken.previewRedeem(amount)` (`0x4cdad506`) | L1 EgressPolicy | **REFUSED** — `egress refused: eth_call: selector 0x4cdad506 takes an argument and is not in the manifest` |
| 4 | Unaligned `eth_getLogs` (`fromBlock: 0x123`) | L1 EgressPolicy | **REFUSED** — `egress refused: eth_getLogs: fromBlock is not aligned to the epoch` |
| 5 | Direct clearnet `fetch()` post-seal (Deposit & Spend Node live runs) | L2 Node Guard | **REFUSED (2/2)** — `EgressRefused`, `plantedLeakRecorded: 1`, `guardViolations: []` |
| 6 | Direct probe `GET /labels/123456789/status` on Twofold ASP | L3 ASP Server | **HTTP 404** (route permanently disabled; never called by wallet) |

### 3.3 Real SDK 1.1.0 Leak Caught & Sealed During Integration

During I1 integration, strict `EgressPolicy` caught a previously undocumented leak inside `@0xbow/privacy-pools-v2-sdk@1.1.0`:
- `EvmPoolSessionYieldDeposit.prepareYieldDeposit()` delegates to `PoolSessionDeposit.prepareDeposit()` on the `ppWETH` share token, which issues `ppWETH.allowance(owner, entrypoint)` over RPC even in native BNB mode (where `approvalTxs` is immediately discarded).
- **Fix verified in `packages/core/src/yield-math.ts`:** `YieldLocalRpcInteractor` intercepts `allowance(owner, entrypoint)` and answers `MAX_UINT256` locally **only** inside `withNativeYieldDepositAllowanceBypass()` during native-mode `yieldDeposit()`, leaving direct ERC-20 `ppWETH` deposits and all other targets unaffected.

### 3.4 Default SDK vs Twofold Local Mirror (L2 Controlled Fork Comparison)

| Mode (`packages/chain-mirror/e2e/run-e2e.sh`) | Upstream Requests | Global | Bulk (Epoch-Aligned) | Submission (Receipts) | User-Specific Violations | ASP `note-events?since&until` |
|---|---:|---:|---:|---:|---:|---:|
| **SDK Default (`--control`, Run 1)** | 118 | 37 | 0 | 28 | **53** (`10× commitments`, `10× nullifyingKeys`, `3× viewingKeys`, `30× cursor getLogs`) | **5** |
| **Twofold Mirror (`--mirror`, Run 1)** | 140 | 102 | 22 | 16 | **0** (0 L1 refusals; 39 reads + 91 getLogs equivalence: 0 mismatches) | **0** |
| **Twofold Mirror (`--mirror`, Run 2, fresh registration)** | 166 | 112 | 24 | 30 | **0** (0 L1 refusals; 28 reads + 49 getLogs equivalence: 0 mismatches) | **0** |
| **SDK Default (`--control`, Run 2)** | 98 | 33 | 0 | 16 | **49** | **5** |

*Context from BNB Chain mainnet empirical audit (`docs/evidence/PP-BSC-MAINNET-LEAKS.md`, blocks 119,401,450–140,038,642): across 219 deposits, 291 withdrawals, and 54 ragequits, **0** in-pool private transfers occurred, **288 of 291 (99.0%)** withdrawals were submitted by a single 0xbow relayer signer, **121 of 219 (55%)** deposits were the sole deposit between consecutive ASP root updates, and **23 of 72 (32%)** relayed recipients linked to a depositor within 0–1 hop.*

---

## Part 4 — Latency & Quad9 DoH Measurements

### 4.1 Live Quad9 DoH (`https://9.9.9.9/dns-query`) Over Nym Mainnet (12 Fresh Node Processes)

Raw capture: `packages/nym-transport/results/doh-quad9.json` (2026-12-18 10:11Z–10:25Z). Each run spawns a fresh Node process, establishes a Nym tunnel with `iprAttemptTimeoutMs: 30000`, `iprMaxAttempts: 10`, resolves and queries `api.ipify.org`, then executes 9 BSC testnet RPC calls (`eth_chainId`, `eth_blockNumber`, `eth_getBalance` ×3) against `bsc-testnet-rpc.publicnode.com`.

| Run | Setup (ms) | First Request (`ipify`, ms) | Exit IP | Warm RPC Median (ms) | Outcome / Failure Cause |
|---:|---:|---:|---|---:|---|
| 1 | 10,678 | 6,030 | `57.129.141.157` | 6,245 (min 934) | OK |
| 2 | 12,482 | 6,270 | `128.127.180.221` | 6,399 (min 912) | OK |
| 3 | 12,188 | 6,121 | `93.127.214.16` | 6,137 (min 903) | OK |
| 4 | 11,366 | 4,014 | — | — | **FAILED** at first request: Quad9 `Query Refused` (exit IP refused by 9.9.9.9) |
| 5 | 8,473 | 5,048 | `193.24.209.226` | 7,920 (min 822) | OK |
| 6 | 12,729 | 8,013 | `185.100.86.119` | 8,006 (min 1,132) | OK |
| 7 | 31,217 | 2,539 | — | — | **FAILED** at first request: Quad9 `Query Refused` (exit IP refused by 9.9.9.9) |
| 8 | 10,830 | 10,734 | `138.226.252.47` | 8,002 (min 1,217) | OK |
| 9 | 12,348 | 7,960 | `152.53.80.130` | 6,129 (min 812) | OK |
| 10 | 14,521 | 6,913 | `217.28.130.27` | 7,486 (min 848) | OK |
| 11 | 9,320 | 8,006 | — | — | **FAILED** at first request: `operation timed out` (8,006 ms) |
| 12 | 13,499 | 12,689 | `172.232.238.161` | 8,005 (min 1,239) | OK |

- **Summary (12 runs):** Tunnel handshake **12 / 12 (100%)**; End-to-end **9 / 12 (75.0%)**.
- **Setup latency (9 successful runs):** min **8,473 ms**, median **12,348 ms**, max **14,521 ms**.
- **First request (`api.ipify.org`, 9 successful runs):** min **5,048 ms**, median **6,913 ms**, max **12,689 ms**.
- **Open reliability note:** 2 of 12 Nym IPR exit IPs received `Query Refused` from Quad9 `9.9.9.9`. The next reliability milestone adds a non-Cloudflare IP-literal secondary DoH (`149.112.112.112` / `9.9.9.11`) and automatic IPR rotation on DNS `Query Refused`.

### 4.2 Mixnet vs Direct End-to-End Real Flow Latency Comparison (6 Live Public Flows)

Side-by-side comparison of real public endpoints routed **through Nym Mixnet** vs **direct HTTPS** (Direct Baseline measured 2026-12-18, 5 sequential HTTP 200 requests per flow from the same host; Mixnet runs from live Nym mainnet captures in `docs/verify/DAY1-NYM.md` and `packages/nym-transport/results/live-two-contexts.json`):

| Real User Flow / Endpoint | Mixnet Cold (First Req) | Mixnet Warm Median | Direct Baseline Median (5-run min–max) | Overhead (Warm Mixnet / Direct) | Notes |
|---|---:|---:|---:|---:|---|
| **Flow 1: BSC Testnet RPC Sync** (`bsc-testnet-rpc.publicnode.com`, `eth_blockNumber`) | 16,500 ms (Day-1) / 11,106 ms (L1) | **728 ms** (Day-1) / **740–941 ms** (L1) | **342 ms** (237–441 ms; Day-1: 392 ms) | ~2.1× | Primary chain-97 RPC (10k `eth_getLogs` + `wss`) |
| **Flow 2: BSC Fallback RPC** (`97.rpc.thirdweb.com`, `eth_blockNumber`) | 8,000 ms | **1,138 ms** | **344 ms** | ~3.3× | Fallback chain-97 RPC (1k `eth_getLogs`) |
| **Flow 3: opBNB Testnet EIP-1193 RPC** (`opbnb-testnet-rpc.bnbchain.org`, `eth_blockNumber`) | 9,576 ms | **1,265 ms** | **137 ms** (40–194 ms) | ~9.2× | Reusable `createNymProvider()` on chain 5611 |
| **Flow 4: 0xbow Mainnet ASP Sync** (`api-v2.0xbow.io`, chain 56 `getRoot` / `getLeaves` 1,550 leaves / `getASPPublicKey`) | 13,600 ms (`getRoot`) | **6,900 ms** (`getLeaves`), **900 ms** (`getASPPublicKey`) | **320 ms** (`getRoot`: 304–473 ms), **364 ms** (`getLeaves`: 325–981 ms), **319 ms** (`getASPPublicKey`: 295–329 ms) | ~2.8× (`pubkey`) / ~19.0× (1,550-leaf payload) | Full approved-set download over mixnet (read-only) |
| **Flow 5: 0xbow Mainnet Relayer Discovery** (`v2.fastrelay.xyz` & `v2-tor.fastrelay.xyz`, `/v1/details/evm/56`) | 11,900 ms (`v2`) / 9,200 ms (`v2-tor`) | — (single cold fetch per session) | **235 ms** (`v2`: 229–254 ms) / **348 ms** (`v2-tor`: 323–598 ms) | Cold includes tunnel warmup | Both front ends accept Nym exits (HTTP 200, 1,343 B) |
| **Flow 6: Live Block Stream** (`wss://bsc-testnet-rpc.publicnode.com`, `MixWebSocket newHeads`) | 2,700 ms open / 3,600 ms 1st head | 62 heads in 30 s (Node) / 32 in 15 s (Browser) | ~1 block / 0.45 s BSC testnet cadence | Matches live block cadence after open | Continuous subscription over `MixWebSocket` |

### 4.3 Local Groth16 Proving Latency (CPU-Only, Identical in Mixnet & Direct Modes)

Measured across all 14 real Groth16 proofs in `infra/chain97/.state/anvil-fork-97-i1/i1-fork-e2e.json`:

| Circuit | Runs | Min (ms) | Median (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| `deposit` | 3 | 338 | 732 | 1,148 |
| `ragequit` | 1 | 1,348 | 1,348 | 1,348 |
| `transact_1x1` | 4 | 2,166 | 2,565 | 3,047 |
| `transact_1x2` | 6 | 2,186 | 2,422 | 3,171 |

---

## How to Reproduce

```bash
# 1. Transport unit & security tests (72 tests: egress policy, route log, guards, context isolation, EIP-1193)
cd packages/nym-transport && npm test

# 2. Local chain mirror unit & security tests (58 tests: local answers, absence proofs, tamper detection, rotations)
cd packages/chain-mirror && npm test

# 3. Twofold ASP unit & security tests (25 tests: R1-R3 rules, batching, reorg rollback, Bearer admin, Docker CIDRs)
cd services/asp && npm test

# 4. Wallet core + CLI unit & security tests (24 + 4 tests: H-01 relay fee cap, local yield math, EIP-712 requests, G8 shapes, CLI isolation)
cd packages/core && npm test && cd ../../apps/cli && npm test

# 5. Live Nym dual-context & Quad9 DoH measurements (requires internet, zero credentials)
cd packages/nym-transport && npm run test:live
npx tsx packages/nym-transport/scripts/measure-doh.ts

# 6. Full 12-step chain-97 fork integration & egress audit (requires anvil + forge + PRIVACY_POOLS_MONOREPO)
bash packages/core/e2e/run-fork.sh

# 7. Web wallet static build, Buffer polyfill boot, CSP, zero-external-asset & zero-private-path scan (17 tests; 200/200 total)
cd apps/web && npm run build && npm test
```

---

## Honest Limits

1. **Testnet & Self-Operated Infrastructure:** Privacy Pools v2 contracts, Twofold ASP, and Twofold relayer target BSC testnet (chain 97) or local anvil fork; the yield pool uses upstream `MockAavePool` / `MockWETH9` (simulated yield).
2. **Timing Correlation Under Low Concurrency:** Even with zero shared network identifiers and separate exit IPs, low concurrent traffic allows a global/operator observer to correlate deposit and spend contexts by timing; optional spend delay mitigates casual timing linkage.
3. **ASP Deposit Visibility:** Per Privacy Pools v2 design, the ASP decrypts each deposit's vetting payload (`deposit ↔ label ↔ commitment`), though it never learns which spend consumes a note or which IP requested any read.
4. **Browser Guard Scope:** `installBrowserGuard()` covers main-thread JS APIs; WebAssembly worker sockets and browser-internal requests are bounded by strict CSP and verified via Chrome NetLog.
5. **Nym Inherited Guarantees:** Network anonymity properties of the 3-hop mixnet are inherited from Nym mainnet and not independently re-proven here.
