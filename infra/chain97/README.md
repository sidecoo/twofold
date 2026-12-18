# Privacy Pools v2 on BSC testnet (chain 97)

Self-hosted Privacy Pools v2 stack for Twofold: contracts, relayer and ASP from
[`0xbow-io/privacy-pools-v2-monorepo`](https://github.com/0xbow-io/privacy-pools-v2-monorepo),
client side with the published SDK `@0xbow/privacy-pools-v2-sdk@1.1.0`.

Every script reads `RPC_URL` and `NETWORK`, so the same commands run against a local anvil fork
(`NETWORK=anvil-fork-97`, default) and public BSC testnet (`NETWORK=bsc-testnet`).
Keys come from `KEYS_FILE` (default `../secrets/chain97-keys.env`, outside the repo); private keys
are passed to one child process at a time and never written into the repo or logs.

## Prerequisites

- `PP_MONOREPO` checkout (default `../vendor/privacy-pools-v2-monorepo`) with `pnpm install`,
  `forge build`, the relayer's workspace deps and `nest build` done, and circuit artifacts
  (`packages/circuits/build`) pulled from LFS. On Windows, `packages/contracts/lib/lean-imt` is a git
  symlink: replace the checked-out text file with a junction to `node_modules/@zk-kit/lean-imt.sol`.
- `npm install` in this folder (SDK 1.1.0, viem, tsx).

## Commands (one per piece)

| Step | Command | Notes |
|---|---|---|
| local chain | `./anvil-fork.sh` | foreground; fork of chain 97 via publicnode |
| fund keys (fork only) | `./fund-fork.sh` | 100 BNB each with `anvil_setBalance` |
| deploy | `./deploy.sh` | upstream `DeployE2ELocal.s.sol:runLocal()`, writes `deployments/$NETWORK.json` |
| ASP | `./start-asp.sh` | foreground, `:3001`, admin API `POST /admin/approve-label` |
| relayer | `./start-relayer.sh` | foreground, `:3000`, renders `.state/$NETWORK/relayer.config.json` from `relayer.config.template.json` |
| yield stack | `./deploy-yield.sh` | after `deploy.sh`: upstream swaps deploy (RelaySwaps) + `DeployE2ELocalYield` (native-mode ppWETH over mock WETH9 and mock Aave, plus a token-mode ppyUSDC stack) + `approveZap`; extends the deployment record with `swaps` and `yield`; the next `start-relayer.sh` then publishes the share (`YIELD=0` to leave it out) |
| yield flow | `./node_modules/.bin/tsx yield-flow.ts` | native BNB yield deposit, ASP approval, relayed yield withdrawal back to native BNB; records every ASP request in `.state/$NETWORK/` |
| flow | `./node_modules/.bin/tsx flow.ts` | register, deposit, approve, relayed transfer, discover, relayed withdraw, payment request, ragequit; run record in `.state/$NETWORK/` |

Public testnet (DEPLOYER needs ≥ 0.05 tBNB; deploy first so the addresses match the fork rehearsal):

```bash
export NETWORK=bsc-testnet RPC_URL=https://bsc-testnet-rpc.publicnode.com LOGS_CHUNK=10000
DRY_RUN=1 ./deploy.sh                      # optional: simulate, prints gas (~0.0042 tBNB)
./deploy.sh                                # pins 0.1 gwei off-fork
./node_modules/.bin/tsx distribute.ts      # tops up RELAYER / ALICE / BOB from DEPLOYER
./start-asp.sh    # own terminal / service
./start-relayer.sh  # own terminal / service
./node_modules/.bin/tsx flow.ts            # deposit defaults to 0.01 tBNB off-fork
```

`probe-getlogs.ts` checks the `eth_getLogs` range limits of the public RPCs (read-only).

Several forks side by side: set `ANVIL_PORT`, `RPC_URL`, `RELAYER_PORT`, `ASP_PORT` and a distinct `NETWORK` (state, deployment record and forge broadcast files are per network).

Verification records: `docs/verify/DAY1-PP-CHAIN97.md`, `docs/verify/L4-YIELD.md` (yield).
