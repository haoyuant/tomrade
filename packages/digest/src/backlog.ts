import type { Context } from "cordis";
import type { Item } from "@tomradex/domain";
import type {} from "@tomradex/items";
import type {} from "@tomradex/oplog";
import { clip, type DigestFact, type DigestSource } from "./facts.js";

const about = (item: Pick<Item, "id" | "key" | "title">) => ({ itemId: item.id, key: item.key, title: clip(item.title, 120) });

/** The digest's own source: where each ticket that moved ended up, and the tickets agents filed, newest first. */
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
    return facts;
  }
});
