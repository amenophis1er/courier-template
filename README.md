# Courier

Transactional email for your own apps, on your own Cloudflare account. One Worker you deploy once; it gives every app a key, a Resend-compatible send endpoint, a send log, inbound rules (forward, webhook, store) and the suppression list, all on Cloudflare Email Sending and Email Routing.

Single-tenant by design: you run your copy, nobody else's mail passes through it.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/amenophis1er/courier-template)

Site and install guide: [courier.amenophis.dev](https://courier.amenophis.dev).

## Install

### One click

1. Click **Deploy to Cloudflare** above. Cloudflare copies the template into a repository of yours, creates the D1 database, the KV namespace, the R2 bucket and the queues, and deploys the Worker. On the setup page paste any random string of 32+ characters as `ENCRYPTION_KEY` (`openssl rand -base64 32`).
2. Open the Worker's address with `/app/` at the end. Courier's first page sets up Cloudflare Access for you: paste a token (pre-filled link: Access Apps and Policies Edit, Access Organizations Read, Workers Scripts Edit) and your email, and Courier creates the Access application, allows you and sets the two secrets; the token is used for those calls and dropped. The same page lists the three steps for doing it by hand: create a Cloudflare Access self-hosted application for `<worker host>` with path `app` (and `app/*`) allowing your email, copy its audience tag and your team domain, and add them to the Worker as the secrets `POLICY_AUD` and `TEAM_DOMAIN` (Settings → Variables and Secrets; no redeploy needed).
   Or protect it with a **passkey** instead, with no Zero Trust at all: the page gives you a claim code; set the Worker variable `CLAIM_CODE` to it (Settings → Variables and Secrets, then Deploy) to prove you control the Worker, and register your passkey (Touch ID, Windows Hello, a security key, a password manager). Access brings single sign-on, device rules and more users without code; a passkey brings nothing to manage. Both can be layered later (Settings › Account › Passkeys: "Cloudflare Access, then a passkey").
3. Open `/app/` again, sign in through Access or with the passkey: you are the owner, and the first-run page takes over (claim, Cloudflare API token, first sending domain, first app and key, a test send with that key). It is one card without the dashboard around it; once complete, everything it set up is managed in the dashboard.

A custom domain (`courier.<your zone>`) can be added any time under the Worker's Settings → Domains & Routes; update the Access application's domain to match. A passkey is bound to the address it was made on: on the new domain, the sign-in page's recovery (a new claim code in `CLAIM_CODE`) registers one there. The same recovery covers lost devices.

### From a clone

`git clone https://github.com/amenophis1er/courier-template`, then from inside it:

```sh
npm install
wrangler d1 create courier && wrangler kv namespace create courier && wrangler r2 bucket create courier
wrangler queues create courier-events && wrangler queues create courier-jobs
wrangler queues create courier-events-dlq && wrangler queues create courier-jobs-dlq
# put the D1 and KV ids in wrangler.jsonc; set workers_dev or a custom-domain route
openssl rand -base64 32 | wrangler secret put ENCRYPTION_KEY
npm run deploy                       # applies the D1 migrations, then deploys
```

Then follow steps 2 and 3 above, or set `TEAM_DOMAIN` and `POLICY_AUD` with `wrangler secret put` once the Access application exists.

### One Courier per account

Courier manages account-wide things: the suppression list, Email Routing rules, DNS records, the API token. Run one Courier per Cloudflare account. The deploy form pre-selects existing resources whose names match (`courier`, `courier-events`, …), so a second install on the same account would share the first one's database and queues. For a development instance, use a second Cloudflare account.

### Uninstall

Courier has no self-destruct: it cannot delete its own Worker or database, and its token is scoped to email and DNS. In order:

1. In Courier, remove every domain (Domains → domain → Remove). The removal plan lists what goes and what stays: Courier deletes only what it created (the DNS records it added, Email Routing records, the sending domain at Cloudflare, the event subscription, the catch-all and zone routing once no other Courier domain needs them). Suppressions belong to the account and stay.
2. In Cloudflare: delete the Access application, revoke the API token Courier used (Profile → API Tokens), then delete the Worker, the D1 database, the KV namespace, the R2 bucket and the four queues (`courier-events`, `courier-jobs` and their `-dlq` twins).
3. Delete the repository the deploy button created in your GitHub account, if you no longer want it.

Verified destination addresses stay; they are harmless.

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

