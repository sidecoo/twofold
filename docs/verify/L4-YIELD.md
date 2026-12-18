# L4: yield pool on chain 97 (native BNB in, native BNB out)

Date: 2026-12-18. Fork: anvil, chain id 97, `NETWORK=anvil-fork-97-l4`, `ANVIL_PORT=8548`, `RELAYER_PORT=3103`, `ASP_PORT=3203`.
Upstream `0xbow-io/privacy-pools-v2-monorepo` @ `c06c4b9`, no source change. Client: npm `@0xbow/privacy-pools-v2-sdk@1.1.0`.

## Result

| | Status |
|---|---|
| Yield stack deployed on the chain-97 fork (core, RelaySwaps, ppWETH stack, zap approvals) | **Done**, ~2 min (includes compiling the swaps project) |
| Relayer boots with the share (`quoter: "Underlying"`) and publishes it in `/v1/details` `yield[]` | **Done** |
| SDK yield deposit of native BNB, real deposit proof | **Done** |
| Relayed yield withdrawal back to native BNB at a fresh address, real transact proof | **Done**: recipient got native BNB, 0 wrapped BNB, tx.from = relayer, Alice's nonce unchanged |
| ASP yield feeds needed? | **No**, for these two flows (see below) |
| Public chain 97 | Not run (no tBNB at the time of writing); the same two scripts apply |

## Scripts run (all in `infra/chain97/`, env: `ANVIL_PORT=8548 RPC_URL=http://127.0.0.1:8548 NETWORK=anvil-fork-97-l4 RELAYER_PORT=3103 ASP_PORT=3203`)

| Step | Command | New/changed |
|---|---|---|
| fork | `./anvil-fork.sh` (background) | unchanged |
| fund | `./fund-fork.sh` | unchanged |
| core deploy | `./deploy.sh` | changed: sets `FOUNDRY_BROADCAST=$STATE_DIR/broadcast/core` so lanes sharing the vendor tree do not overwrite each other's `runLocal-latest.json`; output and record format unchanged |
| yield deploy | `./deploy-yield.sh` | **new**: swaps `DeployE2ELocalSwaps.s.sol:runLocal()`, then `DeployE2ELocalYield.s.sol:run()` (both unchanged upstream), then `RelaySwaps.approveZap` for both zaps; `record-yield.mjs` adds `swaps` and `yield` sections to `deployments/anvil-fork-97-l4.json` |
| ASP | `./start-asp.sh` | unchanged |
| relayer | `./start-relayer.sh` | `gen-relayer-config.mjs` now adds the yield entries when the deployment record has a `yield` section (`YIELD=0` turns it off) |
| yield flow | `./node_modules/.bin/tsx yield-flow.ts` | **new** |
| regression | `./node_modules/.bin/tsx flow.ts` | unchanged (see "Regression" below) |

The swaps project's forge artifacts, cache and broadcast files are redirected to `.state/<NETWORK>/` (`FOUNDRY_OUT`, `FOUNDRY_CACHE_PATH`, `FOUNDRY_BROADCAST`). The yield script reuses the already built `packages/contracts/out` (forge also writes its "sensitive values" cache file under `packages/contracts/cache`, as it did on day 1).

## Addresses (fork `anvil-fork-97-l4`; core addresses equal the day-1 fork because the deployer nonce is the same)

| Contract | Address |
|---|---|
| PoolVault | `0x4e824723d59eB8392B577dc5114da4ddB46D59Fe` |
| Entrypoint | `0x03Fd87856Ee08E65852182877f667586E392bF6B` |
| PrivacyPoolRelay | `0xE3577ad752a752D910FDf157A483BCe0043E1729` |
| RelaySwaps | `0x9dc6aa43d342f8F2898ee0673410020Ff3f95341` |
| **ppWETH share (native stack)** | `0x3406996c6D760B6725cd13D769B3ff168Ccdfa37` |
| ppWETH zap | `0x3d930f5c6cD0F1A834574A74a5b8D303915ce03B` |
| **native PPRouter** | `0xBa0Add24bcc1cE96d00cC2239Dac973455eE90aC` |
| MockWETH9 (wrapped BNB) | `0xf8EB0aA702Fc1B07fFB6F37fB8c3b3878d98A726` |
| (unused) token stack: ppyUSDC / zap / router / yUSDC | `0x42bD69…E501` / `0x812c66…9972` / `0x0fc340…FCe6` / `0xc0A970…f76D` |

The upstream yield script always deploys both stacks (token and native). Twofold uses the native one only; the token stack is not in the relayer config (the relayer logs "ignoring" for its zap, harmless). A public deploy can drop it by running a trimmed copy of the script, which would save about 9 M gas.

## Deploy gas (fork)

| Part | Txs | Gas |
|---|---|---|
| core (`deploy.sh`) | 40 | 32,195,075 |
| swaps (RelaySwaps, mock router, executor, proxy, mUSD config) | 9 | 7,129,592 |
| yield (two stacks + 2 `approveZap`) | 20 | 23,376,428 |

Largest yield items: PPYieldTokenFactory 3.22 M, `createWrapper` 2.43 M, PPRouter 2.19 M, PPYieldTokenZap 1.10 M each stack. All tx hashes with gas: `infra/chain97/deployments/anvil-fork-97-l4.json` (`swaps.transactions`, `yield.transactions`). Public chain 97 at 0.1 gwei: roughly 30.5 M gas for swaps+yield, about 0.003 tBNB.

## Relayer config changes (rendered from `relayer.config.template.json` by `gen-relayer-config.mjs`)

