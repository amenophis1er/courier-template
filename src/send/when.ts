/**
 * `scheduled_at`, as Resend takes it: ISO 8601, or plain English. Ownsend reads:
 *
 *   ISO 8601        2026-08-05T11:52:01.858Z, 2026-08-05T13:52+02:00, 2026-08-05 11:52 (no offset: UTC)
 *   relative        in 1 min, in 2 hours, in 1 hour 30 minutes, in a day, 90 seconds from now, now
 *   day and time    tomorrow at 9am, today at 17:30, Friday at 3pm ET, next monday 08:00 Europe/Paris, at noon
 *
 * Without a zone, times are UTC. Zones: UTC/GMT/Z, an offset (+02:00, UTC+2), an IANA name (Europe/Paris), or ET, CT, MT,
 * PT, CET, BST and their standard and daylight forms (EST, EDT, …), read as the region's local time on that day.
 * A weekday means its next occurrence (today if that time is still ahead); a day without a time means 09:00.
 */

const UNITS: Record<string, number> = {
  s: 1_000, sec: 1_000, secs: 1_000, second: 1_000, seconds: 1_000,
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, wk: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};
const WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, fifteen: 15, thirty: 30 };
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DAY_ABBR: Record<string, number> = { sun: 0, mon: 1, tue: 2, tues: 2, wed: 3, thu: 4, thur: 4, thurs: 4, fri: 5, sat: 6 };
const ZONES: Record<string, string> = {
  et: "America/New_York", est: "America/New_York", edt: "America/New_York",
  ct: "America/Chicago", cst: "America/Chicago", cdt: "America/Chicago",
  mt: "America/Denver", mst: "America/Denver", mdt: "America/Denver",
  pt: "America/Los_Angeles", pst: "America/Los_Angeles", pdt: "America/Los_Angeles",
  cet: "Europe/Paris", cest: "Europe/Paris", bst: "Europe/London",
};

/** The instant `s` names, read at `now`; null when Ownsend cannot read it. */
export function parseWhen(input: string, now: Date = new Date()): Date | null {
  const s = input.trim().toLowerCase().replace(/\s+/g, " ");
  if (!s || s.length > 100) return null;
  return iso(input.trim()) ?? relative(s, now) ?? dayTime(s, now);
}

function iso(s: string): Date | null {
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?\s*(Z|[+-]\d{2}:?\d{2}|[+-]\d{2})?$/i);
  if (!m) return null;
  const [, y, mo, d, h = "00", mi = "00", sec = "00", frac = "", off] = m;
  const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec, frac ? Math.round(Number(frac) * 1000) : 0);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== +y || check.getUTCMonth() !== +mo - 1 || check.getUTCDate() !== +d || +h > 23 || +mi > 59 || +sec > 59) return null;
  const offset = offsetMs(off ?? "Z");
  if (offset === null) return null;
  return new Date(ms - offset);
}

function offsetMs(off: string): number | null {
  if (/^z$/i.test(off)) return 0;
  const m = off.match(/^([+-])(\d{2}):?(\d{2})?$/);
  if (!m) return null;
  const v = (+m[2] * 60 + +(m[3] ?? 0)) * 60_000;
  if (+m[2] > 14 || +(m[3] ?? 0) > 59) return null;
  return m[1] === "-" ? -v : v;
}

function relative(s: string, now: Date): Date | null {
  if (s === "now" || s === "right now" || s === "immediately") return new Date(now);
  const m = s.match(/^in (.+)$/) ?? s.match(/^(.+) from now$/);
  if (!m) return null;
  // "1h30m" and "90s" are read as "1 h 30 m" and "90 s".
  const parts = m[1].replace(/,/g, " ").replace(/\band\b/g, " ").replace(/(\d)([a-z])/g, "$1 $2").replace(/([a-z])(\d)/g, "$1 $2").trim().split(" ").filter(Boolean);
  let total = 0;
  let i = 0;
  if (!parts.length) return null;
  while (i < parts.length) {
    // "1 hour", "an hour", "half an hour".
    let n: number, unit: string | undefined;
    if (parts[i] === "half" && (parts[i + 1] === "an" || parts[i + 1] === "a")) { n = 0.5; unit = parts[i + 2]; i += 3; }
    else { n = /^\d+(?:\.\d+)?$/.test(parts[i]) ? Number(parts[i]) : WORDS[parts[i]] ?? NaN; unit = parts[i + 1]; i += 2; }
    if (!Number.isFinite(n) || !unit || !(unit in UNITS)) return null;
    total += n * UNITS[unit];
  }
  const at = now.getTime() + Math.round(total);
  return Number.isFinite(at) && Math.abs(at) < 8.64e15 ? new Date(at) : null;
}

