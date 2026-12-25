/**
 * Usage and rate limits, read from what an engine said when it stopped. Each
 * agent words it differently — Claude Code's "resets 8pm (Asia/Shanghai)", an
 * API's "retry after 20:00", Codex's "try again in 2 hours" — so this reads
 * the shapes they use rather than any one of them.
 */

import type { LanguageTag } from "@tomradex/domain";
import { AGENT_WORDS } from "./words.js";

const LIMITED = /\b(rate[ _-]?limit(?:ed)?|usage limit|limit reached|hit your (?:\w+ )?limit|too many requests|quota (?:exceeded|exhausted)|resource[_ ]exhausted|usage_?limit_?exceeded)\b|\b429\b/i;
// Out of money is a limit that no clock lifts.
const NOT_A_WAIT = /\b(insufficient (?:balance|credits?|funds)|billing|payment required|credit balance|out of credits|402)\b/i;

/** The engine stopped on a limit that lifts by itself, as far as its words say. */
export const looksRateLimited = (text: string | null | undefined): boolean => !!text && LIMITED.test(text) && !NOT_A_WAIT.test(text);

// Narrower than NOT_A_WAIT: any failure may mention "billing", and only saying the money ran out counts here.
const OUT_OF_BALANCE = /\b(insufficient[ _](?:balance|credits?|funds|quota)|payment required|credit balance|out of credits|exceeded your current quota|billing_error)\b|(?:^|\b(?:status|code|http|error|failed)\b\W*)402\b|余额不足|欠费/i;

/** The engine stopped because the account is out of money, as far as its words say. */
export const looksOutOfBalance = (text: string | null | undefined): boolean => !!text && OUT_OF_BALANCE.test(text);

const OUTAGE =
  /\b(?:fetch failed|ECONN(?:REFUSED|RESET|ABORTED)|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|network (?:error|is unreachable|connection)|unreachable on the network|connection (?:error|reset|refused|closed|lost|aborted|timed out)|(?:request|operation) timed out|could(?: not|n't) resolve host|(?:unable|failed) to connect|couldn't connect|error (?:connecting|sending request)|aborted due to timeout|at capacity|stream disconnected|went to sleep|overloaded(?:_error)?|bad gateway|service (?:temporarily )?unavailable|gateway time-?out|internal server error|server_error|api_error)\b|\b(?:status|code|https?|error|request failed)\b\W{0,3}5\d\d\b/i;
// A refusal, a certificate, or a server on this machine (an MCP server, a database of the work): waiting mends none of them.
const NOT_AN_OUTAGE = /\b40[134]\b|authenticat|unauthori[sz]ed|invalid api key|certificate|\bmcp (?:error|server|client)\b|localhost|docker (?:api|daemon)|unix:|127\.0\.0\.1|\[?::1\b/i;

/** The engine stopped because the network or the provider was down, as far as its words say: nothing about the work, and the same request may pass later. */
export const looksLikeOutage = (text: string | null | undefined): boolean => !!text && OUTAGE.test(text) && !NOT_AN_OUTAGE.test(text) && !looksRateLimited(text) && !looksOutOfBalance(text);

/** Why a limit stopped an engine: `wait` lifts by itself (at `until`, when known), `balance` waits for someone to pay. */
export type LimitCause = { kind: "wait"; until: number | null } | { kind: "balance" };

/** What stopped a failed run, when a limit did. A time the engine gave wins over its words: something that lifts is a wait. */
export function limitCause(stopped: { error?: string | null; limit?: { until: number | null } }): LimitCause | null {
  if (!stopped.limit?.until && looksOutOfBalance(stopped.error)) return { kind: "balance" };
  if (stopped.limit || looksRateLimited(stopped.error)) return { kind: "wait", until: stopped.limit?.until ?? resetTime(stopped.error) };
  return null;
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
/** Past this, a reading is a misreading: no plan's window is longer than a week. */
const FURTHEST_MS = 8 * 86_400_000;

const fields = (t: number, zone: string) => {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month") - 1, day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
};

const validZone = (zone: string | undefined): string | undefined => {
  if (!zone) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
};

/** A wall-clock time in a zone (or this machine's), as epoch ms. */
function wallClock(year: number, month: number, day: number, hour: number, minute: number, zone: string | undefined): number {
  if (!zone) return new Date(year, month, day, hour, minute).getTime();
  const asUtc = Date.UTC(year, month, day, hour, minute);
  const offset = (t: number) => {
    const f = fields(t, zone);
    return Date.UTC(f.year, f.month, f.day, f.hour, f.minute, f.second) - t;
  };
  const first = asUtc - offset(asUtc);
  return asUtc - offset(first);
}

const today = (now: number, zone: string | undefined) => {
  if (zone) return fields(now, zone);
  const d = new Date(now);
  return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate() };
};

const CLOCK =
  /\b(?:resets?|reset at|retry after|try again (?:at|after)|available (?:again )?(?:at|after)|until)\s+(?:at\s+|on\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z_+-]+)*)\))?/i;
