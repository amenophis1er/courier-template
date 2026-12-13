/// <reference types="vite/client" />
import { describe, it, expect } from "vitest";
// The consent screen's source as text: its markup, its inline styles and its inline logo all live in this one module.
import source from "../public/screens/connect.js?raw";

// the OAuth consent page is served behind Cloudflare Access and stands alone; it loads nothing from another origin.
describe("consent page", () => {
  it("references no external URL in src or href attributes or CSS url()", () => {
    const external = [
      ...source.matchAll(/\b(?:src|href|action|srcset|xlink:href)\s*=\s*["']?\s*(?:https?:)?\/\/[^"'\s>]*/gi),
      ...source.matchAll(/url\(\s*["']?\s*(?:https?:)?\/\/[^)]*\)/gi),
      ...source.matchAll(/@import\s+["']?\s*(?:https?:)?\/\//gi),
    ].map((m) => m[0]);
    expect(external).toEqual([]);
    // Its own look travels with it: inline styles and the inline envelope, no stylesheet link.
    expect(source).toContain("<style>");
    expect(source).toContain("<svg");
    expect(source).not.toMatch(/<link\b/i);
  });
});
