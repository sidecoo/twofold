# Shared settings for the chain-97 scripts. Source it, do not run it.
#
# Every script is parameterized by RPC_URL and NETWORK, so the same commands run against a local
# anvil fork (NETWORK=anvil-fork-97, the default) and public BSC testnet (NETWORK=bsc-testnet).
#
#   RPC_URL       JSON-RPC endpoint the scripts talk to          (default http://127.0.0.1:8545)
#   NETWORK       name of the deployment record and state dir    (default anvil-fork-97)
#   KEYS_FILE     dotenv with DEPLOYER/RELAYER/ALICE/BOB _ADDRESS and _PRIVATE_KEY (outside the repo)
#   PP_MONOREPO   checkout of 0xbow-io/privacy-pools-v2-monorepo (contracts, relayer, mock-asp, circuits)
#
# Private keys are read one at a time with `key_of` and handed to a single child process through
# its environment. They are never echoed, logged or written into a file inside the repo.

set -euo pipefail

CHAIN97_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$CHAIN97_DIR/../.." && pwd)"

: "${RPC_URL:=http://127.0.0.1:8545}"
: "${NETWORK:=anvil-fork-97}"
: "${CHAIN_ID:=97}"
: "${KEYS_FILE:=$REPO_ROOT/.work/secrets/chain97-keys.env}"
: "${PP_MONOREPO:=${PRIVACY_POOLS_MONOREPO:-$REPO_ROOT/.work/privacy-pools-v2-monorepo}}"
: "${ASP_PORT:=3001}"
: "${RELAYER_PORT:=3000}"

DEPLOYMENT_FILE="$CHAIN97_DIR/deployments/$NETWORK.json"
STATE_DIR="$CHAIN97_DIR/.state/$NETWORK"
mkdir -p "$STATE_DIR" "$CHAIN97_DIR/deployments"

export RPC_URL NETWORK CHAIN_ID KEYS_FILE PP_MONOREPO ASP_PORT RELAYER_PORT DEPLOYMENT_FILE STATE_DIR

# key_of NAME -> value of NAME in KEYS_FILE (no export, no echo to logs).
key_of() {
  local value
  value="$(grep -E "^$1=" "$KEYS_FILE" | head -n1 | cut -d= -f2- | tr -d '\r')"
  [[ -n "$value" ]] || { echo "missing $1 in $KEYS_FILE" >&2; return 1; }
  printf '%s' "$value"
}

# json_get FILE PATH -> value at a dotted path of a JSON file (node, no jq dependency).
json_get() {
  node -e 'const v = process.argv[2].split(".").reduce((o, k) => o?.[k], JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))); if (v === undefined) process.exit(1); console.log(v);' "$1" "$2"
}

# rpc METHOD PARAMS_JSON -> JSON-RPC result against RPC_URL.
rpc() {
  curl -sf -X POST -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":$2}" "$RPC_URL"
}

# wait_http URL [SECONDS] -> 0 once URL answers 2xx.
wait_http() {
  local url="$1" tries="${2:-120}"
  for ((i = 0; i < tries; i++)); do
    curl -sf -o /dev/null "$url" && return 0
    sleep 1
  done
  echo "timed out waiting for $url" >&2
  return 1
}