function dayTime(s: string, now: Date): Date | null {
  // [day] [at] [time] [zone], read word by word: "tomorrow at 9am", "friday 3 pm et", "at noon utc", "next monday".
  const w = s.replace(/,/g, " ").split(" ").filter(Boolean);
  let i = 0;
  let dayWord: string | null = null;
  if (w[i] === "today" || w[i] === "tonight" || w[i] === "tomorrow") dayWord = w[i++];
  else if ((w[i] === "next" || w[i] === "this") && weekday(w[i + 1] ?? "") !== null) { dayWord = `${w[i]} ${w[i + 1]}`; i += 2; }
  else if (weekday(w[i] ?? "") !== null) dayWord = w[i++];
  if (w[i] === "at") i++;
  let time: { h: number; m: number } | null = null;
  if (i < w.length) {
    // The time may be one word ("9am", "17:30", "noon") or two ("9 am", "9:30 pm").
    const two = w[i + 1] && /^(am|pm|a\.m\.|p\.m\.)$/.test(w[i + 1]) ? clock(w[i] + w[i + 1]) : null;
    if (two) { time = two; i += 2; }
    else { const one = clock(w[i]); if (one) { time = one; i += 1; } }
  }
  if (!dayWord && !time) return null;
  const zoneWord = w.slice(i).join(" ");
  if (zoneWord.includes(" ")) return null;
  const zone = zoneWord ? zoneOf(zoneWord) : { fixed: 0 };
  if (!zone) return null;
  time ??= dayWord === "tonight" ? { h: 20, m: 0 } : { h: 9, m: 0 };

  // Today's date in that zone, then the day asked for, then the wall time in that zone.
  const today = wallDate(now, zone);
  let add = 0;
  if (dayWord === "tomorrow") add = 1;
  else if (dayWord && dayWord !== "today" && dayWord !== "tonight") {
    const target = weekday(dayWord.replace(/^(next|this) /, ""))!;
    add = (target - today.dow + 7) % 7;
    if (add === 0 && (dayWord.startsWith("next ") || toInstant(today, 0, time, zone) <= now.getTime())) add = 7;
  }
  let at = toInstant(today, add, time, zone);
  // A time alone that has passed today means tomorrow.
  if (!dayWord && at <= now.getTime()) at = toInstant(today, 1, time, zone);
  return Number.isFinite(at) ? new Date(at) : null;
}

function weekday(w: string): number | null { const i = DAYS.indexOf(w); return i >= 0 ? i : DAY_ABBR[w] ?? null; }

function clock(t: string): { h: number; m: number } | null {
  if (t === "noon" || t === "midday") return { h: 12, m: 0 };
  if (t === "midnight") return { h: 0, m: 0 };
  const m = t.replace(/\s+/g, "").match(/^(\d{1,2})(?:[:.](\d{2}))?(am|pm|a\.m\.|p\.m\.)?$/);
  if (!m) return null;
  let h = +m[1];
  const mi = +(m[2] ?? 0);
  const ap = m[3]?.replace(/\./g, "");
  if (mi > 59) return null;
  if (ap) { if (h < 1 || h > 12) return null; h = (h % 12) + (ap === "pm" ? 12 : 0); }
  else if (!m[2] && h <= 12) return null; // "9" alone is ambiguous: ask for 9am or 09:00
  if (h > 23) return null;
  return { h, m: mi };
}

type Zone = { fixed: number } | { iana: string };
function zoneOf(z: string): Zone | null {
  if (z === "utc" || z === "gmt" || z === "z") return { fixed: 0 };
  const off = z.match(/^(?:utc|gmt)?([+-]\d{1,2})(?::?(\d{2}))?$/);
  if (off) { const v = offsetMs(`${off[1][0]}${off[1].slice(1).padStart(2, "0")}:${off[2] ?? "00"}`); return v === null ? null : { fixed: v }; }
  const iana = ZONES[z] ?? (z.includes("/") ? z.split("/").map((p) => p.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join("_")).join("/") : null);
  if (!iana) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: iana }); } catch { return null; }
  return { iana };
}

/** The offset of a zone at an instant, in ms (local = UTC + offset). */
function zoneOffset(zone: Zone, at: number): number {
  if ("fixed" in zone) return zone.fixed;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone.iana, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const local = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return local - Math.floor(at / 1000) * 1000;
}

function wallDate(now: Date, zone: Zone) {
  const local = new Date(now.getTime() + zoneOffset(zone, now.getTime()));
  return { y: local.getUTCFullYear(), mo: local.getUTCMonth(), d: local.getUTCDate(), dow: local.getUTCDay() };
}

/**
 * The instant a wall time names in a zone. NaN when that wall time does not exist (skipped by a daylight-saving change) or
 * happens twice (repeated by one): Ownsend does not guess, the caller gives an offset instead.
 */
function toInstant(day: { y: number; mo: number; d: number }, add: number, t: { h: number; m: number }, zone: Zone): number {
  const wall = Date.UTC(day.y, day.mo, day.d + add, t.h, t.m);
  // The zone's offsets either side of that day; each gives a candidate that is right only if it reads back as the wall time.
  const offsets = new Set([zoneOffset(zone, wall - 86_400_000), zoneOffset(zone, wall), zoneOffset(zone, wall + 86_400_000)]);
  const fits = [...new Set([...offsets].map((o) => wall - o))].filter((at) => at + zoneOffset(zone, at) === wall);
  return fits.length === 1 ? fits[0] : NaN;
}
