#!/usr/bin/env bash
# Runs the full integration e2e suite on an isolated chain-97 anvil fork:
#   ports: anvil 8549, relayer 3104, Twofold ASP 3204, NETWORK=anvil-fork-97-i1
#   optional env: PRIVACY_POOLS_MONOREPO=/path/to/privacy-pools-v2-monorepo, TWOFOLD_WORK_DIR, TWOFOLD_SECRETS_DIR
# Starts only its own services, records every PID, and stops all of them by PID on exit.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="$(cd "$HERE/.." && pwd)"
TWOFOLD="$(cd "$CORE_DIR/../.." && pwd)"
CHAIN97="$TWOFOLD/infra/chain97"
ASP_DIR="$TWOFOLD/services/asp"

export ANVIL_PORT="${ANVIL_PORT:-8549}"
export RELAYER_PORT="${RELAYER_PORT:-3104}"
export ASP_PORT="${ASP_PORT:-3204}"
export NETWORK="${NETWORK:-anvil-fork-97-i1}"
export RPC_URL="http://127.0.0.1:$ANVIL_PORT"
export ASP_URL="http://127.0.0.1:$ASP_PORT"
export RELAYER_URL="http://127.0.0.1:$RELAYER_PORT"
export EPOCH_BLOCKS="${EPOCH_BLOCKS:-10000}"

STATE_DIR="$CHAIN97/.state/$NETWORK"
WORK_DIR="${TWOFOLD_WORK_DIR:-$TWOFOLD/.work/fork-e2e}"
SECRETS_DIR="${TWOFOLD_SECRETS_DIR:-$TWOFOLD/.work/secrets}"
mkdir -p "$STATE_DIR" "$WORK_DIR" "$SECRETS_DIR/asp"

PIDS_FILE="$STATE_DIR/pids.txt"
: > "$PIDS_FILE"
pids=()

cleanup() {
  local rc=$?
  echo "[run-fork] stopping started processes by PID..."
  for p in "${pids[@]}"; do
    if kill -0 "$p" 2>/dev/null; then
      kill "$p" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  echo "[run-fork] cleanup complete (exit $rc)"
}
trap cleanup EXIT

start_bg() {
  local name="$1" log_file="$2"
  shift 2
  "$@" > "$log_file" 2>&1 &
  local pid=$!
  pids+=("$pid")
  echo "$name=$pid" >> "$PIDS_FILE"
  echo "[run-fork] started $name pid=$pid log=$log_file"
}

wait_rpc() {
  for _ in $(seq 1 120); do
    if curl -sf -X POST -H 'content-type: application/json' \
      --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC_URL" > /dev/null; then
      return 0
    fi
    sleep 1
  done
  echo "[run-fork] timed out waiting for anvil at $RPC_URL" >&2
  return 1
}

wait_http() {
  local url="$1" tries="${2:-120}"
  for _ in $(seq 1 "$tries"); do
    if curl -sf -o /dev/null "$url"; then
      return 0
    fi
    sleep 1
  done
  echo "[run-fork] timed out waiting for $url" >&2
  return 1
}

echo "[run-fork] 1. starting anvil fork on :$ANVIL_PORT..."
start_bg anvil "$WORK_DIR/anvil.log" bash "$CHAIN97/anvil-fork.sh"
wait_rpc

echo "[run-fork] 2. funding fork accounts..."
bash "$CHAIN97/fund-fork.sh"

echo "[run-fork] 3. deploying core contracts..."
bash "$CHAIN97/deploy.sh"

echo "[run-fork] 4. deploying swaps + yield contracts..."
bash "$CHAIN97/deploy-yield.sh"

echo "[run-fork] 5. starting Twofold ASP on :$ASP_PORT..."
export ASP_KEY_FILE="${ASP_KEY_FILE:-$SECRETS_DIR/asp/asp.key}"
export POSTMAN_KEY_FILE="${POSTMAN_KEY_FILE:-$SECRETS_DIR/chain97-keys.env}"
export DATA_DIR="$WORK_DIR/asp-data-$NETWORK"
rm -rf "$DATA_DIR"
mkdir -p "$DATA_DIR"
[[ -f "$ASP_KEY_FILE" ]] || (cd "$ASP_DIR" && node scripts/gen-keys.mjs "$ASP_KEY_FILE")

export ADMIN_TOKEN="${ADMIN_TOKEN:-fork-local-admin-token-0123456789}"
start_bg asp "$WORK_DIR/asp.log" bash -c "cd '$ASP_DIR' && BATCH_MODE=manual ADMIN_ENABLED=1 ADMIN_TOKEN='$ADMIN_TOKEN' INDEX_CONFIRMATIONS=2 EPOCH_BLOCKS=$EPOCH_BLOCKS MIN_CONFIRMATIONS=1 ASP_PORT=$ASP_PORT RPC_URL=$RPC_URL NETWORK=$NETWORK exec ./node_modules/.bin/tsx src/main.ts"
wait_http "$ASP_URL/health" 120

echo "[run-fork] 6. starting relayer on :$RELAYER_PORT..."
start_bg relayer "$WORK_DIR/relayer.log" bash "$CHAIN97/start-relayer.sh"
wait_http "$RELAYER_URL/v1/details/evm/97" 120

echo "[run-fork] 7. running I1 full fork e2e suite..."
cd "$CORE_DIR"
./node_modules/.bin/tsx e2e/fork-e2e.ts 2>&1 | tee "$WORK_DIR/i1-fork-e2e.log"
