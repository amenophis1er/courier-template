#!/usr/bin/env bash
# Runs the TypeScript SDK (../ownsend-node) against this Worker's real server in the test harness. Not part of npm test:
# it needs the sibling checkout. The copies under test/ are git-ignored and removed afterwards.
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="${OWNSEND_NODE_DIR:-../ownsend-node}"
[ -f "$sdk/src/index.ts" ] || { echo "no SDK at $sdk (set OWNSEND_NODE_DIR)" >&2; exit 1; }
cp "$sdk/src/index.ts" test/sdk-contract-sdk.ts
cp scripts/sdk-contract/contract.sdk.ts test/sdk-contract.test.ts
trap 'rm -f test/sdk-contract-sdk.ts test/sdk-contract.test.ts' EXIT
npx vitest run test/sdk-contract.test.ts
