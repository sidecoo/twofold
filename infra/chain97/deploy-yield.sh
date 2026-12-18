#!/usr/bin/env bash
# Deploys the native-mode yield stack on top of an existing core deployment (deploy.sh) and extends
# deployments/$NETWORK.json with `swaps` and `yield` sections.
#
#   1. upstream swaps DeployE2ELocalSwaps.s.sol:runLocal()  -> RelaySwaps (+ mock router/executor/mUSD);
#      the relayer's yield boot needs RelaySwaps.approvedZapList()
#   2. upstream contracts DeployE2ELocalYield.s.sol:run()   -> two stacks, unchanged: ppyUSDC over mock
#      yUSDC (token mode) and ppWETH over MockWETH9 (native mode; Twofold uses this one: mock WETH9 as
#      wrapped BNB, mock Aave pool, factory-seeded share, zap, native PPRouter)
#   3. RelaySwaps.approveZap(zap) for both zaps (deployer = RelaySwaps owner)
#
# All yield is simulated: MockAavePool pays no market yield, the share rate only moves if someone
# donates to the mock pool. Forge artifacts and broadcast files of the swaps project live under
# $STATE_DIR so lanes sharing the vendor tree never overwrite each other.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

[[ -f "$DEPLOYMENT_FILE" ]] || { echo "no core deployment at $DEPLOYMENT_FILE; run deploy.sh first" >&2; exit 1; }
POOL_ADDRESS="$(json_get "$DEPLOYMENT_FILE" contracts.poolVault)"
ENTRYPOINT_ADDRESS="$(json_get "$DEPLOYMENT_FILE" contracts.entrypoint)"
export POOL_ADDRESS ENTRYPOINT_ADDRESS

[[ "$NETWORK" == anvil* ]] || : "${GAS_PRICE_WEI:=100000000}"
GAS_ARGS=()
[[ -z "${GAS_PRICE_WEI:-}" ]] || GAS_ARGS=(--with-gas-price "$GAS_PRICE_WEI" --priority-gas-price "$GAS_PRICE_WEI")

started=$(date +%s)
BCAST="$STATE_DIR/broadcast"
SWAPS_LOG="$STATE_DIR/deploy-swaps.log"
YIELD_LOG="$STATE_DIR/deploy-yield.log"

# 1. RelaySwaps
(
  cd "$PP_MONOREPO/packages/swaps/contracts"
  FOUNDRY_OUT="$STATE_DIR/forge-out-swaps" FOUNDRY_CACHE_PATH="$STATE_DIR/forge-cache-swaps" \
  FOUNDRY_BROADCAST="$BCAST/swaps" PRIVATE_KEY="$(key_of DEPLOYER_PRIVATE_KEY)" \
    forge script script/DeployE2ELocalSwaps.s.sol --sig 'runLocal()' --rpc-url "$RPC_URL" \
    --broadcast --slow "${GAS_ARGS[@]}"
) 2>&1 | tee "$SWAPS_LOG"
[[ ${PIPESTATUS[0]} -eq 0 ]] || { echo "swaps deploy failed, see $SWAPS_LOG" >&2; exit 1; }

# 2. yield stacks
(
  cd "$PP_MONOREPO/packages/contracts"
  FOUNDRY_BROADCAST="$BCAST/yield" PRIVATE_KEY="$(key_of DEPLOYER_PRIVATE_KEY)" \
    forge script script/DeployE2ELocalYield.s.sol --sig 'run()' --rpc-url "$RPC_URL" \
    --broadcast --slow "${GAS_ARGS[@]}"
) 2>&1 | tee "$YIELD_LOG"
[[ ${PIPESTATUS[0]} -eq 0 ]] || { echo "yield deploy failed, see $YIELD_LOG" >&2; exit 1; }

# 3. approveZap for both zaps
RELAYSWAPS="$(grep -oE 'RELAYSWAPS 0x[0-9a-fA-F]{40}' "$SWAPS_LOG" | tail -1 | cut -d' ' -f2)"
: > "$STATE_DIR/approve-zap.txt"
for key in PPYIELDZAP NATIVEYIELDZAP; do
  zap="$(grep -oE "$key 0x[0-9a-fA-F]{40}" "$YIELD_LOG" | tail -1 | cut -d' ' -f2)"
  out="$(cast send "$RELAYSWAPS" 'approveZap(address)' "$zap" --private-key "$(key_of DEPLOYER_PRIVATE_KEY)" \
    --rpc-url "$RPC_URL" "${GAS_ARGS[@]}" --json)"
  echo "$key $zap $out" >> "$STATE_DIR/approve-zap.txt"
done

node "$CHAIN97_DIR/record-yield.mjs" \
  --deployment "$DEPLOYMENT_FILE" \
  --swaps-log "$SWAPS_LOG" --yield-log "$YIELD_LOG" \
  --swaps-broadcast "$BCAST/swaps/DeployE2ELocalSwaps.s.sol/$CHAIN_ID/runLocal-latest.json" \
  --yield-broadcast "$BCAST/yield/DeployE2ELocalYield.s.sol/$CHAIN_ID/run-latest.json" \
  --approve-zap "$STATE_DIR/approve-zap.txt" \
  --seconds "$(( $(date +%s) - started ))"
