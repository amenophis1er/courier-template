# Contributing to Ownsend

Thank you for looking. Ownsend is small on purpose, and this page says what fits and how to get a change in.

## What fits

Ownsend is the transactional layer for one Cloudflare account: apps send through it, it logs what happened, and it turns inbound mail into webhooks. A change fits when it serves that.

It does not grow into:

- **Mailboxes.** Ownsend does not host, read or reply to mail on someone's behalf.
- **Marketing mail.** No lists, campaigns, audiences or tracking pixels.
- **A hosted service.** Every install belongs to its owner. Nothing in Ownsend may send an owner's data to anyone else, including to us.

The send API stays compatible with Resend's for what it covers. A change to it needs a test against the Resend SDK (`test/cr48-resend-sdk.test.ts`).

For anything larger than a fix, open an issue first and say what you want to change and why. It saves you writing something that cannot be merged.

## Branches

- `main` is where the next release is made. Pull requests go there.
- `release` is the latest release. The Deploy to Cloudflare button and the install guide use it. Nobody commits to it: a release moves it.

## Run it

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in ENCRYPTION_KEY, TEAM_DOMAIN, POLICY_AUD
npm run migrate:local
npm run dev                      # http://localhost:8787
```

To see the dashboard with data and without a Cloudflare account:

```sh
scripts/demo.sh                  # http://127.0.0.1:8797/app/ , made-up data, nothing leaves your machine
```

The installer at install.ownsend.dev lives in `installer/`, with its own [notes](installer/README.md).

## Before you open a pull request

```sh
npm run check                    # types
npm test                         # the whole suite, in the Workers runtime
```

- A change in behaviour comes with a test that fails without it.
- A change to the database is a new file in `migrations/`. Released migrations are never edited: installs have already run them.
- Cloudflare Email Service is in beta. Before relying on a limit, a field name or a binding's shape, read Cloudflare's current documentation and link it in the pull request.
- No secrets, account ids, real domains or real addresses in code, tests or fixtures. Use `example.com` and the reserved `.example` names.
- Keep the names that installs depend on: the `courier` Worker, database and bucket names, `COURIER_VERSION`, the `courier.read` and `courier.operate` scopes. Ownsend was called Courier, and renaming these breaks existing installs.

## What happens next

Checks run on every pull request. A maintainer reviews it; changes to the workflows, the build or the dependencies are read with particular care, since they can reach what gets released. Releases are cut by the maintainer from a tag.

By contributing you agree that your contribution is licensed under the [MIT license](LICENSE).
