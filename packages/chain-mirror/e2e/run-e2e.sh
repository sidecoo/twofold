#!/usr/bin/env bash
# End-to-end test of the chain mirror on a fresh chain-97 anvil fork (lane L2 ports):
#   anvil :8546 -> fund -> deploy (NETWORK=anvil-fork-97-l2) -> mock ASP :3201 -> relayer :3101
#   -> e2e/flow.ts --control (SDK default wiring, upstream recorded, record-only)
#   -> e2e/flow.ts --mirror  (ChainMirror injected; recorder fail-fast; equivalence, verify, tamper)
# Uses the infra/chain97 scripts read-only. Stops only the processes it started, by PID (tree).
# Logs: ${TWOFOLD_WORK_DIR:-.work/chain-mirror}/e2e-<time>/ ; run records: infra/chain97/.state/anvil-fork-97-l2/.
# Set PRIVACY_POOLS_MONOREPO=/path/to/privacy-pools-v2-monorepo if upstream contracts/relayer live outside .work/.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG="$(cd "$HERE/.." && pwd)"
REPO_ROOT="$(cd "$PKG/../.." && pwd)"
CHAIN97="$REPO_ROOT/infra/chain97"
WORK="${TWOFOLD_WORK_DIR:-$REPO_ROOT/.work/chain-mirror}"

export ANVIL_PORT=8546 RPC_URL=http://127.0.0.1:8546 RELAYER_PORT=3101 ASP_PORT=3201 NETWORK=anvil-fork-97-l2
export EPOCH_BLOCKS="${EPOCH_BLOCKS:-10000}"
MODES="${MODES:---control --mirror}"

LOGDIR="$WORK/e2e-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$LOGDIR"
echo "logs: $LOGDIR"

PIDS=()
stop_started() {
    for pid in "${PIDS[@]}"; do
        local winpid
        winpid="$(cat "/proc/$pid/winpid" 2>/dev/null || true)"
        if [[ -n "$winpid" ]]; then
            taskkill //PID "$winpid" //T //F > /dev/null 2>&1 || true
        else
            kill "$pid" 2> /dev/null || true
        fi
    done
}
trap stop_started EXIT

rpc_up() {
    curl -sf -X POST -H 'content-type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' "$RPC_URL" > /dev/null
}

if rpc_up; then
    echo "something already answers on $RPC_URL; refusing to share it" >&2
    exit 1
fi

"$CHAIN97/anvil-fork.sh" > "$LOGDIR/anvil.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 120); do rpc_up && break; sleep 1; done
rpc_up || { echo "anvil did not come up" >&2; exit 1; }
echo "anvil up (pid ${PIDS[-1]})"

"$CHAIN97/fund-fork.sh" > "$LOGDIR/fund.log" 2>&1
"$CHAIN97/deploy.sh" > "$LOGDIR/deploy.log" 2>&1 || { echo "deploy failed, see $LOGDIR/deploy.log" >&2; exit 1; }
DEPLOYMENT="$CHAIN97/deployments/$NETWORK.json"

# The forge broadcast file is shared by every lane's deploy: check the record belongs to this fork.
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const call = (m, p) => fetch(process.argv[2], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: m, params: p }) }).then((r) => r.json()).then((j) => j.result);
(async () => {
  const code = await call("eth_getCode", [d.contracts.poolVault, "latest"]);
  const before = await call("eth_getCode", [d.contracts.poolVault, "0x" + (d.deploymentBlock - 1).toString(16)]);
  if (!code || code === "0x") throw new Error("no PoolVault code on this fork");
  if (before && before !== "0x") throw new Error("PoolVault already had code before the recorded deploy block");
  console.log(`deployment ok: pool ${d.contracts.poolVault}, deploy block ${d.deploymentBlock}`);
})().catch((e) => { console.error(e.message); process.exit(1); });
' "$DEPLOYMENT" "$RPC_URL"

"$CHAIN97/start-asp.sh" > "$LOGDIR/asp.log" 2>&1 &
PIDS+=($!)
"$CHAIN97/start-relayer.sh" > "$LOGDIR/relayer.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 180); do
    curl -sf -o /dev/null "http://127.0.0.1:$ASP_PORT/admin/state" && curl -sf -o /dev/null "http://127.0.0.1:$RELAYER_PORT/v1/details/evm/97" && break
    sleep 1
done
curl -sf -o /dev/null "http://127.0.0.1:$ASP_PORT/admin/state" || { echo "ASP did not come up" >&2; exit 1; }
curl -sf -o /dev/null "http://127.0.0.1:$RELAYER_PORT/v1/details/evm/97" || { echo "relayer did not come up" >&2; exit 1; }
echo "ASP and relayer up"

status=0
cd "$PKG"
for mode in $MODES; do
    echo "== flow $mode"
    if ./node_modules/.bin/tsx e2e/flow.ts "$mode" > "$LOGDIR/flow${mode}.log" 2>&1; then
        echo "flow $mode passed"
    else
        echo "flow $mode FAILED (see $LOGDIR/flow${mode}.log)"
        status=1
    fi
    grep -E "<< |!! |equivalence:|snapshot:|recorder:|run record:" "$LOGDIR/flow${mode}.log" || true
done
exit $status
