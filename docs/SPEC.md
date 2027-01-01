# Twofold — Specification (v2, 2026-12-18)

Twofold is a BNB Smart Chain wallet with two independent layers of privacy:

- **Network layer (Nym).** After the app is installed, every connection it makes goes through the Nym mixnet: JSON-RPC, log scans, block subscriptions, the Association Set Provider (ASP), the relayer, prices, DNS. Deposit and spend run in separate network contexts with different exits and no shared identifier.
- **Chain layer (Privacy Pools v2).** Funds move through a Privacy Pools v2 deployment on BSC testnet: deposit, approval by a public-rules ASP, private transfers, stealth-address payments, payment requests, relayed withdrawals to unfunded addresses, a yield pool (simulated yield source), ragequit.

The piece that joins the two layers is a **local chain mirror** under the Privacy Pools SDK: every read the SDK would make about a specific note, nullifier or account is answered on the device from bulk public data, so the RPC provider never learns what the wallet holds or who is spending.

One product, two hackathon entries: **Nym** (network coverage, routing report) and **Privacy Pools** (v2 features, usability). Both READMEs state the shared codebase.

Labels used in this repo: *testnet*, *self-operated*, *simulated*. Anything that is one of these says so where it appears.

Architecture interfaces across all packages are specified in `docs/INTERFACES.md`. Yield support uses upstream `DeployE2ELocalYield` with a simulated yield source (`MockAavePool` / `MockWETH9`).

---

## 1. Problem, with evidence

### 1.1 Privacy Pools hides the chain link, not the network link

Privacy Pools v2 is live on BNB Chain mainnet. Its privacy holds only if no observer can join the session that deposited with the session that spent. ETHBEAT's review of v2 (https://ethbeat.org/privacy/projects/privacy-pools-v2, read 2026-12-18) states, among others:

| Finding (ETHBEAT, quoted) | Consequence |
|---|---|
| "The relayer sees the recipient of every exit, with the IP that asked." | A withdrawal is tied to an IP. |
| "0xbow's ASP feeds see every session's IP" | The same operator sees the depositor's sessions. |
| "Users trust 0xbow, which runs the ASP, the only relayer and the website." | One party holds both halves of the link. |
| "0xbow's relayer refuses Tor exits on the app's default settings." | The existing IP-hiding route is blocked at the relayer. |
| "Its Nym option fails to connect, because the app pins an older Nym client than the onchain record names." | The official app has no working Nym route. |
| "The ASP posts an approved list update minutes after most deposits." | Approval timing narrows the anonymity set. |

Hiding the IP is not enough. Reading the SDK (`@0xbow/privacy-pools-v2-sdk` 1.1.0, same behaviour at source 1.2.0) shows that, with default wiring, the SDK itself tells the RPC provider what it holds and who it is:

