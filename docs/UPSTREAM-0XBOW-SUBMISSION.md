# Upstream Technical Submissions for `0xbow-io/privacy-pools-v2-monorepo`

Published upstream contributions prepared from independent live BSC Testnet (Chain 97) and local fork verification of Twofold — **2 open upstream 0xbow PRs (`#15`, `#13`) + independent live verification review on external PR `#10`**:

- **Our Open PR `#15` — Relayer Consensys Diligence Audit `#011` Fix (Submitted, Open):** [0xbow-io/privacy-pools-v2-monorepo#15](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/15)
- **Our Open PR `#13` — SDK Allowance RPC Leak Fix (Submitted, Open):** [0xbow-io/privacy-pools-v2-monorepo#13](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/13)
- **Independent Review Comment on External PR `#10` (Opened by external contributor `siriusthemaster`, Open):** [0xbow-io/privacy-pools-v2-monorepo#10 (our live verification comment)](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8212930926) · [PR `#10` author (`siriusthemaster`) verification reply](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039)

---

## 1. Independent Live Verification Review on External PR `#10` (`0xbow-io/privacy-pools-v2-monorepo`, opened by `siriusthemaster` — `INTL-06(a)` ERC-5564 Proof-Context Announcement Binding)

**Published URL:** `https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8212930926`

### Submitted Comment Body

We deployed and independently verified the 160-byte proof-context announcement binding (`abi.encode(PayoutRouting, keccak256(abi.encode(announcement)))`) live on BNB Smart Chain Testnet (Chain 97) with real Groth16 proofs and zero circuit changes.

### Deployment & Live Proof (BSC Testnet · Chain 97)

- **Contract (`PrivacyPoolRelayBound`):** `0x81f4489C49a4A3A70223AfA1C36545BaC45884e5` ([Sourcify `exact_match`](https://repo.sourcify.dev/97/0x81f4489C49a4A3A70223AfA1C36545BaC45884e5) · [BscScan](https://testnet.bscscan.com/address/0x81f4489C49a4A3A70223AfA1C36545BaC45884e5))
- **Deploy Tx:** [`0xb2f125b7b661056fe6de694d92ab9dad0a30b2042875789946e7488e836d6954`](https://testnet.bscscan.com/tx/0xb2f125b7b661056fe6de694d92ab9dad0a30b2042875789946e7488e836d6954)
- **Authentic 160B Bound Stealth Relay Tx:** [`0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436`](https://testnet.bscscan.com/tx/0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436)
  - Block: `150,185,694` · Gas used: `796,488` · Groth16 prove time: `4,831 ms`
  - One-time stealth recipient: `0xa0a85c1269fcdb042c41a575d9d848ffee17faea` (`0.0003 tBNB`)
  - Bound `announcementHash`: `0xe3e4054643d75a21431f21a6ee631573cf63b3b05488cb90cc495de7685843db`
  - Recipient stealth key recovery after announcement scan: `matched = true`

### Live On-Chain Negative Revert Matrix (4 / 4 Verified)

Executed against `0x81f4489C49a4A3A70223AfA1C36545BaC45884e5` using the exact same authentic 160B Groth16 proof prior to submitting the honest relay:

| Attack Vector | Entry Function | Observed Revert Selector | Custom Error | Nullifier Spent? |
|---|---|---|---|---|
| Swap `ephemeralPubKey` while keeping `stealthAddress == recipient` | `relayAndAnnounce` | `0x2ce8f1fb` | `PrivacyPoolRelay_AnnouncementNotBound()` | No |
| Corrupt `metadata` view tag | `relayAndAnnounce` | `0x2ce8f1fb` | `PrivacyPoolRelay_AnnouncementNotBound()` | No |
| Skip ERC-5564 announcement by calling plain `relay()` with 160B proof data | `relay` | `0xab0cc53f` | `PrivacyPoolRelay_AnnouncementRequired()` | No |
| Strip trailing 32-byte commitment (submit 128B data with 160B proof) | `relayAndAnnounce` | `0x59dfbba8` | `PoolVault_InvalidProof()` / proof context mismatch | No |

### Client-Side Integration Note

On the wallet side, client code should fail closed when `bindAnnouncement: true` is requested against a pre-PR `#10` relayer that still signs 128B `feeCommitment.data` payloads (refusing rather than mutating the relayer-signed payload or falsely reporting bound status).

### Independent Verification Reply by External PR `#10` Author (`siriusthemaster`)

- **Reply URL:** [`https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039`](https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039) (`2026-12-30T10:00:59Z`)
- **Attribution Note:** PR `#10` was opened by external contributor and fellow entrant `siriusthemaster` (not a 0xbow maintainer); Twofold's contribution on `#10` is the live Chain-97 deployment, negative-revert verification, and review comment above.
- **Summary of Public Verification:** PR `#10` author `siriusthemaster` independently inspected Twofold's Chain-97 Sourcify `exact_match` contract (`0x81f4489C49a4A3A70223AfA1C36545BaC45884e5`) and bound relay transaction (`0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436`), confirmed the 160-byte calldata and trailing word `0xe3e4054643d75a21431f21a6ee631573cf63b3b05488cb90cc495de7685843db == keccak256(abi.encode(announcement))` for the scheme-1 announcement in the same transaction, and agreed that wallets must refuse rather than mutate a 128-byte relayer payload or falsely report bound status when `bindAnnouncement` is requested.

---

## 2. Pull Request `#13` on `0xbow-io/privacy-pools-v2-monorepo`: SDK `1.1.0` Native Yield Deposit Emits Targeted `ppWETH.allowance(owner, entrypoint)` RPC Read (`0xdd62ed3e`)

**Published PR:** `https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/13` (`status: OPEN`)

**PR Title:** `fix(core-sdk): skip discarded share-token allowance RPC read during yield deposits`

### Background & Reproduction Details

#### Summary

In `@0xbow/privacy-pools-v2-sdk@1.1.0`, calling `ys.deposit.prepareYieldDeposit({ value, maxUnderlyingIn })` for a **`nativeMode: true`** yield deployment (where the deposit is funded directly with native gas token via `PPRouter` and requires **zero** ERC-20 approvals) still issues a targeted `eth_call` to `ppToken.allowance(ownerAddress, entrypointAddress)` (`0xdd62ed3e`).

Because this `eth_call` includes the user's `ownerAddress` right before a shielded yield deposit, it leaks wallet identity and deposit intent directly to the RPC provider even when all pool/keystore state reads are served from a local chain mirror.

#### Minimal Reproduction

1. Configure a `YieldDeployment` with `nativeMode: true` (e.g., native BNB -> `ppWETH` via `PPRouter` / `PPYieldTokenZap`).
2. Wrap `IRPCInteractor.readContract` (or log outgoing `eth_call` payloads) and assert that selector `0xdd62ed3e` (`allowance(address,address)`) is never sent to `ppToken`.
3. Run:

```ts
const ys = session.yieldFor(yieldDeployment.ppUSDC)!;
const sized = await ys.deposit.sizeSharesForBudget(parseEther('0.05'));
const prepared = await ys.deposit.prepareYieldDeposit({
  value: sized.shares,
  maxUnderlyingIn: sized.maxUnderlyingIn,
});
```

#### Observed Behavior

- Outgoing RPC call emitted during `prepareYieldDeposit`:
  - Method: `eth_call`
  - To: `yieldDeployment.ppUSDC` (`PPYieldToken` share contract)
  - Selector: `0xdd62ed3e` (`allowance(address owner, address spender)` with `owner = session.ownerAddress`, `spender = entrypointAddress`)
- `prepared.approvalTxs` is `[]` as expected for native mode, confirming the `allowance` query was unnecessary.

#### Additional Context (Targeted RPC Surface in SDK 1.1.0)

In controlled fork benchmarks comparing default SDK 1.1.0 RPC wiring against a local epoch-aligned chain mirror (`@twofold/chain-mirror`, MIT), default SDK calls emitted **49–53 targeted RPC reads** across a full deposit/transfer/stealth/withdraw/yield cycle (`PoolVault.commitments(c)`, `Keystore.nullifyingKeys(owner)`, `Keystore.viewingKeys(recipient)`, unaligned `eth_getLogs`, `PPYieldToken.previewRedeem`, and `ppWETH.allowance`), whereas intercepting those reads locally reduced user-specific upstream reads to **0** across **1,054** wire requests.

#### Suggested Fix

1. In `YieldDepositOrchestrator.prepareYieldDeposit()`, skip the `allowance(owner, entrypoint)` check completely when `deployment.nativeMode === true` (since native deposits route through `PPRouter` with `msg.value` and never call `transferFrom` on `ppToken` from `owner`).
2. Optionally expose a local ERC-4626/PPRouter math quote helper (reading only global `totalAssets()`, `totalSupply()`, `vettingFeeBPS` with zero user arguments) so wallets integrating with `anon-rpc-rs` or local mirrors avoid amount-bearing `previewDeposit` / `previewRedeem` RPC calls as well.

Reference local workaround implemented in `packages/core/src/yield-math.ts` (`YieldLocalRpcInteractor.withNativeYieldDepositAllowanceBypass`): https://github.com/sidecoo/twofold

---

## 3. Pull Request `#15` on `0xbow-io/privacy-pools-v2-monorepo`: Consensys Diligence Audit `#011` Relayer Throttling & Configurable `trust proxy`

**Published PR:** `https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/15` (`status: OPEN`)

- **Summary:** Fixes Consensys Diligence Audit `#011` in `packages/relayer` by introducing configurable Express `trust proxy` (`TRUST_PROXY`) and `ChainScopedThrottlerGuard` isolating `details` (`60/60s`), `quote` (`20/60s`), and `relay` (`5/60s`) per client IP and `:chainType/:chainId`.
- **Verification:** 72/72 Jest suites (695/695 tests) pass locally; live-verified on `https://twofold-relay.sidecoo.com` with 20/20 HTTP 200 responses on `/v1/details/evm/97` (0x HTTP 429).
