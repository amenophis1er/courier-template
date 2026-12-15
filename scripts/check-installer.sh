#!/usr/bin/env bash
# Is the live installer whole? The release workflow runs this after it deploys the installer, before it publishes the
# release; it can be run by hand at any time, and changes nothing.
#
#   scripts/check-installer.sh [<version>] [<address, default the one in installer/wrangler.jsonc>]
#
# It passes when:
#   - the installer says it installs <version> (when one is given);
#   - its three pages answer;
#   - sign-in sends the browser to Cloudflare with this installer's client id and callback, with PKCE, and sets its
#     cookie. Sign-in is the part that needs the Worker's sealing key: without it the address answers 500, while the
#     pages and the version still look fine.
# A deploy takes a few seconds to reach everywhere, so it tries for a minute before it gives up.
set -uo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
conf() { python3 - "$here/installer/wrangler.jsonc" "$1" <<'PY'
import re, sys
m = re.search(r'"%s"\s*:\s*"([^"]*)"' % re.escape(sys.argv[2]), open(sys.argv[1], encoding="utf-8").read())
print(m.group(1) if m else "")
PY
}
want="${1:-}"
public="$(conf PUBLIC_ORIGIN)"; client="$(conf OAUTH_CLIENT_ID)"
[ -n "$public" ] && [ -n "$client" ] || { echo "installer/wrangler.jsonc has no PUBLIC_ORIGIN or OAUTH_CLIENT_ID" >&2; exit 2; }
at="${2:-$public}"; at="${at%/}"
callback="$(python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1] + "/install/callback", safe=""))' "$public")"

problems=""
check() {
  problems=""
  local got code headers location
  if [ -n "$want" ]; then
    got="$(curl -fsS -m 10 "$at/install/version" 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin).get("version"))' 2>/dev/null || true)"
    [ "$got" = "$want" ] || problems+="it says it installs ${got:-nothing}, expected $want"$'\n'
  fi
  for page in /install/ /uninstall/ /signin/; do
    code="$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "$at$page" 2>/dev/null || true)"
    [ "$code" = "200" ] || problems+="$page answers ${code:-nothing}, expected 200"$'\n'
  done
  headers="$(curl -sS -o /dev/null -m 10 -D - "$at/install/login" 2>/dev/null | tr -d '\r' || true)"
  code="$(sed -n '1s/^[^ ]* \([0-9]*\).*/\1/p' <<<"$headers")"
  location="$(sed -n 's/^[Ll]ocation: //p' <<<"$headers" | head -1)"
  if [ "$code" != "302" ]; then
    problems+="sign-in (/install/login) answers ${code:-nothing}, expected a redirect to Cloudflare"$'\n'
  else
    [[ "$location" == "https://dash.cloudflare.com/oauth2/auth?"* ]] || problems+="sign-in does not go to Cloudflare's sign-in"$'\n'
    [[ "$location" == *"client_id=$client"* ]] || problems+="sign-in does not carry this installer's client id"$'\n'
    [[ "$location" == *"redirect_uri=$callback"* ]] || problems+="sign-in does not come back to $public/install/callback"$'\n'
    [[ "$location" == *"code_challenge_method=S256"* && "$location" == *"code_challenge="* ]] || problems+="sign-in carries no PKCE challenge"$'\n'
    grep -qi '^set-cookie: ci_pkce=' <<<"$headers" || problems+="sign-in sets no cookie"$'\n'
  fi
  [ -z "$problems" ]
}

for _ in $(seq 1 "${CHECK_TRIES:-12}"); do
  if check; then echo "$at: ${want:+installs Ownsend $want, }pages answer, sign-in goes to Cloudflare"; exit 0; fi
  sleep 5
done
while IFS= read -r line; do
  [ -n "$line" ] && echo "${GITHUB_ACTIONS:+::error::}$at: $line" >&2
done <<<"$problems"
exit 1
