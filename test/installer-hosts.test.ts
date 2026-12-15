import { describe, it, expect } from "vitest";
import { route, type WorkerEnv } from "../installer/src/worker";

/** The installer's own Worker (installer/src/worker.ts): what its host answers, apart from the installer's calls themselves. */
const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
let manifest: string | null = JSON.stringify({ version: "0.1.38" });
const ASSETS = { fetch: async (r: Request | string) => {
  const u = new URL(typeof r === "string" ? r : r.url);
  if (u.pathname === "/install/bundle/manifest.json") return manifest === null ? new Response("Not found", { status: 404 }) : new Response(manifest, { headers: { "Content-Type": "application/json" } });
  return new Response(`asset ${u.pathname}`);
} } as unknown as Fetcher;
const env: WorkerEnv = { ASSETS, INSTALLER_KEY: KEY, OAUTH_CLIENT_ID: "client123", PUBLIC_ORIGIN: "https://install.ownsend.dev", SITE_ORIGIN: "https://ownsend.dev" };
const go = (url: string, init?: RequestInit) => route(new Request(url, { redirect: "manual", ...init }), env, (() => { throw new Error("no network in this test"); }) as unknown as typeof fetch);

describe("the installer's host", () => {
  it("runs the installer, with host-only cookies and its own callback, and is never indexed", async () => {
    const login = await go("https://install.ownsend.dev/install/login");
    expect(login.status).toBe(302);
    const to = new URL(login.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
    expect(to.searchParams.get("redirect_uri")).toBe("https://install.ownsend.dev/install/callback");
    // Host-only: no Domain attribute, so no other host ever receives the sealed grant.
    expect(login.headers.get("set-cookie")).not.toMatch(/domain=/i);
    expect(login.headers.get("x-robots-tag")).toBe("noindex");
    for (const p of ["/install/", "/uninstall/", "/signin/", "/site.css", "/favicon.svg"]) {
      const r = await go(`https://install.ownsend.dev${p}`);
      expect([r.status, await r.text(), r.headers.get("x-robots-tag")], p).toEqual([200, `asset ${p}`, "noindex"]);
    }
  });

  it("sends its root to /install/ and every other page to the website, keeping path and query", async () => {
    const root = await go("https://install.ownsend.dev/");
    expect([root.status, root.headers.get("location")]).toEqual([302, "/install/"]);
    for (const p of ["/changelog/", "/privacy/", "/index.html", "/docs/", "/docs/api/send/?a=1"]) {
      const r = await go(`https://install.ownsend.dev${p}`);
      expect([r.status, r.headers.get("location")], p).toEqual([301, `https://ownsend.dev${p}`]);
    }
    expect((await go("https://install.ownsend.dev/installed/")).status).toBe(301); // a prefix is not a match
  });

  it("never serves the bundle, and says which version it carries", async () => {
    for (const p of ["/install/bundle/manifest.json", "/install/bundle/worker.js", "/install/bundle/files/app.js"]) expect((await go(`https://install.ownsend.dev${p}`)).status, p).toBe(404);
    const v = await go("https://install.ownsend.dev/install/version");
    expect([v.status, await v.json(), v.headers.get("cache-control")]).toEqual([200, { version: "0.1.38" }, "no-store"]);
    manifest = null;
    try {
      const none = await go("https://install.ownsend.dev/install/version");
      expect([none.status, await none.json()]).toEqual([503, { version: null }]);
    } finally { manifest = JSON.stringify({ version: "0.1.38" }); }
  });

  it("refuses the installer's calls from another origin, and anything but POST", async () => {
    const other = await go("https://install.ownsend.dev/install/api/preflight", { method: "POST", body: "{}", headers: { Origin: "https://ownsend.dev" } });
    expect(other.status).toBe(403);
    expect((await go("https://install.ownsend.dev/install/api/preflight")).status).toBe(405);
  });

  it("plain http goes to https on the same host, a POST with 308", async () => {
    const r = await go("http://install.ownsend.dev/install/login?then=signin");
    expect([r.status, r.headers.get("location")]).toEqual([301, "https://install.ownsend.dev/install/login?then=signin"]);
    expect((await go("http://install.ownsend.dev/install/api/session", { method: "POST" })).status).toBe(308);
  });

  it("wrangler dev on localhost serves it over http", async () => {
    expect([(await go("http://localhost:8787/install/")).status, (await go("http://127.0.0.1:8787/install/login")).status]).toEqual([200, 302]);
    expect((await go("http://localhost.example.com/install/")).status).toBe(301); // not a prefix match
  });
});
