// Ownsend's own mail headers are X-Ownsend-Id and X-Ownsend-App since 0.1.36, and x-ownsend- is the prefix apps may
// not set. An email scheduled before the update was checked against the old prefix (x-courier-), so its stored headers may
// hold an x-ownsend-* of the app's: buildPayload drops it, in any case, so the message never carries two ids.
import { describe, it, expect } from "vitest";
import { buildPayload } from "../src/send/send";
import { parseSendRequest } from "../src/send/request";

const stored = (headers: Record<string, string>) => ({
  from: { address: "noreply@mail.example.com", name: "" }, subject: "s", reply_to: null, html: null, text: "t", headers,
}) as unknown as Parameters<typeof buildPayload>[0];

describe("reserved header prefix", () => {
  it("a stored app header with the reserved prefix does not survive next to Ownsend's own", () => {
    const body = buildPayload(stored({ "x-ownsend-id": "custom", "X-OWNSEND-APP": "fake", "X-Case": "7", "X-Courier-Id": "kept" }), [], "em_1", "shop", []);
    expect(body.headers).toEqual({ "X-Case": "7", "X-Courier-Id": "kept", "X-Ownsend-Id": "em_1", "X-Ownsend-App": "shop" });
  });

  it("the API refuses x-ownsend-* and lets the old prefix through as an ordinary X- header", async () => {
    const base = { from: "Shop <noreply@mail.example.com>", to: "ann@example.org", subject: "s", text: "t" };
    await expect((async () => parseSendRequest({ ...base, headers: { "x-ownsend-id": "x" } }))()).rejects.toThrow(/reserved/);
    const ok = await parseSendRequest({ ...base, headers: { "X-Courier-Id": "x" } });
    expect(ok.headers).toMatchObject({ "X-Courier-Id": "x" });
  });
});
