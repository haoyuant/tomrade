import type { Context } from "cordis";
import { PANEL_SURFACES } from "@tomradex/agent";
import type {} from "@tomradex/change-review";
import { askLineIn } from "@tomradex/code-link";
import type {} from "@tomradex/db";
import type {} from "@tomradex/dispatch";
import type {} from "@tomradex/items";
import type {} from "@tomradex/pr-feedback";
import type {} from "@tomradex/settings";
import type {} from "@tomradex/watchdog";
import { clip, type AttentionEntry } from "./entry.js";

/** The list as it stands, one entry a conversation, read from whichever of its sources are loaded. */
export function gather(ctx: Context): Omit<AttentionEntry, "since">[] {
  const out = new Map<string, Omit<AttentionEntry, "since">>();
  const engineTitle = (id: string) => ctx.agent.codeEngines().find((e) => e.id === id)?.title ?? id;
  const itemKeyOf = (projectId: string, itemId: string | null) => (itemId ? ctx.get("items")?.get(projectId, itemId)?.key ?? null : null);
  const codeLink = ctx.get("codeLink");
  if (codeLink) {
    for (const projectId of ctx.get("db")?.openIds() ?? []) {
      for (const s of codeLink.sessionsOf(projectId, undefined, { live: true })) {
        if (s.state !== "waiting" && s.state !== "error") continue;
        const key = s.threadId ? `thread:${s.threadId}` : `session:${s.id}`;
        const itemId = s.itemIds[0] ?? null;
        out.set(key, {
          key, projectId, threadId: s.threadId, itemId, itemKey: itemKeyOf(projectId, itemId),
          // what it asks says what kind of waiting it is: a tool's permission, a question
          kind: s.state === "error" ? "stuck" : s.ask?.kind === "permission" ? "permission" : s.ask?.kind === "question" ? "question" : "waiting",
          who: engineTitle(s.agent), text: clip(s.state !== "error" && s.ask ? askLineIn(s.ask, ctx.settings.locale()) : (s.activity ?? s.summary)), sessionId: s.id,
          // herdr may say so in its own window; Tomrade's own terminal host does not.
          ...(s.herdrPane && ctx.get("terminals")?.kind === "herdr" ? { toldIn: "herdr" as const } : {})
        });
      }
    }
  }
  for (const a of ctx.agent.activities()) {
    if (!a.pending) continue;
    const key = `thread:${a.threadId}`;
    const thread = ctx.agent.store.thread(a.projectId, a.threadId);
    const itemId = thread?.itemId ?? null;
    const session = out.get(key);
    out.set(key, {
      key, projectId: a.projectId, threadId: a.threadId, itemId, itemKey: itemKeyOf(a.projectId, itemId),
      kind: a.pending.kind === "permission" ? "permission" : "question",
      who: session?.who ?? (thread?.itemId ? engineTitle(thread.engine) : null),
      text: clip(a.pending.question.text),
      ...(session?.sessionId ? { sessionId: session.sessionId } : {})
    });
  }
  // the app closed mid-run: the conversation waits on the person to go on, or to wave it away
  for (const projectId of ctx.get("db")?.openIds() ?? []) {
    for (const thread of ctx.agent.store.interruptedThreads(projectId, PANEL_SURFACES)) {
      const key = `thread:${thread.id}`;
      if (out.has(key)) continue;
      out.set(key, {
        key, projectId, threadId: thread.id, itemId: thread.itemId, itemKey: itemKeyOf(projectId, thread.itemId), kind: "stuck",
        who: thread.itemId ? engineTitle(thread.engine) : null, text: clip(ctx.agent.store.interruptedRun(projectId, thread.id)?.error), interrupted: true
      });
    }
  }
  // pull request feedback that could not, or may not, go to the agent by itself
  for (const notice of ctx.get("prFeedback")?.notices() ?? []) {
    const key = `pr:${notice.key}`;
    out.set(key, {
      key, projectId: notice.projectId, threadId: notice.threadId, itemId: notice.itemId, itemKey: itemKeyOf(notice.projectId, notice.itemId), kind: "waiting",
      who: engineTitle(notice.agent), text: clip(notice.text), sessionId: notice.sessionId
    });
  }
  // a merge the person asked for that Tomrade could not make by itself
  for (const notice of codeLink?.mergeNotices() ?? []) {
    const key = `merge:${notice.key}`;
    out.set(key, { key, projectId: notice.projectId, threadId: notice.threadId, itemId: notice.itemId, itemKey: itemKeyOf(notice.projectId, notice.itemId), kind: "waiting", who: "Tomrade", text: clip(notice.text) });
  }
  // an agent review's findings that wait on the person: nobody could be told, or the back and forth had its rounds
  for (const notice of ctx.get("changeReview")?.notices() ?? []) {
    const key = `review:${notice.key}`;
    out.set(key, {
      key, projectId: notice.projectId, threadId: notice.threadId, itemId: notice.itemId, itemKey: itemKeyOf(notice.projectId, notice.itemId), kind: "waiting",
      who: engineTitle(notice.agent), text: clip(notice.text)
    });
  }
  // someone this computer is shared with asks to run a ticket here: it waits on the owner's yes
  for (const notice of ctx.get("dispatch")?.notices() ?? []) {
    const key = `ask:${notice.key}`;
    out.set(key, { key, projectId: notice.projectId, threadId: null, itemId: null, itemKey: null, kind: "waiting", who: null, text: clip(notice.text) });
  }
  // what the watchdog suspects of a run; a wait of its own already says more
  for (const notice of ctx.get("watchdog")?.notices() ?? []) {
    const key = `thread:${notice.threadId}`;
    if (out.has(key)) continue;
    const sessionId = codeLink?.sessionsOf(notice.projectId, undefined, { live: true, threadId: notice.threadId })[0]?.id;
    out.set(key, {
      key, projectId: notice.projectId, threadId: notice.threadId, itemId: notice.itemId, itemKey: itemKeyOf(notice.projectId, notice.itemId), kind: "suspect",
      who: notice.itemId ? engineTitle(notice.engine) : null, text: clip(notice.text), ...(sessionId ? { sessionId } : {})
    });
  }
  return [...out.values()].sort((x, y) => x.key.localeCompare(y.key));
}
