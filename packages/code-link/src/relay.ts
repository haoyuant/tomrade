import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import type { Agent } from "@tomradex/agent";
import { errorMessage } from "@tomradex/contracts";
import type { Item } from "@tomradex/domain";
import type {} from "@tomradex/hub";
import type {} from "@tomradex/items";
import { z } from "zod";
import type { SessionPanel } from "./panel.js";
import type { CodeLinkStore, SessionView } from "./store.js";
import { isSameConversation } from "./tools.js";
import type { CODE_WORDS } from "./words.js";

/** One ticket holds this many waiting messages at most: they go in together. */
const WAITING_MAX = 5;
/** How often what waits is tried again: nothing says when a draft is sent or a question dismissed. */
const RETRY_MS = 3000;
/** How long a ticket may be without a session before its messages are lost: work taken over in a terminal is nobody's for a moment. */
const GRACE_MS = 15_000;
/** Older words are no longer what the person wants said. */
const EXPIRES_MS = 24 * 60 * 60 * 1000;
/** How often, and how many times, the screen is looked at for what a paste or an Enter did. */
const LOOK_MS = 150;
const LOOKS = 20;
const QUOTE_MAX = 80;

const Message = z.object({
  id: z.string(), itemId: z.string(), key: z.string(), text: z.string(), from: z.string().nullable(), title: z.string().nullable(), at: z.number(),
  /** The session whose input box it was pasted into; from then on it is never pasted again. */
  typed: z.string().optional()
});
/** One thing said to a ticket's session from a conversation. */
export type RelayMessage = z.infer<typeof Message>;

/** What a message still waits for. */
export type RelayWait = "step" | "turn" | "answer" | "draft" | "unclear" | "stopped" | "limit";
export type RelayResult =
  | { state: "delivered" }
  /** Typed into its terminal, and not seen to go in or to stay out. */
  | { state: "unsure" }
  | { state: "waiting"; on: RelayWait }
  | { state: "refused"; why: string };

export interface RelayDeps {
  ctx: Context;
  store: CodeLinkStore;
  panel: Pick<SessionPanel, "hasInputBox" | "inputBox" | "paste" | "enter">;
  /** Whether the session's process is found to have exited, which ends it. */
  exited(projectId: string, sessionId: string): boolean;
  /** Where a project's waiting messages are kept, so a restart loses none. */
  fileOf(projectId: string): string;
  words(): ReturnType<typeof CODE_WORDS>;
  /** A line of Tomrade's into the conversation the message came from. */
  say(projectId: string, threadId: string, text: string): void;
  retryMs?: number;
  graceMs?: number;
  lookMs?: number;
}

/** Without control characters, which a terminal takes as keys. */
const clean = (text: string) => text.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[^\P{Cc}\n]/gu, "");

