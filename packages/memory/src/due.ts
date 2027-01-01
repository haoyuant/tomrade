import { isConfirmed } from "./entry.js";
import type { Entry, Kind } from "./types.js";

const DAY_MS = 86_400_000;
/** A lesson no person checked and no agent read for so long is told no more; reading it brings it back. */
const REST_MS = 60 * DAY_MS;
/** What the person agreed to is shown to them again after so long: a lesson once nobody reads it, what is always told by its age alone. */
const AGAIN_MS: Partial<Record<Kind, number>> = { lesson: 90 * DAY_MS, rule: 180 * DAY_MS, fact: 180 * DAY_MS };
/** So many conversations ran into the same: knowing it is not enough. */
export const OFTEN = 3;

/** Other words an agent holds to be right, for an entry it may not change. */
export interface Doubt {
  id: string;
  title: string;
  when: string;
  body: string;
  by: string;
  at: number;
}

/** What is known on this computer of how an entry fares. */
export interface Trace {
  reads: number;
  /** Null for what never happened. */
  readAt: number | null;
  /** The conversations that ran into it, the one that left it among them. */
  hits: number;
  hitAt: number | null;
  /** The person last looked at it, and left it as it was. */
  lookedAt: number | null;
  /** The newest they have not answered. */
  doubt: Doubt | null;
}
export const UNTRACED: Trace = { reads: 0, readAt: null, hits: 0, hitAt: null, lookedAt: null, doubt: null };

/**
 * Why the person is to look at an entry again. `doubted`: an agent says it is wrong. `closed`: the ticket it was to
 * hold until is. `often`: conversation after conversation runs into it. `again`: one did, though it is set aside.
 * `old`: nobody looked at it for long.
 */
export type Due = "doubted" | "closed" | "often" | "again" | "old";

export const untilOf = (entry: Pick<Entry, "meta">): string | null => (typeof entry.meta.until === "string" ? entry.meta.until : null);

const touchedAt = (entry: Entry, trace: Trace): number => Math.max(entry.updatedAt, trace.readAt ?? 0, trace.hitAt ?? 0, trace.lookedAt ?? 0);

/** Whether an entry in use is told no more, as nobody vouches for it and nobody needed it. */
export const rests = (entry: Entry, trace: Trace, now: number): boolean => entry.kind === "lesson" && entry.status === "active" && !isConfirmed(entry) && now - touchedAt(entry, trace) > REST_MS;

/** What the person was shown beside an entry as they answered: only that is answered. `doubt`: the id of the words against it. */
export interface Seen {
  due: Due | null;
  doubt: string | null;
}

/** `closed`: whether the ticket an entry is to hold until is, or is gone. The weightiest reason, or null when there is none. */
export function dueOf(entry: Entry, trace: Trace, closed: (entry: Entry) => boolean, now: number): Due | null {
  // A clock that was ahead, or another computer's, does not count as later than all that comes.
  const past = (at: number | null) => (at !== null && at <= now ? at : 0);
  const hitSince = (trace.hitAt ?? 0) > Math.max(past(trace.lookedAt), entry.status === "active" ? 0 : past(entry.updatedAt));
  if (entry.status !== "active" && entry.status !== "dormant") return null;
  if (trace.doubt) return "doubted";
  if (entry.status === "dormant") return hitSince ? "again" : null;
  const until = untilOf(entry);
  if (until !== null && closed(entry)) return "closed";
  if (until === null && trace.hits >= OFTEN && hitSince) return "often";
  return isConfirmed(entry) && now - touchedAt(entry, trace) > (AGAIN_MS[entry.kind] ?? Infinity) ? "old" : null;
}
