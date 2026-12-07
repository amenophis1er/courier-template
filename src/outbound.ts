/**
 * The one place outbound HTTP leaves the Worker (Cloudflare API, attachment URLs, webhooks). Tests swap `outbound.fetch`
 * for a fake instead of patching globals; production never touches it.
 */
export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;
export const outbound: { fetch: FetchLike } = { fetch: (input, init) => fetch(input, init) };
