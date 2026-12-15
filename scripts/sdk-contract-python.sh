#!/usr/bin/env bash
# Runs the Python SDK (../ownsend-python) against this Worker's real server, over HTTP on this machine: `wrangler dev`
# serves scripts/sdk-contract/python/worker.ts (the Worker, a seed route and answers for Cloudflare's API) from an empty
# state directory, then pytest runs the contract test and the SDK's own end-to-end tests against it. Not part of npm
# test: it needs the sibling checkout with its virtualenv (python -m venv .venv && .venv/bin/pip install -e '.[dev]').
set -euo pipefail
cd "$(dirname "$0")/.."
sdk="${OWNSEND_PYTHON_DIR:-../ownsend-python}"
[ -f "$sdk/src/ownsend/__init__.py" ] || { echo "no SDK at $sdk (set OWNSEND_PYTHON_DIR)" >&2; exit 1; }
sdk=$(cd "$sdk" && pwd)
py="${OWNSEND_PYTHON:-$sdk/.venv/bin/python}"
[ -x "$py" ] || { echo "no Python at $py: make the SDK's virtualenv, or set OWNSEND_PYTHON" >&2; exit 1; }
port="${OWNSEND_CONTRACT_PORT:-8793}"
cfg=scripts/sdk-contract/python/wrangler.jsonc
state=$(mktemp -d)
pid=""
trap '[ -z "$pid" ] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }; rm -rf "$state"' EXIT
trap 'exit 130' INT TERM
base="http://127.0.0.1:$port"
# Something already answering there would be tested in place of this checkout.
if curl -sS -m 2 -o /dev/null "$base/healthz" 2>/dev/null; then echo "port $port is in use: stop what listens there, or set OWNSEND_CONTRACT_PORT" >&2; exit 1; fi

npx wrangler d1 migrations apply DB --local --persist-to "$state" -c "$cfg" >"$state/migrate.log" 2>&1 </dev/null || { cat "$state/migrate.log" >&2; exit 1; }
npx wrangler dev -c "$cfg" --local --ip 127.0.0.1 --port "$port" --persist-to "$state" --show-interactive-dev-session=false >"$state/dev.log" 2>&1 </dev/null &
pid=$!
for _ in $(seq 1 120); do
  kill -0 "$pid" 2>/dev/null || { cat "$state/dev.log" >&2; echo "wrangler dev stopped" >&2; exit 1; }
  curl -fsS -m 2 -o /dev/null "$base/healthz" 2>/dev/null && break
  sleep 0.5
done
curl -fsS -m 5 -o /dev/null "$base/healthz" || { cat "$state/dev.log" >&2; echo "no answer on $base" >&2; exit 1; }
kill -0 "$pid" 2>/dev/null || { cat "$state/dev.log" >&2; echo "wrangler dev stopped" >&2; exit 1; }

seed=$(curl -sS -m 30 -X POST "$base/__contract/seed") || { cat "$state/dev.log" >&2; exit 1; }
case "$seed" in '{'*) ;; *) echo "$seed" >&2; exit 1 ;; esac
field() { "$py" -c 'import json,sys; print(json.loads(sys.argv[1])[sys.argv[2]])' "$seed" "$1"; }

status=0
export PYTHONDONTWRITEBYTECODE=1
OWNSEND_CONTRACT_BASE_URL="$base" OWNSEND_CONTRACT_SEED="$seed" "$py" -m pytest -q -p no:cacheprovider scripts/sdk-contract/python/test_contract.py || status=$?
# The SDK's own end-to-end tests, as its README says to run them: a sandbox key against a real server.
(cd "$sdk" && OWNSEND_E2E_BASE_URL="$base" OWNSEND_E2E_KEY="$(field test_key)" OWNSEND_E2E_FROM="$(field from)" OWNSEND_E2E_TO="$(field to)" "$py" -m pytest -q -p no:cacheprovider tests/test_e2e.py) || status=$?
[ "$status" = 0 ] || { echo "--- wrangler dev ---" >&2; tail -40 "$state/dev.log" >&2; }
exit "$status"
