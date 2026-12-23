import type { Context } from "cordis";
import type { InboxEntry } from "@tomradex/inbox";
import type {} from "@tomradex/items";
import type { EventState, PickupEvent } from "./rules.js";
import type { PickupSource } from "./source.js";
import type { PickupWords } from "./words.js";

/** How long an entry waits for its pre-triage. It is asked for once per pull and not for every entry, so it may never come. */
const TRIAGE_WAIT_MS = 10 * 60_000;

const repeats = (entry: InboxEntry): boolean =>
  entry.status === "merged" || entry.closeReason === "duplicate" || (entry.status === "new" && (entry.suggestion?.action === "merge" || entry.suggestion?.action === "duplicate"));

const stateOf = (entry: InboxEntry): EventState => (entry.standing === "bot" ? "bot" : repeats(entry) ? "duplicate" : "ready");

function entryEvent(entry: InboxEntry, words: PickupWords): PickupEvent {
  const state = stateOf(entry);
  return {
    id: `inbox:${entry.id}`, at: entry.receivedAt, state, title: entry.title, url: entry.url, who: entry.reporter, standing: entry.standing, text: entry.body,
    note: state === "bot" ? words("noteBot") : state === "duplicate" ? words("noteDuplicate") : words("noCondition"), recoveredAt: null, stream: null
  };
}

/**
 * A day's judgements are few: people with access first, then everyone's first entry before anyone's second, so nobody's flood holds up the rest.
 * Where the source cannot tell who wrote, as with reports that each carry a code of their own, all of it is one writer's.
 */
function inTurn(entries: InboxEntry[]): InboxEntry[] {
  const count = new Map<string, number>();
  return [...entries]
    .sort((a, b) => a.receivedAt - b.receivedAt)
    .map((entry) => {
      const writer = entry.standing ? `by ${entry.reporter}` : `from ${entry.source}`;
      const nth = count.get(writer) ?? 0;
      count.set(writer, nth + 1);
      return { entry, turn: entry.standing === "trusted" ? -1 : nth };
    })
    .sort((a, b) => a.turn - b.turn)
    .map(({ entry }) => entry);
}

/** What waits in the inbox: read from there, so nothing more is asked of where it came from. */
export function inboxSource(ctx: Context, words: () => PickupWords): PickupSource {
  const waiting = new Map<string, number>();
  return {
    id: "inbox",
    title: () => words()("sourceInbox"),
    conditional: true,
    unavailable: async () => null,
    live: async ({ projectId, since }) => {
      const triager = await ctx.inbox.triagerView();
      const triaged = !!triager && !triager.unavailable;
      const now = Date.now();
      const entries = ctx.inbox.list(projectId, "new").filter((entry) => entry.receivedAt >= since);
      const ready = entries.filter((entry) => {
        if (!triaged || entry.suggestion || entry.suggestError) return waiting.delete(entry.id), true;
        const from = waiting.get(entry.id) ?? now;
        waiting.set(entry.id, from);
        return now - from >= TRIAGE_WAIT_MS;
      });
      return { events: inTurn(ready).map((entry) => entryEvent(entry, words())) };
    },
    past: async (projectId, from) => ({ events: ctx.inbox.list(projectId, "all").filter((entry) => entry.receivedAt >= from).map((entry) => entryEvent(entry, words())) }),
    take: async (projectId, record) => {
      const id = record.eventId.slice("inbox:".length);
      const entry = ctx.inbox.get(projectId, id);
      if (!entry) throw new Error(words()("entryGone"));
      const has = entry.itemId ? ctx.items.get(projectId, entry.itemId) : null;
      if (has) return has;
      if (entry.status !== "new") throw new Error(words()("entryClosed"));
      return (await ctx.inbox.accept(projectId, id, {}, "human")).item;
    }
  };
}
