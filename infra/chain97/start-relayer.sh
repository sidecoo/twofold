#!/usr/bin/env bash
# Renders the relayer config for deployments/$NETWORK.json and runs the upstream NestJS relayer
# (packages/relayer/relayer, built with `nest build`) in the foreground on RELAYER_PORT.
# Signer = RELAYER key, passed only through SIGNER_PRIVATE_KEY_EVM_<chainId>. Native BNB only.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

[[ -f "$DEPLOYMENT_FILE" ]] || { echo "no deployment record at $DEPLOYMENT_FILE; run deploy.sh first" >&2; exit 1; }
node "$CHAIN97_DIR/gen-relayer-config.mjs"

RELAYER_DIR="$PP_MONOREPO/packages/relayer/relayer"
[[ -f "$RELAYER_DIR/dist/main.js" ]] || { echo "relayer not built: (cd $RELAYER_DIR && pnpm exec nest build)" >&2; exit 1; }

cd "$RELAYER_DIR"
export CONFIG_PATH="$STATE_DIR/relayer.config.json"
export PORT="$RELAYER_PORT"
export RELAYER_ALERTS_DISABLED=true
export "SIGNER_PRIVATE_KEY_EVM_${CHAIN_ID}=$(key_of RELAYER_PRIVATE_KEY)"
exec node dist/main.js
