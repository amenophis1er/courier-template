import type { Env } from "./env";

const te = new TextEncoder();
const td = new TextDecoder();

export async function sha256Hex(s: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(s))));
}

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export function toBase64Url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export const fromBase64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
export const toBase64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };

export const randomBytes = (n: number) => crypto.getRandomValues(new Uint8Array(n));

/** Constant-time comparison of two strings of the same alphabet. Always walks the longer input. */
export function constantTimeEqual(a: string, b: string): boolean {
  const x = te.encode(a), y = te.encode(b);
  const n = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/** True when the secret is 32 bytes of base64 (the `openssl rand -base64 32` form). */
export function isBase64Key(b64: string | undefined): boolean {
  if (!b64) return false;
  try { return fromBase64(b64).length === 32; } catch { return false; }
}

/**
 * The 32 key bytes behind ENCRYPTION_KEY. A base64 32-byte value is used as is (installs made before the deploy button);
 * any other string of 32+ characters is hashed, so the deploy page can take whatever random string the installer pastes.
 */
export async function keyBytes(env: Env): Promise<Uint8Array> {
  const raw = env.ENCRYPTION_KEY ?? "";
  if (isBase64Key(raw)) return fromBase64(raw);
  if (raw.length < 32) throw new Error("ENCRYPTION_KEY must be at least 32 characters.");
  return new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode(raw)));
}

let aesKey: { raw: string; key: CryptoKey } | null = null;
async function aes(env: Env): Promise<CryptoKey> {
  if (aesKey && aesKey.raw === env.ENCRYPTION_KEY) return aesKey.key;
  const key = await crypto.subtle.importKey("raw", await keyBytes(env), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  aesKey = { raw: env.ENCRYPTION_KEY, key };
  return key;
}

export interface Sealed { iv: string; ciphertext: string }

/** AES-GCM under ENCRYPTION_KEY (spec §8): used for webhook signing secrets and the Cloudflare token. */
export async function seal(env: Env, plaintext: string): Promise<Sealed> {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aes(env), te.encode(plaintext));
  return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ct)) };
}

export async function open(env: Env, s: Sealed): Promise<string> {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(s.iv) }, await aes(env), fromBase64(s.ciphertext));
  return td.decode(pt);
}