const clip = (text: string, max: number) => {
  const line = clean(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The message as the agent reads it, saying who wrote it, where it came from and what it is not. */
export function relayPrompt(m: RelayMessage): string {
  const from = m.title ? `the conversation "${clip(m.title, QUOTE_MAX)}"` : "a conversation";
  return [
    `Tomrade: a message about ${m.key}, written by the assistant from what the person said in ${from}:`,
    `“${m.text}”`,
    `Take it into account in your work on ${m.key}. It approves nothing you would otherwise ask the person for here, such as a permission or a merge.`
  ].join("\n\n");
}

const promptOf = (messages: RelayMessage[]) => messages.map(relayPrompt).join("\n\n");
/** On one line: a line break pasted into anything but an agent's input box is an Enter. */
const typedPromptOf = (messages: RelayMessage[]) => promptOf(messages).replace(/\s+/g, " ");

/** Whether what an input box shows is the pasted text and nothing of the person's: all of it, the part a long one scrolls to, or its placeholder. */
function holds(box: string, text: string): boolean {
  const [shown, whole] = [box, text].map((t) => t.replace(/\s+/g, "")) as [string, string];
  return /^\[Pastedtext#\d+(?:\+\d+lines?)?\]$/.test(shown) || (shown.length >= Math.min(40, whole.length) && whole.includes(shown));
}

/**
 * Messages to the session working a ticket, wherever it runs, each delivered once. A conversation takes one into its
 * running turn, or as its next. A terminal session has it typed, working or resting: pasted into an input box seen
 * empty, and sent with Enter only once the screen shows it there and nothing else. Not through its hooks: what a hook
 * adds is not the person's word to the agent, and Claude Code says so and passes it over. What cannot go yet waits with
 * its ticket, not its session, which may change; the conversation that sent it is told how that ended.
 *
 * One thing at a time, for all tickets: two may share a pane.
 */
export class Relay {
  private readonly held = new Map<string, RelayMessage[]>();
  /** Messages a running turn took and has not read yet, each with its run. */
  private readonly steered = new Map<string, string>();
  /** Since when a ticket with messages has had no session. */
  private readonly alone = new Map<string, number>();
  private last: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private disposed = false;

  constructor(private readonly deps: RelayDeps) {
    const { ctx } = deps;
    ctx.on("agent/event", (_threadId, event) => {
      const id = event.type === "message" && event.message.block.type === "text" ? event.message.block.steerId : undefined;
      if (id && this.steered.has(id)) this.read(id);
    });
    ctx.on("agent/run-started", () => this.sweep());
    ctx.on("agent/run-ended", () => this.sweep());
    ctx.on("db/opened", () => this.later());
    this.later();
    ctx.effect(() => () => {
      this.disposed = true;
      clearTimeout(this.timer);
    });
  }

  /** `text` to the session working the ticket, now if it can take it, else at its next chance. */
  send(projectId: string, item: Item, text: string, from: { threadId: string; title: string | null } | null): Promise<RelayResult> {
    const said = clean(text).trim();
    if (!said) throw new Error("the message holds no text");
    return this.next(async () => {
      const w = this.deps.words();
      const session = this.sessionFor(projectId, item.id);
      if (typeof session === "string") return { state: "refused", why: w(session, { key: item.key }) };
      if (this.pending(projectId, item.id).length >= WAITING_MAX) return { state: "refused", why: w("relayFull", { key: item.key, n: WAITING_MAX }) };
      const message: RelayMessage = { id: `relay:${randomUUID()}`, itemId: item.id, key: item.key, text: said, from: from?.threadId ?? null, title: from?.title ?? null, at: Date.now() };
      this.keep(projectId, [...this.waiting(projectId), message]);
      const result = await this.deliver(projectId, item.id, message.id);
      this.later();
      return result;
    });
  }

  /** What still waits for the ticket's session on this machine, oldest first. */
  pending(projectId: string, itemId: string): RelayMessage[] {
    return this.waiting(projectId).filter((m) => m.itemId === itemId);
  }

  private next<T>(work: () => Promise<T>): Promise<T> {
    const run = this.last.then(work);
    this.last = run.catch(() => undefined);
    return run;
  }

  private open(projectId: string): boolean {
    return !this.disposed && this.deps.ctx.db.has(projectId);
  }

  private anyWaiting(): boolean {
    return !this.disposed && this.deps.ctx.db.openIds().some((p) => this.waiting(p).length > 0);
  }

  private later(): void {
    if (this.timer || !this.anyWaiting()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.sweep();
    }, this.deps.retryMs ?? RETRY_MS);
    this.timer.unref?.();
  }

  /** Everything that waits, tried again. */
  private sweep(): void {
    if (this.sweeping || !this.anyWaiting()) return;
    this.sweeping = true;
    void this.next(async () => {
      this.sweeping = false;
      if (this.disposed) return;
      for (const projectId of this.deps.ctx.db.openIds()) {
        for (const itemId of new Set(this.waiting(projectId).map((m) => m.itemId))) if (this.open(projectId)) await this.deliver(projectId, itemId);
      }
      this.later();
    }).catch((err) => { if (!this.disposed) this.deps.ctx.logger.warn(`passing messages on: ${errorMessage(err)}`); });
  }

  /**
   * Everything waiting for the ticket, in the order it was said and together: a later word never overtakes the one it
   * corrects. `asked` is the message just sent, whose outcome is answered rather than told.
   */
  private async deliver(projectId: string, itemId: string, asked?: string): Promise<RelayResult> {
    const stays = { state: "waiting", on: "unclear" } as const;
    try {
      const old = this.pending(projectId, itemId).filter((m) => m.at < Date.now() - EXPIRES_MS);
      this.settle(projectId, old, "relayLost");

      const typed = this.pending(projectId, itemId).filter((m) => m.typed);
      if (typed.length) {
        const result = await this.finish(projectId, typed);
        if (!this.open(projectId)) return stays;
        if (result.state === "waiting") return result;
        this.settle(projectId, typed, result.state === "delivered" ? "relayDelivered" : "relayUnsure");
      }

      const messages = this.pending(projectId, itemId);
      if (!messages.length) return { state: "delivered" };
      const session = this.sessionFor(projectId, itemId);
      if (typeof session === "string") {
        const since = this.alone.get(itemId) ?? Date.now();
        this.alone.set(itemId, since);
        if (session === "relayNoSession" && Date.now() - since < (this.deps.graceMs ?? GRACE_MS)) return stays;
        this.settle(projectId, messages, "relayLost", asked);
        return { state: "refused", why: this.deps.words()(session, { key: messages[0]!.key }) };
      }
      this.alone.delete(itemId);
      const result = session.mode === "terminal" ? await this.toTerminal(projectId, session, messages) : await this.toConversation(projectId, session, messages, !!asked);
      if (!this.open(projectId)) return stays;
      if (result.state === "delivered" || result.state === "unsure") this.settle(projectId, messages, result.state === "delivered" ? "relayDelivered" : "relayUnsure", asked);
      // The turn may have read it meanwhile.
      else if (asked && !this.pending(projectId, itemId).some((m) => m.id === asked)) return { state: "delivered" };
      return result;
    } catch (err) {
      if (!this.open(projectId)) return stays;
      this.deps.ctx.logger.warn(`passing a message on: ${errorMessage(err)}`);
      // What waited goes on waiting; only the one being asked about is answered with the reason.
      const message = this.pending(projectId, itemId).find((m) => m.id === asked);
      if (!message || message.typed) return stays;
      this.drop(projectId, [message]);
      return { state: "refused", why: errorMessage(err) };
    }
  }

  /** The one session here to tell: the ticket's newest live one, else the background one whose conversation can go on; or why there is none. */
  private sessionFor(projectId: string, itemId: string): SessionView | "relayClosed" | "relayLocked" | "relayNoSession" | "relayElsewhere" | "relayDeaf" {
    const { ctx, store } = this.deps;
    const item = ctx.items.get(projectId, itemId);
    if (!item || item.status === "done" || item.status === "cancelled") return "relayClosed";
    if (item.humanLocked) return "relayLocked";
    const all = store.sessions(projectId, { itemId }).sort((a, b) => b.startedAt - a.startedAt);
    const live = (s: SessionView) => s.state !== "ended" && s.state !== "lost";
    const here = all.filter((s) => s.device === ctx.hub.deviceId);
    const talks = (s: SessionView) => s.mode === "headless" && !!s.threadId && !!ctx.get("agent")?.store.thread(projectId, s.threadId);
    const terminal = (s: SessionView) => s.mode === "terminal" && live(s) && !this.deps.exited(projectId, s.id);
    const session = here.find((s) => terminal(s) || (live(s) && talks(s))) ?? here.find(talks);
    if (!session) return all.some((s) => live(s) && s.device !== ctx.hub.deviceId) ? "relayElsewhere" : "relayNoSession";
    if (session.mode === "terminal" && !this.deps.panel.hasInputBox(this.paned(projectId, session))) return "relayDeaf";
    return session;
  }

  /** The session's own row, or the one of the same conversation its pane is known by: an agent on several tickets reports through one of them. */
  private paned(projectId: string, session: SessionView): SessionView {
    if (session.herdrPane || !session.externalId) return session;
    return this.deps.store.sessions(projectId, { live: true, externalId: session.externalId }).find((s) => !!s.herdrPane && isSameConversation(s, session)) ?? session;
  }

  private async toConversation(projectId: string, session: SessionView, messages: RelayMessage[], now: boolean): Promise<RelayResult> {
    const agent = this.deps.ctx.get("agent") as Agent | undefined;
    const threadId = session.threadId!;
    if (!agent) return { state: "waiting", on: "stopped" };
    const active = agent.activeRuns().find((a) => a.thread.id === threadId)?.run.id;
    if (active) {
      for (const m of messages) {
        if (this.steered.get(m.id) === active) continue;
        this.steered.set(m.id, active);
        if (await agent.steer(projectId, threadId, m.id, relayPrompt(m), undefined, "relay")) continue;
        this.steered.delete(m.id);
        return { state: "waiting", on: "turn" };
      }
      return { state: "waiting", on: "step" };
    }
    // An open question takes any message as its answer.
    if (agent.store.pending(projectId, threadId)) return { state: "waiting", on: "answer" };
    if (agent.parked(projectId, threadId)) return { state: "waiting", on: "limit" };
    // Said before the person stopped the work: that stop stands until the conversation goes on.
    if (!now && !agent.store.mayWake(projectId, threadId)) return { state: "waiting", on: "stopped" };
    const from = messages.at(-1)!.from;
    agent.send(projectId, threadId, { kind: "text", text: promptOf(messages) }, { requestId: messages.map((m) => m.id).join("+"), source: { kind: "relay", ...(from ? { from } : {}) } });
    return { state: "delivered" };
  }

  private async toTerminal(projectId: string, session: SessionView, messages: RelayMessage[]): Promise<RelayResult> {
    const at = this.paned(projectId, session).id;
    const asks = () => [session.id, at].some((id) => !!this.deps.store.session(projectId, id)?.ask);
    if (asks()) return { state: "waiting", on: "answer" };
    if (session.state === "error") return { state: "waiting", on: "stopped" };
    const box = await this.deps.panel.inputBox(projectId, at);
    if (!this.open(projectId) || box === null) return { state: "waiting", on: "unclear" };
    if (asks()) return { state: "waiting", on: "answer" };
    if (box !== "") return { state: "waiting", on: "draft" };
    // Noted before it goes: from here on a lost answer must not have it typed twice.
    for (const m of messages) m.typed = at;
    this.keep(projectId, this.waiting(projectId));
    const text = typedPromptOf(messages);
    await this.deps.panel.paste(projectId, at, text);
    const there = await this.look(projectId, at, (now) => now !== null && holds(now, text));
    return there ? this.finish(projectId, messages) : { state: "waiting", on: "unclear" };
  }

  /** Text already pasted into an input box: sent with Enter while the box holds it and nothing else. Gone from there without one, nobody can tell. */
  private async finish(projectId: string, messages: RelayMessage[]): Promise<RelayResult> {
    const { store, panel } = this.deps;
    const at = messages[0]!.typed!;
    const text = typedPromptOf(messages);
    const session = store.session(projectId, at);
    if (!session || session.state === "ended" || session.state === "lost" || this.deps.exited(projectId, at)) return { state: "unsure" };
    const box = await panel.inputBox(projectId, at);
    if (!this.open(projectId)) return { state: "waiting", on: "unclear" };
    if (box === "") return { state: "unsure" };
    if (store.session(projectId, at)?.ask) return { state: "waiting", on: "answer" };
    if (box === null) return { state: "waiting", on: "unclear" };
    if (!holds(box, text)) return { state: "waiting", on: "draft" };
    await panel.enter(projectId, at);
    const gone = await this.look(projectId, at, (now) => now !== null && !holds(now, text));
    return gone ? { state: "delivered" } : { state: "waiting", on: "unclear" };
  }

  private async look(projectId: string, sessionId: string, seen: (box: string | null) => boolean): Promise<boolean> {
    for (let i = 0; i < LOOKS; i++) {
      await new Promise((resolve) => setTimeout(resolve, this.deps.lookMs ?? LOOK_MS));
      if (!this.open(projectId)) return false;
      if (seen(await this.deps.panel.inputBox(projectId, sessionId))) return this.open(projectId);
    }
    return false;
  }

  /** The turn reached a steered message. */
  private read(id: string): void {
    for (const [projectId, messages] of this.held) {
      const message = messages.find((m) => m.id === id);
      if (message) this.settle(projectId, [message], "relayDelivered");
    }
  }

  /** Messages that wait no longer, and the conversations they came from told so. */
  private settle(projectId: string, messages: RelayMessage[], how: "relayDelivered" | "relayUnsure" | "relayLost", asked?: string): void {
    if (!messages.length) return;
    this.drop(projectId, messages);
    for (const m of messages) if (m.from && m.id !== asked) this.deps.say(projectId, m.from, this.deps.words()(how, { key: m.key, text: clip(m.text, QUOTE_MAX) }));
  }

  private drop(projectId: string, messages: RelayMessage[]): void {
    for (const m of messages) this.steered.delete(m.id);
    this.keep(projectId, this.waiting(projectId).filter((m) => !messages.includes(m)));
    for (const { itemId } of messages) if (!this.pending(projectId, itemId).length) this.alone.delete(itemId);
  }

  private waiting(projectId: string): RelayMessage[] {
    const known = this.held.get(projectId);
    if (known) return known;
    let read: RelayMessage[] = [];
    try {
      read = z.array(Message).parse(JSON.parse(fs.readFileSync(this.deps.fileOf(projectId), "utf8")));
    } catch {
      // none kept, or a file nobody can read
    }
    this.held.set(projectId, read);
    return read;
  }

  private keep(projectId: string, messages: RelayMessage[]): void {
    this.held.set(projectId, messages);
    const file = this.deps.fileOf(projectId);
    try {
      if (messages.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(messages), { mode: 0o600 });
      } else fs.rmSync(file, { force: true });
    } catch (err) {
      this.deps.ctx.logger.warn(`keeping messages: ${errorMessage(err)}`);
    }
  }
}
