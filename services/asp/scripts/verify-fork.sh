#!/usr/bin/env bash
# Runs after e2e-day1.sh on the same fork: restart persistence, endpoint behaviour, memory, and rules R2/R3
# on the real chain history (two fresh ASP instances that re-index from the deploy block).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TWOFOLD="$(cd "$HERE/../.." && pwd)"
WORK="${TWOFOLD_WORK_DIR:-$TWOFOLD/.work/asp-e2e}"
SECRETS_DIR="${TWOFOLD_SECRETS_DIR:-$TWOFOLD/.work/secrets}"
mkdir -p "$WORK"

export ANVIL_PORT="${ANVIL_PORT:-8547}" ASP_PORT="${ASP_PORT:-3202}" NETWORK="${NETWORK:-anvil-fork-97-l3}"
export RPC_URL="http://127.0.0.1:$ANVIL_PORT"
source "$TWOFOLD/infra/chain97/common.sh"   # KEYS_FILE key_of json_get
export ASP_KEY_FILE="${ASP_KEY_FILE:-$SECRETS_DIR/asp/asp.key}" POSTMAN_KEY_FILE="${POSTMAN_KEY_FILE:-$KEYS_FILE}"
export BATCH_MODE=manual ADMIN_ENABLED=1 ADMIN_TOKEN="${ADMIN_TOKEN:-local-asp-e2e-admin-token-0123456}" EPOCH_BLOCKS="${EPOCH_BLOCKS:-10000}" MIN_CONFIRMATIONS=15
BASE="http://127.0.0.1:$ASP_PORT"
REG="$(json_get "$DEPLOYMENT_FILE" contracts.aspRegistry)"
ENTRY="$(json_get "$DEPLOYMENT_FILE" contracts.entrypoint)"
ALICE="$(key_of ALICE_ADDRESS)"
NATIVE=0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE

pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT
(cd "$HERE" && exec node scripts/mine.mjs "$RPC_URL") > "$WORK/miner2.log" 2>&1 &
pids+=($!)

asp_start() { # data-dir log [extra env...]
  local dir="$1" log="$2"; shift 2
  (cd "$HERE" && env DATA_DIR="$dir" "$@" ./node_modules/.bin/tsx src/main.ts) > "$log" 2>&1 &
  ASP_PID=$!
  for i in $(seq 1 120); do curl -sf "$BASE/health" > /dev/null && return 0; sleep 1; done
  echo "ASP did not start"; return 1
}
asp_stop() { # kill the listener on ASP_PORT (the node process tsx started) and the wrapper
  local pid
  pid="$(netstat -ano | grep -E "127.0.0.1:$ASP_PORT .*LISTENING" | awk '{print $NF}' | head -n1 || true)"
  [[ -z "$pid" ]] || taskkill //PID "$pid" //F > /dev/null 2>&1 || true
  kill "$ASP_PID" 2>/dev/null || true
  sleep 2
}
rss_mb() {
  local pid
  pid="$(netstat -ano | grep -E "127.0.0.1:$ASP_PORT .*LISTENING" | awk '{print $NF}' | head -n1)"
  powershell.exe -NoProfile -Command "[math]::Round((Get-Process -Id $pid).WorkingSet64/1MB)" | tr -d '\r'
}
jq_() { node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(eval(process.argv[1]))' "$1"; }

echo "== A. restart persistence (data dir of the day-1 run)"
D1="$WORK/data-$NETWORK"
before_root="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).publishedRoot)' "$D1/asp-state.json")"
before_leaves="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).leaves.join(","))' "$D1/asp-state.json")"
before_log="$(wc -l < "$D1/decisions.jsonl")"
asp_start "$D1" "$WORK/asp-restart.log"
after_root="$(curl -s "$BASE/association-set/root" | jq_ 'j.root')"
after_leaves="$(curl -s "$BASE/association-set/leaves" | jq_ 'j.leaves.join(",")')"
chain_root="$(cast call "$REG" 'latestASPRoot()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}')"
echo "root before=$before_root after=$after_root chain=$chain_root"
[[ "$before_root" == "$after_root" && "$after_root" == "$chain_root" ]] && echo "PASS root persisted and equals the registry root" || echo "FAIL root"
[[ "$before_leaves" == "$after_leaves" && -n "$after_leaves" ]] && echo "PASS leaves persisted ($(echo "$after_leaves" | tr ',' '\n' | wc -l))" || echo "FAIL leaves"
echo "decision log lines before=$before_log after=$(wc -l < "$D1/decisions.jsonl")"
curl -s "$BASE/decisions"; echo
echo "== B. endpoints"
for p in "/labels/123456789/status" "/97/public/note-events?since=1001&until=1999" "/97/public/note-events?since=1000&until=1000" "/97/public/note-events?since=1000&until=1999" "/97/public/note-events" "/health" "/rules"; do
  printf '%s -> ' "$p"; curl -s -o /dev/null -w '%{http_code}\n' "$BASE$p"
done
snap="$(curl -s "$BASE/97/public/event-snapshot/payload?entrypoint=$ENTRY")"
echo "$snap" | jq_ '"snapshotBlock="+j.snapshotBlockNumber+" deposits="+j.deposits.length+" transacts="+j.transacts.length+" ragequits="+j.ragequits.length+" leaves="+j.leaves.length+" keystoreLeaves="+j.keystoreLeaves.length'
echo "== C. memory"
echo "RSS after restart + snapshot: $(rss_mb) MB"
asp_stop

echo "== D. rule R2 (denylist = Alice) on a fresh index"
asp_start "$WORK/data-r2" "$WORK/asp-r2.log" DENYLIST="$ALICE"
sleep 25; curl -s -X POST "$BASE/admin/run-batch"; echo
curl -s "$BASE/decisions"; echo
curl -s "$BASE/association-set/leaves"; echo
echo "RSS: $(rss_mb) MB"
asp_stop

echo "== E. rule R3 (pool minimum raised to 0.05 BNB on this fork) on a fresh index"
cast send --private-key "$(key_of DEPLOYER_PRIVATE_KEY)" "$ENTRY" 'setAssetConfiguration(address,(bool,uint256,uint256,uint256))' "$NATIVE" \
  '(true,50000000000000000,0,115792089237316195423570985008687907853269984665640564039457584007913129639935)' --rpc-url "$RPC_URL" > /dev/null
echo "minAmount now: $(cast call "$ENTRY" 'assets(address)((bool,uint256,uint256,uint256))' "$NATIVE" --rpc-url "$RPC_URL" | head -n1)"
asp_start "$WORK/data-r3" "$WORK/asp-r3.log"
sleep 25; curl -s -X POST "$BASE/admin/run-batch"; echo
curl -s "$BASE/decisions"; echo
echo "registry root: $(cast call "$REG" 'latestASPRoot()(uint256)' --rpc-url "$RPC_URL" | awk '{print $1}') served: $(curl -s "$BASE/association-set/root")"
echo "RSS: $(rss_mb) MB"
asp_stop
echo done