| SDK call | Where | What the RPC learns |
|---|---|---|
| `Keystore.nullifyingKeys(owner)` before every spend | `TransactOrchestrator.ts:235` → `KeystoreRegistration.ts:24` | the owner address (the depositor's registered address) is spending now |
| `Keystore.viewingKeys(recipient)` before every transfer | `RecipientKeyResolver.ts:43` | who is being paid |
| `PoolVault.commitments(c)` after deposits, discovery, every change note | `PoolSessionNoteDiscovery.ts:275`, `TransactOrchestrator.ts:339, 382` | which notes this client holds (later joined with on-chain events) |
| `PoolVault.spentNullifiers(n)` during recovery | `PoolSessionNoteDiscovery.ts:961-985` | the nullifier of a note before it is spent |
| `since` / `until` / leaf-cache cursors | `HttpASPDataProvider.ts:176`, `PoolVaultInteractor.ts:217-225` | a per-client sync position that persists across sessions |

0xbow's own web app has a test against targeted reads (`privacy-pools-website-v2`, `services/__tests__/no-targeted-reads.test.ts`, read at its 2026-12-17 commit), but the SDK paths above remain for every other integrator. Twofold closes them below the SDK, for every caller.

**On-chain measurement (BNB Chain mainnet, public data only, 2026-09-02 to 2026-12-18, blocks 119,401,450–140,038,642; method and limits in `docs/evidence/PP-BSC-MAINNET-LEAKS.md`; completeness checked: deposits − withdrawals − ragequits equals the pool's on-chain balance for all five assets, to the wei):**

| Measure | Value |
|---|---|
| Deposits / withdrawals / ragequits | 219 / 291 / 54 |
| In-pool private transfers | 0 (every spend withdrew value) |
| Withdrawals submitted by 0xbow's relayer signer | 288 of 291 (99.0 %): one operator sees nearly every spender's request |
| Deposit → next approval root (median; share within 10 min) | 568 s; 57 % |
| Deposits that were the only deposit between two consecutive root updates | 121 of 219 (55 %): approval timing alone points at them |
| Relayed-withdrawal recipients tied to a depositor by zero or one hop | 23 of 72 (32 %, upper bound; exchange wallets not filtered) |
| Withdrawals whose exact amount matches exactly one earlier deposit | 21 of 291 (7.2 %) |
| Ragequits that name their originating deposit | 53 of 53 matched (by commitment) |

Two product conclusions: almost every spend goes through one operator who, per ETHBEAT, sees the requesting IP; and private in-pool payments, the feature that hides the recipient, are not used at all on BNB Chain today. Twofold targets both.

### 1.2 Who needs this

- A freelancer paid in BNB who does not want the client to see their savings, nor any service to tie their home IP to the payout.
- A small team paying contributors, who can show one payment to an auditor without opening the treasury.
- A BSC dApp or on-chain agent that wants the same network protection: the transport ships as an EIP-1193 / viem provider.

---

## 2. Scope

### 2.1 In scope

| Area | What ships |
|---|---|
| Contracts | Upstream Privacy Pools v2 (BUSL-1.1, non-production use permitted) on BSC testnet chain 97, deployed with the upstream `DeployE2ELocal.runLocal()` unchanged (verified on a chain-97 fork, `docs/verify/DAY1-PP-CHAIN97.md`). Native BNB. Yield: upstream `DeployE2ELocalYield` unchanged; Twofold uses its native-mode stack (mock wrapped BNB over a mock Aave pool, ppWETH share, zap, PPRouter): **simulated yield source**. |
| Local chain mirror | `@twofold/chain-mirror`: an `IRPCInteractor` that answers note, nullifier, Keystore and timestamp reads from bulk public data, verified against state-tree leaves; epoch-rounded cursors. |
| Transport | `@twofold/nym-transport`: `IHTTPClient` and viem transport over `mixFetch`, `MixWebSocket` subscriber, per-request route log, fail-closed tunnel manager, per-context identity, pinned DoH, in-process egress guard; also an **EIP-1193 provider** for any BSC dApp (BSC and opBNB testnets). |
| Wallet | Static same-origin browser wallet/console (`apps/web`, with browser `Buffer` polyfill and sealed leak guard; offline Service Worker / sha256 circuit cache planned for the next milestone) and Node CLI/agent (`apps/cli`, separate OS process per context) sharing one core. |
| Privacy Pools features | keystore registration, deposit, approval check, private transfer, stealth-address payment (`relay-and-announce`), payment request, relayed withdrawal and cold register-and-withdraw, yield deposit and relayed yield withdrawal, ragequit; receipts if time allows (§11). |
| Mainnet read-only mode | Through Nym, read 0xbow's BNB mainnet pool, ASP and relayer: real approved-set size, real quotes, real sync. No funds move. |
| Relayer | Upstream relayer (GPL-3.0-or-later), chain 97, native BNB (`quoter: "Native"`); **self-operated**. |
| ASP | Twofold ASP from upstream `mock-asp` (MIT): public rules, batched approvals, public decision log, event source for the SDK feeds; **self-operated**. |
| Evidence | Routing report generated from captures; layered bypass controls; server-side IP logs; latency with ≥ 20 runs. |
| Upstream | To 0xbow: the local-answer interactor and cursor rounding. To Nym: BSC specifiers for anon-rpc-worker. |

### 2.2 Out of scope (and why)

| Item | Reason |
|---|---|
| Browser mainnet write flows | The browser console's `bsc-mainnet-readonly` mode stays strictly read-only (zero browser keys/funds); live BSC Mainnet 0xbow deposit + relayed withdrawal proof (`$0.0963` net cost, principal returned) is executed via `@twofold/core` over dual Nym exits (`evidence.json`). |
| ERC-20 tokens other than the yield stack's wrapped BNB | No relayer quoter for chain 97; native BNB covers the payment flows. |
| Swaps / reshield | No testnet liquidity. |
| On-chain address privacy as a Nym claim | Nym track excludes it; in the Nym entry, chain privacy is credited to Privacy Pools. |
| Uniform circuit shape | Not reachable with the SDK (one change note per input label, no padding). Replaced by a shape policy (G8). |

---

## 3. Architecture

```
        ┌──────────────────── user device ─────────────────────┐
        │  Twofold app (static same-origin bundle; CLI per-proc) │
        │  core: keys, contexts, SDK builder wiring              │
        │  @0xbow/privacy-pools-v2-sdk 1.1.0                     │
        │   ├─ withRpcInteractor → @twofold/chain-mirror ──┐     │
        │   └─ withHttpClient    → MixHttpClient           │     │
        │  @twofold/nym-transport: mixFetch, MixWebSocket, │     │
        │   route log, egress guard, DoH pinned            ▼     │
        └──────────────┬──────────────── only bulk / user-independent reads leave
     clearnet (install │ / tunnel setup only): app origin, nym-api, entry gateway wss
                ┌──────▼──────┐
                │ Nym mixnet  │ entry gateway → 3 mix layers → IPR exit
                └──────┬──────┘
        exit A (deposit context)         exit B (spend context)
   ┌──────────┬────────┴────────┬──────────────┬──────────────┬─────────┐
 BSC RPC   wss newHeads      DoH resolver   Twofold ASP   Twofold relayer  price
                                             (Oracle)      (Oracle)
                     BSC testnet chain 97: PoolVault, Entrypoint, Keystore,
                     ASPRegistry, PrivacyPoolRelay, ERC-5564 Announcer
```

Repository layout (`twofold/`):

| Path | Content |
|---|---|
| `packages/nym-transport` | transport, tunnel/context manager, route log, egress guard, EIP-1193 provider |
| `packages/chain-mirror` | local-answer `IRPCInteractor`, bulk sync, epoch cursors |
| `packages/core` | key derivation, contexts, SDK wiring, payment-request signing, receipts |
| `apps/web`, `apps/cli` | wallets |
| `services/asp`, `services/relayer` | self-operated services |
| `infra/chain97` | deployment and flow scripts (day 1) |
| `evidence/` | routing report, captures, `evidence.json`, `visibility.json` |

---

## 4. Privacy goals

| # | Goal | Layer | How we check it |
|---|---|---|---|
| G1 | After install, no service the wallet calls sees the user's IP. | Nym | Per-request route log; echo comparison; ASP and relayer IP logs show only Nym exits; packet capture |
| G2 | No request leaves outside the tunnel except the listed clearnet flows (install, tunnel setup). | Nym | Layered bypass controls (§6.3); in-process guard in the CLI; CSP in the browser |
| G3 | Deposit and spend contexts share no network identifier: separate tunnel identity (`clientId`), gateway and exit (verified per context), no cookies or custom headers, no per-client cursor, no account-specific read. Stated limit: with few concurrent users the operator can still link them by timing. | Nym + app | Request audit over all flows; exit check per context; ASP log of concurrent sessions |
| G4 | No remote read carries a value that identifies what the wallet holds or who it is: note commitments, nullifiers, owner or recipient addresses, per-client cursors. User-authorised transaction submission (deposit, relay) is the listed exception. | app (chain mirror) | The mirror answers these locally; the transport refuses them as a second line; a test drives every flow and asserts none reaches the wire |
| G5 | Approval is checked against the full root-verified leaf set; recipient viewing keys come from on-chain Keystore events (SDK behaviour, kept); payment requests are signed by the recipient and verified against Keystore state. | app | Tests with a tampered ASP feed and a tampered request link |
| G6 | Deposit ↔ spend is hidden on chain inside the anonymity set. Honest limit: on testnet the set is small and includes our test accounts. | Privacy Pools | Upstream circuits and contracts unchanged |
| G7 | Spends never touch a funded personal wallet: the relayer pays gas; a cold recipient registers and withdraws in one relayed transaction. | Privacy Pools | Recipient balance 0 before; tx sender is the relayer |
| G8 | Shape policy: prefer single-label inputs and the smallest common shapes; publish the shape histogram of real runs. | app | Histogram in evidence |
| G9 | Approval timing does not single out a deposit: fixed batches, public rule, per-batch size shown. | ASP | Decision log vs deposit blocks |
| G10 | Context switching emits zero external clearnet traffic: the CLI runs deposit and spend in separate OS processes; in the browser, static assets are served from the same-origin bundle (offline Service Worker & sha256-pinned circuit cache are planned for the next milestone). | app | CLI dual-process audit & browser static bundle CSP/zero-external-asset scan |

---

## 5. Flows and their connections

### 5.1 Flow list

| Flow | What the user does | Remote calls (all through the tunnel unless marked) |
|---|---|---|
| F0 Load | Open the browser app | **clearnet**: same-origin static bundle (HTML/JS/CSS/WASM). Zero external CDN/font/script requests. Offline Service Worker shell and sha256-pinned circuit cache are planned for the next milestone. |
| F0b Tunnel setup | Each context start | **clearnet**: nym-api (topology, IPR discovery), entry gateway `wss:9001` |
| F1 Sync | See balance and notes | ASP snapshot and `note-events` (epoch-rounded), RPC `eth_blockNumber`, `eth_getLogs` by contract and epoch range; mirror answers all per-note reads |
| F2 Live | Balance updates per block | `eth_subscribe newHeads` over `MixWebSocket` |
| F3 Deposit | Shield BNB | keystore registration (2 tx, first time), deposit proof, `Entrypoint.deposit`, broadcast (deposit context) |
| F4 Approval | Wait for the batch | ASP root and leaves; local membership check |
| F5 Pay | Private transfer to a Twofold user | recipient key from mirror; transfer proof; relayer quote and relay (spend context) |
| F6 Stealth pay | Pay to a stealth address | `relay-and-announce` through the relayer; ERC-5564 announcement |
| F7 Request | Create / pay a signed payment request | as F5 |
| F8 Withdraw | Withdraw to a fresh address; cold recipient | `withdrawal` or `register-and-withdrawal` via relayer |
| F9 Ragequit | Public exit if the ASP refuses | ragequit proof; tx from the owner (needs gas) |
| F10 Receipt | Show one payment to an auditor (if time allows) | auditor verifies against chain |
| F11 Price | USD value (mainnet price; testnet funds worth nothing) | price API |
| F12 Mainnet read-only | See the live BNB Chain pool through Nym | 0xbow ASP, relayer quote, BSC mainnet RPC; no funds |
| F13 Yield | Shield BNB into the yield pool; withdraw back to BNB through the relayer (simulated yield) | PPRouter deposit; relayed `withdrawToUnderlying`; ASP yield feeds if the SDK needs them |
| DNS | Resolve hosts inside the tunnel | DoH to one pinned resolver, through the tunnel |

### 5.2 Contexts

A **context** is one tunnel identity (random `clientId`, its own storage, a chosen `preferredGateway`), one verified exit, and one set of sync cursors. Two contexts are mandatory: **deposit** (F3, and F1/F4 while depositing) and **spend** (F5–F8). Rules:

1. In the CLI, each context runs in a separate OS process. In the browser, real context switching tears down the active tunnel, wipes `wasm-client-storage-<clientId>` in IndexedDB, and requires a full page reload (offline Service Worker caching for zero-request reloads is a planned next milestone).
2. Before a sensitive operation the context asks an echo service through the tunnel for its exit IP and refuses to proceed if it equals the other context's last exit.
3. No identifier crosses contexts: no cookies (mixFetch has none), fixed header set, cursors rounded to public epochs, no leaf cache carried over.
4. Fail-closed: no tunnel, no request. No direct fallback. A direct mode exists only in benchmark builds for the latency baseline, with a full-width banner.
5. Optional "spend later": the wallet enforces a minimum delay between the deposit context ending and the spend context starting.

### 5.3 What each party sees

| Party | Sees | Does not see |
|---|---|---|
| RPC provider | bulk reads by contract and epoch, raw transactions it relays (public), an exit IP | user IP, notes held, owner or recipient lookups |
| Twofold ASP (us) | downloads of public data from exit IPs, epoch cursors; **decrypts each deposit's ASP payload, so it knows deposit ↔ label ↔ deposit commitment** | user IP; which anonymous session holds a note; spends (needs the nullifying key) |
| Twofold relayer (us) | relay requests (public once mined), quote parameters (withdrawal quotes include recipient and amount), an exit IP | user IP; link to the deposit context |
| Nym IPR exit | destination IP, port, TLS SNI hostname, timing | content, user IP |
| DoH resolver | hostnames looked up, from an exit IP | user IP |
| App origin (us, Cloudflare) | user IP at install only | anything after install |

---

## 6. Evidence design (summary; full design in `ROUTING-REPORT-DESIGN.md`)

- **Route of each flow** comes from the transport's per-request log (host, context, tunnel id), cross-checked with server-side IP logs. NetLog and packet capture are negative evidence: nothing else left the device.
- **Source IP**: echo comparison per context; ASP and relayer IP logs; exit attribution against nym-api's node list.
- **Bypass controls**: one control run per layer with the outer layers relaxed (§4 of the routing design).
- **Latency**: ≥ 20 runs per flow, all raw values, failure counts, tunnel-setup failure rate.
- Evidence runs only on the final public hosts, never through a temporary tunnel.

---

## 7. Reliability

Day-1 facts (`docs/verify/DAY1-NYM.md`): default settings 1/1 tunnel setups failed (five IPR handshakes timed out at 12 s); with `iprAttemptTimeoutMs: 30000`, `iprMaxAttempts: 10`, 4/4 succeeded in 10–27 s. All six BSC testnet RPCs tried accept Nym exits. `eth_getLogs` limits: publicnode 10,000 blocks (needs `address`), thirdweb 1,000, drpc 100, seed nodes none. Only publicnode served working `wss`.

Design:
- Handshake 30 s, up to 10 IPR attempts; an IPR health list refreshed by a read-only probe and shipped with the app.
- Both contexts use publicnode (only provider with 10k-block logs and wss), thirdweb as fallback; with the mirror, the provider sees only bulk reads, so sharing it costs timing only (stated in G3).
- Warm the hosts a flow needs before the user acts (first request to a host takes 7–17 s).
- Relay POSTs are never retried after they may have been sent; state is re-read from the mirror.
- Relayer quotes: 120 s; relayed transfers make two proofs (≈ 2.5 s each, measured), well inside.

---

## 8. Honest limits

- **Testnet**, **self-operated** ASP and relayer, small anonymity set including our test accounts.
- **Timing**: with few concurrent users, the operator can link the deposit and spend contexts by time even with no shared identifier.
- **ASP knowledge**: the ASP decrypts each deposit's payload and knows deposit ↔ label. A receipt that opens a note reveals its label, which the ASP can map to the payer's original deposit.
- **Admin roles**: `runLocal()` gives the deployer every role (upgrade, pause, postman, entrypoint manager). Role holders are published; Chain-97 testnet proxies retain deployer upgrade authority during the testnet phase (renouncing or timelocking admin roles is a mainnet prerequisite, and mainnet uses 0xbow's authorized deployment).
- **Ragequit** needs a transaction from the owner (gas), a valid Keystore entry and a non-zero note.
- **App delivery** at install is clearnet from our origin; later loads are local.
- **Nym** guarantees are inherited, not claimed.

---

## 9. Upstream contributions

| To | What | Why it matters to them |
|---|---|---|
| 0xbow Privacy Pools monorepo | Local-answer `IRPCInteractor` (no targeted reads of commitments, nullifiers, owner or recipient keys) and epoch-rounded cursors, with tests | Closes the SDK paths in §1.1 for every integrator, including their own app |
| same | Example: all SDK traffic through Nym via `withHttpClient` / `withRpcInteractor` | A working Nym route (ETHBEAT: the app's Nym option fails) |
| nymtech/anon-rpc-worker | BSC mainnet and testnet specifiers | BSC dApps get anon-rpc |

Opened only after they work in Twofold; links go into `evidence.json`.

---

## 10. Services (self-operated, testnet)

### 10.1 Twofold ASP

Upstream `mock-asp` already serves root, leaves, public key, `labels/<n>/status`, `note-events` and `event-snapshot` routes; `note-events` needs an event source (`MockAspHttpServer.ts:361-421`). Twofold ASP adds:

| Change | Detail |
|---|---|
| Event source | indexer of pool events from chain 97, persisted (approvals survive restarts) |
| Epoch check | `since` / `until` must be multiples of the published epoch size |
| `labels/<n>/status` | disabled (404) |
| `GET /rules`, `GET /decisions` | versioned rules; append-only log of leaf hashes, decision, rule id, batch time (no label ↔ deposit mapping) |
| Batches | every 6 h at fixed UTC times; per-batch size published; a labelled 10-minute demo mode for recording |
| Rules v1 | R1 ≥ 15 confirmations; R2 depositor not on the published denylist (testnet: our own "rejected path" demo address); R3 amount ≥ the pool minimum |
| ASP key | generated by us, backed up per team rules; never in the repo |
| IP log | `(time, route, source IP)` per request for routing-report windows |

### 10.2 Twofold relayer

Twofold runs the Privacy Pools v2 relayer for chain 97 (native BNB, `quoter: "Native"`, `quote_expiration_ms: 120000`, signer key via `SIGNER_PRIVATE_KEY_EVM_97`) patched for Consensys Diligence Audit `#011`: Express `trust proxy` configured via `TRUST_PROXY=1` (exact 1-hop Cloudflare Tunnel count so callers bucket per client IP without allowing `X-Forwarded-For` spoofing), and `ChainScopedThrottlerGuard` isolating three named in-app NestJS throttler profiles per client IP and `:chainType/:chainId` (`details` & `/ping`: `60 req/60s` matching 0xbow prod, `quote`: `20 req/60s`, `relay`: `5 req/60s`). CORS is configured for browser HTTPS clients (`twofold.sidecoo.com`) and does not apply to CLI mixFetch requests.

### 10.3 Hosting

Oracle host, docker compose, memory limits relayer 400 MB + ASP 200 MB (600 MB combined budget). Public HTTPS hostnames are routed through Cloudflare Pages / edge reverse proxy. Development may use a temporary tunnel; evidence runs only on the final hosts.

---

## 11. Milestones and cut order

| Date (Taipei) | Gate | Content |
|---|---|---|
| 12/21 | 1 | This spec, threat model, routing design; day-1 verification (done) |
| 1/03 | 2 | chain mirror, transport (incl. EIP-1193), contexts, web + CLI, ASP + relayer on Oracle, flows F0–F9, F11–F13 on chain 97; tests green |
| 1/07 | 3–5 | Two red-team rounds incl. a cryptographic-assumption review of the mirror and pool integration |
| 1/11 | 6 | Sites, two videos, judge simulation per track |
| 1/13 | 7 | Clean-room reproduction; repo public |

Priority order for optional features: receipts (F10) → opBNB support → stealth payment (F6); the core trunk (mirror, contexts, payment request, cold withdrawal, routing report) is mandatory.
