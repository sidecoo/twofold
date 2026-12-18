#!/usr/bin/env bash
# Day-1 flow (infra/chain97/flow.ts, unmodified) against this ASP on a chain-97 fork.
#
# Needs, already running: anvil fork (infra/chain97/anvil-fork.sh), deployment record, relayer.
# Lane L3 ports: ANVIL_PORT=8547 RELAYER_PORT=3102 ASP_PORT=3202 NETWORK=anvil-fork-97-l3.
#
#   ./scripts/e2e-day1.sh            starts a 1 block/s miner and the ASP, runs the flow, stops what it started
#
# Writes logs under ${TWOFOLD_WORK_DIR:-.work/asp-e2e}. Keys are loaded from files at runtime, never printed.
# Optional env: PRIVACY_POOLS_MONOREPO, TWOFOLD_WORK_DIR, TWOFOLD_SECRETS_DIR, ADMIN_TOKEN.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TWOFOLD="$(cd "$HERE/../.." && pwd)"
CHAIN97="$TWOFOLD/infra/chain97"
WORK="${TWOFOLD_WORK_DIR:-$TWOFOLD/.work/asp-e2e}"
SECRETS_DIR="${TWOFOLD_SECRETS_DIR:-$TWOFOLD/.work/secrets}"
mkdir -p "$WORK" "$SECRETS_DIR/asp"

export ANVIL_PORT="${ANVIL_PORT:-8547}" RELAYER_PORT="${RELAYER_PORT:-3102}" ASP_PORT="${ASP_PORT:-3202}" NETWORK="${NETWORK:-anvil-fork-97-l3}"
export RPC_URL="${RPC_URL:-http://127.0.0.1:$ANVIL_PORT}"
export ASP_KEY_FILE="${ASP_KEY_FILE:-$SECRETS_DIR/asp/asp.key}"
export POSTMAN_KEY_FILE="${POSTMAN_KEY_FILE:-$SECRETS_DIR/chain97-keys.env}"   # DEPLOYER holds POSTMAN_ROLE on this deployment
export DATA_DIR="${DATA_DIR:-$WORK/data-$NETWORK}"
export BATCH_MODE=manual ADMIN_ENABLED=1 ADMIN_TOKEN="${ADMIN_TOKEN:-local-asp-e2e-admin-token-0123456}" EPOCH_BLOCKS="${EPOCH_BLOCKS:-10000}" MIN_CONFIRMATIONS="${MIN_CONFIRMATIONS:-15}"

[[ -f "$ASP_KEY_FILE" ]] || (cd "$HERE" && node scripts/gen-keys.mjs "$ASP_KEY_FILE")

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT

(cd "$HERE" && exec node scripts/mine.mjs "$RPC_URL") > "$WORK/miner.log" 2>&1 &
pids+=($!)
(cd "$HERE" && exec ./node_modules/.bin/tsx src/main.ts) > "$WORK/asp-e2e.log" 2>&1 &
ASP_PID=$!
pids+=($ASP_PID)
echo "$ASP_PID" > "$WORK/asp.pid"

for i in $(seq 1 120); do curl -sf "http://127.0.0.1:$ASP_PORT/health" > /dev/null && break; sleep 1; done
curl -s "http://127.0.0.1:$ASP_PORT/health"; echo

cd "$CHAIN97"
./node_modules/.bin/tsx flow.ts 2>&1 | tee "$WORK/flow-l3.log"
