# Twofold

**A dual-layer privacy wallet for BNB Smart Chain that routes every RPC, ASP, relayer, and DNS call through isolated Nym mixnet contexts while moving funds privately through Privacy Pools v2.**

- **Live Console:** [https://twofold.sidecoo.com](https://twofold.sidecoo.com)
- **Demo Video:** [https://youtu.be/uxHpnAKH4jk](https://youtu.be/uxHpnAKH4jk) (2:01)
- **GitHub Repository:** [https://github.com/boowenchen/twofold](https://github.com/boowenchen/twofold)
- **Hackathon Tracks:** **Nym Track** (network-layer mixnet transport & routing report) and **Privacy Pools Track** (Privacy Pools v2 TypeScript SDK integration on BNB Chain)
- **Network Scope:** BSC Testnet (chain 97) & Anvil chain-97 fork (`testnet` / `self-operated` / `simulated` yield) + BNB Smart Chain Mainnet (chain 56) **read-only** live inspection (zero mainnet funds moved)

> **Who this is for:** BNB Smart Chain users, treasury operators, and privacy-conscious dApp developers who want on-chain unlinkability (Privacy Pools v2) *without* exposing their IP address, note commitments, nullifiers, owner/recipient addresses, or sync cursors to RPC providers, ASPs, or relayers.

---

## Why Twofold Exists (Empirical Problem Size)

Hiding funds on chain with zero-knowledge proofs is undermined if the wallet leaks wallet state at the network or RPC layer. Our empirical inspection of 0xbow's live Privacy Pools v2 deployment on BNB Chain mainnet (`docs/evidence/PP-BSC-MAINNET-LEAKS.md`, blocks `119,401,450–140,038,642`, 106 days) and default `@0xbow/privacy-pools-v2-sdk@1.1.0` traffic (`docs/verify/L2-MIRROR.md`) showed:

- **53+ targeted RPC leaks per standard flow** in default SDK wiring (`PoolVault.commitments(c)`, `Keystore.nullifyingKeys(owner)`, `Keystore.viewingKeys(recipient)`, unaligned per-user `eth_getLogs` cursors, 5 unaligned ASP `note-events?since&until` calls, plus an undocumented SDK 1.1.0 `ppWETH.allowance(owner, entrypoint)` call during native-mode yield deposits).
- **99.0% (288 / 291)** of mainnet withdrawals routed through a single relayer signer, **55% (121 / 219)** of deposits arriving as the sole deposit between consecutive ASP root updates, and **0** in-pool private transfers.

Twofold closes both layers together:
1. **Network layer (`@twofold/nym-transport`)**: Every application RPC, WebSocket, ASP, relayer, and Quad9 DoH (`https://9.9.9.9/dns-query`) lookup travels through Nym mixnet with **fail-closed** enforcement, **dual-context isolation** (separate `clientId`, IndexedDB store, entry gateway, and verified exit IP for `deposit` vs `spend` contexts, with rolling exit-IP collision refusal), and an in-process egress guard. Network privacy is credited to Nym; on-chain unlinkability is credited to Privacy Pools v2 (we do not claim out-of-scope Nym use cases such as grid trading, MEV swaps, bulk uploads, B402, or on-chain address privacy from Nym alone).
2. **Application & Privacy Pools layer (`@twofold/chain-mirror`, `@twofold/asp`, `@twofold/core`)**: A local verified chain mirror answers all note, nullifier, Keystore, and yield-math reads locally from bulk epoch-aligned (`EPOCH_BLOCKS = 10,000`) public logs and global root getters (`roots(index)`, `currentRoot()`, `latestASPRoot()`), cutting user-specific upstream leaks from **53+ to 0** across **1,054** verified fork wire requests.

---

## Architecture & Workspaces

| Package / App | Role | Status |
|---|---|---|
| `packages/nym-transport` | Fail-closed Nym `mixFetch` / `MixWebSocket` transport, strict `EgressPolicy`, JSONL route logger, Node & browser egress guards, Quad9 DoH default, reusable EIP-1193 `createNymProvider()` for BSC/opBNB dApps | 72/72 tests pass |
| `packages/chain-mirror` | Local `IRPCInteractor` mirroring `PoolVault` & `Keystore` events in `10,000`-block epochs, verifying LeanIMT roots (`roots(index)` + `currentRoot()`) and strict ASP snapshot bijections | 58/58 tests pass |
| `services/asp` | Self-operated Twofold ASP (`@twofold/asp`): public rules R1–R3, scheduled/manual batches, reorg rollback (`INDEX_CONFIRMATIONS=15`), multi-deposit R2 pairing, `/labels/:n/status` permanently 404, Bearer-protected loopback `/admin/*`, Docker bridge proxy CIDR support | 25/25 tests pass |
| `packages/core` | Browser-safe cross-environment wallet API (`@twofold/core`, zero `node:*` imports) wired to `@0xbow/privacy-pools-v2-sdk@1.1.0`: deposits, local approval checks, transfers, ERC-5564 stealth `relay-and-announce`, EIP-712 signed payment requests, relayed & cold `register-and-withdrawal` with client-side `maxRelayFeeBps` cap, local ERC-4626/PPRouter yield math (`112/112` exact fork match), ragequit, mainnet read-only inspector, G8 shape tracker | 24/24 tests pass |
| `apps/cli` | Dual-process CLI (`deposit`, `spend`, `readonly`) with startup Node egress guard, JSONL route logs, and rolling 20-exit cross-context collision guard | 4/4 tests pass |
| `apps/web` | Static Cloudflare Pages console (`https://twofold.sidecoo.com`) with zero external CDNs/fonts, strict CSP, browser `Buffer` polyfill (`vendor-polyfills` evaluated before `vendor-crypto`), sealed browser leak guard, live Nym mainnet read-only probe, interactive EIP-712/ERC-5564/yield/EgressPolicy tools, and live `visibility.json`/`evidence.json` viewers | 17/17 tests pass |

---

## Chains & Contract Addresses

### 1. BNB Smart Chain Mainnet (Chain 56 — Read-Only Integration, Zero Funds Moved)

Twofold's `bsc-mainnet-readonly` profile connects through Nym mixnet to 0xbow's authorized mainnet Privacy Pools v2 deployment strictly for live read-only inspection (`packages/core/src/profiles.ts`, `packages/core/src/mainnet.ts`).

| Contract | Chain | Address | Explorer | Source Verified |
|---|---|---|---|---|
| `Entrypoint` | BNB Smart Chain (56) | `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3` | [BscScan](https://bscscan.com/address/0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3) | Upstream 0xbow |
| `PoolVault` | BNB Smart Chain (56) | `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed` | [BscScan](https://bscscan.com/address/0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed) | Upstream 0xbow |
| `PrivacyPoolRelay` | BNB Smart Chain (56) | `0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461` | [BscScan](https://bscscan.com/address/0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461) | Upstream 0xbow |
| `ASPRegistry` | BNB Smart Chain (56) | `0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0` | [BscScan](https://bscscan.com/address/0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0) | Upstream 0xbow |
| `Keystore` | BNB Smart Chain (56) | `0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71` | [BscScan](https://bscscan.com/address/0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71) | Upstream 0xbow |
| `RelaySwaps` | BNB Smart Chain (56) | `0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8` | [BscScan](https://bscscan.com/address/0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8) | Upstream 0xbow |
| `ERC5564Announcer` | BNB Smart Chain (56) | `0x55649E01B5Df198D18D95b5cc5051630cfD45564` | [BscScan](https://bscscan.com/address/0x55649E01B5Df198D18D95b5cc5051630cfD45564) | Canonical ERC-5564 |

### 2. BNB Smart Chain Testnet (Chain 97 — Live Public Deployment & On-Chain Smoke Test)

The full Privacy Pools v2 core stack, `RelaySwaps`, and simulated native yield stack (`ppWETH` / `PPRouter` over `MockAavePool`) are deployed **live on public BSC Testnet (chain 97)** in blocks `149,224,487–149,225,256` (69 deployment transactions recorded in [`infra/chain97/deployments/bsc-testnet.json`](infra/chain97/deployments/bsc-testnet.json); deployer & ASP postman `0x3e8230F377b7216c2561f8727Bcd20489683fFF7`). All 6 core contracts (`AccessRouter`, `Keystore`, `ASPRegistry`, `PoolVault`, `Entrypoint`, `PrivacyPoolRelay`) are verified with exact source & bytecode match on [Sourcify](https://sourcify.dev) (chain 97).

| Contract | Network | Live Address (Chain 97) | Explorer | Verification / Deploy Tx |
|---|---|---|---|---|
| `PoolVault` (Proxy) | BSC Testnet (97) | `0x30fe0EfCE7931Fb3725F136F280a9833aB880661` | [Testnet BscScan](https://testnet.bscscan.com/address/0x30fe0EfCE7931Fb3725F136F280a9833aB880661) | Impl `0x856a…dc9a` Sourcify verified · [Deploy Tx](https://testnet.bscscan.com/tx/0x07c36132b45531d908e78c6ac5e0d3138279b1869830c3e5c955e7e6809e896b) |
| `Entrypoint` (Proxy) | BSC Testnet (97) | `0xc44552568173265c7c85c7DFD92a6128885CFBB0` | [Testnet BscScan](https://testnet.bscscan.com/address/0xc44552568173265c7c85c7DFD92a6128885CFBB0) | Impl `0xA227…1F8c` Sourcify verified · [Deploy Tx](https://testnet.bscscan.com/tx/0x54c20b808dbbccb2aaeaa2301e42fa523bcd6e8ec830c27b34715d8d6da3307a) |
| `Keystore` (Proxy) | BSC Testnet (97) | `0x7E803910E04fAa4241061237f7cc742774da7284` | [Testnet BscScan](https://testnet.bscscan.com/address/0x7E803910E04fAa4241061237f7cc742774da7284) | Impl `0x895d…55A4` Sourcify verified · [Deploy Tx](https://testnet.bscscan.com/tx/0x0c79e47aac77b6daf7ac2192c13559201f7b832a7ac6859d312037fb881949c4) |
| `ASPRegistry` (Proxy) | BSC Testnet (97) | `0xDa04E01cAD346Fd3F2E2d27F1F9EB4b1287F7B4E` | [Testnet BscScan](https://testnet.bscscan.com/address/0xDa04E01cAD346Fd3F2E2d27F1F9EB4b1287F7B4E) | Impl `0x61dC…b404` Sourcify verified · [Deploy Tx](https://testnet.bscscan.com/tx/0x8f38bac9324e506dda280115524ce4cc1ff042a8b9db7b09c78f81c28591e5bb) |
| `PrivacyPoolRelay` | BSC Testnet (97) | `0xAd81D0fcaBAA5925cf48Ac17dDb450f73A264f9e` | [Testnet BscScan](https://testnet.bscscan.com/address/0xAd81D0fcaBAA5925cf48Ac17dDb450f73A264f9e) | Sourcify verified (`match`) · [Deploy Tx](https://testnet.bscscan.com/tx/0xcc9a58e1fae7837d76d8c32c3f0cfb4cefe43aa21dc0c93009f4f9260307e31d) |
| `AccessRouter` | BSC Testnet (97) | `0x0A19D95C3965C04d426Bdd9A15E928217f2AcEA1` | [Testnet BscScan](https://testnet.bscscan.com/address/0x0A19D95C3965C04d426Bdd9A15E928217f2AcEA1) | Sourcify verified (`match`) · [Deploy Tx](https://testnet.bscscan.com/tx/0x2822e36f329663ac535492e219bb9b80ab84ce9fc4c6333774e03b7cbfadfeca) |
| `RelaySwaps` | BSC Testnet (97) | `0xaD0DF1a21E102B40FAeE16ef49B5797cb814DEce` | [Testnet BscScan](https://testnet.bscscan.com/address/0xaD0DF1a21E102B40FAeE16ef49B5797cb814DEce) | Both yield zaps approved · [Deploy Tx](https://testnet.bscscan.com/tx/0x53b42d4c562116b9f34fb81f984735edcca57b6ec06146201f53e741405a8478) |
| `ERC5564Announcer` | BSC Testnet (97) | `0x55649E01B5Df198D18D95b5cc5051630cfD45564` | [Testnet BscScan](https://testnet.bscscan.com/address/0x55649E01B5Df198D18D95b5cc5051630cfD45564) | Canonical ERC-5564 |
| `PPYieldToken (ppWETH)` | BSC Testnet (97) | `0xAc7B0851723DdFbb34cfD8D81fb7cD250899c52D` | [Testnet BscScan](https://testnet.bscscan.com/address/0xAc7B0851723DdFbb34cfD8D81fb7cD250899c52D) | Simulated yield share over `MockAavePool` (`1e6` seed) |
| `PPYieldTokenZap` | BSC Testnet (97) | `0x5edF87C7189dd93dE02b36eD8F5263Fab4DF13F8` | [Testnet BscScan](https://testnet.bscscan.com/address/0x5edF87C7189dd93dE02b36eD8F5263Fab4DF13F8) | Simulated native yield zap (approved on `RelaySwaps`) |
| `PPRouter` (Native) | BSC Testnet (97) | `0x8A6CeDde39810d3F278fB96566fB25d589F93e34` | [Testnet BscScan](https://testnet.bscscan.com/address/0x8A6CeDde39810d3F278fB96566fB25d589F93e34) | Simulated native yield router · [Deploy Tx](https://testnet.bscscan.com/tx/0xf43a9ff22984d22af2cd8a56592295420bbefd5560c9a653e3c77cf2603c04c4) |
| `MockWETH9` | BSC Testnet (97) | `0x183406eDf08C98A672E7E35428dbEA411F3313c7` | [Testnet BscScan](https://testnet.bscscan.com/address/0x183406eDf08C98A672E7E35428dbEA411F3313c7) | Simulated wrapped native token |

**Live Chain-97 On-Chain Smoke Transactions (Verified via `cast call`):**

| Step | Action | Block | Gas | Transaction |
|---|---|---|---|---|
| 1a | `Keystore.setAuthPolicy` (deployer EIP-712 derived key) | `149,225,807` | `192,432` | [`0x00cdbd26…3bec883`](https://testnet.bscscan.com/tx/0x00cdbd269bb81da2616ba3d06e7f9fb71b145f961f1931234c70ffc623bec883) |
| 1b | `Keystore.setViewingKey` | `149,225,812` | `50,693` | [`0x1c6ecb14…1a899de`](https://testnet.bscscan.com/tx/0x1c6ecb14f6b3199d42ec0a17823edf4adc28f7711ec4eb87aabf997b81a899de) |
| 2 | `Entrypoint.deposit` (`0.001 tBNB`, live Groth16 deposit proof `956 ms`) | `149,225,819` | `493,465` | [`0x46efd345…519f883`](https://testnet.bscscan.com/tx/0x46efd3457525e78850fa1c8dc090ca6db502b23b3becea5ee88a627a2519f883) |
| 3 | `ASPRegistry.updateASPRoot` (root `0x0ca90651…5f74e4`) | `149,225,832` | `102,188` | [`0x0b58d10e…5316843`](https://testnet.bscscan.com/tx/0x0b58d10e0f6000f43633805607cf7209920ce664728ddac572d691fdb5316843) |

In addition to the live Chain-97 deployment and smoke transactions above, all 17 end-to-end integration flows (transfers, ERC-5564 stealth payments, EIP-712 payment requests, cold zero-gas `register-and-withdrawal`, yield round-trips, ragequit, and 1,054-request wire egress audit) were verified on a deterministic chain-97 Anvil fork (`anvil-fork-97-i1`, deploy block `149,189,506`) using the identical `infra/chain97/` scripts (`evidence.json`, `docs/verify/I1-CORE-CLI.md`).

Also verified over live Nym mixnet: **opBNB Testnet (chain 5611)** via reusable EIP-1193 `createNymProvider()` (`https://opbnb-testnet-rpc.bnbchain.org`).

---

## Selective Visibility: What Is Confidential, Who Sees What, and What Remains Public

Full machine-readable matrix: [`visibility.json`](visibility.json) · Detailed analysis: [`THREAT-MODEL.md`](THREAT-MODEL.md) · Interactive table in the web app (`Visibility & Evidence` tab).

- **Protected (Hidden):**
  - **User IP address** is hidden from RPC providers, the ASP, the relayer, counterparties, and the public (every application request travels through the Nym mixnet). Only `app_origin` (on static bundle load/reload) and `nym_bootstrap` (`validator.nymtech.net` and entry gateway `:9001` during tunnel setup) see the user's IP.
  - **Deposit ↔ spend linkage** is broken on chain by Privacy Pools v2 ZK proofs and off chain by dual-context isolation (distinct `clientId`, entry gateway, verified exit IP, and zero shared cookies/headers/cursors).
  - **Wallet holdings, note commitments, nullifiers, and active spend timing** stay strictly on device—answered locally by `@twofold/chain-mirror` from bulk `10,000`-block epoch logs and global root getters (0 targeted RPC/ASP reads).
  - **In-pool transfer sender, recipient, and amount** are encrypted to the recipient's Keystore viewing key; payment requests are EIP-712 signed by the recipient and verified locally before payment.
  - **DNS hostnames** are resolved over Quad9 DoH (`https://9.9.9.9/dns-query`) inside the Nym tunnel so the resolver sees only a Nym exit IP.
- **Explicitly Visible to Specific Actors:**
  - **Twofold ASP (`operator`)** decrypts each deposit's ASP ciphertext payload to apply public vetting rules (R1–R3), so it learns `deposit ↔ label ↔ deposit commitment`, though it never learns which spend consumes a note or the user's real IP.
  - **Nym IPR Exit (`nym_exit`)** sees destination host/IP/SNI and timing (end-to-end TLS encrypted); deposit and spend contexts enforce distinct exits.
- **Still Public On Chain:**
  - Deposit transactions (depositor address, amount, asset, timestamp, gas payer).
  - Withdrawal transactions (recipient address, amount, timestamp, relayer fee, relayer gas payer).
  - That an in-pool transfer occurred and which circuit verifier shape (`1x1`, `1x2`, `2x1`, `2x2`) it used.
  - Ragequit transactions (public exit tied back to the originating deposit commitment, paid by the depositor).
  - Keystore registrations (`AuthPolicySet(owner)`—including inside an atomic cold `register-and-withdrawal` transaction), ERC-5564 stealth `Announcement` events, and every ASP association-set root update.

---

## Nym Routing Report & Privacy Pools v2 SDK Integration

- **Nym Routing Report ([`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md))**: Follows all four official Nym Routing Report sections:
  - **Part 1 — Outbound Flows**: Complete 17-row destination matrix distinguishing mixnet routes from the 3 unavoidable clearnet bootstrap flows (static app load, `validator.nymtech.net` topology, entry gateway `wss://<gw>:9001`).
  - **Part 2 — Source IP Verification**: Live Node and headless Chrome dual-context captures proving distinct gateways, distinct exit IPs (verified against `validator.nymtech.net/api/v1/nym-nodes/described` with `exit_ipr = true`), IndexedDB wipe on close, and direct client IPs redacted to RFC 5737 `203.0.113.7`.
  - **Part 3 — Bypass Checks**: 3-layer defense (local mirror + strict `EgressPolicy`, sealed Node/browser runtime guards + strict CSP, Chrome NetLog & outer socket verification) plus 6 planted leak probe classes refused.
  - **Part 4 — Latency & Quad9 DoH**: 12 live Quad9 DoH runs (`12/12` handshakes, `9/12` end-to-end ok, `12,348 ms` median setup, `9/9` distinct exits) plus **side-by-side Mixnet vs Direct latency comparisons across 6 real public flows** (BSC Testnet RPC, thirdweb fallback RPC, opBNB Testnet RPC, 0xbow Mainnet ASP `getRoot`/`getLeaves`/`getASPPublicKey`, and 0xbow Mainnet Relayer `/v1/details/evm/56`).
- **Privacy Pools v2 SDK (`@0xbow/privacy-pools-v2-sdk@1.1.0`)**: Exercises the full v2 surface in `@twofold/core`—Keystore registration, native BNB deposits, local root-verified ASP membership checks (never calling `/labels/:n/status`), private in-pool transfers with G8 single-label note selection & shape histograms, atomic ERC-5564 stealth `relay-and-announce`, EIP-712 signed payment requests, relayed withdrawals, zero-gas cold `register-and-withdrawal`, native yield deposits/withdrawals via local ERC-4626/PPRouter math (`YieldLocalRpcInteractor`), ragequit, and live mainnet read-only inspection.

---

## Simulated, Testnet & Self-Operated Components Disclosure

Every non-mainnet or self-hosted component is explicitly labeled here and in the web UI:

| Component | Label | Detail |
|---|---|---|
| Privacy Pools v2 contracts (chain 97) | `testnet` (live) & `fork` | Deployed live on public BSC Testnet (`infra/chain97/deployments/bsc-testnet.json`, blocks `149,224,487–149,225,256`, 6/6 core contracts Sourcify verified) with live Keystore/0.001 tBNB deposit/ASP root smoke test; full 17-tx multi-actor suite also verified on chain-97 Anvil fork (`anvil-fork-97-i1`). No mainnet funds move. |
| Twofold ASP (`services/asp`) | `self-operated` | Operated by the project team with public rules R1–R3, scheduled batches, and public decision logs. |
| Twofold Relayer | `self-operated` | Upstream GPL-3.0 relayer configured for chain 97 native BNB. |
| Native BNB yield pool (`MockAavePool`, `MockWETH9`, `ppWETH`) | `simulated` | Upstream `DeployE2ELocalYield` mock yield source used to verify local ERC-4626/PPRouter math (`112/112` exact matches) and relayed `withdrawToUnderlying` on fork. |
| Mainnet inspector (`bsc-mainnet-readonly`) | `read-only` | Connects over Nym to live 0xbow BSC Mainnet (chain 56) contracts/ASP/relayer; zero keys loaded, zero transactions sent. |
| Web console Privacy Pools tabs | `recorded fork evidence` / `local crypto demo` | Runs real `@twofold/core` EIP-712 signing/verification, ERC-5564 derivation, local ERC-4626 math, and strict `EgressPolicy` probes in browser, plus live Nym WASM mainnet read-only probing; full end-to-end testnet transactions are executed via `apps/cli` and fork E2E harness. |

---

## Shared Foundation Disclosure

`twofold` is a self-contained repository and **does not share** smart contracts, relayers, ASP infrastructure, or runtime packages with any other hackathon submission. The only shared conventions are the repository documentation/evidence schemas (`visibility.json`, `evidence.json`, `THREAT-MODEL.md`) and standard public npm packages (`viem`, `react`, `vite`, `vitest`). All Six workspaces inside `twofold/` (`nym-transport`, `chain-mirror`, `asp`, `core`, `cli`, `web`) were authored specifically for Twofold.

---

## Known Limitations, Trust Assumptions, Abuse Risks & Next Milestones

- **Small Testnet Anonymity Set & Timing Correlation**: Under low concurrent usage, an operator observing both ASP/relayer traffic and chain timestamps can correlate deposit and spend contexts by timing; optional spend delays and batched ASP approvals mitigate casual correlation.
- **Unauthenticated Event Logs (`ViewingKeySet`, `Note`)**: `Keystore.currentRoot()` commits only to `AuthPolicySet`/`AuthPolicyUpdated` leaves, not `ViewingKeySet` or `Note` logs. `Mirror.viewingKey()` syncs fresh rotations on every call; against a hostile RPC, payers should use EIP-712 signed payment requests (F7) or independent RPC cross-checks.
- **Quad9 `Query Refused` on Some Nym Exit IPs**: 2 of 12 live Nym runs hit `Query Refused` from `9.9.9.9` at the first DNS query (fail-closed, zero clearnet leak).
- **Browser Offline Caching & Wallet Signing**: `apps/web` currently ships as a static same-origin bundle without a Service Worker cache; real browser context switching requires closing the tunnel, wiping `wasm-client-storage-<clientId>`, and reloading.
- **Abuse Risks**: Shielded pools can be targeted for illicit fund mixing; Twofold enforces ASP denylist screening (R2) with multi-deposit transaction pairing, public decision logs, minimum deposit values (R3), and public ragequit exits. Twofold uses upstream relayer configuration with `TRUST_PROXY=1` IP logging hygiene; per-exit-IP rate limiting against quote spam is an edge/reverse-proxy deployment control (not enforced inside ASP/relayer application code yet).
- **Next Milestones**:
  1. Host always-on public HTTPS endpoints for Twofold ASP and Twofold Relayer pointed at the live BSC Testnet deployment (`0x30fe…0661` / `0xc445…FBB0`).
  2. Add secondary IP-literal non-Cloudflare DoH fallback (`149.112.112.112` / `9.9.9.11`) and automatic IPR rotation on DNS `Query Refused`.
  3. Ship browser Service Worker offline shell with sha256-pinned circuit artifacts and injected EIP-1193 wallet signing inside `apps/web`.
  4. Add Linux container `iptables` DROP bypass harness in CI alongside existing Node/browser guards and Chrome NetLog captures.

---

## Reproducible Setup & Verification

### Prerequisites
- **Node.js `>= 24`** (tested on Node `v24.22.1`) and `npm`
- **Foundry** (`anvil`, `forge`, `cast`) — only required if running the full local chain-97 fork E2E suites

### Environment Variable Names (No Secret Values Stored in Repo)

| Variable | Used By | Purpose |
|---|---|---|
| `RPC_URL` / `TWOFOLD_RPC_URL` | `services/asp`, `apps/cli`, `infra/chain97` | BSC Testnet or local Anvil JSON-RPC URL |
| `TWOFOLD_ASP_URL` / `TWOFOLD_RELAYER_URL` | `apps/cli` | Self-operated Twofold ASP and relayer HTTPS URLs |
| `ASP_KEY_FILE` / `POSTMAN_KEY_FILE` | `services/asp` | File paths holding ASP X25519 private key and postman EVM signer key |
| `ADMIN_ENABLED` / `ADMIN_TOKEN` / `ADMIN_TOKEN_FILE` | `services/asp` | Test-only loopback admin controls (refused in production or non-loopback `ASP_HOST`) |
| `EPOCH_BLOCKS` / `INDEX_CONFIRMATIONS` / `TRUST_PROXY` / `TRUSTED_PROXY_CIDRS` | `services/asp` | ASP epoch alignment (`10000`), reorg confirmation depth (`15`), and trusted proxy CIDRs |
| `KEYS_FILE` / `PRIVACY_POOLS_MONOREPO` / `TWOFOLD_WORK_DIR` | `infra/chain97`, fork E2E scripts | Local fork key file, optional checkout path of `0xbow-io/privacy-pools-v2-monorepo`, and working log directory (defaults to `.work/` inside repo) |

### Run Typecheck, Tests & Static Build Across All 6 Workspaces

Each workspace manages its own `package.json`:

```bash
# 1. Nym transport (72 unit & red-team regression tests)
cd packages/nym-transport && npm ci && npm run typecheck && npm test

# 2. Local chain mirror (58 unit & red-team regression tests)
cd ../../packages/chain-mirror && npm ci && npm run typecheck && npm test

# 3. Twofold ASP (25 unit & red-team regression tests)
cd ../../services/asp && npm ci && npm run typecheck && npm test

# 4. Wallet core (24 unit & red-team regression tests)
cd ../../packages/core && npm ci && npm run typecheck && npm test

# 5. Dual-process CLI (4 unit & cross-process isolation tests)
cd ../../apps/cli && npm ci && npm run typecheck && npm test

# 6. Static web console (typecheck, production Vite build, 17 tests incl. Buffer polyfill & CSP/zero-private-path scan)
cd ../../apps/web && npm ci && npm run typecheck && npm run build && npm test
```

### Optional Live Nym & Fork E2E Commands

```bash
# Live Nym mainnet read-only inspection of 0xbow BNB Chain mainnet pool (no keys, no funds)
cd apps/cli && npx tsx src/main.ts readonly mainnet --profile bsc-mainnet-readonly

# Live Nym dual-context Node proof (requires internet, zero credentials)
cd packages/nym-transport && npm run test:live

# Full 12-step chain-97 Anvil fork E2E + wire egress audit (requires anvil, forge, and PRIVACY_POOLS_MONOREPO checkout)
PRIVACY_POOLS_MONOREPO=/path/to/privacy-pools-v2-monorepo bash packages/core/e2e/run-fork.sh
```

---

## Test & Verification Evidence Index

All **200 / 200** automated tests pass across all 6 workspaces (`0` TypeScript errors, `0` external CDNs, `0` local filesystem paths in `apps/web/dist/`):

| Artifact | Content |
|---|---|
| [`evidence.json`](evidence.json) | Machine-readable ledger of all test runs, audits, benchmarks, 15 Groth16 proofs, 11 live BSC Testnet deployment/smoke txs, and 17 chain-97 fork transactions |
| [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md) | 4-part Nym Routing Report (outbound flows, redacted source IP, 3-layer bypass checks, Mixnet vs Direct latency & Quad9 DoH) |
| [`docs/REDTEAM-REPORT.md`](docs/REDTEAM-REPORT.md) | Independent security red-team remediation report covering P0 browser `Buffer` fix + 5 High (RT-01..RT-05) + 8 Medium (RT-06..RT-13) with regression tests |
| [`THREAT-MODEL.md`](THREAT-MODEL.md) & [`visibility.json`](visibility.json) | Selective Visibility matrix, trust assumptions, and attack-to-test mapping |
| [`docs/verify/I1-CORE-CLI.md`](docs/verify/I1-CORE-CLI.md) | Full 12-step fork integration log (`1,054` wire requests, `0` targeted reads, `4/4` planted leaks refused, `112/112` yield math equivalence) |
| [`docs/verify/L1-TRANSPORT.md`](docs/verify/L1-TRANSPORT.md), [`L2-MIRROR.md`](docs/verify/L2-MIRROR.md), [`L3-ASP.md`](docs/verify/L3-ASP.md), [`L4-YIELD.md`](docs/verify/L4-YIELD.md) | Per-subsystem verification records |
| [`docs/evidence/PP-BSC-MAINNET-LEAKS.md`](docs/evidence/PP-BSC-MAINNET-LEAKS.md) | 106-day BNB Smart Chain mainnet Privacy Pools v2 empirical leak analysis |

---

## Third-Party SDKs, Licenses & Media Disclosure

- **Twofold Original Code**: Licensed under the **MIT License** (see [`LICENSE`](LICENSE)) covering `packages/nym-transport`, `packages/chain-mirror`, `packages/core`, `apps/cli`, `apps/web`, `services/asp`, and `infra/chain97`.
- **Upstream Privacy Pools v2 Dependencies**:
  - `@0xbow/privacy-pools-v2-sdk@1.1.0` (npm dependency) and upstream Privacy Pools v2 smart contracts (`0xbow-io/privacy-pools-v2-monorepo`, **BUSL-1.1** — non-production testnet/research use permitted; mainnet integration in Twofold is strictly read-only against 0xbow's authorized deployment).
  - Upstream Privacy Pools v2 relayer (**GPL-3.0-or-later**) using upstream relayer configuration with `TRUST_PROXY=1` IP logging hygiene in self-operated container configuration (`services/asp/compose.yaml`); per-exit-IP rate limiting is an edge/reverse-proxy deployment control (not enforced inside ASP/relayer app code yet).
  - `services/asp` derives its HTTP compatibility surface from upstream `mock-asp` (**MIT**).
- **Nym Transport SDKs**: `@nymproject/mix-fetch@3.1.2`, `@nymproject/mix-tunnel@0.3.7`, `@nymproject/mix-websocket@0.3.7` (Apache-2.0 / upstream Nym licenses).
- **Cryptographic & Web Tooling**: `viem`, `@zk-kit/lean-imt`, `@noble/curves`, `react`, `vite`, `buffer`.
- **Key Provenance & Media**: All testnet/fork keys are freshly generated ephemeral keys loaded from local files outside git (never committed). Demo video voiceover narration uses AI-generated speech.
