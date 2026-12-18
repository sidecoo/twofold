#!/usr/bin/env bash
# Local fork only: gives DEPLOYER, RELAYER, ALICE and BOB 100 BNB each with anvil_setBalance.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

WEI_100="0x56bc75e2d63100000"
for who in DEPLOYER RELAYER ALICE BOB; do
  addr="$(key_of "${who}_ADDRESS")"
  rpc anvil_setBalance "[\"$addr\",\"$WEI_100\"]" > /dev/null
  echo "$who $addr $(cast balance --ether "$addr" --rpc-url "$RPC_URL") BNB"
done
