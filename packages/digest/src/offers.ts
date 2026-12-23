import type { Item } from "@tomradex/domain";
import type { DigestReading } from "./facts.js";

/** A ticket a digest offers to start, and where it stood when offered. */
export interface StartOffer {
  projectId: string;
  itemId: string;
  key: string;
  title: string;
  status: string;
}

/** What the offer rule asks about a project. */
export interface OfferLook {
  item(itemId: string): Item | null;
  /** Whether someone works on the ticket now. */
  working(itemId: string): boolean;
  /** Whether the person's rules keep the ticket from being started for them. */
  held?(item: Item): boolean;
}

export const MAX_OFFERS = 3;

const open = (item: Pick<Item, "status"> | null): boolean => !!item && item.status !== "done" && item.status !== "cancelled";

/**
 * The tickets that became ready since the person was last told: the last open blocker of one not started closed, or
 * one entered To Do, and it still stands so with nobody working on it. Highest priority first, then rank. Only news
 * counts, so a ticket is offered once.
 */
export function startOffers(projects: { reading: DigestReading; look: OfferLook }[], max = MAX_OFFERS): StartOffer[] {
  const ready: Item[] = [];
  for (const { reading, look } of projects) {
    const freed = new Set<string>();
    const planned = new Set<string>();
    for (const fact of reading.facts) {
      if (!fact.new || !fact.itemId) continue;
      if (fact.section === "unblocked") freed.add(fact.itemId);
      else if (fact.section === "moved" && fact.data.to === "todo") planned.add(fact.itemId);
    }
    for (const id of new Set([...freed, ...planned])) {
      const item = look.item(id);
      if (!item || item.kind !== "ticket") continue;
      if (!(item.status === "todo" || (item.status === "backlog" && freed.has(id)))) continue;
      if (item.blockedBy.some((b) => open(look.item(b)))) continue;
      if (look.working(id) || look.held?.(item)) continue;
      ready.push(item);
    }
  }
  return ready
    .sort((a, b) => b.priority - a.priority || a.rank - b.rank)
    .slice(0, max)
    .map((item) => ({ projectId: item.projectId, itemId: item.id, key: item.key, title: item.title, status: item.status }));
}
