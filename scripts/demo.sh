#!/usr/bin/env bash
# The dashboard with made-up data, on this machine: the real Worker behind scripts/demo/worker.ts, which signs the
# owner in, answers for Cloudflare and seeds a fortnight of a small shop's mail. The site's screenshots come from it.
# Nothing leaves this machine and nothing is deployed. Every run starts from an empty database.
#   scripts/demo.sh            serve until Ctrl-C
#   OWNSEND_DEMO_PORT=8797     another port
set -euo pipefail
cd "$(dirname "$0")/.."
port="${OWNSEND_DEMO_PORT:-8797}"; base="http://127.0.0.1:$port"; cfg=scripts/demo/wrangler.jsonc
# The version this checkout carries, as an install shows it in its footer.
version=$(python3 -c 'import re,sys; print(re.search(r"\"OWNSEND_VERSION\": \"([^\"]+)\"", open("wrangler.jsonc").read()).group(1))')
state=$(mktemp -d); pid=""
trap '[ -z "$pid" ] || { kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; }; rm -rf "$state"' EXIT
trap 'exit 130' INT TERM
# Something already answering there would be shown in place of this checkout.
if curl -sS -m 2 -o /dev/null "$base/" 2>/dev/null; then echo "port $port is in use: stop what listens there, or set OWNSEND_DEMO_PORT" >&2; exit 1; fi

npx wrangler d1 migrations apply DB --local --persist-to "$state" -c "$cfg" >"$state/migrate.log" 2>&1 </dev/null || { cat "$state/migrate.log" >&2; exit 1; }
npx wrangler dev -c "$cfg" --local --ip 127.0.0.1 --port "$port" --persist-to "$state" --var "OWNSEND_VERSION:$version" --show-interactive-dev-session=false >"$state/dev.log" 2>&1 </dev/null &
pid=$!
for _ in $(seq 1 120); do
  kill -0 "$pid" 2>/dev/null || { cat "$state/dev.log" >&2; echo "wrangler dev stopped" >&2; exit 1; }
  curl -fsS -m 2 -o /dev/null "$base/healthz" 2>/dev/null && break
  sleep 0.5
done
curl -fsS -m 5 -o /dev/null "$base/healthz" || { cat "$state/dev.log" >&2; echo "no answer on $base" >&2; exit 1; }
seed=$(curl -sS -m 120 -X POST "$base/__demo/seed") || { cat "$state/dev.log" >&2; exit 1; }
case "$seed" in '{'*) ;; *) echo "$seed" >&2; exit 1 ;; esac
echo "seeded: $seed"
echo "demo dashboard: $base/app/   (Ctrl-C stops it and removes its data)"
wait "$pid"
