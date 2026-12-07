// Crockford base32 ULID, 26 chars, monotonic within a millisecond is not needed (ids are unique by randomness).
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let t = now;
  const time = new Array<string>(10);
  for (let i = 9; i >= 0; i--) { time[i] = ALPHABET[t % 32]; t = Math.floor(t / 32); }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let rand = "";
  for (let i = 0; i < 16; i++) rand += ALPHABET[bytes[i] % 32];
  return time.join("") + rand;
}

export const newId = (prefix: string) => `${prefix}_${ulid()}`;
export const attemptId = () => newId("em");
export const inboundId = () => newId("in");
export const rejectionId = () => newId("rj");
export const requestId = () => newId("req");

export const nowIso = () => new Date().toISOString();
export const plusMs = (iso: string, ms: number) => new Date(new Date(iso).getTime() + ms).toISOString();
