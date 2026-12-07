/** A ForwardableEmailMessage for tests: headers from the raw MIME, a single-use raw stream, forward/reject spies. */
export interface FakeMail extends ForwardableEmailMessage { forwards: string[]; rejected: string | null; forwardError: ((rcpt: string) => Error | null) | null; rawRead: number }

export function mime(opts: { from?: string; to?: string; subject?: string; messageId?: string | null; date?: string; text?: string; html?: string; attachments?: { name: string; type: string; content: string }[]; extraHeaders?: Record<string, string> } = {}): string {
  const h: string[] = [];
  h.push(`From: ${opts.from ?? "Ann <ann@sender.example>"}`);
  h.push(`To: ${opts.to ?? "sales@a.example.com"}`);
  h.push(`Subject: ${opts.subject ?? "Hello"}`);
  h.push(`Date: ${opts.date ?? "Sat, 06 Dec 2026 10:00:00 +0000"}`);
  if (opts.messageId !== null) h.push(`Message-ID: ${opts.messageId ?? "<msg1@sender.example>"}`);
  for (const [k, v] of Object.entries(opts.extraHeaders ?? {})) h.push(`${k}: ${v}`);
  const text = opts.text ?? "Hi there";
  if (!opts.html && !opts.attachments?.length) {
    h.push("Content-Type: text/plain; charset=utf-8", "MIME-Version: 1.0");
    return `${h.join("\r\n")}\r\n\r\n${text}\r\n`;
  }
  const b = "BOUNDARY42";
  h.push("MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${b}"`);
  const parts: string[] = [`--${b}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n`];
  if (opts.html) parts.push(`--${b}\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${opts.html}\r\n`);
  for (const a of opts.attachments ?? []) parts.push(`--${b}\r\nContent-Type: ${a.type}; name="${a.name}"\r\nContent-Disposition: attachment; filename="${a.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa(a.content)}\r\n`);
  return `${h.join("\r\n")}\r\n\r\n${parts.join("")}--${b}--\r\n`;
}

export function mail(raw: string, env: { from?: string; to?: string } = {}): FakeMail {
  const headEnd = raw.indexOf("\r\n\r\n");
  const headers = new Headers();
  for (const line of raw.slice(0, headEnd < 0 ? raw.length : headEnd).replace(/\r\n[ \t]+/g, " ").split("\r\n")) {
    const i = line.indexOf(":");
    if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  const bytes = new TextEncoder().encode(raw);
  const m: FakeMail = {
    from: env.from ?? "ann@sender.example",
    to: env.to ?? "sales@a.example.com",
    headers,
    rawSize: bytes.byteLength,
    get raw() { m.rawRead++; return new Response(bytes).body!; },
    canBeForwarded: true,
    forwards: [], rejected: null, forwardError: null, rawRead: 0,
    setReject(reason: string) { m.rejected = reason; },
    async forward(rcpt: string) { const e = m.forwardError?.(rcpt); if (e) throw e; m.forwards.push(rcpt); },
    async reply() { throw new Error("not in tests"); },
  } as unknown as FakeMail;
  return m;
}
