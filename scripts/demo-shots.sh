#!/usr/bin/env bash
# Screenshots of the demo dashboard, for the site. Start scripts/demo.sh first, then:
#   scripts/demo-shots.sh [directory]     PNGs of the main screens (default: a new temporary directory)
#   scripts/demo-shots.sh --site <dir>    also rewrites the landing page's pictures, <dir>/dashboard-*.webp, where <dir>
#                                         is the folder of the site's files in a checkout of the site's repository
# Needs Google Chrome (CHROME=/path/to/chrome for another one) and, for --site, cwebp and ImageMagick.
set -euo pipefail
site=0; pub=""
# Before changing folder: the path given is read from where the command is run.
if [ "${1:-}" = "--site" ]; then site=1; pub="$(cd "${2:?--site needs the folder of the site files}" && pwd)"; shift 2; [ -f "$pub/index.html" ] || { echo "no index.html in $pub" >&2; exit 1; }; fi
cd "$(dirname "$0")/.."
out="${1:-$(mktemp -d)}"; mkdir -p "$out"
base="http://127.0.0.1:${OWNSEND_DEMO_PORT:-8797}"
chrome="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
[ -x "$chrome" ] || { echo "no Chrome at $chrome (set CHROME)" >&2; exit 1; }
curl -fsS -m 5 "$base/app/api/whoami" 2>/dev/null | grep -q '"sam@acme.example"' || { echo "the demo is not answering on $base: start scripts/demo.sh" >&2; exit 1; }
profile=$(mktemp -d); trap 'rm -rf "$profile"' EXIT
# shot <name> <path> [width height]: 1440 by 900 unless given, at twice the pixels, after the screen has had time to load its data.
shot() {
  "$chrome" --headless=new --user-data-dir="$profile" --no-first-run --disable-gpu --hide-scrollbars --window-size="${3:-1440},${4:-900}" \
    --force-device-scale-factor=2 --virtual-time-budget=6000 --screenshot="$out/$1.png" "$base$2" >/dev/null 2>&1
  [ -s "$out/$1.png" ] || { echo "no screenshot for $2" >&2; exit 1; }
}
# The message shown is one the Log's picture lists, sent by the app that is shown: the landing page walks from the
# Log's row to the message, and from the message to its app.
read -r email inbound row < <(curl -fsS -m 5 "$base/app/api/log?range=24h" | python3 -c '
import json, sys
rows = json.load(sys.stdin)["rows"]
n = next(i for i, r in enumerate(rows[:13]) if r["id"].startswith("em_") and r["state"] == ["recipient", "delivered"] and r.get("app") == "shop" and not r.get("sandbox"))
print(rows[n]["id"], next(r["id"] for r in rows if r["id"].startswith("in_")), n + 1)')
[ -n "${row:-}" ] || { echo "no delivered message from the shop among the Log's first rows" >&2; exit 1; }
app=$(curl -fsS -m 5 "$base/app/api/apps" | python3 -c 'import json, sys; print(next(a["id"] for a in json.load(sys.stdin)["apps"] if a["name"] == "shop"))')
# The site's four share one size: the landing page walks from one to the next in a single frame.
shot log /app/log 1440 800
shot overview /app/ 1440 800
shot email "/app/log/emails/$email" 1440 800
shot inbound "/app/log?open=$inbound"
shot apps /app/apps
shot app "/app/apps/$app" 1440 800
shot domains /app/domains
shot templates /app/templates
shot suppressions /app/suppressions
if [ "$site" = 1 ]; then
  command -v cwebp >/dev/null && command -v magick >/dev/null || { echo "cwebp and magick (ImageMagick) are needed for --site" >&2; exit 1; }
  # Each screen whole, and for phones the part of it that tells the story at a size that can be read:
  # the Log's Subject and State columns, the message's heading and recipient, the app's budget, the totals.
  while read -r name from crop; do
    cwebp -quiet -q 84 "$out/$from.png" -o "$pub/dashboard-$name.webp"
    magick "$out/$from.png" -crop "$crop" +repage "$out/$from-narrow.png"
    cwebp -quiet -q 84 "$out/$from-narrow.png" -o "$pub/dashboard-$name-narrow.webp"
  done <<'CROPS'
log log 928x1068+1898+504
message email 940x530+500+120
app app 904x712+500+128
overview overview 1164x640+500+250
CROPS
  # The data moves with the day the demo runs: look at the crops, and at the landing page's marked spots.
  echo "the message is row $row of the Log: set --row on its spot in $pub/index.html, and check the alt texts"
fi
echo "screenshots in $out"
