# Courier dashboard (`public/`)

The dashboard is a dependency-free single-page app in vanilla ES modules. No build step, no framework, no CDN, no
external fonts. The Worker serves this folder under `/app/*` after the Cloudflare Access and owner gates
(`/app/x` → `public/x`, unknown paths → `index.html`), so client-side routes are real URLs.

The decision and its reasons are in `docs/design/07-templates.md`.

## Layout

| Path | Role |
| --- | --- |
| `index.html` | Shell document: loads the three stylesheets, applies the persisted theme before first paint, boots `app.js`. |
| `app.js` | Router (history API), shell (nav, top bar, banner slot, theme toggle, narrow nav), interstitials (preflight, session expired, not owner, owner inconsistent). |
| `api.js` | `request/get/post/patch/put/del` fetch wrapper, `ApiError {status, name, message, requestId}`, the `USE_FIXTURES` map. |
| `app.css` | Layout and component classes ported from the artboards. Only this file may be edited; `tokens.css` and `components.css` are byte-identical copies of `docs/design/system/` and are replaced, never patched. |
| `screens/*.js` | One module per screen. Each exports `render(ctx) → Node | Promise<Node>` and optionally `title(ctx)`, `crumbs(ctx)`, `bare = true` (render without the shell). |
| `ui/*.js` | Components as functions returning DOM: `html.js` (escaping template tag), `icons.js`, `chip.js` (vocabularies), `table.js`, `filter.js`, `forms.js`, `dialog.js` (confirm, key reveal, form dialog), `drawer.js`, `outcome.js` (outcome row + evidence), `viewer.js` (sandboxed body), `dns.js` (records comparison), `bits.js` (panel, dl, tabs, as-of, totals, stage rail, banner, interstitial), `copy.js` (copyable id, code block), `popover.js` (tooltip, menu, popover), `glossary.js`, `format.js`. |
| `fixtures/*.js` | Sample data for endpoints the backend does not serve yet. Each exports `handle(method, path, params, body, query)`. |

`ctx` passed to screens: `{ params, query, path, variant, navigate(path, {replace}), signal, whoami, isNarrow(), setCrumbs(items), setTitle(text), refresh(), onOpen(fn) }`.

## Rules the code follows

- Never `innerHTML` with data. Build DOM with the `html` tag: every `${…}` is escaped unless it is a Node, an array of
  Nodes, or `raw()` markup from this codebase (icons). Do not interpolate attribute *fragments* (`${cond ? 'x="y"' : ""}`).
  Boolean attributes are written unquoted with a boolean value, `disabled=${cond}` or `checked=${cond}`: `true` renders
  `disabled=""`, `false`/`null`/`undefined` drops the attribute. Anything else is set with `el.setAttribute` after creation.
- An `href` that comes from the server (alert links, `needs_attention`, download links, About URLs) goes through
  `safeHref()` from `ui/format.js`: it keeps `/app/…` paths and `https:` URLs and turns everything else into `#`.
- Mutations go through `post/patch/put/del`. The browser sends the page `Origin` on every non-GET request (it is a
  forbidden header, scripts cannot set it); the Worker refuses other origins with `403 bad_origin`. Requests use
  `redirect: "manual"`, so an expired Access session (a redirect to the team login, or a non-JSON body on `/app/api/*`)
  becomes `401 access_expired` and the "session expired" interstitial, not "Could not reach Courier".
- Auth failures are handled once: `api.js` calls the handler registered by `app.js`, which swaps the shell for the
  matching interstitial (`401 access_*`, `403 not_owner`, `503 owner_inconsistent`). The `owner_inconsistent` page
  carries the recovery procedure inline (a copy of `RECOVERY` in `src/app/routes.ts`; keep them identical) because
  `/app/api/recovery` sits behind the same gate.
- Drawers opened with an `id` put `?open=<id>` in the URL (`history.pushState`); Back closes them and a deep link reopens
  them after the list renders. The router treats a popstate that changes only `open` as a drawer event and does not
  re-render the screen. Screens with drawers register `ctx.onOpen(id => …)`.
- `ctx.setCrumbs` / `ctx.setTitle` are no-ops once the route's `signal` is aborted, so a slow response cannot relabel the
  next screen; timers and observers a screen starts are cleared on `ctx.signal` `abort`.
- Glossary chips inside table rows are not tab stops; they become focusable while focus is inside their row.
- Copy: short declaratives, no exclamation marks; identifiers readable (`bounced_hard` → "Bounced (hard)"); relative
  time in lists with absolute UTC on hover; ids monospace, truncated in the middle, with a copy button.
- Status chips take `chip(vocabulary, word)`; tones come from `VOCAB` in `ui/chip.js`, which mirrors the system README.
- Motion: only `.arrive` on rows that are new, skeletons while loading, no spinners.

## Flipping a fixture to the live route

Each fixture-backed endpoint is one line in `USE_FIXTURES` in `api.js`, keyed `"METHOD /api/path/:param"`.
Delete the line when the Worker route ships; the screen then calls the real endpoint with no other change, as long as
the response matches the contract in `docs/design/07-templates.md` §3. Delete the fixture module when nothing imports it.

## Adding a screen

1. Create `screens/<name>.js` exporting `render(ctx)` (and `title`, `crumbs` as needed). Build the page from `ui/*`
   functions; fetch in `render` and return the finished node, or return a node with skeletons and fill panels as their
   requests resolve (see `screens/overview.js`).
2. Add the route to `ROUTES` in `app.js` (patterns use `:param` segments), and a nav entry in `NAV` if it is top-level.
3. If the endpoint does not exist yet, add a fixture module and one `USE_FIXTURES` line, and record the expected
   contract in `docs/design/07-templates.md`.
4. Run the checks below.

## Checks

```sh
node /path/to/smoke.mjs public          # node --check every module, resolve every relative import and named export
node /path/to/serve.mjs public 8791     # static preview that maps /app/* like the Worker; /app/api/* answers 404
```

Both scripts live outside the repo (see the CR-15 report); any static server works if it serves `public/x` at `/app/x`
and falls back to `index.html`. Live-only screens (Apps, App detail, Domains list, Preflight) show their error state
without the Worker; everything on fixtures renders fully. With `wrangler dev`, the Access gate returns 401 unless a valid
`CF_Authorization` cookie is present.