const RELATIVE = /\b(?:in|after)\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b(?:\s*,?\s*(?:and\s+)?)?)+)/i;
const RETRY_SECONDS = /\bretry[- ]after["']?\s*[:=]?\s*(\d+)\s*(?:s|secs?|seconds?)?\b(?![:.]\d)/i;
const EPOCH = /(?:\||resets?_?at["']?\s*[:=]\s*)(\d{10}(?:\d{3})?)\b/i;
const ISO = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})\b/;

/**
 * When a limit lifts, read from an engine's words; null when they do not say.
 * A bare clock time is the next time it comes round — "resets 1am" said at
 * 11pm is two hours away, not twenty-two hours ago.
 */
export function resetTime(text: string | null | undefined, now = Date.now()): number | null {
  if (!text) return null;
  const sane = (t: number | null): number | null => (t !== null && Number.isFinite(t) && t > now - 60_000 && t - now <= FURTHEST_MS ? Math.max(t, now) : null);

  const epoch = EPOCH.exec(text);
  if (epoch) {
    const n = Number(epoch[1]);
    const t = sane(n < 1e12 ? n * 1000 : n);
    if (t !== null) return t;
  }
  const iso = ISO.exec(text);
  if (iso) {
    const t = sane(Date.parse(iso[0]));
    if (t !== null) return t;
  }
  const clock = CLOCK.exec(text);
  if (clock) {
    const [, monthName, dayText, hourText, minuteText, meridiem, zoneText] = clock;
    // "resets 5" says nothing; an hour needs minutes or am/pm to be a time
    if (minuteText !== undefined || meridiem) {
      let hour = Number(hourText);
      const minute = Number(minuteText ?? 0);
      const pm = meridiem && /^p/i.test(meridiem);
      if (meridiem) hour = (hour % 12) + (pm ? 12 : 0);
      if (hour < 24 && minute < 60) {
        const zone = validZone(zoneText);
        const base = today(now, zone);
        if (monthName) {
          const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
          let t = wallClock(base.year, month, Number(dayText), hour, minute, zone);
          if (t < now - 86_400_000) t = wallClock(base.year + 1, month, Number(dayText), hour, minute, zone);
          const found = sane(t);
          if (found !== null) return found;
        } else {
          let t = wallClock(base.year, base.month, base.day, hour, minute, zone);
          if (t <= now) t = wallClock(base.year, base.month, base.day + 1, hour, minute, zone);
          const found = sane(t);
          if (found !== null) return found;
        }
      }
    }
  }
  const relative = RELATIVE.exec(text);
  if (relative) {
    let ms = 0;
    for (const [, n, unit] of relative[1]!.matchAll(/(\d+)\s*([a-z]+)/gi)) ms += Number(n) * (UNIT_MS[unit!.toLowerCase()[0]!] ?? 0);
    const t = sane(now + ms);
    if (ms > 0 && t !== null) return t;
  }
  const seconds = RETRY_SECONDS.exec(text);
  if (seconds) return sane(now + Number(seconds[1]) * 1000);
  return null;
}

const MONTH_KEYS = ["month1", "month2", "month3", "month4", "month5", "month6", "month7", "month8", "month9", "month10", "month11", "month12"] as const;

/** When a limit lifts, as the person reads it on this machine: "20:00", "tomorrow 09:00", "Oct 15 09:00". */
export function untilLabel(t: number, locale: LanguageTag, now = Date.now()): string {
  const w = AGENT_WORDS(locale);
  const d = new Date(t);
  const time = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const day = (x: Date) => `${x.getFullYear()}-${x.getMonth()}-${x.getDate()}`;
  const n = new Date(now);
  if (day(d) === day(n)) return time;
  const next = new Date(n.getFullYear(), n.getMonth(), n.getDate() + 1);
  if (day(d) === day(next)) return w("untilTomorrow", { time });
  return w("untilDate", { month: w(MONTH_KEYS[d.getMonth()]!), day: d.getDate(), time });
}
