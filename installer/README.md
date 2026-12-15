# The installer

What runs at [install.ownsend.dev](https://install.ownsend.dev/install/): you sign in with Cloudflare, and it installs
Ownsend in your account, updates it, or removes it. It is the other way in, beside the Deploy to Cloudflare button, for
people who do not want a Git repository.

It is not part of an Ownsend: nothing in this folder runs in your account. It is here so that you can read what you
approve when you sign in.

- `src/index.ts`: the sign-in with Cloudflare (OAuth with PKCE) and the calls of the three pages.
- `src/install.ts`: every step of an install or an update, and the permissions asked for (`SCOPES`).
- `src/uninstall.ts`: what a removal deletes, and how it recognises an Ownsend.
- `src/signin.ts`: the narrow sign-in that finishes a passkey install.
- `src/session.ts`: your grant, sealed (AES-GCM) into a cookie of your own browser. It is stored nowhere else.
- `src/worker.ts`: the host itself: redirects, the never-indexed header.
- `public/`: the three pages.

## What it holds

One secret, the key that seals the cookie. No database, no log of who installed what. Cloudflare's token for your
account lives in your browser's cookie for at most an hour, and is revoked when the install finishes or when you sign
out.

## Which Ownsend it installs

Exactly one release: the one whose tag deployed it. The release workflow (`.github/workflows/release.yml`) builds the
Worker and its files from the tagged commit (`scripts/build-installer-bundle.py`), deploys the installer with them, and
only then publishes the release. Each run is public, so the commit behind the live installer can be checked;
`https://install.ownsend.dev/install/version` says which version it carries.

`scripts/check-installer.sh` checks the live installer and changes nothing: the version it reports, its pages, and
that sign-in goes to Cloudflare with this installer's client id and callback. The release runs it after the deploy and
stops before publishing if it fails.

## Run it

```sh
python3 scripts/build-installer-bundle.py        # from the repository root: the Ownsend it would install
npx wrangler dev -c installer/wrangler.jsonc --local-upstream localhost:8787   # http://localhost:8787/install/
```

The pages open on localhost. Signing in does not: Cloudflare only sends people back to install.ownsend.dev. The tests
(`test/cr34-installer.test.ts`, `test/cr36-uninstall.test.ts`, `test/installer-hosts.test.ts`) run every step against a
Cloudflare answered locally.