- `relay_swaps_contract` = RelaySwaps (the relayer's yield boot reads `RelaySwaps.approvedZapList()`).
- `allowed_processors` = `[native PPRouter]`.
- two `supported_assets` entries added after BNB:
  - MockWETH9: `ticker "WETH"`, `quoter "Native"`, 18 decimals. The ticker must be `WETH`: the relayer treats a `weth` ticker as native and prices it 1:1 to gas (`isNativeToken`); here it is the wrapped BNB mock.
  - ppWETH share: `quoter "Underlying"`, `underlying` = MockWETH9, `zap` = ppWETH zap, 18 decimals.
- `fee_bps` and `flat_fee_amount` as before (10 bps, 21000 wei). No `ALLOW_MOCK_RATE_PROVIDER` needed (no `Mock` quoter is used).
- Boot log: `YieldDiscovery: chainId 97 publishes 1 yield wrapper(s): WETH->ppWETH via native PPRouter`; `/v1/details/evm/97` returns `yield[0]` with `ppToken`, `underlying`, `router`, `zap`.

## Yield flow (`yield-flow.ts`, run record `.state/anvil-fork-97-l4/yield-flow-*.json`)

Budget 0.05 BNB. Total 78.6 s, of which about 50 s is the two `anvil_mine 70` finality waits.

| Step | Result | Time | Proof | Tx (gas) |
|---|---|---|---|---|
| setup (relayer `/v1/details`, keys, session with `withYieldDeployments`) | ok; `yieldFor(share)` present | 1.4 s | | |
| 1. Alice registers keystore | ok | 2.0 s | | `0x993e0494…84fd4a` (192,432), `0x881f15d3…df97dbe` (50,693) |
| 2. yield deposit of native BNB: `sizeSharesForBudget` -> `prepareYieldDeposit` -> send `depositTx` (no approval txs, `msg.value` carries the BNB) | ok; 0.049999949999999998 ppWETH shielded for ≤ 0.05 BNB | 7.3 s | deposit **4.77 s** | `0x64090fd0…b84ea` (**718,910**) |
| 3. ASP approves label, root on-chain, note ACTIVE | ok | 24.3 s (finality mine) | | root `0x47f114b8…01b275e` (102,176) |
| 4. value note at share rate (`token.previewRedeem`) | 0.049999949999999998 BNB | 3 ms | | |
| 5. relayed yield withdrawal: `getWithdrawalQuote` with processor = router, `prepareYieldWithdrawRelay`, `relayWithdrawal` | ok; recipient (fresh) got **0.044999954999999998 BNB native** (floor 0.04454995545, quote equal to the payout); no WBNB held; tx.from = relayer; Alice nonce unchanged | 18.2 s | transact_1x1 **11.13 s** | `0x5d7bcb64…c181030` (**906,839**, `PPRouter.withdrawToUnderlying`) |
| 6. rescan after finality: note SPENT | ok | 25.2 s | | |

Compared with the plain native flow on day 1: deposit 493,477 gas / 1.85 s proof, relayed withdrawal 706,583 gas. Yield adds about 225 k gas to a deposit and about 200 k to a withdrawal. Proof times here are higher than day 1 because the machine was running other lanes at the same time.

## Do the SDK's yield flows need the ASP yield feeds?

**No.** Every HTTP request the SDK made during the whole run (recorded by a wrapping `HTTPClient`, in the run record's `aspRoutes`):

- `GET /97/public/event-snapshot/payload`
- `GET /97/public/note-events?since&until` (the mock ASP answers 501; the SDK falls back to the snapshot and on-chain logs, same as day 1)
- `GET /association-set/leaves`
- `GET /public-key`

Not requested: `/97/public/ppusdc-rate-history`, `/97/public/yield-deposits`. In SDK 1.1.0 they are read only by `YieldSessions.earned` (the "yield earned on this position" display, through `HttpASPDataProvider.getYieldRateSeries` / `getYieldDepositFacts`); `sizeSharesForBudget`, `prepareYieldDeposit`, `prepareYieldWithdrawRelay`, note valuation (`token.previewRedeem`, a live contract read) and discovery do not touch them. The mock ASP answers both with 404, and the SDK treats a first-page 404 as "feed not enabled" and returns `null`, so a UI that shows earned yield degrades to "no data" instead of failing. For L3: serve the two routes only if the app shows earned yield; with the mock Aave there is no real yield to report anyway.

## What is simulated

- The yield source: `MockAavePool` over MockWETH9. No market rate, no interest; the share price stays at 1:1 plus the factory seed unless someone donates to the mock pool. "Earned yield" in a demo would be fabricated, so do not show it as real.
- Wrapped BNB is `MockWETH9`, not WBNB.
- The relayer prices fees with its `Native` quoter (gas-based), no rate provider.
- Everything runs on an anvil fork of chain 97; timings include anvil's instant mining and a 70-block `anvil_mine` for finality. On public chain 97 the finality wait is real (about 45 s at 0.45 s blocks).

## Regression

`flow.ts` (the day-1 flow) was run against the same stack after the yield deploy and the extended relayer config: see the result line at the end of this section.

Result: all 8 steps passed (keystores, deposit, ASP approval, relayed transfer, discovery, relayed withdrawal, payment request, ragequit) in 198.8 s; run record `.state/anvil-fork-97-l4/flow-2026-12-18T08-49-42-924Z.json`.

## Open points

- The anvil fork of publicnode state is only valid for about 75 minutes; restart anvil and redeploy for a later run (`deploy.sh`, `deploy-yield.sh`, about 4 minutes).
- Public chain 97 not run; needs tBNB on the deployer (about 0.01 tBNB for core + swaps + yield at 0.1 gwei).
- Processes started by this lane (fork): anvil, relayer, ASP; PIDs in `.state/anvil-fork-97-l4/pids.txt`.
