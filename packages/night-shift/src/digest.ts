import type { DigestFact } from "@tomradex/digest";
import type { NightShift, ShiftTicket, TicketFacts } from "./rules.js";

const AT_WORK = new Set<ShiftTicket["state"]>(["running", "limited"]);

/**
 * The tickets a run will start once what they wait on has landed, for a digest. Only where every open blocker is
 * under way: one that failed, needs the person or that nobody works on may never land.
 */
export function aheadFacts(shift: NightShift | null, blockersOf: (itemId: string) => TicketFacts["blockers"]): DigestFact[] {
  if (!shift || shift.halt) return [];
  const byId = new Map(shift.tickets.map((t) => [t.itemId, t]));
  const lands = (t: ShiftTicket): boolean =>
    AT_WORK.has(t.state) || (t.state === "delivered" && t.merge !== "refused") || (t.state === "queued" && starts(t));
  // the backlog has no cycles
  const starts = (t: ShiftTicket): boolean =>
    blockersOf(t.itemId).every((b) => { const upstream = byId.get(b.itemId); return upstream ? lands(upstream) : !!b.elsewhere; });
  return shift.tickets.flatMap((t) => {
    if (t.state !== "queued") return [];
    const blockers = blockersOf(t.itemId).map((b) => b.key);
    return blockers.length && starts(t) ? [{ id: `queued:${t.itemId}:${blockers.join()}`, section: "ahead", itemId: t.itemId, key: t.key, title: t.title, data: { kind: "queued", blockers } }] : [];
  });
}
