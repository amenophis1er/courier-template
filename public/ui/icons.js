// SVG glyphs copied from the artboards (docs/design/system/*.dc.html). Returned as trusted Raw markup.
// Tone glyphs: good circle+check, progress half circle, waiting hourglass, warning triangle, bad square+cross,
// bad strong filled square (knockout cross), uncertain diamond+question, muted dashed circle+dash.
import { raw } from "./html.js";

const wrap = (inner, size = 14, extra = "") =>
  `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex: none"${extra}>${inner}</svg>`;

const PATHS = {
  good: '<circle cx="8" cy="8" r="6.25"></circle><path d="M5.2 8.2l1.9 1.9 3.7-4"></path>',
  progress: '<circle cx="8" cy="8" r="6.25"></circle><path d="M8 3.25a4.75 4.75 0 0 1 0 9.5z" fill="currentColor" stroke="none"></path>',
  waiting: '<path d="M3.5 1.75h9M3.5 14.25h9M4.5 1.75c0 3.2 3.5 4.3 3.5 6.25S4.5 11.05 4.5 14.25M11.5 1.75c0 3.2-3.5 4.3-3.5 6.25s3.5 3.05 3.5 6.25"></path><path d="M6 13.4L8 11l2 2.4z" fill="currentColor" stroke="none"></path>',
  warning: '<path d="M8 1.9l6.6 11.7H1.4z"></path><path d="M8 6.2v3.3"></path><circle cx="8" cy="11.6" r="0.4" fill="currentColor"></circle>',
  bad: '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="1.5"></rect><path d="M5.5 5.5l5 5M10.5 5.5l-5 5"></path>',
  "bad-strong": '<rect x="1.75" y="1.75" width="12.5" height="12.5" rx="1.5" fill="currentColor"></rect><path d="M5.5 5.5l5 5M10.5 5.5l-5 5" stroke="var(--knock)" stroke-width="1.75"></path>',
  uncertain: '<path d="M8 1.2l6.8 6.8L8 14.8 1.2 8z"></path><path d="M6.7 6.6a1.4 1.4 0 1 1 2 1.25c-.45.22-.7.5-.7.95v.2"></path><circle cx="8" cy="10.9" r="0.4" fill="currentColor"></circle>',
  muted: '<circle cx="8" cy="8" r="6.25" stroke-dasharray="2.2 2.4"></circle><path d="M5.5 8h5"></path>',
  // UI icons
  close: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"></path>',
  copy: '<rect x="5.5" y="5.5" width="8" height="8" rx="1.25"></rect><path d="M10.5 5.5V3.75c0-.7-.55-1.25-1.25-1.25h-5.5c-.7 0-1.25.55-1.25 1.25v5.5c0 .7.55 1.25 1.25 1.25H5.5"></path>',
  check: '<path d="M3.5 8.5l3 3 6-7"></path>',
  down: '<path d="M4 6l4 4 4-4"></path>',
  right: '<path d="M6 4l4 4-4 4"></path>',
  up: '<path d="M8 13V3.5M4.5 7L8 3.5 11.5 7"></path>',
  kebab: '<circle cx="8" cy="3.5" r="0.9" fill="currentColor"></circle><circle cx="8" cy="8" r="0.9" fill="currentColor"></circle><circle cx="8" cy="12.5" r="0.9" fill="currentColor"></circle>',
  refresh: '<path d="M13 4.5v3h-3"></path><path d="M12.6 7.5A5 5 0 1 0 11.5 11.6"></path>',
  download: '<path d="M8 2.5v7.5M4.75 6.75L8 10l3.25-3.25M3 13.5h10"></path>',
  calendar: '<rect x="2.5" y="3.5" width="11" height="10" rx="1.25"></rect><path d="M2.5 6.5h11M5.5 2v3M10.5 2v3"></path>',
  filter: '<path d="M2 3.5h12M4.5 8h7M7 12.5h2"></path>',
  search: '<circle cx="7" cy="7" r="4.25"></circle><path d="M10.25 10.25L13.5 13.5"></path>',
  info: '<circle cx="8" cy="8" r="6.25"></circle><path d="M8 7.25v3.5"></path><circle cx="8" cy="5.1" r="0.45" fill="currentColor"></circle>',
  help: '<circle cx="8" cy="8" r="6.25"></circle><path d="M6.4 6.3a1.65 1.65 0 1 1 2.3 1.5c-.5.25-.7.55-.7 1.05v.3"></path><circle cx="8" cy="11.3" r="0.45" fill="currentColor"></circle>',
  collapse: '<path d="M10 4L6 8l4 4"></path><path d="M2.5 2.5v11"></path>',
  menu: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"></path>',
  sun: '<circle cx="8" cy="8" r="3"></circle><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1"></path>',
  moon: '<path d="M13.5 9.5A6 6 0 0 1 6.5 2.5a6 6 0 1 0 7 7z"></path>',
  // navigation
  overview: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"></rect><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"></rect><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"></rect><rect x="9" y="9" width="4.5" height="4.5" rx="1"></rect>',
  log: '<path d="M5.5 4h8M5.5 8h8M5.5 12h8"></path><circle cx="2.75" cy="4" r="0.5" fill="currentColor"></circle><circle cx="2.75" cy="8" r="0.5" fill="currentColor"></circle><circle cx="2.75" cy="12" r="0.5" fill="currentColor"></circle>',
  apps: '<path d="M8 1.75l5.75 3.1v6.3L8 14.25l-5.75-3.1v-6.3z"></path><path d="M2.25 4.85L8 8l5.75-3.15M8 8v6.25"></path>',
  domains: '<circle cx="8" cy="8" r="6.25"></circle><path d="M1.75 8h12.5M8 1.75c1.8 1.9 2.6 4 2.6 6.25S9.8 12.35 8 14.25C6.2 12.35 5.4 10.25 5.4 8S6.2 3.65 8 1.75z"></path>',
  suppressions: '<circle cx="8" cy="8" r="6.25"></circle><path d="M3.6 3.6l8.8 8.8"></path>',
  templates: '<path d="M4 2.5h5.5L12 5v8.5H4z"></path><path d="M9.5 2.5V5H12M6 8h4M6 10.5h4"></path>',
  mail: '<rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.5"></rect><path d="M1.75 5l6.25 4.25L14.25 5"></path>',
  plus: '<path d="M8 3v10M3 8h10"></path>',
  user: '<circle cx="8" cy="5.5" r="2.75"></circle><path d="M2.75 14c.6-2.9 2.75-4.5 5.25-4.5s4.65 1.6 5.25 4.5"></path>',
  settings: '<path d="M2.5 4.5h6M11.5 4.5h2M2.5 11.5h2M7.5 11.5h6"></path><circle cx="10" cy="4.5" r="1.5"></circle><circle cx="6" cy="11.5" r="1.5"></circle>',
};

/** icon("copy") → Raw svg at 14 px; icon("apps", 16) for navigation. */
export function icon(name, size = 14) {
  const p = PATHS[name];
  if (!p) throw new Error(`unknown icon ${name}`);
  return raw(wrap(p, size));
}

/** The glyph for a tone, wrapped in a coloured span: <span class="glyph g-bad">…</span>. */
export function toneGlyph(tone, { top = false, size = 14 } = {}) {
  const name = tone === "bad-strong" ? "bad-strong" : tone;
  const cls = tone === "bad-strong" ? "g-bad" : `g-${tone}`;
  return raw(`<span class="${top ? "glyph-top" : "glyph"} ${cls}">${wrap(PATHS[name], size)}</span>`);
}
