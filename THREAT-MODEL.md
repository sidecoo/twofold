# Twofold — Threat Model (2026-12-18)

Companion to `docs/SPEC.md`. Extended application flows (transfers, `PrivacyPoolRelayBound` PR #10, `RelaySwaps`, simulated `ppWETH` yield) run on **BSC testnet** (chain 97) with a **self-operated** ASP and relayer. On **BNB Smart Chain Mainnet** (chain 56), the browser console's `bsc-mainnet-readonly` inspector is strictly read-only (zero keys/funds), while `@twofold/core` (`createBscMainnetProfile`) also completed a live end-to-end 0xbow Privacy Pools v2 deposit + relayed withdrawal round-trip over dual Nym exits with zero targeted RPC leaks (`evidence.json`).

## 1. What is protected (Selective Visibility)

Generated from `visibility.json` by `tools/visibility-table.py`; do not edit the table by hand. "operator" is our ASP and relayer; "nym_bootstrap" is nym-api and the entry gateway; "app_origin" is the static site.

<!-- visibility-table:start -->
| Fact | public | counterparty | operator | rpc_provider | nym_exit | doh_resolver | nym_bootstrap | app_origin | auditor | How |
|---|---|---|---|---|---|---|---|---|---|---|
| User IP address | no | no | no | no | no | no | yes | yes | no | app_origin on static bundle load / browser reload (offline Service Worker cache planned for next milestone); nym_bootstrap at each tunnel setup; every other request goes through the Nym mixnet. |
| Destination host of each request (IP, port, TLS SNI) and timing | no | no | no | no | yes | no | no | no | no | The IPR exit forwards packets; content is TLS end to end. The two contexts use different exits. |
| Hostnames the wallet resolves | no | no | no | no | yes | yes | no | no | no | DoH to one pinned resolver, through the tunnel; the resolver sees an exit IP, not the user's. |
| Deposit: depositor address, amount, asset, time | yes | yes | yes | yes | yes | yes | yes | yes | yes | Deposit transactions are public on chain. |
| Deposit to label to deposit-note mapping | no | no | yes | no | no | no | no | no | if granted | Each deposit carries a payload encrypted to the ASP key (note address hash, value, deposit secret); the ASP decrypts it to vet the deposit. |
| Link between a deposit and a later spend | no | no | no | no | no | no | no | no | if granted | Zero-knowledge spends on chain; off chain, separate contexts with no shared identifier and no account-specific remote reads. Limit: with few concurrent users the operator can link contexts by timing. |
| Which notes the wallet holds, and their nullifiers | no | no | no | no | no | no | no | no | if granted | The local chain mirror answers note and nullifier reads from bulk public data; none reaches the RPC. |
| That an owner address is spending now | no | no | no | no | no | no | no | no | no | Keystore reads are answered by the mirror, not sent to the RPC. |
| In-pool transfer: amount, sender, recipient | no | yes | no | no | no | no | no | no | if granted | Note encrypted to the recipient's viewing key from on-chain Keystore events; payment requests are signed by the recipient. The recipient sees only its own note. |
| That an in-pool transfer happened, and its circuit shape | yes | yes | yes | yes | yes | yes | yes | yes | yes | Events and the verifier used are public; the wallet follows a shape policy and publishes the histogram. |
| Withdrawal: recipient, amount, time, fee | yes | yes | yes | yes | yes | yes | yes | yes | yes | Public on chain; the relayer submits it and pays gas. Withdrawal quotes show recipient and amount to the relayer before submission. |
| A label opened in a receipt maps to the payer's original deposit | no | no | if granted | no | no | no | no | no | if granted | A receipt opens one note including its label; the ASP knows label to deposit. Stated before the user exports a receipt. |
| That the device uses Nym and installed Twofold | no | no | no | no | no | no | yes | yes | no | Unavoidable bootstrap. |
<!-- visibility-table:end -->

**Still public:** deposits (depositor address, amount, asset, time); withdrawals (recipient, amount, time, relayer fee) and that the relayer submitted them; that an in-pool transfer happened and which circuit shape it used; ragequits, including the deposit each exits; keystore registrations (`AuthPolicySet(owner)`), and for a cold register-and-withdraw, that registration sits in the same transaction as the withdrawal; ERC-5564 announcements for stealth payments; every change to the approved set; gas payers (the depositor for deposits and registrations, the relayer for spends).

## 2. Leak surfaces (BNB Chain privacy whitepaper categories)

| Category | Handled? | How | What remains |
|---|---|---|---|
| Identity | network side | IP hidden after install; per-context tunnel identity, gateway and verified exit; no account-specific remote read (owner lookups answered locally) | Depositor address is public; timing linkage with few users |
| Assets and balances | yes | Notes, nullifiers and balances exist only on the device; the chain mirror answers all per-note reads from bulk data | Deposit and withdrawal amounts are public |
| Data and credentials | partly | Keys derived from a wallet signature; SDK at-rest encryption enabled explicitly (`EncryptedStorageService`); SDK debug logging off in release builds (it logs note fields) | Device compromise exposes keys |
| Transaction relationships | within the anonymity set | ZK spends; relayer pays gas; cold register-and-withdraw; batched approvals; signed payment requests | Small testnet set; amount/timing analysis; ASP knows deposit ↔ label |
| Intent and execution | partly | Requests only on user action, through the tunnel; hosts warmed in advance; shape policy | The chain sees each spend and its circuit shape |

## 3. Trust assumptions

| Role | Sees | Can do | If it misbehaves | Mitigation |
|---|---|---|---|---|
| Nym entry gateway, nym-api | user IP, that Nym is used | drop, delay | availability loss | rotation; different gateway per context; no direct fallback |
| Nym IPR exit | destination IP, port, SNI host, timing | drop, delay, MITM attempt | availability loss; MITM fails TLS validation | HTTPS only; exit verified per context; contexts never share an exit |
| Nym mix nodes | Sphinx packets | — | Nym's model | inherited, not claimed |
| DoH resolver | hostnames, from an exit | lie, log | wrong IP → TLS failure; host list | one pinned resolver, not our front host |
| BSC RPC provider | bulk reads by contract and epoch; broadcast txs | lie about state, censor, or forge unauthenticated logs (`ViewingKeySet`, `Note`) | wrong view; failed broadcast; forged recipient viewing key if unsigned | `@twofold/chain-mirror` verifies consistency against the active RPC's on-chain roots (`roots(index)`, `currentRoot()`) — catching targeted-read leaks and tampering vs the reported root — and syncs `ViewingKeySet` rotations on demand; detecting a single lying RPC (or forged unauthenticated `ViewingKeySet`/`Note` logs) requires multi-RPC quorum comparison (planned next milestone; currently `fallbackRpcUrls` is failover-only with per-endpoint `eth_chainId` checks) or EIP-712 signed payment requests (F7) |
| Twofold ASP (us) | downloads from exits; **deposit ↔ label (decrypts deposit payload)** | refuse or delay approvals; shrink the set; serve wrong events | censorship (ragequit, §6); degraded set | public rules and batches, per-batch size, leaf-hash log; mirror cross-checks events against chain logs and roots |
| Twofold relayer (us) | relay requests; withdrawal quotes (recipient, amount); exit IPs | refuse, delay, or quote inflated fees/amounts | censorship (self-relay from a funded address, with the gas-payer link); fee overcharge on permissive testnet caps | fee, processor and recipient bound in the proof (cannot be mutated post-proof); client enforces `maxRelayFeeBps` cap (default 500 bps / 5%, configurable up to 1,000 bps unless explicitly overridden, plus `feeAmount < amount`) before signing/proving on withdrawals, and `yieldWithdraw()` asserts `quote.amountSent === args.shareAmount` while passing only caller `args.shareAmount` to SDK params |
| Contract admin roles (us, deployer) | — | upgrade proxies, pause, set roots (postman), configure assets | could swap Keystore/ASPRegistry/verifiers, freeze funds | role holders published; Chain-97 testnet proxies retain deployer upgrade authority during the testnet phase (renouncing or timelocking admin roles is a mainnet prerequisite, and mainnet uses 0xbow's authorized deployment); `Upgraded` event detection is verified via the test harness (no automated monitoring daemon running) |
| App origin (us, Cloudflare) | user IP on load / browser reload | ship a modified build | full compromise | reproducible build, strict CSP, zero external assets; Service Worker offline pinning planned for next milestone |
| Price API | requests from exits | wrong price | wrong USD display | display only, labelled mainnet price |

## 4. Attackers and attacks

| Attacker | Capability | Goal | Attack | Defence | Verification / Test |
|---|---|---|---|---|---|
| Chain observer | all on-chain data | link deposit ↔ withdrawal | amount and timing correlation | round-amount and delay advice; "spend later"; batched approvals | `docs/evidence/PP-BSC-MAINNET-LEAKS.md`; `services/asp/test/rules-schedule.test.ts` |
| Chain observer | gas-payer graph | tie withdrawal to a wallet | follow gas payer | relayer pays; cold register-and-withdraw | `packages/core/e2e/run-fork.sh` (`docs/verify/I1-CORE-CLI.md` Step 7 & 8) |
| Chain observer | register-and-withdraw tx | tie owner to a withdrawal | read `AuthPolicySet(owner)` in the same tx | recipient owner should be a fresh address never used publicly; stated in UI | `packages/core/e2e/run-fork.sh` (asserts Dave balance 0, nonce 0 before cold withdraw) |
| Chain observer | circuit shape | infer note count | read verifier used | shape policy (single-label input preference); histogram published | `packages/core/test/approval-shape-stealth.test.ts`; `apps/cli/test/cli.test.ts` |
| Malicious relayer / mempool front-runner (INTL-06(a) / L-A) | submits `relayAndAnnounce` or copies calldata | render stealth funds undiscoverable to the receiver (permanently locked if sender discards ephemeral key) by swapping `ephemeralPubKey`, `metadata`, or `schemeId`, or skipping announcement via `relay()` | mutate ERC-5564 announcement fields while keeping `stealthAddress == recipient` | 0xbow PR #10 160-byte proof-context binding (`abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))`) deployed on Chain-97 `PrivacyPoolRelayBound` (`0x81f4…84e5`, Sourcify `exact_match`) and fail-closed quote verification in `TwofoldWallet.stealthPay({ bindAnnouncement: true, expectedBoundProcessor })` (refusing legacy 128B quotes rather than mutating relayer-signed commitments). When 160B bound payloads are used, `relay`/`registerAndRelay`/`relayBatch` reject `>128B` data with `PrivacyPoolRelay_AnnouncementRequired()` and mismatched fields revert with `PrivacyPoolRelay_AnnouncementNotBound()`. Pre-PR #10 upstream relayers (including current upstream 0xbow Mainnet `0x01a8…A461` and the upstream Chain-97 relayer binary) still quote 128B payloads until upgraded; live Chain-97 proof (`0xf545efcb…6436`) and 4/4 negative reverts were executed directly against `PrivacyPoolRelayBound` with real Groth16 160B proofs | `packages/core/test/v3-pr10-anonymity-pqai.test.ts`; Chain-97 live 4 negative + 1 positive proof (`0xf545efcb…6436`); `/verify` Interactive Attack Lab |
| Chain observer (shallow pool heuristics) | all public deposits, withdrawals, ragequits | collapse nominal anonymity set $k_{\text{nom}}$ to $k_{\text{eff}} \approx 1$ | single-deposit ASP batching, FIFO short-window timing, exact-amount round-trip pairing | Fixed UTC ASP batching + zero-extra-RPC $k_{\text{nom}}$ vs $k_{\text{eff}}$ Effective Anonymity Monitor (`computeEffectiveAnonymitySet`) + full-exit warning & 75% quick-action | `packages/core/test/v3-pr10-anonymity-pqai.test.ts`; `apps/web/src/components/MainnetWatchPanel.tsx` |
| Front-runner / sandwich | mempool | steal or redirect | copy a relay or deposit | proof binds processor, fee and recipient (`TransactOrchestrator.ts:241`) | Upstream Privacy Pools v2 circuits & `packages/core/e2e/run-fork.sh` |
| Malicious counterparty | receives notes | learn sender's other notes | inspect the note | a note reveals only itself; change goes to the sender's own key | `packages/core/test/payment-request.test.ts` |
| Malicious counterparty / link tamperer | edits a payment request | redirect funds | replace `paymentPubKey` / `noteAddressHashes` | request signed by the recipient (EIP-712), verified against Keystore state from the mirror; recipient shown before paying | `packages/core/test/payment-request.test.ts`; `apps/web/test/core-integration.test.ts` |
| Curious RPC provider | sees all reads | learn holdings and identity | read targeted calls (`commitments`, `spentNullifiers`, `nullifyingKeys(owner)`, `viewingKeys(recipient)`) | chain mirror answers them locally; transport refuses them | `packages/chain-mirror/test/mirror.test.ts`; `packages/nym-transport/test/egress.test.ts`; `packages/core/test/redteam-fixes.test.ts` |
| Curious operator (ASP + relayer + origin, colluding with RPC) | all their logs | join deposit and spend contexts | exit IP, client identity, cursors, origin hit on browser reload | per-context identity and rolling 20-exit IP history check; epoch cursors; separate CLI processes (Service Worker shell & prefetched circuits planned for next milestone) | `packages/nym-transport/test/context.test.ts`; `apps/cli/test/cli.test.ts`; `packages/core/test/redteam-fixes.test.ts` |
| Curious operator | timing | join contexts | few concurrent sessions | stated limit; "spend later"; scheduled ASP batches | `services/asp/test/rules-schedule.test.ts`; `docs/evidence/PP-BSC-MAINNET-LEAKS.md` |
| Compromised ASP | serves data | swap keys or hide events | tampered feed or snapshot (`drops`, duplicates, null/forged fields) | viewing keys from Keystore events; strict bijection snapshot check against chain roots | `packages/chain-mirror/test/mirror.test.ts`; `packages/chain-mirror/test/redteam-fixes.test.ts` |
| Compromised ASP | publishes roots | shrink the set | tiny or self-padded list | per-batch size and public decision log shown; `/labels/:n/status` disabled (404) | `services/asp/test/server.test.ts`; `services/asp/test/asp.test.ts`; `services/asp/test/redteam-fixes.test.ts` |
| Malicious Nym exit | drops/delays | force a direct fallback | block relayer traffic | fail-closed; rotate within the context; HTTP 3xx redirect refusal | `packages/nym-transport/test/context.test.ts`; `packages/nym-transport/test/redteam-fixes.test.ts` |
| Library or SDK code | runs in the app | bypass the tunnel | own socket, port-9001 clearnet, DNS/UDP, or fetch | browser: CSP + sealed guard (`allowSameOrigin: true`); CLI: startup guard on `fetch`, undici, `net`/`tls`, `dns`, `dgram` | `packages/nym-transport/test/guards.test.ts`; `packages/nym-transport/test/redteam-fixes.test.ts`; `apps/web/test/buffer-boot.test.tsx`; `apps/web/test/zero-external.test.ts` |
| Replay | captured request | resubmit | replay a relay POST | nullifiers on chain; no automatic POST retry | `packages/nym-transport/test/context.test.ts` |
| Permission overreach | — | act on user funds | — | neither ASP nor relayer holds user keys | Smart contract invariant (`PoolVault.sol`) |
| Stale data | old snapshot or root | spend against old state | outdated root or ring-buffer wrap-around | `wallet.sync()` runs `mirror.verify()`; `poolRootIsCurrent()` checks `roots(index)` | `packages/chain-mirror/test/redteam-fixes.test.ts`; `packages/core/test/redteam-fixes.test.ts` |
| Partial success | failure mid-flow | lose or double-spend a note | relay sent, reply lost; ASP RPC timeout during inflight | mirror re-reads nullifier events; ASP rethrows RPC timeout in `latestRoot()` to preserve inflight batches | `services/asp/test/asp.test.ts`; `services/asp/test/redteam-fixes.test.ts` |

## 5. Problem size from real data

BNB Chain mainnet, Privacy Pools v2, from deployment to the measurement block, public data only: `docs/evidence/PP-BSC-MAINNET-LEAKS.md` (dataset `2026-12-18_bsc-privacypools-v2` with `SOURCE.md` documenting source, window, sample, and method). Headline numbers (219 deposits, 291 withdrawals, 99.0 % of withdrawals submitted by one relayer signer, median approval 568 s, 55 % of deposits alone between two root updates, 0 in-pool transfers) are in `docs/SPEC.md` §1.1. Network-side evidence: ETHBEAT quotes in `docs/SPEC.md` §1.1; SDK targeted reads in the same section, with file and line.

## 6. Known limits and abuse risks

| Item | Detail | Mitigation |
|---|---|---|
| Testnet full suite + single Mainnet live proof | extended swaps/yield/PR #10 run on Chain 97; browser mainnet inspector is strictly read-only | stated everywhere; single low-value BSC Mainnet 0xbow deposit+withdraw proof executed via `@twofold/core` over Nym (`$0.0963` net cost, principal returned) |
| Self-operated ASP and relayer | trusted for availability; we can censor | public rules, batches, log |
| Ragequit conditions | needs a transaction from the owner (gas), valid Keystore entry, non-zero note | stated in the UI before a ragequit, with "this exit is public and names your deposit" |
| Small anonymity set | few users, includes our test accounts | stated; per-batch size shown |
| Timing linkage | operator can link contexts by time with few users | stated; "spend later" |
| Receipt lineage | a receipt's label maps to the payer's deposit via the ASP | stated before export |
| App delivery | clearnet on browser load / reload | strict CSP, zero external assets; Service Worker offline pinning planned for next milestone |
| Unauthenticated event logs (`ViewingKeySet`, `Note`) & snapshot-seeded mode | `PoolVault` roots commit cryptographically to every commitment and nullifier (enforced via exact Poseidon leaf bijection in `PoolState.seedFromSnapshot()`), but neither `Keystore.currentRoot()` nor `PoolVault` roots commit to `ViewingKeySet` or `Note` ciphertext logs | `Mirror.viewingKey()` syncs fresh rotations on every call; in snapshot-seeded mode, snapshot commitments/nullifiers are cryptographically bijection-checked against `PoolVault.isKnownRoot()` (rejecting any forged or omitted leaf), while an ASP omitting a historical `Note` ciphertext row can only delay discovery, never forge balances or hide spent nullifiers; use EIP-712 signed payment requests (F7) against a hostile RPC |
| CLI outside the harness | in-process guard only | container allowlist in the evidence harness |
| Abuse: laundering | a pool can hide stolen funds | ASP denylist rule; association-set model; ragequit is public |
| Abuse: relayer spam | quotes are free | edge/reverse-proxy rate limiting keyed on the proxy-forwarded exit IP (deployment control; upstream relayer uses `TRUST_PROXY=1` IP logging hygiene, not in-app rate limiting yet) |

## 7. Path to mainnet

Use 0xbow's authorized BNB Chain deployment (Entrypoint `0xca1e…F0C3`, PoolVault `0x0Eb4…97ed`; BUSL-1.1 forbids running our own production instance), with 0xbow's ASP and relayer or any relayer that accepts Nym exits. Transport, contexts and chain mirror stay unchanged; the mainnet read-only mode already exercises the network path against 0xbow's live services. Before real funds: an external audit of the mirror and transport, and a review of how a production ASP's knowledge of deposit ↔ label interacts with receipts.

## 8. Evidence

`evidence.json` entries: deployment and flow transactions (kind `tx`, including live BSC Mainnet chain-56 0xbow Nym + zero-targeted-RPC mirror deposit/withdrawal, live Chain-97 PR #10 `PrivacyPoolRelayBound` deployment & bound stealth announcement proof, and live Chain-97 v2 E2E flows), routing report runs (`route`), latency tables (`benchmark`), test suites (`test`), red-team remediation reports (`audit`). Verification records: `docs/verify/DAY1-NYM.md`, `docs/verify/DAY1-PP-CHAIN97.md`, `docs/verify/I1-CORE-CLI.md`, `docs/REDTEAM-REPORT.md`.

## 9. Academic, Cryptographic & Audit References

1. **Vitalik Buterin, Jacob Illum, Matthias Nadler, Fabian Schär & Ameen Soleimani (2023 preprint; 2024 *Blockchain: Research and Applications*)**, *Blockchain Privacy and Regulatory Compliance: Towards a Practical Equilibrium* (University of Basel / SSRN `4563364`). Establishes Association Sets, ASP inclusion/exclusion proofs, and separating-equilibrium privacy bounds.
2. **Ferenc Béres, István A. Seres, András A. Benczúr & Mikerah Quintyne-Collins (IEEE EuroS&P Workshops 2021)**, *Blockchain is Watching You: Profiling and Deanonymizing Ethereum Users* (`arXiv:2005.14051`). Formalizes *a priori* vs *a posteriori* effective anonymity sets and Shannon entropy erosion under public-ledger side channels.
3. **Mike Wu, Will McTighe, Kaili Wang, István A. Seres, Nick Bax et al. (2022)**, *Tutela: An Open-Source Tool for Assessing User-Privacy on Ethereum and Tornado Cash* (`arXiv:2201.06811`). Demonstrates unique-denomination fingerprinting, linked addresses, and gas/timing heuristics eroding nominal anonymity sets.
4. **Raffaele Cristodaro, Benjamin Kraner & Claudio J. Tessone (University of Zurich, Oct 2025)**, *Clustering Deposit and Withdrawal Activity in Tornado Cash: A Cross-Chain Analysis* (`arXiv:2510.09433`). Empirical study across Ethereum, **BNB Smart Chain**, and Polygon introducing address-reuse, transactional linkage, and FIFO temporal-matching heuristics — directly motivating Twofold's zero-extra-RPC $k_{\text{nom}}$ vs $k_{\text{eff}}$ monitor and fixed-schedule ASP batching.
5. **Industry Audits & Protocol Advisories (2026-12)**:
   - **ETHBEAT (`ethbeat.org`, L2BEAT) Privacy Pools v2 Review (2026-12-22/23)**: Highlights default Alchemy RPC + IP leakage on withdrawal, Keystore viewing-key trust, shallow anonymity sets, and upgradeable proxies without timelock.
   - **0xbow Post-Quantum and Post-AI (PQAI) Security Update (2026-12-18)** (`0xbow.io/blog/pqai-update-for-privacy-pools`): Responds to the Ethereum Foundation's 2026-12-06 BN254 security advisory by introducing a second verifier / modular verifier upgrade path — monitored live across all 6 BSC Mainnet contracts by Twofold's EIP-1967 PQAI Proxy Watcher.
   - **0xbow Monorepo PR `#10` (`L-A` / `INTL-06(a)`)**: Proof-context binding of the full ERC-5564 `Announcement` struct inside `TransactParams.data` (160 bytes) with zero circuit changes — deployed and verified live on BSC Testnet by Twofold (`PrivacyPoolRelayBound`).
