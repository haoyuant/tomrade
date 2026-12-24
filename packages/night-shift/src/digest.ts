import type { DigestFact } from "@tomradex/digest";
import type { NightShift, ShiftTicket } from "./rules.js";

/** Waits that end with the start of the ticket. A blocker nobody works on, or one that failed, ends none. */
const ENDS = new Set(["waits-upstream", "waits-elsewhere", "waits-merge", "waits-accept", "waits-person"]);

/** The tickets a run will start once what they wait on has landed, for a digest. */
export function aheadFacts(shift: NightShift | null): DigestFact[] {
  if (!shift || shift.halt) return [];
  const byKey = new Map(shift.tickets.map((t) => [t.key, t]));
  const waitsOn = (t: ShiftTicket): string[] => (t.state === "queued" && t.why && "keys" in t.why ? t.why.keys : []);
  /** Whatever holds it up lands without anyone deciding to take it up; the backlog has no cycles. */
  const ends = (t: ShiftTicket): boolean =>
    t.state !== "queued" || !t.why || (ENDS.has(t.why.kind) && waitsOn(t).every((key) => { const upstream = byKey.get(key); return !upstream || ends(upstream); }));
  return shift.tickets.flatMap((t) => {
    const blockers = waitsOn(t);
    return blockers.length && ends(t) ? [{ id: `queued:${t.itemId}:${blockers.join()}`, section: "ahead", itemId: t.itemId, key: t.key, title: t.title, data: { kind: "queued", blockers } }] : [];
  });
}
