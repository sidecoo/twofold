#!/usr/bin/env bash
# Runs anvil (foreground) as a fork of BSC testnet with chain id 97, then exits when anvil does.
#   FORK_URL    upstream to fork (default publicnode; it keeps ~10,000 blocks of state, so a fork
#               older than ~75 min starts failing lazy state reads — restart it for a new run)
#   ANVIL_PORT  local port (default 8545)
# Fund the test keys afterwards with ./fund-fork.sh.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

: "${FORK_URL:=https://bsc-testnet-rpc.publicnode.com}"
: "${ANVIL_PORT:=8545}"

exec anvil \
  --fork-url "$FORK_URL" \
  --chain-id "$CHAIN_ID" \
  --port "$ANVIL_PORT" \
  --host 127.0.0.1 \
  --no-rate-limit \
  --retries 10 \
  --timeout 60000 \
  ${FORK_BLOCK:+--fork-block-number "$FORK_BLOCK"}
