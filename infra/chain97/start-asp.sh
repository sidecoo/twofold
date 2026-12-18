#!/usr/bin/env bash
# Runs the mock ASP (foreground) for deployments/$NETWORK.json on ASP_PORT. See asp.ts.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
cd "$CHAIN97_DIR"
exec ./node_modules/.bin/tsx asp.ts
