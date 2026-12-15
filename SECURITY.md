# Security

## Reporting a vulnerability

Please report it privately, not in a public issue: on this repository open **Security**, then **Report a vulnerability**. Only the maintainers see the report.

Say what you found, how to reproduce it and what an attacker gains. You will get an answer within a few days. Once a fix is released the report is published, with credit to you if you want it.

## What is in scope

- The Worker in this repository: sign-in and sessions, app keys and owner tokens, the send API, webhooks and their signatures, inbound mail handling, the MCP servers, and anything that lets one app see or do what belongs to another or to the owner.
- The installer at install.ownsend.dev (`installer/`): its sign-in with Cloudflare, the grant it holds in the visitor's browser, and what it creates, updates or deletes in an account.
- The release process of this repository, which also deploys the installer.

Each Ownsend runs on its owner's Cloudflare account. A problem in one particular install's configuration (its Access policy, its DNS, its tokens) is for that install's owner; a problem in Cloudflare itself is for Cloudflare.

## Supported versions

Only the latest release gets fixes. Installs say when a newer one exists, and updating is one click or one `git pull`.
