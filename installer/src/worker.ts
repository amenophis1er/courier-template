import { handle, type InstallerEnv } from "./index";

/**
 * The installer's own Worker, on its own host (install.ownsend.dev): the pages /install/, /uninstall/ and /signin/, their
 * calls under /install/api/, and the sign-in with Cloudflare. Its host-only cookies hold the sealed Cloudflare grant, which
 * is why it shares a host with nothing else: the website lives on ownsend.dev, in another Worker.
 *   /                      to /install/
 *   /install/version       which Ownsend this installer installs: the version of the bundle it carries
 *   any other page         to the same path on the website (an old link, a mistyped one)
 *   plain http             to https on the same host
 * Nothing here is indexed. The bundle itself (/install/bundle/) is read through the assets binding and never served.
 */
export interface WorkerEnv extends InstallerEnv { SITE_ORIGIN: string }

const INSTALLER_PATH = /^\/(install|uninstall|signin)(\/|$)/;
const moved = (to: string, status = 301) => new Response(null, { status, headers: { Location: to, "Cache-Control": "public, max-age=3600" } });

export async function route(req: Request, env: WorkerEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url);
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const rest = url.pathname + url.search;
  // A POST keeps its method and body across a redirect only with 308.
  const keep = req.method === "GET" || req.method === "HEAD" ? 301 : 308;

  if (url.protocol === "http:" && !local) return moved(`https://${url.host}${rest}`, keep);
  if (url.pathname === "/") return moved("/install/", 302);
  if (url.pathname === "/install/version") {
    const r = await env.ASSETS.fetch(new Request(new URL("/install/bundle/manifest.json", env.PUBLIC_ORIGIN).toString()));
    const m = r.ok ? await r.json<{ version?: string }>().catch(() => null) : null;
    return Response.json({ version: m?.version ?? null }, { status: m?.version ? 200 : 503, headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" } });
  }
  if (!INSTALLER_PATH.test(url.pathname) && /\.html?$|\/$/.test(url.pathname)) return moved(`${new URL(env.SITE_ORIGIN).origin}${rest}`, keep);
  const r = await handle(req, env, fetcher);
  const out = new Response(r.body, r);
  out.headers.set("X-Robots-Tag", "noindex");
  return out;
}

export default { fetch: (req: Request, env: WorkerEnv) => route(req, env) } satisfies ExportedHandler<WorkerEnv>;
