import type { Context } from "cordis";
import type { Item } from "@tomradex/domain";
import type {} from "@tomradex/items";
import type {} from "@tomradex/oplog";
import { clip, type DigestFact, type DigestSource } from "./facts.js";

const about = (item: Pick<Item, "id" | "key" | "title">) => ({ itemId: item.id, key: item.key, title: clip(item.title, 120) });

const DAY = 86_400_000;
const closed = (item: Pick<Item, "status">) => item.status === "done" || item.status === "cancelled";

/**
 * Tickets in Doing or Verifying that nothing has happened on for `days`: no change to the ticket, and nothing a
 * source saw. A fact that stands while the ticket stays so, told once; the most recently quiet first.
 */
export function staleFacts(items: Item[], lastSeen: Map<string, number>, now: number, days: number): DigestFact[] {
  const cutoff = now - days * DAY;
  return items
    .filter((i) => i.status === "doing" || i.status === "verifying")
    .map((item) => ({ item, last: Math.max(item.updatedAt, lastSeen.get(item.id) ?? 0) }))
    .filter((t) => t.last < cutoff)
    .sort((a, b) => b.last - a.last)
    .map(({ item, last }) => ({ id: `stale:${item.id}:${last}`, section: "stale", ...about(item), at: last, data: { status: item.status, idleDays: Math.floor((now - last) / DAY) } }));
}

/**
 * The digest's own source: where each ticket that moved ended up, the tickets agents filed, and the tickets whose
 * last open blocker closed, newest first.
 */
export const backlogSource = (ctx: Context): DigestSource => ({
  id: "backlog",
  facts(projectId, since) {
    const entries = ctx.oplog.since(projectId, since.seq).filter((e) => e.entity === "item");
    const items = new Map(ctx.items.listAll(projectId).map((i) => [i.id, i]));
    // A ticket that moved several times is one fact: its last move, from where it stood before the first.
    const moves = new Map<string, { from: string | null; last: (typeof entries)[number] }>();
    for (const e of entries) {
      if (e.op !== "update" || typeof e.patch?.status !== "string") continue;
      const first = moves.get(e.entityId);
      moves.set(e.entityId, { from: first ? first.from : ((e.before as { status?: string } | null)?.status ?? null), last: e });
    }
    const facts: DigestFact[] = [];
    for (const { from, last } of [...moves.values()].sort((a, b) => b.last.seq - a.last.seq)) {
      const item = items.get(last.entityId);
      const to = last.patch!.status as string;
      if (item && to !== from) facts.push({ id: `moved:${item.id}:${last.seq}`, section: "moved", ...about(item), at: last.at, data: { from, to, by: last.by } });
    }
    for (const e of entries.filter((e) => e.op === "create" && e.by.startsWith("ai:")).reverse()) {
      const item = items.get(e.entityId);
      if (item) facts.push({ id: `created:${item.id}`, section: "created", ...about(item), at: e.at, data: { by: e.by, status: item.status } });
    }
    // A ticket is unblocked by the last of its blockers to close: named with every blocker that closed since the position.
    const closings = new Map<string, number>();
    for (const e of entries) {
      const to = e.op === "update" ? e.patch?.status : undefined;
      const item = items.get(e.entityId);
      if ((to === "done" || to === "cancelled") && item && closed(item)) closings.set(item.id, e.seq);
    }
    const freed = new Map<string, number>();
    for (const [id, seq] of closings) for (const next of items.get(id)!.blocks) freed.set(next, Math.max(freed.get(next) ?? 0, seq));
    for (const [id, seq] of [...freed].sort((a, b) => b[1] - a[1])) {
      const item = items.get(id);
      if (!item || closed(item) || item.blockedBy.some((b) => b !== id && items.has(b) && !closed(items.get(b)!))) continue;
      const blockers = item.blockedBy.filter((b) => closings.has(b)).sort((x, y) => closings.get(x)! - closings.get(y)!).map((b) => items.get(b)!.key);
      facts.push({ id: `unblocked:${id}:${seq}`, section: "unblocked", ...about(item), data: { blockers, status: item.status } });
    }
    return facts;
  }
});
