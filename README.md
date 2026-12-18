# Ownsend

**An open-source transactional email API for your own apps, on your own Cloudflare account.** A self-hosted alternative to Resend, single-tenant by design: you run your copy, and nobody else's mail passes through it.

Ownsend is one Worker you deploy once, and your apps send and receive email through it. Each of them gets its own API key, the senders you grant it and a daily budget, and you get one dashboard that shows every message sent or received and what happened to it. Cloudflare Email Sending and Email Routing move the mail underneath.

[![The Log in Ownsend's dashboard: what each app sent and what came in, each message with its state (sent, delivered, deferred, scheduled, forwarded)](https://ownsend.dev/dashboard-log.webp)](https://ownsend.dev)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ownsend-dev/ownsend/tree/release)

[Site](https://ownsend.dev) · [Install guide](https://ownsend.dev/docs/get-started/install/) · [Docs](https://ownsend.dev/docs/) · [Changelog](https://ownsend.dev/changelog/)

## Send an email

Each app sends with its own key. The answer carries the email's `id`; what happened to each recipient then shows in the Log and goes to the app's webhook.

```sh
curl https://ownsend.example.com/api/emails \
  -H "Authorization: Bearer $OWNSEND_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "from": "Shop <noreply@mail.example.com>",
    "to": ["ann@example.org"],
    "subject": "Your receipt",
    "text": "Thanks for your order."
  }'
```

SDKs: [TypeScript](https://ownsend.dev/docs/sdks/typescript/) (`npm install ownsend`), [Go](https://ownsend.dev/docs/sdks/go/) (`go get github.com/ownsend-dev/ownsend-go`), [Python](https://ownsend.dev/docs/sdks/python/) (`pip install ownsend`).

**Coming from Resend?** Resend's own SDK works with the base URL and the key changed: `new Resend(key, { baseUrl: "https://ownsend.example.com/api" })`. Sending, batches, scheduling, sending with a template and reading an email match, and every release runs Resend's Node SDK against Ownsend. What differs: webhooks are signed with `Ownsend-Signature` rather than Svix headers and have no open or click events, and domains, contacts, audiences and broadcasts are not part of the API. See [Coming from Resend](https://ownsend.dev/docs/get-started/from-resend/) and [Compatibility](https://ownsend.dev/docs/api/compat/).

**Limits.** One message takes up to 50 recipients, 32 attachments, 10 tags and 25 MiB; a batch takes up to 100 emails. An app past its daily budget, or an account past Cloudflare's quota, gets an [error](https://ownsend.dev/docs/api/errors/) that says which.

## Receive email

A domain that receives has rules (Domains › the domain › Rules) that decide what happens to each message: forward it to a verified address, hand it to an app, store it, or drop it. An app with a webhook gets its mail as a signed `inbound.received` event, shortened here:

```json
{
  "type": "inbound.received",
  "data": {
    "inbound": {
      "id": "in_01M97…",
      "from": "Bob <bob@example.org>",
      "to": ["support@mail.example.com"],
      "subject": "Re: invoice March",
      "text": "Hi, attached is the signed invoice.",
      "auth": { "spf": "pass", "dkim": "pass", "dmarc": "pass" },
      "attachments": [
        { "filename": "invoice.pdf", "content_type": "application/pdf", "size": 41200,
          "url": "https://ownsend.example.com/api/inbound/in_01M97…/attachments/0?exp=…&sig=…" }
      ]
    }
  }
}
```

An app without a webhook collects its mail with its key instead, and reads a message in full the same way:

```sh
curl "https://ownsend.example.com/api/inbound?after=ic_0" \
  -H "Authorization: Bearer $OWNSEND_KEY"
```

See [Receiving mail](https://ownsend.dev/docs/api/inbound/) for the whole event, and [Inbound rules](https://ownsend.dev/docs/run/inbound-rules/) for how a message is matched.

## What you get

- **A key per app**, limited to the senders you grant it and to a daily budget. Pause an app or replace its key without touching the others. Sandbox keys (`os_test_…`) are checked and logged like live ones but reach nobody, for staging and CI.
- **The Log:** every message sent or received, with its state, each recipient's outcome and Cloudflare's delivery events.
- **Webhooks** per app, signed and retried; a delivery can be replayed from the dashboard.
- **Inbound rules:** mail to an address on your domain is forwarded to a verified address, posted to an app's webhook with its attachments as links, stored for the app to collect over the API, or dropped.
- **Suppressions:** the account's suppression list, where Cloudflare puts hard bounces and complaints. A send to an address on it is refused before it reaches Cloudflare.
- **Domains and DNS:** add `mail.example.com`, and Ownsend shows the records Cloudflare requires beside what your zone already has, adds them and checks them.
- **Templates** with published versions, **scheduled sends** up to 30 days ahead, and **batches**.
- **MCP:** every app key is also an MCP server scoped to that app, and the owner has a second one that operates Ownsend itself. [More below](#mcp-for-agents).

## What it costs

Ownsend is free (MIT); you pay Cloudflare only. Sending to real recipients needs the Workers Paid plan ($5 a month), which includes 3,000 outbound messages a month, then $0.35 per 1,000. Inbound mail through Email Routing is free and unlimited. Hard bounces count toward the quota; sends refused at the API, suppressed addresses included, do not. D1, KV, R2 and the queues stay inside the Paid plan's included quotas at ordinary volumes. On the Workers Free plan Email Sending reaches only addresses verified on the account, enough to try Ownsend. Usage and the bill are in the Cloudflare dashboard under Billing; Ownsend's Overview shows the recipients it charged over 24 h and 30 d. Prices as published in December 2026: see [Cloudflare's pricing page](https://developers.cloudflare.com/email-service/platform/pricing/), and [Ownsend vs Resend](https://ownsend.dev/vs/resend/) for the comparison.

## Status

Ownsend is young and pre-1.0: the first release is from December 2026. Each release is a tag with its notes ([releases](https://github.com/ownsend-dev/ownsend/releases), [changelog](https://ownsend.dev/changelog/)), and the `release` branch is always the latest one: it is what the installer and the Deploy button install. Updating applies the release's database migrations, and a released migration is never edited. Until 1.0 a release may still change the API or the dashboard; its notes say so when it does.

Your Ownsend runs on your own account and needs nothing of ours to keep working: the daily update check can be turned off, and the code is MIT.

## Docs

[API reference](https://ownsend.dev/docs/api/) · [Webhooks](https://ownsend.dev/docs/api/webhooks/) · [Receiving mail](https://ownsend.dev/docs/api/inbound/) · [Resend compatibility](https://ownsend.dev/docs/api/compat/) · [Updating](https://ownsend.dev/docs/run/update/) · [Self-hosting](https://ownsend.dev/docs/run/self-hosting/) · [FAQ](https://ownsend.dev/#faq)

## Install

Three ways, the same Ownsend on your own Cloudflare account. One Ownsend per account.

### Before you start

What a fresh Cloudflare account needs:

- **Workers Paid, to reach real recipients.** On Workers Free, Email Sending delivers only to addresses verified on the account (Cloudflare refuses the rest with `10208 recipient_plan_restricted`, which Ownsend reports as an upgrade instruction), so Ownsend can be tried there but not used. Paid is 5 USD a month with an allowance of outbound messages; see [Cloudflare's pricing](https://developers.cloudflare.com/email-service/platform/pricing/).
- **R2 enabled.** Add the R2 plan once (free within the allowance: R2 Object Storage → Purchase R2 Plan). The installer checks it and links there; the Deploy button stops with "uses R2 which is only available with an R2 subscription" until it is on.
- **A zone on Cloudflare** for the domain you will send from.
- **Deploy button only:** Cloudflare creates a repository named after the project, so if you already have one called `ownsend`, rename the project in the form. After the deploy, check that the Worker's `workers.dev` address is on (Worker → Settings → Domains & Routes) and switch it on if not. The installer needs no repository and turns the address on itself.

### With Cloudflare (recommended)

Open [install.ownsend.dev/install](https://install.ownsend.dev/install/), sign in with Cloudflare and approve. The installer creates the Worker, the database, storage and queues and Ownsend's API token on the account, then you register a passkey on your new Ownsend and the first-run wizard takes over. No GitHub, nothing to paste. [The uninstall page](https://install.ownsend.dev/uninstall/) removes it the same way.

The installer's source is in [`installer/`](installer/), so you can read what you approve when you sign in; it is deployed from this repository at each release.

To update later, open the installer again and sign in: it recognises the Ownsend it made and offers **Update now**, which uploads the new release and applies its migrations. When a release is out, Ownsend's own **Update Ownsend** button (in the update banner and Settings › About) opens the installer with your account already picked. Data, passkeys, secrets and Ownsend's token are kept.

Ownsend tells you when a release is out: once a day it fetches `https://ownsend.dev/version.json`, a public file holding the latest version number, and shows a banner and a line in Settings › System › About. Nothing about your Ownsend is sent. Turn it off there, and within a minute Ownsend makes no request outside Cloudflare for it.

### Deploy button

1. Click **Deploy to Cloudflare** above. Cloudflare copies the template into a repository of yours, creates the D1 database, the KV namespace, the R2 bucket and the queues, and deploys the Worker. On the setup page paste any random string of 32+ characters as `ENCRYPTION_KEY` (`openssl rand -base64 32`).
2. Open the Worker's address with `/app/` at the end and choose how the dashboard is protected. A passkey brings nothing to manage; Access brings single sign-on, device rules and more users without code. Both can be layered later (Settings › Account › Passkeys: "Cloudflare Access, then a passkey").

   **Option A: a passkey**, with no Zero Trust at all.
   1. The page gives you a claim code.
   2. Set the Worker variable `CLAIM_CODE` to it (Settings → Variables and Secrets, then Deploy), to prove you control the Worker.
   3. Register your passkey (Touch ID, Windows Hello, a security key, a password manager).

   **Option B: Cloudflare Access**, set up by the page.
   1. Create a token from the page's pre-filled link (Access Apps and Policies Edit, Access Organizations Read, Workers Scripts Edit).
   2. Paste it with your email. Ownsend creates the Access application, allows you and sets the two secrets; the token is used for those calls and dropped.

   Or set Access up by hand, as the same page lists:
   1. Create a Cloudflare Access self-hosted application for `<worker host>` with path `app` (and `app/*`), allowing your email.
   2. Copy its audience tag and your team domain.
   3. Add them to the Worker as the secrets `POLICY_AUD` and `TEAM_DOMAIN` (Settings → Variables and Secrets; no redeploy needed).
3. Open `/app/` again, sign in through Access or with the passkey: you are the owner, and the first-run page takes over (claim, Cloudflare API token, first sending domain, first app and key, a test send with that key). It is one card without the dashboard around it; once complete, everything it set up is managed in the dashboard.

A custom domain (`ownsend.<your zone>`) can be added any time under the Worker's Settings → Domains & Routes; update the Access application's domain to match. A passkey is bound to the address it was made on: on the new domain, the sign-in page's recovery (a new claim code in `CLAIM_CODE`) registers one there. The same recovery covers lost devices.

### From a clone

No deploy button, no installer: wrangler in a terminal. About ten minutes.

**Before you start**
- Node.js 20 or later.
- A Cloudflare account with a zone (a domain on Cloudflare) to send from. Sending to anyone but the account's verified addresses needs the Workers Paid plan.
- On a brand-new account, open **Workers & Pages** once in the dashboard to pick your `workers.dev` subdomain, and **R2** once to enable it. Wrangler cannot do either.

**1. Get the code and sign in**

`git clone -b release https://github.com/ownsend-dev/ownsend` (the `release` branch is the latest release; `main` is where the next one is being made), then from inside it:

```sh
cd ownsend
npm install
npx wrangler login        # opens the browser; allow it
```

With access to several accounts, choose one for every command below: `export CLOUDFLARE_ACCOUNT_ID=<account id>` (dashboard › Account home › the ⋯ next to the account › Copy account ID).

**2. Create the storage and queues**

```sh
npx wrangler d1 create ownsend
npx wrangler kv namespace create ownsend
npx wrangler r2 bucket create ownsend
for q in ownsend-events ownsend-jobs; do npx wrangler queues create "$q"; done
```

After each of the first three, wrangler asks *"Would you like Wrangler to add it on your behalf?"*: answer **No**. The bindings are already in `wrangler.jsonc` under Ownsend's names; yes adds a second, wrong one.

**3. Put the two ids in `wrangler.jsonc`**

- `"database_id": "00000000-0000-0000-0000-000000000000"` → the `database_id` that `d1 create` printed.
- `"id": "00000000000000000000000000000000"` (under `kv_namespaces`) → the `id` that `kv namespace create` printed.

Keep the names `ownsend`, `ownsend-events`, … as they are. To use other names, change them everywhere in `wrangler.jsonc`, including the `WORKER_NAME` and `D1_DATABASE_NAME` variables.

**4. Deploy, then set the encryption key**

```sh
npm run deploy                                          # applies the D1 migrations, then deploys
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
```

The deploy prints the Worker's address, `https://ownsend.<your subdomain>.workers.dev`. Keep the key: changing it later locks the stored Cloudflare token and the webhook signing secrets.

**5. Protect the dashboard and finish in the browser**

Open the address with `/app/` at the end and choose how the dashboard is protected:
- **A passkey:** the page shows a claim code; set it with `npx wrangler secret put CLAIM_CODE` (paste the code), then register your passkey.
- **Cloudflare Access:** let the page set it up with one token, or create the Access application yourself and run `npx wrangler secret put TEAM_DOMAIN` and `npx wrangler secret put POLICY_AUD`.

Then the first-run card takes over, as in step 3 of the one-click install: claim, Cloudflare API token, first sending domain, first app and key, a test send.

To update later: pull the new template release and run `npm run deploy` again. To remove it, see Uninstall below: the uninstall page handles a clone install too.

### One Ownsend per account

Ownsend manages account-wide things: the suppression list, Email Routing rules, DNS records, the API token. Run one Ownsend per Cloudflare account. The deploy form pre-selects existing resources whose names match (`ownsend`, `ownsend-events`, …), so a second install on the same account would share the first one's database and queues. For a development instance, use a second Cloudflare account.

### Uninstall

Ownsend cannot delete itself: its token is scoped to email and DNS. In order:

1. In Ownsend, remove every domain (Domains → domain → Remove). The removal plan lists what goes and what stays: Ownsend deletes only what it created (the DNS records it added, Email Routing records, the sending domain at Cloudflare, the event subscription, the catch-all and zone routing once no other Ownsend domain needs them). Suppressions belong to the account and stay.
2. Open [the uninstall page](https://install.ownsend.dev/uninstall/) (Settings › System links to it) and sign in with Cloudflare. It finds the Ownsend however it was installed, shows what it will delete, and removes the Worker, its queues, database, KV, bucket and Access application. Then it lists what is left for you: a personal API token you made for Ownsend, and for a deploy-button install its build token and your GitHub copy.

By hand instead: delete the Access application, revoke Ownsend's API token (Profile → API Tokens), then delete the Worker, the D1 database, the KV namespace, the R2 bucket and the queues (`ownsend-events`, `ownsend-jobs`, and on installs from before 0.1.18 their `-dlq` twins). Verified destination addresses stay; they are harmless.

### What Ownsend needs from Cloudflare

Email Sending and Email Routing on the account, and a zone for the sending domain.

A Cloudflare API token, which the installer makes for you and the first-run page helps you create on the other two paths. It can edit Email Sending, Email Routing (rules and addresses), DNS records, zone settings and queues, and read zones, D1 and account analytics. It cannot deploy or delete a Worker, a database or a bucket.

The dashboard is protected by a passkey or by Cloudflare Access (Zero Trust; the free plan is enough). The `/api/*` routes stay open to your apps' keys.

What you pay Cloudflare is under [What it costs](#what-it-costs).

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in ENCRYPTION_KEY
npm run migrate:local
npm run dev                      # http://localhost:8787
npm test
npm run check
```

`TEAM_DOMAIN` and `POLICY_AUD` are only for Cloudflare Access. Without them the first page offers a passkey: add the claim code it shows to `.dev.vars` as `CLAIM_CODE`.

`wrangler types` regenerates `worker-configuration.d.ts` after a change to `wrangler.jsonc`.

`scripts/demo.sh` serves the dashboard with made-up data on your machine, with no Cloudflare account: the quickest way to see a change to a screen.

The installer at install.ownsend.dev is a separate Worker, in [`installer/`](installer/README.md). Its types and tests run with the rest.

Changes are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## MCP for agents

Every app key also works as an MCP server: `POST /mcp`, stateless Streamable HTTP, with the tools `send_email`, `get_email`, `list_emails`, `reschedule_email`, `cancel_email`, `list_inbound` and `get_inbound`, scoped to that app.

```
claude mcp add --transport http ownsend https://<your host>/mcp --header "Authorization: Bearer <app key>"
```

The owner has a second server, `POST /mcp/owner`, that operates Ownsend itself: the dashboard as read tools (overview, log search, emails and inbound messages in full, apps, domains, suppressions, alerts, webhook deliveries) and, with the `operate` scope, everything the dashboard's forms do: pause/resume apps, suppressions, replay deliveries, acknowledge alerts, add and onboard domains, receiving and inbound rules, create and configure apps, keys and webhook secrets, archive. Removals and archives return a plan first; keys and secrets are returned once. Two ways in:

- **OAuth**, the way MCP clients expect: add the server with no token and the client opens Ownsend's consent page (behind Access, so it is you who approves), where you choose read-only or read-and-operate. `claude mcp add --transport http ownsend-owner https://<your host>/mcp/owner`.
- **A token** from Settings › Agents, shown once, sent as `Authorization: Bearer`.

Connections are listed and revoked under Settings › Agents; every operate action is audited as `owner_token:<id>`. Owner tokens never open the dashboard or the app API, and app keys never open the owner server.

## License

MIT. See [LICENSE](LICENSE).
