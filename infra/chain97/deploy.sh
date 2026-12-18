#!/usr/bin/env bash
# Deploys the Privacy Pools v2 core stack to RPC_URL with the DEPLOYER key and writes
# deployments/$NETWORK.json (addresses, deploy block, tx hashes).
#
# Uses upstream DeployE2ELocal.s.sol:runLocal() unchanged: it builds its SystemConfig locally (every
# role = deployer, so the deployer is also the ASP postman), never reads the per-chain registries,
# reuses the canonical ERC-5564 Announcer when it has code (it does on chain 97) and has no chain-id
# assertion on that path. PoseidonT3/T4 are linked at their canonical CREATE2 addresses (present on
# chain 97). Native BNB is enabled on the Entrypoint (minAmount 1 wei, vetting fee 0).
#
# DRY_RUN=1 simulates against RPC_URL without broadcasting (prints gas and cost, writes nothing).
# GAS_PRICE_WEI (default 0.1 gwei off-fork): forge's own fee estimate on chain 97 is 1 wei (base fee 0),
# below what BSC validators accept, so public deploys pin the price explicitly.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

CONTRACTS_DIR="$PP_MONOREPO/packages/contracts"
# Per-network broadcast dir: lanes sharing the vendor tree must not overwrite each other's runLocal-latest.json.
export FOUNDRY_BROADCAST="$STATE_DIR/broadcast/core"
LOG="$STATE_DIR/deploy.log"

BROADCAST_ARGS=(--broadcast --slow)
[[ -z "${DRY_RUN:-}" ]] || BROADCAST_ARGS=()
[[ "$NETWORK" == anvil* ]] || : "${GAS_PRICE_WEI:=100000000}"
GAS_ARGS=()
[[ -z "${GAS_PRICE_WEI:-}" ]] || GAS_ARGS=(--with-gas-price "$GAS_PRICE_WEI" --priority-gas-price "$GAS_PRICE_WEI")

started=$(date +%s)
(
  cd "$CONTRACTS_DIR"
  PRIVATE_KEY="$(key_of DEPLOYER_PRIVATE_KEY)" forge script script/DeployE2ELocal.s.sol \
    --sig 'runLocal()' \
    --rpc-url "$RPC_URL" \
    "${BROADCAST_ARGS[@]}" "${GAS_ARGS[@]}" \
    --libraries poseidon-solidity/PoseidonT3.sol:PoseidonT3:0x3333333C0A88F9BE4fd23ed0536F9B6c427e3B93 \
    --libraries poseidon-solidity/PoseidonT4.sol:PoseidonT4:0x4443338EF595F44e0121df4C21102677B142ECF0 \
    ${FORGE_EXTRA_ARGS:-}
) 2>&1 | tee "$LOG"
status=${PIPESTATUS[0]}
[[ $status -eq 0 ]] || { echo "forge script failed ($status), see $LOG" >&2; exit "$status"; }
[[ -z "${DRY_RUN:-}" ]] || exit 0

node "$CHAIN97_DIR/record-deployment.mjs" \
  --log "$LOG" \
  --broadcast "$FOUNDRY_BROADCAST/DeployE2ELocal.s.sol/$CHAIN_ID/runLocal-latest.json" \
  --out "$DEPLOYMENT_FILE" \
  --network "$NETWORK" \
  --chain-id "$CHAIN_ID" \
  --seconds "$(( $(date +%s) - started ))"
