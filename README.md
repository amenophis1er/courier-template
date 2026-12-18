# Ownsend

Transactional email for your own apps, on your own Cloudflare account. One Worker you deploy once; it gives every app a key (and sandbox keys for staging and CI), a Resend-compatible send endpoint, a send log, inbound rules (forward, to an app by webhook or polling, store) and the suppression list, all on Cloudflare Email Sending and Email Routing.

Single-tenant by design: you run your copy, nobody else's mail passes through it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ownsend-dev/ownsend/tree/release)

Site and install guide: [ownsend.dev](https://ownsend.dev).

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
2. Open the Worker's address with `/app/` at the end. Ownsend's first page sets up Cloudflare Access for you: paste a token (pre-filled link: Access Apps and Policies Edit, Access Organizations Read, Workers Scripts Edit) and your email, and Ownsend creates the Access application, allows you and sets the two secrets; the token is used for those calls and dropped. The same page lists the three steps for doing it by hand: create a Cloudflare Access self-hosted application for `<worker host>` with path `app` (and `app/*`) allowing your email, copy its audience tag and your team domain, and add them to the Worker as the secrets `POLICY_AUD` and `TEAM_DOMAIN` (Settings → Variables and Secrets; no redeploy needed).
   Or protect it with a **passkey** instead, with no Zero Trust at all: the page gives you a claim code; set the Worker variable `CLAIM_CODE` to it (Settings → Variables and Secrets, then Deploy) to prove you control the Worker, and register your passkey (Touch ID, Windows Hello, a security key, a password manager). Access brings single sign-on, device rules and more users without code; a passkey brings nothing to manage. Both can be layered later (Settings › Account › Passkeys: "Cloudflare Access, then a passkey").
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

Email Sending and Email Routing on the account, a zone for the sending domain, and a Cloudflare API token the wizard helps you create (Email Sending, Email Routing, DNS, Zone Settings, Analytics on that zone). Cloudflare Access (Zero Trust, free plan is enough) protects the dashboard. The `/api/*` routes stay open to your apps' keys.

**What it costs.** Ownsend is free; you pay Cloudflare only. Sending to real recipients needs the Workers Paid plan ($5 a month), which includes 3,000 outbound messages a month, then $0.35 per 1,000. Inbound mail through Email Routing is free and unlimited. Hard bounces count toward the quota; sends refused at the API, suppressed addresses included, do not. D1, KV, R2 and the queues stay inside the Paid plan's included quotas at ordinary volumes. On the Workers Free plan Email Sending reaches only addresses verified on the account, enough to try Ownsend. Usage and the bill are in the Cloudflare dashboard under Billing; Ownsend's Overview shows the recipients it charged over 24 h and 30 d. Prices as published in December 2026: see [Cloudflare's pricing page](https://developers.cloudflare.com/email-service/platform/pricing/).

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars   # fill in ENCRYPTION_KEY, TEAM_DOMAIN, POLICY_AUD
npm run migrate:local
npm run dev                      # http://localhost:8787
npm test
npm run check
```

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
