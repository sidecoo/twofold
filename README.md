# Twofold

**A Privacy Pools v2 wallet for BNB Smart Chain — private payments, proof-bound swaps (`RelaySwaps`), shielded yield (`ppUSDT` / `ppWETH`), selective-disclosure compliance receipts (`/verify`), and zero targeted RPC leaks.**

- **Live Wallet:** [https://twofold.sidecoo.com](https://twofold.sidecoo.com) (boots directly into **BSC Testnet Live** with an instant ephemeral wallet + 1-click free tBNB faucet)
- **Live Self-Operated Testnet Services (Chain 97):**
  - ASP + Faucet: `https://twofold-asp.sidecoo.com` (`/health`, `/rules`, `/association-set/root`, `/faucet`; `/labels/:n/status` permanently `404`)
  - Relayer: `https://twofold-relay.sidecoo.com` (`/v1/details/evm/97`)
- **Repository:** [https://github.com/sidecoo/twofold](https://github.com/sidecoo/twofold)
- **Demo Video:** [https://youtu.be/76bEwNJGYuM](https://youtu.be/76bEwNJGYuM)
- **Hackathon Track:** **Privacy Pools — Private Payments, Swaps, and Yield** (BNB Chain Privacy Hackathon)

---

## What Twofold Does in 60 Seconds

Standard Privacy Pools v2 wallets leak **53+ targeted RPC calls per flow** (`PoolVault.commitments(c)`, `Keystore.nullifyingKeys(owner)`, `Keystore.viewingKeys(recipient)`, unaligned `eth_getLogs` cursors, and `ppWETH.allowance`), and default ERC-5564 stealth relays allow a malicious relayer to swap `ephemeralPubKey` or `metadata` so funds become undiscoverable (0xbow PR `#10` / `INTL-06(a)`).

Twofold solves both in a 4-flow consumer wallet:

| Wallet Flow | Privacy Pools v2 Operation | What Twofold Ships |
|---|---|---|
| **1. Deposit & Shield** | `deposit` + ASP vetting | Native BNB & yield shield, local root-verified ASP membership check (0 `/labels/:n/status` queries), live UTC batch countdown |
| **2. Private Send & Stealth** | `transfer` + ERC-5564 stealth + EIP-712 invoices | Single-label G8 note selection, personal circuit shape histogram, **`/verify` compliance receipts**, and **PR `#10` 160-byte proof-context announcement binding** (4/4 live Chain-97 negative reverts verified on-chain) |
| **3. Swap & Yield** | `swap` (`RelaySwaps`) + `yield` (`ppUSDT` / `ppWETH`) | Proof-bound `tBNB → mUSD` & `ppWETH → mUSD` swaps with `SwapLocalRpcInteractor` (0 calldata RPC leaks), local ERC-4626/PPRouter math (`112/112` exact match), and BSC Mainnet `ppUSDT` Aave v3 yield support |
| **4. Withdraw & Privacy Guard** | `withdrawal` + Cold `register-and-withdrawal` + `ragequit` | Zero-gas cold recipient payouts, SDK 1.2.0 `MAX_BATCH = 10` batch planner, **0xbow 3-Habit Privacy Guard** (Timing, 75% Non-Exact Split, Relayer Gas), and live zero-RPC **$k_{\text{eff}}$ anonymity monitor** (`k_nom 242 → k_eff 17`) |

---

## Verified On-Chain Proofs

### 1. BNB Smart Chain Mainnet (Chain 56 — Official 0xbow Privacy Pools v2)

Executed end-to-end against 0xbow's official BSC Mainnet contracts (`PoolVault` `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed`, `Entrypoint` `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3`, `PrivacyPoolRelay` `0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461`, `v2.fastrelay.xyz`) via Twofold's root-verified Local Chain Mirror (`0` targeted RPC leaks, `$0.0963` total net cost):

| Step | Detail | Block / Gas | Transaction (BscScan) |
|---|---|---|---|
| Keystore Auth + Viewing | `Keystore.setAuthPolicy` & `setViewingKey` | `0` relayer hits | [`0x704fe5c7…4bc4`](https://bscscan.com/tx/0x704fe5c7b00424412da5e30836e1834959ae2a9bc7368459d2f3da6b31aa4bc4) · [`0x2f860422…0456`](https://bscscan.com/tx/0x2f86042270e5b176cd20fed9752a85e2137f5f578c0f0be34fdb911f62620456) |
| **0xbow Mainnet Deposit** | `0.02 BNB` shielded into `PoolVault` · ASP leaf `#1611 / 1,780` | `141,056,897` · `564,973` gas | [`0x60eac277…c12f`](https://bscscan.com/tx/0x60eac2775abfbbed721cbd6fb338037c76c976a3c87a4059f47865875383c12f) |
| **0xbow Mainnet Relayed Withdraw** | `0.01988 BNB` relayed via `v2.fastrelay.xyz` (`0.00008088 BNB` fee) | `141,060,160` · `790,814` gas | [`0x1bd80000…07b1`](https://bscscan.com/tx/0x1bd8000063e890df73d5bf4660843a50ba97ba7c0808b96267851d5cd46907b1) |
| **0xbow Mainnet `ppUSDT` Aave v3 Yield Deposit** | `10.0846 USDT → 10.0201 ppUSDT` (`PPRouter` `0x9929…4E16`, 0 targeted allowance/quote RPC, 0xbow ASP approved) | `141,273,979` · `929,933` gas | [`0xcd50144e…2e7f`](https://bscscan.com/tx/0xcd50144e3f5e62c493a3daab3085d2b0bf5daf265f38e45805bc50722c632e7f) |
| **0xbow Mainnet Relayed Yield Withdraw** | `9.30 ppUSDT → 9.3599 USDT` unwrapped via `PPRouter` & `v2.fastrelay.xyz` (`0.0323 ppUSDT` fee) | `141,276,151` · `1,112,631` gas | [`0xa19ffb06…b590`](https://bscscan.com/tx/0xa19ffb065ae0ca61e336ab0d7cc42735863a5af0f8db265b949b13a377b4b590) |
| **0xbow Mainnet ERC-5564 Stealth Withdraw** | `0.6478 ppUSDT` atomic `relayAndAnnounce` to `0x6b03…ecb0` (`schemeId 0xfffe`, viewTag `0x3b`, stealth key recovery verified `matched=true` & redeemed via [`0xe28816a8…`](https://bscscan.com/tx/0xe28816a8be2cb6e1262bfd075ac44be97926e43c5be9386d4c049e45e0a33e53)) | `141,276,181` · `812,913` gas | [`0x294d0dc8…4fcc`](https://bscscan.com/tx/0x294d0dc8539214fad06380d33f5053ed43dfb9c6b02fd8e7f2ec716503b34fcc) |

- **Mainnet `ppUSDT` Aave v3 Yield & Stealth CLI Runner:** `packages/core/scripts/mainnet-yield-stealth.ts` wires 0xbow's official BSC Mainnet `ppUSDT` yield stack (`0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2`, `PPRouter` `0x9929Ad2Edc2E0B5D59C3f5b2910812D0c8b84E16`, `0` vetting fee bps) with `--quote-only` pre-flight fee cap verification (`< $1.00`) and full round-trip net cost **`~$0.11 USD`** proven on-chain above.
- **Zero-Extra-RPC Mainnet $k_{\text{eff}}$ & PQAI Watch:** Computed locally from 0xbow's bulk `EventSnapshot` (block `141,055,952`, `0` targeted RPC queries): overall **`k_nom = 242` → `k_eff = 17`** (`93.0%` erosion; BNB `122 → 9`, ppUSDT `106 → 8`, `0` in-pool transfers, `54` ragequits). Also watches all 6 official 0xbow EIP-1967 proxies for the BN254 PQAI second-verifier upgrade.

### 2. First-to-Ship 0xbow PR `#10` (`INTL-06(a)`) Proof-Context Binding on BSC Testnet (Chain 97)

- Deployed [`PrivacyPoolRelayBound.sol`](infra/chain97/contracts/PrivacyPoolRelayBound.sol) at **`0x81f4489C49a4A3A70223AfA1C36545BaC45884e5`** ([Sourcify `exact_match`](https://testnet.bscscan.com/address/0x81f4489C49a4A3A70223AfA1C36545BaC45884e5)) binding `abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))` (160 bytes) with zero circuit changes.
- **Live Bound Stealth Tx:** [`0xf545efcb…5b6436`](https://testnet.bscscan.com/tx/0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436) (`796,488` gas, recipient stealth key recovered = `true`).
- **4/4 Live On-Chain Negative Reverts Verified:** swapped `ephemeralPubKey` (`0x2ce8f1fb`), corrupted `metadata` view tag (`0x2ce8f1fb`), plain `relay()` skipping announcement (`0xab0cc53f`), and stripped 128B data (`0x59dfbba8`). Test all 4 interactively in the web app's **`/verify` Attack Lab**.

### 3. Complete 5/5 Privacy Pools v2 Suite Live on BSC Testnet (Chain 97)

All 6 core contracts are deployed on Chain 97 (Sourcify exact match, recorded in [`infra/chain97/deployments/bsc-testnet.json`](infra/chain97/deployments/bsc-testnet.json)) with live verifiable transactions across every v2 operation:

| Operation | Live Chain-97 Proof | Transaction (Testnet BscScan) |
|---|---|---|
| Faucet + Native Deposit | Self-operated ASP faucet + `0.005 tBNB` deposit | [`0xc8140db7…ce6efb9e`](https://testnet.bscscan.com/tx/0xc8140db7c242219e5516a09fed399a3c6fbbb8655951630dc706879ece6efb9e) · [`0x61e9f567…0586eb9`](https://testnet.bscscan.com/tx/0x61e9f567abee2465e0c584e9375d4adea9ecf46eaae227972f4241bbc0586eb9) |
| Yield Deposit + ASP Batch | `0.003 tBNB → ppWETH` (`PPRouter`, 0 RPC leaks) + Oracle ASP Batch #1 | [`0xb93ed722…092b7ba`](https://testnet.bscscan.com/tx/0xb93ed72211dfe2f4636992b47abb5de7e033864672de58e3061dca7f9092b7ba) · [`0x3c62f712…a419909`](https://testnet.bscscan.com/tx/0x3c62f7127278293d8b1d70f7e14805922c81b13409d4d87c77dbd9aa5a419909) |
| Private Transfer + Receipt | Alice → Bob `0.0015 tBNB` (shape `1x2`, `/verify` 4/4 verified, 0 RPC calls) | [`0x9291591f…78f8263`](https://testnet.bscscan.com/tx/0x9291591f73bb22a54b1e4088aa21fc64876e997299a8861399d563b8378f8263) |
| Private Swaps (`RelaySwaps`) | `tBNB → mUSD` (`execute`) & `ppWETH → mUSD` (`executeUnwrapped`) | [`0x9db7b8b2…b1379a9`](https://testnet.bscscan.com/tx/0x9db7b8b2e647693fef8e8877f7025c4aae27886980d836b7335683a5ab1379a9) · [`0x7334024a…9be7ab4`](https://testnet.bscscan.com/tx/0x7334024ac8356a3f0ec8389e385f16f73433b297ee14da8576d8c0caa9be7ab4) |
| Stealth Pay + Relayed Withdraw | ERC-5564 `relay-and-announce` + 0-gas relayed withdrawal (Bob nonce unchanged) | [`0x4fbfacad…5626a79`](https://testnet.bscscan.com/tx/0x4fbfacadc1aee33ac0a05264aa8209be188fc714cfbf54b2c9e6d63b45626a79) · [`0x9671d0ce…bd9787a`](https://testnet.bscscan.com/tx/0x9671d0ce0ca7d1748093c1b5ae635ce41b7b7f158806bcd33148dac1ebd9787a) |

---

## Zero-Targeted-RPC Mirror & Optional Network Privacy

- **Local Chain Mirror (`@twofold/chain-mirror`)**: Answers all note, nullifier, Keystore, yield-math, and swap-calldata reads locally from epoch-aligned (`EPOCH_BLOCKS = 10,000`) bulk logs and global root getters — cutting upstream user-specific leaks from **53+ to 0** across **1,054** verified fork wire requests (closing the exact state-query gap noted in ETHBEAT's 2026-12-23 review and complementing 0xbow's `anon-rpc-rs` IP-hiding layer).
- **Optional CLI Mixnet Routing (`apps/cli`, `@twofold/nym-transport`)**: For users requiring full IP-layer separation in addition to zero targeted RPC queries, `apps/cli` routes deposit and spend contexts through distinct Nym Mixnet exits. Full 4-part routing audit, bypass checks, and latency data live in [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md).
- **Honest Scope Disclosures**: Browser `apps/web` runs directly on **BSC Testnet Live** (with allowlisted HTTPS to `twofold-asp.sidecoo.com`, `twofold-relay.sidecoo.com`, and public Chain-97 RPC; zero external CDNs or trackers) and keeps **BSC Mainnet Read-Only** in the browser so judges never risk real funds in an unaudited browser UI. Testnet swaps (`MockRouter`) and testnet native yield (`MockAavePool` / `ppWETH`) are explicitly labelled `simulated` / `self-operated`.

---

## Architecture & Reproducible Verification

| Workspace | Role | Automated Tests |
|---|---|---|
| `packages/core` | Browser-safe Privacy Pools v2 wallet engine (`@0xbow/privacy-pools-v2-sdk@1.1.0` + SDK 1.2.0 `MAX_BATCH=10`, PR `#10` 160B binding, `SwapLocalRpcInteractor`, `YieldLocalRpcInteractor`, `/verify` receipts, $k_{\text{eff}}$ monitor, PQAI proxy watcher, mainnet `ppUSDT` quote guard) | 39/39 pass |
| `packages/chain-mirror` | Epoch-aligned local `IRPCInteractor`, LeanIMT root verification, cryptographic ASP snapshot leaf-bijection checks | 61/61 pass |
| `services/asp` | Self-operated Chain-97 ASP (rules R1–R3, scheduled UTC batching, 15-block reorg rollback, testnet faucet, `/labels/:n/status` permanently `404`) | 27/27 pass |
| `packages/nym-transport` | Optional fail-closed dual-context Nym transport, strict `EgressPolicy`, Node & browser leak guards | 72/72 pass |
| `apps/cli` | Dual-process CLI (`deposit`, `spend`, `readonly`) with rolling exit-IP collision refusal | 4/4 pass |
| `apps/web` | Static 4-flow Privacy Pools v2 Web Wallet (`https://twofold.sidecoo.com`), dedicated same-origin Web Worker Groth16 prover (SHA-256 pinned circuits), `/verify` Compliance Auditor + PR `#10` Attack Lab, 3-Habit Privacy Guard | 23/23 pass |

```bash
# Run full typecheck, build, and 226 automated tests across all 6 workspaces (Node >= 24)
for ws in packages/nym-transport packages/chain-mirror services/asp packages/core apps/cli; do
  (cd "$ws" && npm ci && npm run typecheck && npm test)
done
(cd apps/web && npm ci && npm run typecheck && npm run build && npm test)

# Optional: quote live BSC Mainnet ppUSDT yield + ERC-5564 stealth fees (read-only, zero keys)
cd packages/core && npx tsx scripts/mainnet-yield-stealth.ts
```

---

## Security, Evidence & References

- **Machine-Readable Evidence & Security Audits:** [`evidence.json`](evidence.json) · [`THREAT-MODEL.md`](THREAT-MODEL.md) · [`visibility.json`](visibility.json) · [`docs/REDTEAM-REPORT.md`](docs/REDTEAM-REPORT.md) · [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md) · [`docs/evidence/PP-BSC-MAINNET-LEAKS.md`](docs/evidence/PP-BSC-MAINNET-LEAKS.md)
- **Primary Research & Audits:**
  1. Buterin, Illum, Nadler, Schär & Soleimani (2023/2024), *Blockchain Privacy and Regulatory Compliance*, SSRN `4563364`.
  2. Cristodaro, Kraner & Tessone (2025), *Clustering Deposit and Withdrawal Activity in Tornado Cash: A Cross-Chain Analysis* ([`arXiv:2510.09433`](https://arxiv.org/abs/2510.09433)) & *The Impact of Sanctions on Decentralised Privacy Tools* ([`arXiv:2510.09443`](https://arxiv.org/abs/2510.09443)).
  3. Mariani, Perešíni & Homoliak (2025), *SoK: Cryptocurrency Mixing and Anonymity* ([`arXiv:2504.20296`](https://arxiv.org/abs/2504.20296)).
  4. Mikic, Srbakoski & Praska (2025), *More Efficient Stealth Address Protocol* ([`arXiv:2504.06744`](https://arxiv.org/abs/2504.06744)).
  5. Wu et al. (2022), *Tutela* ([`arXiv:2201.06811`](https://arxiv.org/abs/2201.06811)) · Béres et al. (2020), *Blockchain is Watching You* ([`arXiv:2005.14051`](https://arxiv.org/abs/2005.14051)).
  6. 0xbow Privacy Pools v2 PR `#10` (`INTL-06(a)`), PR `#11` (`SDK 1.2.0` / `MAX_BATCH = 10`), `anon-rpc-rs`, 0xbow PQAI Update (2026-12-18), and ETHBEAT Privacy Pools v2 Review (2026-12-23).
- **Licenses:** Twofold original code is **MIT** ([`LICENSE`](LICENSE)). Upstream Privacy Pools v2 contracts (`0xbow-io/privacy-pools-v2-monorepo` `c06c4b9`) are **BUSL-1.1**; Groth16 circuits & `snarkjs` are **GPL-3.0-or-later** (`apps/web/public/circuits/LICENSE`, `PIN.md`, `THIRD-PARTY-NOTICES.md`). Shared open-source transport/mirror foundation packages (`packages/nym-transport`, `packages/chain-mirror`) are disclosed in [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md).
