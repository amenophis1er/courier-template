# Courier

Transactional email for your own apps, on your own Cloudflare account. One Worker you deploy once; it gives every app a key, a Resend-compatible send endpoint, a send log, inbound rules (forward, webhook, store) and the suppression list, all on Cloudflare Email Sending and Email Routing.

Single-tenant by design: you run your copy, nobody else's mail passes through it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/amenophis1er/courier-template)

Site and install guide: [courier.amenophis.dev](https://courier.amenophis.dev).

## Install

Three ways, the same Courier on your own Cloudflare account. One Courier per account.

### With Cloudflare (recommended)

Open [courier.amenophis.dev/install](https://courier.amenophis.dev/install/), sign in with Cloudflare and approve. The installer creates the Worker, the database, storage and queues and Courier's API token on the account, then you register a passkey on your new Courier and the first-run wizard takes over. No GitHub, nothing to paste. [The uninstall page](https://courier.amenophis.dev/install/uninstall/) removes it the same way.

To update later, open the installer again and sign in: it recognises the Courier it made and offers **Update Courier**, which uploads the new release and applies its migrations. Data, passkeys, secrets and Courier's token are kept.

### Deploy button

1. Click **Deploy to Cloudflare** above. Cloudflare copies the template into a repository of yours, creates the D1 database, the KV namespace, the R2 bucket and the queues, and deploys the Worker. On the setup page paste any random string of 32+ characters as `ENCRYPTION_KEY` (`openssl rand -base64 32`).
2. Open the Worker's address with `/app/` at the end. Courier's first page sets up Cloudflare Access for you: paste a token (pre-filled link: Access Apps and Policies Edit, Access Organizations Read, Workers Scripts Edit) and your email, and Courier creates the Access application, allows you and sets the two secrets; the token is used for those calls and dropped. The same page lists the three steps for doing it by hand: create a Cloudflare Access self-hosted application for `<worker host>` with path `app` (and `app/*`) allowing your email, copy its audience tag and your team domain, and add them to the Worker as the secrets `POLICY_AUD` and `TEAM_DOMAIN` (Settings → Variables and Secrets; no redeploy needed).
   Or protect it with a **passkey** instead, with no Zero Trust at all: the page gives you a claim code; set the Worker variable `CLAIM_CODE` to it (Settings → Variables and Secrets, then Deploy) to prove you control the Worker, and register your passkey (Touch ID, Windows Hello, a security key, a password manager). Access brings single sign-on, device rules and more users without code; a passkey brings nothing to manage. Both can be layered later (Settings › Account › Passkeys: "Cloudflare Access, then a passkey").
3. Open `/app/` again, sign in through Access or with the passkey: you are the owner, and the first-run page takes over (claim, Cloudflare API token, first sending domain, first app and key, a test send with that key). It is one card without the dashboard around it; once complete, everything it set up is managed in the dashboard.

A custom domain (`courier.<your zone>`) can be added any time under the Worker's Settings → Domains & Routes; update the Access application's domain to match. A passkey is bound to the address it was made on: on the new domain, the sign-in page's recovery (a new claim code in `CLAIM_CODE`) registers one there. The same recovery covers lost devices.

### From a clone

No deploy button, no installer: wrangler in a terminal. About ten minutes.

**Before you start**
- Node.js 20 or later.
- A Cloudflare account with a zone (a domain on Cloudflare) to send from. Sending to anyone but the account's verified addresses needs the Workers Paid plan.
- On a brand-new account, open **Workers & Pages** once in the dashboard to pick your `workers.dev` subdomain, and **R2** once to enable it. Wrangler cannot do either.

**1. Get the code and sign in**

`git clone https://github.com/amenophis1er/courier-template`, then from inside it:

```sh
cd courier-template
npm install
npx wrangler login        # opens the browser; allow it
```

With access to several accounts, choose one for every command below: `export CLOUDFLARE_ACCOUNT_ID=<account id>` (dashboard › Account home › the ⋯ next to the account › Copy account ID).

**2. Create the storage and queues**

```sh
npx wrangler d1 create courier
npx wrangler kv namespace create courier
npx wrangler r2 bucket create courier
for q in courier-events courier-jobs courier-events-dlq courier-jobs-dlq; do npx wrangler queues create "$q"; done
```

After each of the first three, wrangler asks *"Would you like Wrangler to add it on your behalf?"*: answer **No**. The bindings are already in `wrangler.jsonc` under Courier's names; yes adds a second, wrong one.

**3. Put the two ids in `wrangler.jsonc`**

- `"database_id": "00000000-0000-0000-0000-000000000000"` → the `database_id` that `d1 create` printed.
- `"id": "00000000000000000000000000000000"` (under `kv_namespaces`) → the `id` that `kv namespace create` printed.

Keep the names `courier`, `courier-events`, … as they are. To use other names, change them everywhere in `wrangler.jsonc`, including the `WORKER_NAME` and `D1_DATABASE_NAME` variables.

**4. Deploy, then set the encryption key**

```sh
npm run deploy                                          # applies the D1 migrations, then deploys
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
```

The deploy prints the Worker's address, `https://courier.<your subdomain>.workers.dev`. Keep the key: changing it later locks the stored Cloudflare token and the webhook signing secrets.

**5. Protect the dashboard and finish in the browser**

Open the address with `/app/` at the end and choose how the dashboard is protected:
- **A passkey:** the page shows a claim code; set it with `npx wrangler secret put CLAIM_CODE` (paste the code), then register your passkey.
- **Cloudflare Access:** let the page set it up with one token, or create the Access application yourself and run `npx wrangler secret put TEAM_DOMAIN` and `npx wrangler secret put POLICY_AUD`.

Then the first-run card takes over, as in step 3 of the one-click install: claim, Cloudflare API token, first sending domain, first app and key, a test send.

To update later: pull the new template release and run `npm run deploy` again. To remove it, see Uninstall below: the uninstall page handles a clone install too.

### One Courier per account

Courier manages account-wide things: the suppression list, Email Routing rules, DNS records, the API token. Run one Courier per Cloudflare account. The deploy form pre-selects existing resources whose names match (`courier`, `courier-events`, …), so a second install on the same account would share the first one's database and queues. For a development instance, use a second Cloudflare account.

### Uninstall

Courier cannot delete itself: its token is scoped to email and DNS. In order:

1. In Courier, remove every domain (Domains → domain → Remove). The removal plan lists what goes and what stays: Courier deletes only what it created (the DNS records it added, Email Routing records, the sending domain at Cloudflare, the event subscription, the catch-all and zone routing once no other Courier domain needs them). Suppressions belong to the account and stay.
2. Open [the uninstall page](https://courier.amenophis.dev/install/uninstall/) (Settings › System links to it) and sign in with Cloudflare. It finds the Courier however it was installed, shows what it will delete, and removes the Worker, its queues, database, KV, bucket and Access application. Then it lists what is left for you: a personal API token you made for Courier, and for a deploy-button install its build token and your GitHub copy.

By hand instead: delete the Access application, revoke Courier's API token (Profile → API Tokens), then delete the Worker, the D1 database, the KV namespace, the R2 bucket and the four queues (`courier-events`, `courier-jobs` and their `-dlq` twins). Verified destination addresses stay; they are harmless.

### What Courier needs from Cloudflare

Email Sending and Email Routing on the account, a zone for the sending domain, and a Cloudflare API token the wizard helps you create (Email Sending, Email Routing, DNS, Zone Settings, Analytics on that zone). Cloudflare Access (Zero Trust, free plan is enough) protects the dashboard. The `/api/*` routes stay open to your apps' keys.

**What it costs.** Courier is free; you pay Cloudflare only. Sending to real recipients needs the Workers Paid plan ($5 a month), which includes 3,000 outbound messages a month, then $0.35 per 1,000. Inbound mail through Email Routing is free and unlimited. Hard bounces count toward the quota; sends refused at the API, suppressed addresses included, do not. D1, KV, R2 and the queues stay inside the Paid plan's included quotas at ordinary volumes. On the Workers Free plan Email Sending reaches only addresses verified on the account, enough to try Courier. Usage and the bill are in the Cloudflare dashboard under Billing; Courier's Overview shows the recipients it charged over 24 h and 30 d. Prices as published in December 2026: see [Cloudflare's pricing page](https://developers.cloudflare.com/email-service/platform/pricing/).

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

