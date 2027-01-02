# Twofold

**Private payments, swaps, and Aave v3 yield on BNB Chain — from one non-custodial Privacy Pools v2 wallet.**

Shield BNB or USDT, send private in-pool transfers, withdraw to a fresh zero-gas address, swap via `RelaySwaps`, or earn `ppUSDT` yield, then share a single-payment `/verify` receipt without exposing your wallet. Every shielded read stays local in a root-verified Chain Mirror (**0 targeted shielded-pool RPC reads** vs. 49–53 SDK baseline) with optional dual-exit Nym Mixnet IP isolation, **5/5 live official 0xbow BSC Mainnet proofs** (14 txs), and **2 open upstream 0xbow PRs (`#15`, `#13`) + independent review on external PR `#10`**.

[![Twofold Privacy Pools v2 Wallet](docs/media/twofold-ui.png)](https://twofold.sidecoo.com)

**[Live Demo](https://twofold.sidecoo.com)** · **[2.5m Video](https://youtu.be/FrC776qqfwk)** · **[On-Chain Proof](#verified-on-chain-proofs)**

---

## For Privacy Pools Judges (30-Second Proof Map)

- **Track:** **Privacy Pools — Private Payments, Swaps, and Yield** (BNB Chain Privacy Hackathon) · **Repo:** [github.com/sidecoo/twofold](https://github.com/sidecoo/twofold)
- **Live Testnet Infrastructure (Chain 97):** ASP + Faucet (`0.005 tBNB` drip · live on-chain balance & supported-runs readout in Hero): `https://twofold-asp.sidecoo.com` (`/health`, `/rules`, `/association-set/root`, `/faucet`; `/labels/:n/status` permanently `404`) · Relayer: `https://twofold-relay.sidecoo.com` (`/v1/details/evm/97`)

| Judging Dimension | Weight | What You Can Verify Immediately |
|---|---:|---|
| **Real-world usefulness** | **30%** | **Hero Dual-View Live BSC Mainnet Receipt** ("What BscScan Sees" vs "What `/verify` Reveals" on [`twofold.sidecoo.com`](https://twofold.sidecoo.com)), 1-Click live **Alice → Bob** private payment, **Private Salary** & **`ppUSDT` Yield** presets, opt-in **BSC Mainnet (0xbow Live)** MetaMask wallet (`<= 0.05 BNB` guardrail), and preloaded Chain-56 `/verify` auditor receipts |
| **Use of v2 features** | **25%** | **5/5 live on Official 0xbow BSC Mainnet (14 verified txs)**: `deposit`, `in-pool transfer`, `relayed/cold withdrawal`, `RelaySwaps` (`0.003 BNB → 1.3315 USDT` via LiFi Diamond), & `ppUSDT` Aave v3 `yield` + `ERC-5564 stealth` — PLUS **5/5 live on Chain 97** & experimental **Dual-Verifier Forge-a-Proof Lab** |
| **User experience** | **20%** | Clean **Pay \| Swap & Earn \| Verify** navigation, plain-English 5-capability first screen with live Chain-97 faucet/relayer capacity readout (honest fail-closed degraded state if empty/offline), preloaded real **BSC Mainnet (Chain 56)** receipt auto-verified **4/4 ON-CHAIN** in `/verify`, collapsible Hero side-by-side BscScan vs Auditor comparison & 1-line judge summary (`Mainnet 5/5 · 0 targeted pool reads · Forge-a-proof lab`), zero-MetaMask ephemeral wallet + 0.005 tBNB faucet, Web Worker Groth16 progress bar, and full **`@0xprivacypools v1.10.1`** alignment |
| **Privacy design** | **15%** | **49–53 → 0** targeted shielded-pool RPC reads (`@twofold/chain-mirror`, verified across all 14 mainnet txs & 1,054 fork requests), live Chain-97 verification of **external 0xbow PR `#10` (`open`, `INTL-06(a)`)** 160B announcement binding (4/4 on-chain reverts · [**independently checked by PR `#10`'s author (`siriusthemaster`), an external contributor and fellow entrant**](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039)), client-side TEE attestation & `EgressPolicy` guard (`second-verifier.ts`), **5-Guard Privacy Shield**, live $k_{\text{eff}}$ monitor (`86` mainnet in-pool transfers tracked), optional CLI dual-exit Nym Mixnet |
| **Technical execution** | **10%** | **259 automated tests** across 6 workspaces (including unmocked SDK guardrails, snapshot-seeded pre-snapshot note discovery, `RelaySwaps` gross-spend fee commitment validation, v1.10.1 Checked Payment Links & 0-RPC Keystore detection, honest 4-state Dec 31 PQAI / Oxide EIP-1967 watcher, client-side TEE attestation & `EgressPolicy` witness guard, relayer `/v1/details` 429 retry/cache, live Chain-97 faucet capacity fail-closed calculation, LiFi Diamond local decode, and `/verify` live BSC Mainnet auto-verification), self-operated Oracle ASP & Relayer (Audit `#011` fixed live — 20/20 HTTP 200 on `/v1/details`), reproducible GitHub Actions CI, and **2 open upstream 0xbow PRs** ([PR `#15` (`open` · Consensys Audit `#011` fix)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/15) · [PR `#13` (`open` · SDK allowance RPC fix)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/13)) + [independent live verification review on external PR `#10` (`open`)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8212930926) ([checked by PR `#10`'s author `siriusthemaster`](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039) · [`docs/UPSTREAM-0XBOW-SUBMISSION.md`](docs/UPSTREAM-0XBOW-SUBMISSION.md)) |

---

## BN254 / PQAI Security Posture & Privacy Pools v2 Oxide Readiness (2026-12-31 `@0xbowio` Update)

Following the Ethereum Foundation's Dec 6, 2026 BN254 advisory and `@0xbowio`'s official **Dec 31, 2026 PQAI Update** ([`0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live`](https://0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live)):

- **Why Twofold Targets Upgradeable v2 (Not Frozen v1):** **Privacy Pools v1** is immutable and cannot add a second verifier, so new v1 deposits were turned **OFF on Dec 31, 2026** (v1 withdrawals and exits stay open). Twofold builds exclusively on **upgradeable Privacy Pools v2** (BSC Mainnet `Entrypoint` `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3`, `PoolVault` `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed`).
- **Dual-Verifier Defense-in-Depth (`BN254 Groth16 + Aztec Oxide TEE` — Client prep ready · TEE adapter pending):** `@0xbowio` is auditing and deploying **Oxide (by Aztec Labs)** as a second independent TEE verifier alongside BN254 Groth16: the device encrypts private transaction witness details and sends them into a Trusted Execution Environment for independent verification before funds move so a forged BN254 proof alone cannot move funds. **Explicit TEE trust disclosure:** Oxide introduces hardware TEE trust and defends against classical/AI-assisted BN254 forgery — it is **NOT post-quantum**. Twofold's **0-RPC client-side note/witness preparation** (`@twofold/chain-mirror`, SHA-256 pinned Web Worker prover) and fail-closed client gatekeeper (`packages/core/src/second-verifier.ts`, refusing witness transmission unless remote attestation measurement matches and the TEE endpoint is explicitly in `EgressPolicy`) are ready while the production Oxide adapter awaits 0xbow's published interface. All **6 BSC Mainnet EIP-1967 proxy slots** are monitored live with 4 honest fail-closed states (`BASELINE_UNCHANGED`, `IMPLEMENTATION_CHANGED_UNVERIFIED`, `OXIDE_VERIFIED`, `RPC_UNAVAILABLE` — empty/zero/RPC errors never turn green; `packages/core/src/pqai-watch.ts`).
- **Live Chain-97 "The Day BN254 Breaks" Dual-Verifier Lab (`DualVerifierLab.sol`, interactive in `/verify`):** Experimental Chain-97 contract pair leaving existing pools untouched (*simulated broken verifier & simulated co-signer on Chain 97 — not Aztec Oxide; demonstrates why v2 dual-verifier blocks forged BN254 proofs*):
  - **Pool A (`SingleVerifierLabPool` [`0x2afe…4007`](https://testnet.bscscan.com/address/0x2afeaa322995ffa480000ff1f1e2168a2faa4007))**: simulated broken BN254 verifier accepts forged proof and drains `0.0001 tBNB` live on-chain ([`0x876a…09d09`](https://testnet.bscscan.com/tx/0x876a43139d463cf5865f66b97eb5ff1fd9e23aece610c8c9274e94021ab09d09)).
  - **Pool B (`DualVerifierLabPool` [`0x0255…00af`](https://testnet.bscscan.com/address/0x0255de0833f823d51bc20973fa9a4c254e9800af))**: rejects the exact same forged proof with `DualVerifierLab_InvalidSecondVerifierSignature()` (`0x649997c3`), while legitimate dual-signed withdrawals succeed ([`0x0d88…248c`](https://testnet.bscscan.com/tx/0x0d888e6ad2fa16ce094ae1329dd06e3e260438dc12dbfaf291417ce06627248c)).
- **Honest Pre-Oxide Operational Guidance & Non-Custodial Exits:**
  - Until Oxide finishes audit and activates on BSC Mainnet `PoolVault`, the same single-curve BN254 soundness risk applies to **funds sitting in v2** — **minimize idle parked balances** (prefer short-lived shield → transfer / swap / payout flows rather than long-term vault parking).
  - **Past privacy history is NOT exposed** by BN254 proof-forgery risk; forged proofs threaten parked funds, not historical unlinkability.
  - **Anti-Phishing & Emergency Exit:** Verify official domains only ([`privacypools.com`](https://privacypools.com) for v2 migration; [`v1.privacypools.com`](https://v1.privacypools.com) for v1 withdrawals/exits only), or use Twofold Flow 4's built-in non-custodial **Relayed Withdrawal** and owner-signed **Ragequit Escape Hatch** (Chain 97 & MetaMask BSC Mainnet).

---

## Verified On-Chain Proofs

### 1. BNB Smart Chain Mainnet (Chain 56 — Official 0xbow Privacy Pools v2 · **5/5 Full Slam**, 14 Verified Txs)

Executed against 0xbow's official BSC Mainnet contracts (`PoolVault` `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed`, `Entrypoint` `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3`, `PrivacyPoolRelay` `0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461`, `RelaySwaps` `0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8`, `PPRouter` `0x9929Ad2Edc2E0B5D59C3f5b2910812D0c8b84E16`, `v2.fastrelay.xyz`) via Twofold's root-verified Local Chain Mirror (**`0` targeted shielded-pool RPC reads** across every single round):

| Round / Step | Detail | Block / Gas | Transaction (BscScan) |
|---|---|---|---|
| R1 · Keystore Setup | `Keystore.setAuthPolicy` & `setViewingKey` (0 relayer calls) | Dual Nym exit | [`0x704fe5c7…4bc4`](https://bscscan.com/tx/0x704fe5c7b00424412da5e30836e1834959ae2a9bc7368459d2f3da6b31aa4bc4) · [`0x2f860422…0456`](https://bscscan.com/tx/0x2f86042270e5b176cd20fed9752a85e2137f5f578c0f0be34fdb911f62620456) |
| **R1 · Mainnet BNB Shield (`1/5`)** | `0.02 BNB` shielded into `PoolVault` · ASP leaf `#1611 / 1,780` | `141,056,897` · `564,973` gas | [`0x60eac277…c12f`](https://bscscan.com/tx/0x60eac2775abfbbed721cbd6fb338037c76c976a3c87a4059f47865875383c12f) |
| **R1 · Mainnet Relayed Withdraw (`2/5`)** | `0.01988 BNB` via `v2.fastrelay.xyz` (`0.00008088 BNB` fee; **Round 1 net cost `$0.0963`**) | `141,060,160` · `790,814` gas | [`0x1bd80000…07b1`](https://bscscan.com/tx/0x1bd8000063e890df73d5bf4660843a50ba97ba7c0808b96267851d5cd46907b1) |
| **R2 · Mainnet `ppUSDT` Aave v3 Deposit (`3/5`)** | `10.0846 USDT → 10.0201 ppUSDT` (`PPRouter`, 0 targeted allowance/quote RPC) | `141,273,979` · `929,933` gas | [`0xcd50144e…2e7f`](https://bscscan.com/tx/0xcd50144e3f5e62c493a3daab3085d2b0bf5daf265f38e45805bc50722c632e7f) |
| **R2 · Mainnet Relayed Yield Withdraw** | `9.30 ppUSDT → 9.3599 USDT` unwrapped via `PPRouter` (`0.0323 ppUSDT` fee) | `141,276,151` · `1,112,631` gas | [`0xa19ffb06…b590`](https://bscscan.com/tx/0xa19ffb065ae0ca61e336ab0d7cc42735863a5af0f8db265b949b13a377b4b590) |
| **R2 · Mainnet ERC-5564 Stealth Withdraw** | `0.6478 ppUSDT` atomic `relayAndAnnounce` (`128B` official relayer) to `0x6b03…ecb0` · key recovered & redeemed via [`0xe28816a8…`](https://bscscan.com/tx/0xe28816a8be2cb6e1262bfd075ac44be97926e43c5be9386d4c049e45e0a33e53) (**Round 2 net cost `~$0.11`**) | `141,276,181` · `812,913` gas | [`0x294d0dc8…4fcc`](https://bscscan.com/tx/0x294d0dc8539214fad06380d33f5053ed43dfb9c6b02fd8e7f2ec716503b34fcc) |
| R3 · Keystore + `0.02 BNB` Shield | Ephemeral wallet Keystore setup ([`0xb8c0…831e`](https://bscscan.com/tx/0xb8c043b6ab956c96b11686530b19f71fbc8cb6645645165755dd8e32057b831e), [`0x6fd6…c2c0`](https://bscscan.com/tx/0x6fd6a8f384c923465add458eaaaada3e1f6b59e54ff7a6a53cc9f9590175c2c0)) + `0.02 BNB` deposit (ASP approved `setSize=1,990`) | `142,763,197` · `596,676` gas | [`0x47507df9…2b8a`](https://bscscan.com/tx/0x47507df967b46ea82c5e00c2ec92b054bda4ff2b25a578b11934f3babdc32b8a) |
| **R3 · Mainnet In-Pool Transfer (`4/5`)** | **`0.0169 BNB` Alice → Bob** relayed via `v2.fastrelay.xyz` (`0.00005445 BNB` fee, **0 targeted RPC**; preloaded as live Chain-56 `/verify` receipt verifying **4/4 ON-CHAIN**, commitment `0x1dfa…aac1`) | `142,765,443` · `871,972` gas | [`0x666410b8…ae3a`](https://bscscan.com/tx/0x666410b8b4f31abe2c64f4bbe08169a0f55d3395aa18b6a813746a727097ae3a) |
| **R3 · Mainnet Cold Register & Withdraw** | Bob 0-gas `coldRegisterAndWithdraw` of `0.01681524 BNB` (`0.00008392 BNB` fee, shape `1x1`) to fresh 0-nonce `0x6Ff5…669a` | `142,765,512` · `1,090,394` gas | [`0x937c8498…b34b`](https://bscscan.com/tx/0x937c849871908543b06737679427a9632cda2d933b64fe326bc51a3b95f7b34b) |
| **R3 · Mainnet `RelaySwaps` (`5/5`)** | **`0.003 BNB` → `1.331527 USDT`** via official `RelaySwaps` (`0xd039…60a8`) + LiFi Diamond (`0x1231…4EaE`, `376 bps <= 600 bps`, local calldata decode, **0 targeted pool RPC**, **Round 3 total net cost `~$0.17`**) | `142,765,896` · `1,046,515` gas | [`0xeb2aa075…479f`](https://bscscan.com/tx/0xeb2aa0759c9b355b69ee479895155c056cb004f01304f5ce74c0467e26ef479f) |

- **Mainnet Post-Slam Rescan & Machine-Readable Proof Logs ([`evidence/mainnet-inpool-transfer.json`](evidence/mainnet-inpool-transfer.json), [`evidence/mainnet-relay-swap.json`](evidence/mainnet-relay-swap.json)):** Rescans 0xbow's bulk public `EventSnapshot` at block **`142,766,159`** (`2027-01-01`, `0` targeted RPC reads): **`263` deposits**, **`293` withdrawals**, **`86` relayed in-pool transfers** (BNB `73`, ppUSDT `10`, FDUSD `2`, U `1`), **`56` ragequits**, **`59` `RelaySwaps` txs** (`swapsSupported: true`, `0xd0395c08…60a8`, max `0.44 BNB`), heuristic **`k_nom 263 → k_eff 17`** (`93.5%`). Both runners (`mainnet-private-transfer.ts`, `mainnet-relay-swap.ts`) default to `--dry-run`, persist crash-safe 0600 off-repo WALs (`--resume`), enforce strict net-cost & `<= 600 bps` fee caps, decode LiFi Diamond calldata locally with `countTargetedPoolReads === 0`, and keep sequential tunnel contexts.

### 2. Live on BSC Testnet (Chain 97): Independent Verification of External 0xbow PR `#10` (`INTL-06(a)`) 160B Announcement Binding

- Deployed [`PrivacyPoolRelayBound.sol`](infra/chain97/contracts/PrivacyPoolRelayBound.sol) on `2026-12-23` at **`0x81f4489C49a4A3A70223AfA1C36545BaC45884e5`** ([Sourcify `exact_match`](https://repo.sourcify.dev/97/0x81f4489C49a4A3A70223AfA1C36545BaC45884e5) · [BscScan](https://testnet.bscscan.com/address/0x81f4489C49a4A3A70223AfA1C36545BaC45884e5)) binding `abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))` (160 bytes) with zero circuit changes. *(Upstream Chain-97 relayer `0xAd81…4f9e` and official Mainnet relayer `0x01a8…A461` remain 128B until upgraded upstream.)*
- **Live Bound Stealth Tx (block `150,185,694`):** [`0xf545efcb…5b6436`](https://testnet.bscscan.com/tx/0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436) (`796,488` gas, recipient stealth key recovered = `true`).
- **4/4 Live On-Chain Negative Reverts Verified:** swapped `ephemeralPubKey` (`0x2ce8f1fb`), corrupted `metadata` view tag (`0x2ce8f1fb`), plain `relay()` skipping announcement (`0xab0cc53f`), and stripped 128B data (`0x59dfbba8`). Test all 4 interactively in **`/verify`**.
- **Independent Check by PR `#10`'s Author (`siriusthemaster`, `2026-12-30`):** Independently checked by PR `#10`'s author, an external contributor and fellow entrant (`PR #10` currently `open`) — confirmed the Sourcify `exact_match` contract `0x81f4…84e5`, the 160-byte calldata and trailing word `0xe3e4…43db == keccak256(abi.encode(announcement))` in tx `0xf545efcb…5b6436`, and Twofold's fail-closed client rule ([`#issuecomment-8217239039`](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039)).

### 3. Complete 5/5 Privacy Pools v2 Suite Live on BSC Testnet (Chain 97)

All 6 core contracts are deployed on Chain 97 ([`infra/chain97/deployments/bsc-testnet.json`](infra/chain97/deployments/bsc-testnet.json)) with verifiable transactions across every operation:

| Operation | Live Chain-97 Proof | Transaction (Testnet BscScan) |
|---|---|---|
| Faucet + Native Deposit | Self-operated ASP faucet + `0.005 tBNB` deposit | [`0xc8140db7…ce6efb9e`](https://testnet.bscscan.com/tx/0xc8140db7c242219e5516a09fed399a3c6fbbb8655951630dc706879ece6efb9e) · [`0x61e9f567…0586eb9`](https://testnet.bscscan.com/tx/0x61e9f567abee2465e0c584e9375d4adea9ecf46eaae227972f4241bbc0586eb9) |
| Yield Deposit + ASP Batch | `0.003 tBNB → ppWETH` (`PPRouter`, simulated `MockAavePool`) + ASP Batch #1 | [`0xb93ed722…092b7ba`](https://testnet.bscscan.com/tx/0xb93ed72211dfe2f4636992b47abb5de7e033864672de58e3061dca7f9092b7ba) · [`0x3c62f712…a419909`](https://testnet.bscscan.com/tx/0x3c62f7127278293d8b1d70f7e14805922c81b13409d4d87c77dbd9aa5a419909) |
| Private Transfer | Alice → Bob `0.0015 tBNB` (shape `1x2`, relayed via `twofold-relay.sidecoo.com`) | [`0x9291591f…78f8263`](https://testnet.bscscan.com/tx/0x9291591f73bb22a54b1e4088aa21fc64876e997299a8861399d563b8378f8263) |
| Private Swaps (`RelaySwaps`) | `tBNB → mUSD` (`execute`) & `ppWETH → mUSD` (`executeUnwrapped`, simulated `MockRouter`) | [`0x9db7b8b2…b1379a9`](https://testnet.bscscan.com/tx/0x9db7b8b2e647693fef8e8877f7025c4aae27886980d836b7335683a5ab1379a9) · [`0x7334024a…9be7ab4`](https://testnet.bscscan.com/tx/0x7334024ac8356a3f0ec8389e385f16f73433b297ee14da8576d8c0caa9be7ab4) |
| Stealth Pay + Relayed Withdraw | ERC-5564 `relay-and-announce` + 0-gas relayed withdrawal (Bob nonce unchanged) | [`0x4fbfacad…5626a79`](https://testnet.bscscan.com/tx/0x4fbfacadc1aee33ac0a05264aa8209be188fc714cfbf54b2c9e6d63b45626a79) · [`0x9671d0ce…bd9787a`](https://testnet.bscscan.com/tx/0x9671d0ce0ca7d1748093c1b5ae635ce41b7b7f158806bcd33148dac1ebd9787a) |
| **Live Web 1-Click Alice → Bob** | Browser Web Worker Groth16 closed loop on `twofold.sidecoo.com` (`156.3s` incl. ASP Batch `#3`, `312` bulk calls, `0` targeted RPC, `/verify` instant `4/4 PASS` via public tail sync) | Faucet [`0xfe6ffc2c…2a19b`](https://testnet.bscscan.com/tx/0xfe6ffc2ca6db10fb679346be500f6c99b7fd55886232702a33426da94c02a19b) · Deposit [`0xa05a0baf…bb20a`](https://testnet.bscscan.com/tx/0xa05a0bafdb1df87aba77c8be448acd793131ef0c876e3c39a1c6e6e349dbb20a) · Transfer [`0xeab9365b…c2f18`](https://testnet.bscscan.com/tx/0xeab9365b53903ff011bbea9b89c900d0fa1a588b9e459fad38b8db793d0c2f18) · Withdraw [`0xc34774da…4dfa4`](https://testnet.bscscan.com/tx/0xc34774da521cc92d57e4179720d12ab88e5040399ca42dc6c19a8d6aaf34dfa4) |

---

## Privacy Architecture & Honest Scope Disclosures

- **Zero Targeted Shielded-Pool RPC Reads (`@twofold/chain-mirror`)**: In controlled identical workflows, default `@0xbow/privacy-pools-v2-sdk@1.1.0` wiring emitted **49–53 user-specific RPC reads** (`PoolVault.commitments(c)`, `Keystore.nullifyingKeys(owner)`, `Keystore.viewingKeys(recipient)`, unaligned `eth_getLogs`, `PPYieldToken.previewRedeem`, and `ppWETH.allowance`). Twofold answers all shielded-pool, Keystore, yield-math, and swap-calldata reads locally from epoch-aligned (`EPOCH_BLOCKS = 10,000`) bulk logs and verified ASP snapshots — recording **0 targeted shielded-pool reads** across **1,054** full fork wire requests.
- **Browser Mode vs. CLI Mixnet Mode (Clearly Separated)**:
  - **Web Wallet (`https://twofold.sidecoo.com`)**: Uses **Allowlisted Direct HTTPS** (`twofold-asp`, `twofold-relay`, `api-v2.0xbow.io`, `v2.fastrelay.xyz`, public BSC RPCs; zero external CDNs/trackers). Shielded-pool reads stay **0 targeted RPC**; public EOA gas balance (`eth_getBalance`) is queried only on explicit wallet actions (post-faucet receipt, MetaMask connect, manual Refresh). Because requests do not use Nym in the default browser mode, endpoints see the browser's source IP.
  - **CLI Wallet (`apps/cli`, `@twofold/nym-transport`)**: Adds **dual-context Nym Mixnet routing** with distinct verified exit IPs for deposit vs. spend contexts (full audit in [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md)).
- **5-Guard Privacy Shield**: (1) Timing Guard, (2) 75% Non-Exact Split Guard, (3) Relayer Gas / Cold 0-Nonce Guard, (4) Single-Recipient Label Guard (`selectNotesForSpend({ avoidLabels })` + `checkLabelReuseForRecipient`), and (5) `ppUSDT` Exact-Interest Fingerprint Warning.

---

## Architecture & Reproducible Verification

| Workspace | Role | Automated Tests |
|---|---|---|
| `packages/core` | Browser-safe Privacy Pools v2 wallet engine (`@0xbow/privacy-pools-v2-sdk@1.1.0`, batch planning aligned with upstream 1.2.0 `MAX_BATCH=10`, snapshot-seeded pre-snapshot note preservation, v1.10.1 Checked Payment Links, 0-RPC Local Keystore Directory, on-device 6x Privacy Points estimator, PR `#10` 160B binding, transfer/withdraw/swap relay fee caps, `/v1/details` TTL cache & 429 retry, transient ASP root retry, `SwapLocalRpcInteractor` with LiFi Diamond + MockRouter local decode, `YieldLocalRpcInteractor`, `/verify` receipts, $k_{\text{eff}}$ monitor with relayed in-pool transfer classifier, Guard #4 label check, 4-state Dec 31 PQAI / Oxide EIP-1967 proxy watcher, and `second-verifier.ts` TEE attestation + `EgressPolicy` guard + Chain-97 Dual-Verifier Lab) | 63/63 pass |
| `packages/chain-mirror` | Epoch-aligned local `IRPCInteractor`, LeanIMT root verification, 0-RPC local Keystore registration inspection, cryptographic ASP snapshot leaf-bijection checks (58 run in standalone CI + 3 conditional ABI checks against sibling vendor Forge artifacts) | 61/61 pass |
| `services/asp` | Self-operated Chain-97 ASP (rules R1–R3, 2-min `testnet-fast` batches / scheduled UTC, 15-block reorg rollback, 0.005 tBNB faucet, `/labels/:n/status` permanently `404`) | 27/27 pass |
| `packages/nym-transport` | Optional fail-closed dual-context Nym transport, strict `EgressPolicy`, Node & browser leak guards | 72/72 pass |
| `apps/cli` | Dual-process CLI (`deposit`, `spend`, `readonly`) with rolling exit-IP collision refusal | 4/4 pass |
| `apps/web` | Static Privacy Pools v2 Web Wallet (`https://twofold.sidecoo.com`), plain-English 5-capability first screen with live fail-closed Chain-97 faucet/relayer capacity readout, collapsible Hero Dual-View Live BSC Mainnet Receipt ("What BscScan Sees" vs "What `/verify` Reveals"), `BrowserLiveSession` wiring `createTwofoldWallet` + Web Worker Groth16 prover (SHA-256 pinned circuits), 1-Click Alice → Bob live loop (showing verified Mainnet receipt during wait), `@0xprivacypools v1.10.1` UX, live auto-checked 4-state BN254/PQAI & Oxide TEE readiness panel, opt-in BSC Mainnet MetaMask mode + interactive Ragequit, tabbed `Mainnet & Proofs` view (0px mobile overflow at 390px), `/verify` Auditor (preloaded verified live BSC Mainnet Chain-56 receipt auto-verifying 4/4 ON-CHAIN + instant bulk tail sync) + PR `#10` Attack Lab + Chain-97 Forge-a-Proof Dual-Verifier Lab | 32/32 pass |

```bash
# Run full typecheck, build, and automated tests across all 6 workspaces (Node >= 24)
for ws in packages/nym-transport packages/chain-mirror services/asp packages/core apps/cli; do
  (cd "$ws" && npm ci && npm run typecheck && npm test)
done
(cd apps/web && npm ci && npm run typecheck && npm run build && npm test)

# Rescan live 0xbow BSC Mainnet pool & quote in-pool transfer + cold withdraw (read-only dry-run)
cd packages/core && npx tsx scripts/mainnet-private-transfer.ts

# Quote live BSC Mainnet micro RelaySwaps (0.002 BNB -> USDT, 0 targeted RPC, < $0.15 cap, read-only dry-run)
cd packages/core && npx tsx scripts/mainnet-relay-swap.ts --dry-run

# Quote live BSC Mainnet ppUSDT Aave v3 yield + ERC-5564 stealth fees (read-only)
cd packages/core && npx tsx scripts/mainnet-yield-stealth.ts
```

---

## Security, Upstream Contributions & Licenses

- **Upstream Contributions (2 Open PRs + Independent Review on External PR `#10`):** **Our 2 open upstream 0xbow PRs:** [PR `#15` (`open` · Consensys Diligence Audit `#011`: configurable `trust proxy`, isolated `details` 60/60s throttle & per-chain keys)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/15) · [PR `#13` (`open` · SDK `nativeMode` allowance RPC fix)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/13) · **Independent review on external PR `#10` (`open`, authored by `siriusthemaster`):** [Live Chain-97 160B bound stealth verification comment](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8212930926) ([independent check by PR `#10`'s author `siriusthemaster`](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039)) · [`docs/UPSTREAM-0XBOW-SUBMISSION.md`](docs/UPSTREAM-0XBOW-SUBMISSION.md)
- **Machine-Readable Evidence & Audits:** [`evidence.json`](evidence.json) · [`THREAT-MODEL.md`](THREAT-MODEL.md) · [`visibility.json`](visibility.json) · [`docs/REDTEAM-REPORT.md`](docs/REDTEAM-REPORT.md) · [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md)
- **Primary Research & Audits:** Buterin et al. (SSRN `4563364`), Cristodaro et al. ([`arXiv:2510.09433`](https://arxiv.org/abs/2510.09433)), Wu et al. ([`arXiv:2201.06811`](https://arxiv.org/abs/2201.06811)), Béres et al. ([`arXiv:2005.14051`](https://arxiv.org/abs/2005.14051)), 0xbow PR `#10` (`INTL-06(a)`), PR `#11` (`MAX_BATCH = 10`), `anon-rpc-rs`, [0xbow PQAI Update — v1 Deposits Frozen, v2 Migration & Oxide TEE Co-Verifier (2026-12-31)](https://0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live), and ETHBEAT Privacy Pools v2 Review (2026-12-23).
- **Licenses:** Twofold original code is **MIT** ([`LICENSE`](LICENSE)). Upstream Privacy Pools v2 contracts (`0xbow-io/privacy-pools-v2-monorepo` `c06c4b9`) are **BUSL-1.1**; Groth16 circuits & `snarkjs` are **GPL-3.0-or-later** (`apps/web/public/circuits/LICENSE`, `PIN.md`, `THIRD-PARTY-NOTICES.md`).
