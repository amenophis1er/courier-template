// Ownsend's own mail headers are X-Ownsend-Id and X-Ownsend-App, and x-ownsend- is the prefix apps may not set. The API
// refuses it; buildPayload drops one that is stored anyway, so the message never carries two ids.
import { describe, it, expect } from "vitest";
import { buildPayload } from "../src/send/send";
import { parseSendRequest } from "../src/send/request";

const stored = (headers: Record<string, string>) => ({
  from: { address: "noreply@mail.example.com", name: "" }, subject: "s", reply_to: null, html: null, text: "t", headers,
}) as unknown as Parameters<typeof buildPayload>[0];

describe("reserved header prefix", () => {
  it("a stored app header with the reserved prefix does not survive next to Ownsend's own", () => {
    const body = buildPayload(stored({ "x-ownsend-id": "custom", "X-OWNSEND-APP": "fake", "X-Case": "7" }), [], "em_1", "shop", []);
    expect(body.headers).toEqual({ "X-Case": "7", "X-Ownsend-Id": "em_1", "X-Ownsend-App": "shop" });
  });

  it("the API refuses x-ownsend-* and lets another X- header through", async () => {
    const base = { from: "Shop <noreply@mail.example.com>", to: "ann@example.org", subject: "s", text: "t" };
    await expect((async () => parseSendRequest({ ...base, headers: { "x-ownsend-id": "x" } }))()).rejects.toThrow(/reserved/);
    const ok = await parseSendRequest({ ...base, headers: { "X-Case": "x" } });
    expect(ok.headers).toMatchObject({ "X-Case": "x" });
  });
});
