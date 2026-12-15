/** The Cloudflare calls the installer makes with the visitor's OAuth token. Every request names itself: the
 *  OAuth and API edges refuse a client without a User-Agent (error 1010). */
export const UA = "courier-installer/1 (+https://install.ownsend.dev/install/)";
export const API = "https://api.cloudflare.com/client/v4";
export const DASH = "https://dash.cloudflare.com";

export type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class CfError extends Error {
  constructor(public status: number, public code: number | null, message: string, public path: string) { super(message); this.name = "CfError"; }
}

export interface Api {
  call<T = any>(method: string, path: string, body?: unknown): Promise<T>;
  /** A non-JSON body (multipart: fetch sets its own Content-Type); `bearer` replaces the token (asset upload JWTs). */
  raw(method: string, path: string, body: BodyInit, bearer?: string): Promise<any>;
}

export function api(fetcher: Fetch, token: string): Api {
  async function send(method: string, path: string, body: BodyInit | undefined, contentType: string | undefined, bearer: string) {
    const headers: Record<string, string> = { Authorization: `Bearer ${bearer}`, "User-Agent": UA, Accept: "application/json" };
    if (contentType) headers["Content-Type"] = contentType;
    const r = await fetcher(API + path, { method, headers, body });
    const text = await r.text();
    let j: any = null;
    try { j = text ? JSON.parse(text) : null; } catch { j = null; }
    if (!r.ok || (j && j.success === false)) {
      const e = j?.errors?.[0];
      throw new CfError(r.status, typeof e?.code === "number" ? e.code : null, e?.message ? String(e.message) : `HTTP ${r.status}`, path);
    }
    return j;
  }
  return {
    async call(method, path, body) { return (await send(method, path, body === undefined ? undefined : JSON.stringify(body), body === undefined ? undefined : "application/json", token))?.result; },
    async raw(method, path, body, bearer) { return send(method, path, body, undefined, bearer ?? token); },
  };
}

/** All pages of a list endpoint (bounded). */
export async function pages<T>(a: Api, path: string, max = 10, per = 100): Promise<T[]> {
  const out: T[] = [];
  for (let p = 1; p <= max; p++) {
    const r = await a.call<T[]>("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=${per}&page=${p}`);
    out.push(...(r ?? []));
    if (!r || r.length < per) break;
  }
  return out;
}
