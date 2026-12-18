# L2: local chain mirror (`packages/chain-mirror`)

Date: 2026-12-18. Host: Windows 11, Git Bash, Node 24.22.1, anvil 1.8.6. SDK under test:
`@0xbow/privacy-pools-v2-sdk@1.1.0` (npm; sources read from its published source map) and the
monorepo source at c06c4b9 (`sdk-1.2.0`). Contracts read at c06c4b9.

## Result

| Item (brief / INTERFACES §L2) | Status |
|---|---|
| 1. Table of every SDK `readContract` / `getLogs`, classified | Done, §1 |
| 2. Exact return semantics from the contracts | Done, §2; the mirror returns the same values (bigint for `uint256`, lowercase hex for `bytes32`, 0 / zero bytes when absent) |
| 3. `ChainMirror` implemented, injected with `withRpcInteractor()` | Done (`src/`). Injection into the day-1 flow: `e2e/flow.ts --mirror` (tested). `infra/chain97/flow.ts` is lane L4's file, so its `--mirror` mode is delivered as `e2e/flow-mirror-mode.patch` (applies cleanly, `git apply --check`; not applied, not run in place) |
| 4a. Full flow on the chain-97 fork with the mirror | **Pass**, 2 runs (all 8 day-1 steps; run 2 includes keystore registration through the mirror), §5 |
| 4b. Upstream recorder fails on any user-specific read | **Pass**: 0 user-specific requests in mirror mode (recorder fail-fast + lane L1's strict `createEgressPolicy` on the same upstream: 0 refusals); the same recorder flags 53 / 49 in the SDK's default wiring |
| 4c. Equivalence test vs direct contract reads, every note of the run | **Pass**: 39 + 28 reads and 91 + 49 getLogs queries, 0 mismatches |
| 4d. `verify()` passes | **Pass** (both runs) |
| 4e. Tampered snapshot detected | **Pass**: 6/6 tamper kinds detected on the fork (both runs) and in unit tests; genuine snapshot verifies |

## 1. Every RPC read the SDK makes

All reads go through `IRPCInteractor` (the only RPC surface `PoolSessionBuilder` wires; the wallet
client's own transport is used only to send the user's transactions). Line numbers are the same in
1.1.0 and c06c4b9 for every adapter below; caller lines are 1.1.0 (c06c4b9 differs only in the
Reshield files). `evm/` = `packages/evm-sdk/src/services/`, `core/` = `packages/core-sdk/src/`.

### 1.1 `readContract`

| Contract.function (selector) | Adapter (file:line) | Called from (1.1.0) | Argument | Class | Mirror |
|---|---|---|---|---|---|
| PoolVault.`commitments(uint256)` (0x49ce8997) | `evm/contractInteractors/EvmPoolVaultChainAdapter.ts:85` | `core/utils/CommitmentTimestamp.ts:64` (via `PoolSessionDeposit.ts:254`, `TransactOrchestrator.ts:339, 382`, `PoolSessionNoteDiscovery.ts:275`, `PoolSessionNoteManager.ts:89`, `PoolSessionSwapDeposit.ts:1066`); `PoolSessionNoteDiscovery.ts:502` (phantom purge) | the note's commitment | **user** | **local** |
| PoolVault.`spentNullifiers(uint256)` (0x811608fd) | `EvmPoolVaultChainAdapter.ts:104` | `PoolSessionNoteDiscovery.ts:977` (rejected-note recovery) | the note's nullifier (before it is spent) | **user** | **local** |
| PoolVault.`isKnownRoot(uint256)` | `EvmPoolVaultChainAdapter.ts:123` | not called by 1.1.0 | public root | global | upstream |
| Keystore.`nullifyingKeys(address)` (0x696f0061) | `EvmKeystoreChainAdapter.ts:71` | `core/utils/KeystoreRegistration.ts:23` (via `TransactOrchestrator.ts:235` before every spend, `PoolSessionRagequit.ts:142`, `PoolSessionKeystore.ts:119`); `PoolSessionKeystore.ts:472` | owner address | **user** | **local** |
| Keystore.`viewingKeys(address)` (0x03bb850a) | `EvmKeystoreChainAdapter.ts:90` | `core/utils/RecipientKeyResolver.ts:43` (via `PoolSessionTransfer.ts:410`, `PoolSessionDeposit.ts:468`); `PoolSessionKeystore.ts:301` | recipient / owner address | **user** | **local** |
| Keystore.`isKnownRoot(uint256)` | `EvmKeystoreChainAdapter.ts:109` | not called by 1.1.0 | public root | global | upstream |
| Entrypoint.`poolVault()`, `aspRegistry()` | `EvmEntrypointChainAdapter.ts:64, 82` | not called by 1.1.0 flows | — | global | upstream |
| Entrypoint.`assets(address)` | `EvmEntrypointChainAdapter.ts:100` | `PoolSessionDeposit.ts:555`, Reshield / SwapDeposit / WithdrawAndSwap | asset address (public config) | global | upstream |
| ERC-20.`allowance(owner, spender)` | `EvmEntrypointChainAdapter.ts:126`; `evm/EvmSwapChainAdapter.ts:162` | `PoolSessionDeposit.ts:610` (ERC-20 deposits only), `evm/poolSessions/EvmPoolSessionFactory.ts:199` (yield), `PoolSessionSwapDeposit.ts:1045` | owner address | user | **refused** (opt-in `allowUpstreamSelectors`); not used for native BNB |
| ASPRegistry.`latestASPRoot()`, `latestIPFSCID()` | `evm/contractInteractors/ASPRegistryInteractor.ts:41, 65` | `core/services/ASPClient.ts:199`, `IpfsASPDataProvider.ts:46, 57` | — | global | upstream |
| PPRouter.`quote(uint256)`, `quoteWithdraw(uint256)` | `PPRouterInteractor.ts:53, 90` | `PoolSessionYieldDeposit.ts:115, 130, 214`; `PoolSessionYieldWithdraw.ts:134, 264` | deposit amount / a note's shares | user | refused (opt-in) — yield, see open problems |
| PPYieldToken.`previewDeposit(uint256)`, `previewRedeem(uint256)` | `PPYieldTokenInteractor.ts:113` | `PoolSessionYieldDeposit.ts:72, 106`; `EvmPoolSessionFactory.ts:173` → `PoolSessionWithdrawAndSwap.ts:222, 333`, `core/utils/YieldSwapInput.ts:61` | amount / a note's shares | user | refused (opt-in) |
| PPYieldToken.`exchangeRate()`, `decimals()` | `PPYieldTokenInteractor.ts:113` | `PoolSessionYieldEarned.ts:50` | — | global | upstream |
| RelaySwaps.`approvedRouters(address)`, `approvedZaps(address)`, `ROUTING_TYPEHASH()` | `EvmSwapChainAdapter.ts:80, 119, 99` | `PoolSessionReshield.ts:546, 1115`, `PoolSessionSwapDeposit.ts:692, 897`, `YieldSwapInput.ts:41`, … | public router / zap address | global | upstream |
| LiFi `extractMainParameters(bytes)` / `extractGenericSwapParameters(bytes)` | `EvmSwapChainAdapter.ts:143` | `PoolSessionWithdrawAndSwap.ts:635` | the user's swap calldata | user | refused (swaps out of scope) |
| LiFi executor `erc20Proxy()` | `EvmSwapChainAdapter.ts:313` | `SwapExecutorScreening.ts:25, 30`, `PoolSessionSwapDeposit.ts:737` | — | global | upstream |

A selector the table does not know is upstream only if it takes no argument; with an argument it is
refused (`policy.ts`). `test/epoch-policy.test.ts` checks that every view function in the SDK's
read ABIs has an explicit rule.

### 1.2 `getLogs` / `getLogsPaginated`

All via `getLogsPaginated`, address-filtered, topic0 from the event ABI; ranges are per-client
cursors (`PoolVaultInteractor.ts:217-225`, `KeystoreInteractor` same pattern) or user-specific
blocks.

| Events (contract) | Adapter (file:line) | Called from | Range | Class | Mirror |
|---|---|---|---|---|---|
| `LeavesInserted` (PoolVault) | `EvmPoolVaultChainAdapter.ts:167` | `TransactOrchestrator.ts:137-138, 565-566`, builder warm-up `PoolSessionBuilder.ts:373` | `cachedToBlock+1 .. head` (per-session cursor) | user (cursor) | local |
| `Note` (PoolVault) | `:195` | `PoolSessionNoteDiscovery.ts:544, 553` (ASP gap-fill) | sync cursor `.. head` | user (cursor) | local |
| `Transacted` | `:210` | `PoolSessionNoteDiscovery.ts:1001, 1779, 1836` | cursor / snapshot tail | user (cursor) | local |
| `Deposited` | `:225` | `PoolSessionNoteDiscovery.ts:1778, 1835` | snapshot tail | user (cursor) | local |
| `Ragequit` | `:240` | `PoolSessionNoteDiscovery.ts:1005`, **`:1385, :1588` single block = the block of the user's own exit** | cursor / one block | **user** | local |
| `LeafInserted`, `LeafUpdated` (Keystore) | `EvmKeystoreChainAdapter.ts:138` | `PoolSessionKeystore.ts:591`, `PoolSessionRagequit.ts:148`, `TransactOrchestrator.ts:137, 566`, builder warm-up `:359` | per-session cursor | user (cursor) | local |
| `AuthPolicySet`, `AuthPolicyUpdated` (Keystore) | `EvmKeystoreChainAdapter.ts:182` | `PoolSessionKeystore.ts:431` | deploy block .. head (filters the account locally) | global range | local |
| any other contract | — | (none in 1.1.0; e.g. a wallet's ERC-5564 Announcer scan) | — | — | upstream, ranges rounded out to whole epochs, trimmed locally |

### 1.3 Other `IRPCInteractor` methods

| Method | Called from | Mirror |
|---|---|---|
| `getBlockNumber` | every `getCurrentCursor` (`EvmPoolVaultChainAdapter.ts:141`, `EvmKeystoreChainAdapter.ts:127`) | upstream (global) |
| `getFinalizedBlockNumber` | `PoolSessionNoteDiscovery.ts:603` | upstream (global) |
| `waitForTransactionReceipt(hash)` | `PoolSessionDeposit.ts:244, 251`, `PoolSessionKeystore.ts:378, 390, 547`, `PoolSessionRagequit.ts:199`, `PoolSessionTransfer.ts:266`, `PoolSessionWithdraw.ts:415`, `core/utils/RelayedReceipt.ts:21`, … | upstream unchanged (INTERFACES: receipts go upstream). It names the context's own transaction: the SPEC G4 submission exception; the recorder reports it as `submission` |

## 2. Contract semantics the mirror reproduces

| Read | Contract (c06c4b9) | Value |
|---|---|---|
| `commitments(c)` | `PoolVault.sol:122` (deposit), `:166` (transact); getter `:332` | `block.timestamp` of the block that inserted `c`; 0 if never inserted. Leaf = `PoseidonT4([COMMITMENT_LEAF_TAG, c, t])` (`:124`, `:167`) |
| `spentNullifiers(n)` | `PoolVault.sol:173` (transact), `:220` (ragequit); getter `:327` | `block.timestamp` of the spend; 0 if unspent. Leaf = `PoseidonT4([NULLIFIER_LEAF_TAG, n, t])` (`:174`, `:223`) |
| `nullifyingKeys(a)` | `Keystore.sol:216`, getter `:171` | the nullifying key hash from `AuthPolicySet(a, nk, d)`; set once (`updateAuthPolicy` keeps it); 0 if never registered. Leaf = `PoseidonT4([uint160(a), nk, d])` (`:209`) |
| `viewingKeys(a)` | `Keystore.sol:125`, getter `:176` | last `ViewingKeySet(a, old, new).new`; `bytes32(0)` if never set |

Event order per transaction (used to pair leaves with what they hash from): deposit
`LeavesInserted, Note, Deposited` (`:131-133`); transact `LeavesInserted, Note×k, Transacted`
(leaves = new commitments then nullifiers, `:166-180, 195`); ragequit `LeavesInserted, Ragequit`
(`:230, 236`); keystore `RootSuperseded, LeafInserted, AuthPolicySet` (`Keystore.sol:239, 218-219`)
and `RootSuperseded, LeafUpdated, AuthPolicyUpdated` (`:117`).

## 3. Design

- **Data**: every PoolVault and Keystore event (7 + 6 topic0s) by contract address, in epoch-aligned
  ranges of at most `maxLogRange` (10,000) blocks, from `alignDown(deploymentBlock)`. A range whose
  epoch end is past the head is sent as `fromBlock = epoch start, toBlock = latest` (publicnode
  rejects a numeric `toBlock` above its head: "block range extends beyond current head block",
  probed 2026-12-18). Logs are stored raw (topics, data); local `getLogs` answers decode them with
  the caller's ABI through viem's `parseEventLogs`, the same path `ViemRPCInteractor` runs, so the
  answer is the RPC's answer.
- **Verification on ingest** (`state.ts`): each `LeavesInserted` starts at the tree size and its
  `_root` equals our LeanIMT root; its leaves equal `Poseidon(TAG, value, t)` for the event that
  follows it; keystore leaves, `RootSuperseded` and `AuthPolicySet/Updated` likewise; viewing keys
  must chain (`old` = what we hold). Block timestamps come from the ASP snapshot when it has them and
  otherwise from block headers; either way the leaf hash decides.
- **Absent is proved, not assumed**: a value the mirror holds is returned at once (insertions are
  permanent). For "absent" the mirror syncs to the head and returns 0 only if the on-chain root
  matches: PoolVault `currentRootIndex() == (rootHistorySize() - 1 + roots seen) mod size` and
  `isKnownRoot(our root)`; Keystore `currentRoot() == our root`. Otherwise it resyncs (5 tries) and
  then throws `MirrorNotSynced`. These are all reads lane L1's strict egress policy allows (no
  `roots(uint256)`, which is not in its manifest).
- **`verify()`**: rebuilds both trees from the stored logs alone, compares with the live state and
  with the on-chain root getters, re-checks the ASP snapshot; throws `MirrorVerificationFailed`.
- **ASP**: `options.asp` (optional) supplies the event snapshot; every row is checked against the
  chain data (leaf, index, root, block, timestamp, commitment, nullifier, label, completeness unless
  reported in `drops`). A mismatch is recorded in `mirror.findings`, the ASP is then ignored, and
  `verify()` throws while a finding stands (detection without letting the ASP stop the wallet).
  `mirror.aspDataProvider(inner)` is a provider for `withAspDataProvider()`: note events are
  answered from the mirror (the SDK's `note-events?since&until` cursor never leaves the device),
  the snapshot is checked before the SDK sees it, the rest is the ASP's.
- **Store**: `MemoryStore`, `FileStore` (atomic write), `IndexedDBStore`; logs + sync height +
  timestamps; re-verified on every load. One store per network context (a carried-over store would
  make the next context resume from the previous context's epoch).
- **Concurrency**: syncs are serialized; reads of present values never wait for the network.
- **Reorg**: re-fetched logs of already mirrored blocks must equal the stored ones; if not, the
  mirror rolls back to the start of that epoch and rebuilds.

### Interface notes (for INTERFACES.md / STATUS.md; L2 may not edit them)

1. `MirrorOptions.blocks?: BlockTimestampSource` was added: `IRPCInteractor` has no block read, and
   commitment timestamps need headers for blocks after the ASP snapshot. `viemBlockSource(client)`
   builds one from a viem public client (`eth_getBlockByNumber`, a global read that L1 allows).
2. Extra options: `maxLogRange` (default 10,000), `allowUpstreamSelectors`, `autoSync` (default
   true), `absenceProofAttempts`, `logger` (counts and ranges only). Factory: `createChainMirror()`.
3. Extra methods: `aspDataProvider(inner)`, `exportSnapshot(toBlock?)`, `findings`, `syncedTo`,
   `roots()`.
4. The upstream `ViemRPCInteractor` must be built **without `minFromBlock`**: it raises an aligned
   `fromBlock` to the deploy block and breaks alignment (the mirror already ignores logs before the
   deploy block).
5. Alignment rule (same as L1's `createEgressPolicy`): `fromBlock % E == 0` and either
   `(toBlock + 1) % E == 0` or `toBlock` is a tag. The mirror never sends ASP `note-events`.
6. `@0xbow/privacy-pools-v2-sdk@1.1.0` declares `POOL_VAULT_ABI`, `KEYSTORE_ABI`, the event ABIs etc.
   in `index.d.ts` but does **not** export them at runtime (`typeof … === "undefined"`). The mirror
   carries its own fragments (checked against the forge artifacts); tests use a verbatim copy of the
   SDK's (`test/fixtures/sdk-1.1.0-abis.ts`). Other lanes importing those constants will get
   `undefined`.

## 4. Tests

- `npx vitest run` (unit, no chain, ~40 s): **50 passed** (3 files). Fake chain that emits logs exactly as the
  contracts do, served over JSON-RPC to the SDK's real `ViemRPCInteractor`: local answers equal
  direct reads for every commitment / nullifier / account (present and absent); every SDK getLogs
  ABI over several ranges (incl. single blocks) equals the direct answer and sends nothing; the
  SDK's own `createEvmPoolVaultInteractor` / `createEvmKeystoreInteractor` give identical results; `aspDataProvider().getNoteEvents` equals the chain adapter's parse and never calls the ASP;
  every upstream request passes the recorder (fail-fast, user values registered) **and lane L1's
  `createEgressPolicy({mode:"strict"})`**; absence with hidden logs → `MirrorNotSynced`; lying block
  timestamps → `MirrorVerificationFailed`; 6 snapshot tamperings detected; FileStore resume + edited
  file detected; IndexedDB round trip; reorg rebuild; policy covers every SDK read ABI; ABI fragments
  match the forge artifacts.
- `npx tsc -p tsconfig.json`: clean.
- e2e: `bash e2e/run-e2e.sh` (anvil :8546, ASP :3201, relayer :3101, `NETWORK=anvil-fork-97-l2`,
  `EPOCH_BLOCKS=1000`): see §5.

## 5. End-to-end on the chain-97 fork

`e2e/run-e2e.sh`: fresh anvil fork of chain 97 on :8546, `fund-fork.sh`, `deploy.sh`
(`NETWORK=anvil-fork-97-l2`; the record is checked against the fork because forge's broadcast file is
shared by all lanes), mock ASP :3201, relayer :3101, then `e2e/flow.ts` in two modes on the same
deployment. Logs: `.work/chain-mirror/e2e-*/` (or `$TWOFOLD_WORK_DIR/e2e-*/`); run records:
`infra/chain97/.state/anvil-fork-97-l2/flow-{control,mirror}-*.json`.

Run 1 (control first, then mirror; deploy block 149171358, epoch 1,000 blocks):

| Mode | Day-1 steps 1-8 + summary | Upstream requests | Verdicts | User-specific requests |
|---|---|---|---|---|
| `--control` (SDK default wiring, recorded) | all pass, 148 s | 118 | 37 global, 28 submission, **53 violations** | 10 × `commitments(c)`, 10 × `nullifyingKeys(owner)`, 3 × `viewingKeys(recipient/owner)`, 30 × `eth_getLogs` from per-client cursors (e.g. `fromBlock 0x8e42cc5`); ASP got 5 × `note-events?since&until` |
| `--mirror` (mirror injected, fail-fast) | all pass, 153 s | 140 | 102 global, 22 bulk (aligned), 16 submission (receipts) | **0** (recorder, fail-fast and re-judged against all 22 user values at the end); **0 refusals by L1's strict egress policy**; **0** `note-events` requests to the ASP |

Mirror-mode checks after the flow (run 1): **M1 equivalence** 39 reads (17 commitments, 14
nullifiers incl. the nullifier of every note any session held and 3 absent values each, 4 accounts
incl. the fresh withdrawal recipient and a random one, `nullifyingKeys` + `viewingKeys`) and 91
`getLogsPaginated` queries (every SDK event ABI over the full range and over each event block alone)
against direct reads: **0 mismatches**. **M2 `verify()`**: pass. **M3 snapshot**: a genuine snapshot
built from chain data verifies; **6/6 tampered snapshots detected** (deposit timestamp +1 s, dropped
deposit row, changed state leaf, replaced transact commitment, changed ragequit nullifier, dropped
keystore leaf). **M4 recorder**: 0 violations.

In run 1 the keystores were registered by the control flow, so the mirror flow found them already
registered. Run 2 runs the mirror flow first on a fresh fork, so registration also goes through the
mirror: see below.

Run 2 (mirror first on a fresh fork, then control; deploy block 149172752, epoch 1,000):

| Mode | Day-1 steps | Upstream requests | Verdicts | User-specific requests |
|---|---|---|---|---|
| `--mirror` | all pass incl. **both keystore registrations through the mirror** (1.8 s, 1.5 s), 153 s | 166 | 112 global, 24 bulk, 30 submission | **0**; 0 L1 refusals; 0 `note-events` to the ASP |
| `--control` | all pass (keystores already registered), 148 s | 98 | 33 global, 16 submission, **49 violations** | targeted `commitments` / `nullifyingKeys` / `viewingKeys` reads and cursor-aligned `eth_getLogs`; 5 ASP `note-events?since&until` |

Run 2 mirror checks: M1 28 reads (10 commitments, 10 nullifiers, 4 accounts) + 49 getLogs queries,
0 mismatches; M2 `verify()` pass; M3 genuine snapshot verifies, 6/6 tampered detected; M4 0
violations.

Upstream traffic in mirror mode, by kind (run 1): `eth_blockNumber` 52, `eth_getLogs` 11 + 11 (pool,
keystore; all `fromBlock % 1000 = 0`, `toBlock` latest or ≡ 999), `eth_getBlockByNumber` 17 (event
block headers for leaf timestamps; `finalized`), `eth_getTransactionReceipt` 11 +
`eth_getTransactionByHash` 5 (receipts of the context's own transactions), `eth_call` global:
`assets(NATIVE)` 2, `latestASPRoot()` 5, `rootHistorySize()` 1, `currentRootIndex()` 10,
`isKnownRoot(root)` 10, `currentRoot()` 5 (absence proofs in M1 and `verify()`).

## 6. Open problems

1. **Yield and ERC-20 reads are refused by default.** `quote`, `quoteWithdraw`, `previewDeposit`,
   `previewRedeem` (a note's amount or shares) and ERC-20 `allowance(owner, …)` cannot be answered
   from pool/keystore events. With the mirror injected, the SDK's yield flows (F13, lane L4) fail
   with `UserSpecificReadRefused` unless the wallet opts in per selector
   (`allowUpstreamSelectors`), which sends the amount upstream. Better fix, not built: compute the
   ERC-4626 previews locally from global getters (`totalAssets()`, `totalSupply()`) with the
   contract's rounding, and check against `exchangeRate()`. Native BNB flows (F1-F9) never make these
   reads.
2. **Viewing-key absence is weaker than the rest.** "Never set" for `viewingKeys(a)` is proved by the
   keystore root, which covers auth leaves, not `ViewingKeySet` events. An upstream that drops a
   `ViewingKeySet` with no keystore leaf change after it could make the mirror answer zero for a
   registered recipient. The SDK then refuses the transfer (fail-safe), it does not send anything.
3. **Long histories cost many requests.** The mirror fetches every PoolVault/Keystore log from the
   deploy block in 10,000-block requests (the ASP snapshot only supplies timestamps and is checked;
   it lacks `Note` and Keystore account events, so it cannot replace the logs). Fine for our chain-97
   deployment; for 0xbow's mainnet pool (F12) that is hundreds of requests through Nym on first sync.
   Proposal for L3: serve epoch-aligned raw-log pages (`topics`, `data`, block, tx); the mirror can
   ingest them unchanged and they verify against the same roots.
4. **Receipts by hash go upstream** (as INTERFACES says): `waitForTransactionReceipt(hash)` names the
   context's own transaction. Within the SPEC G4 submission exception; the recorder reports them
   separately (`submission`).
5. **`infra/chain97/flow.ts --mirror` is a patch, not applied** (`e2e/flow-mirror-mode.patch`):
   `infra/chain97` belongs to lane L4 during the parallel lanes. The same mode, plus the checks, is
   `e2e/flow.ts`, which ran.
6. **Epoch size is a parameter** (tests: 1,000 blocks). L1 (egress), L2 and L3 (`note-events` 400
   rule) must use the same published value; not fixed in SPEC yet.
7. Empty pool: before the first leaf, absence is proved by the root-buffer index alone (no root to
   ask `isKnownRoot` about).

## 7. Reproduce, and what is where

```bash
cd twofold/packages/chain-mirror
npm install                        # standalone during the parallel lanes
./node_modules/.bin/tsc -p tsconfig.json
./node_modules/.bin/vitest run     # 50 unit tests, no chain
bash e2e/run-e2e.sh                # fork e2e on :8546 / :3201 / :3101; MODES="--mirror --control" for mirror first
```

| Path | Content |
|---|---|
| `packages/chain-mirror/src/` | `mirror.ts` (sync, verify, absence proofs, ASP wrapper), `interactor.ts` (the `IRPCInteractor`), `state.ts` (verified state), `logs.ts`, `epoch.ts`, `policy.ts` (read classes), `recorder.ts` (upstream recorder), `snapshot.ts`, `store.ts`, `hash.ts`, `abi.ts` |
| `packages/chain-mirror/test/` | unit tests, fake chain, SDK 1.1.0 ABI fixture |
| `packages/chain-mirror/e2e/` | `flow.ts` (day-1 flow + `--mirror` / `--control` + checks), `run-e2e.sh`, `flow-mirror-mode.patch` (for `infra/chain97/flow.ts`) |
| `infra/chain97/deployments/anvil-fork-97-l2.json`, `infra/chain97/.state/anvil-fork-97-l2/` | lane-L2 deployment record and run records (written by the infra scripts) |
