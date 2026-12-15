/** Sealed cookies (AES-GCM under INSTALLER_KEY) and PKCE. The visitor's OAuth token lives only in their own browser,
 *  sealed; the installer keeps nothing between requests. */
const enc = new TextEncoder(), dec = new TextDecoder();

export const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
export const random = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

async function key(secret: string, usage: ("encrypt" | "decrypt")[]) {
  const raw = Uint8Array.from(atob(secret), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("INSTALLER_KEY must be 32 bytes, base64");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, usage);
}

/** Seals a JSON value with an expiry and a purpose; unseal refuses another purpose or an expired value. */
export async function seal(secret: string, purpose: string, value: unknown, ttlS: number): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = enc.encode(JSON.stringify({ p: purpose, e: Math.floor(Date.now() / 1000) + ttlS, v: value }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await key(secret, ["encrypt"]), body));
  return `${b64u(iv)}.${b64u(ct)}`;
}

export async function unseal<T>(secret: string, purpose: string, sealed: string | null | undefined): Promise<T | null> {
  if (!sealed) return null;
  const [iv, ct] = sealed.split(".");
  if (!iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64u(iv) }, await key(secret, ["decrypt"]), unb64u(ct));
    const o = JSON.parse(dec.decode(pt)) as { p: string; e: number; v: T };
    if (o.p !== purpose || o.e < Math.floor(Date.now() / 1000)) return null;
    return o.v;
  } catch { return null; }
}

export async function pkce() {
  const verifier = random(48);
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
  return { verifier, challenge };
}

export function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) { const [k, ...v] = part.trim().split("="); if (k === name) return v.join("="); }
  return null;
}
export const setCookie = (name: string, value: string, maxAgeS: number) => `${name}=${value}; Path=/install; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeS}`;
