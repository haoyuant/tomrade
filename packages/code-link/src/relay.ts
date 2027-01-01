import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import { askerMarks, forOthers, type Agent, type Asker } from "@tomradex/agent";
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
/** How long a ticket may be without a session that can be told before its messages are lost: work taken over in a terminal has no pane for a moment. */
const GRACE_MS = 30_000;
/** An engine that does not say so soon whether it takes a message holds up no other ticket's. */
const STEER_MS = 3000;
/** Older words are no longer what the person wants said. */
const EXPIRES_MS = 24 * 60 * 60 * 1000;
/** How often, and how many times, the screen is looked at for what a paste or an Enter did. */
const LOOK_MS = 150;
const LOOKS = 20;
const QUOTE_MAX = 80;

const Message = z.object({
  id: z.string(), itemId: z.string(), key: z.string(), text: z.string(), from: z.string().nullable(), title: z.string().nullable(), at: z.number(),
  /** A guest of a group chat asked for it, as an input's source says. */
  guest: z.boolean().optional(),
  unpaired: z.boolean().optional(),
  overheard: z.boolean().optional(),
  /** The run whose turn it was handed to. */
  steered: z.string().optional(),
  /** The session whose input box it was pasted into; from then on it is never pasted again. */
  typed: z.string().optional(),
  /** What that box then showed: Enter is pressed on nothing else. */
  shown: z.string().optional()
});
/** One thing said to a ticket's session from a conversation. */
export type RelayMessage = z.infer<typeof Message>;

/** What a message still waits for. */
export type RelayWait = "step" | "turn" | "answer" | "draft" | "unclear" | "typed" | "stopped" | "limit";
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
  steerMs?: number;
}

/** Without control characters, which a terminal takes as keys, and without those nobody sees; what joins emoji and some scripts stays. */
const clean = (text: string) => text.replace(/\r\n?|[\u2028\u2029]/g, "\n").replace(/\t/g, " ").replace(/(?![\n\u200c\u200d\ufe0f])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "");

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

const bare = (text: string) => text.replace(/\s+/g, "");

/** Whether an input box, empty a moment ago, now shows the text just pasted: all of it, the part a long one scrolls to, or its placeholder. */
function holds(box: string, text: string): boolean {
  const [shown, whole] = [bare(box), bare(text)];
  return /^\[(?:Pastedtext#\d+(?:\+\d+lines?)?|\.\.\.Truncatedtext#\d+(?:\+\d+lines?)?\.\.\.)\]$/.test(shown) || (shown.length >= Math.min(40, whole.length) && whole.includes(shown));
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
  /** Those of them the engine has not yet said it took: nothing said later goes before they are answered. */
  private readonly unanswered = new Set<string>();
  /** The message being sent, whose outcome is answered rather than told. */
  private asked: string | undefined;
  /** Since when a ticket's messages have had nowhere to go. */
  private readonly alone = new Map<string, number>();
  private last: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private sweeping = false;
  private disposed = false;

  constructor(private readonly deps: RelayDeps) {
    const { ctx } = deps;
    ctx.on("agent/event", (_threadId, event) => {
      const id = event.type === "message" && event.message.block.type === "text" ? event.message.block.steerId : undefined;
      if (id) this.read(id);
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
  send(projectId: string, item: Item, text: string, from: ({ threadId: string; title: string | null } & Asker) | null): Promise<RelayResult> {
    const said = clean(text).trim();
    if (!said) throw new Error("the message holds no text");
    return this.next(async () => {
      const w = this.deps.words();
      const session = this.sessionFor(projectId, item.id);
      if (typeof session === "string") return { state: "refused", why: w(session, { key: item.key }) };
      if (this.pending(projectId, item.id).length >= WAITING_MAX) return { state: "refused", why: w("relayFull", { key: item.key, n: WAITING_MAX }) };
      const message: RelayMessage = { id: `relay:${randomUUID()}`, itemId: item.id, key: item.key, text: said, from: from?.threadId ?? null, title: from?.title ?? null, at: Date.now(), ...(from?.guest ? { guest: true } : {}), ...(from?.overheard ? { overheard: true } : {}), ...(from?.unpaired ? { unpaired: true } : {}) };
      this.keep(projectId, [...this.waiting(projectId), message]);
      this.asked = message.id;
      try {
        return await this.deliver(projectId, item.id);
      } finally {
        this.asked = undefined;
        this.later();
      }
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

  /** Everything waiting for the ticket, in the order it was said and together: a later word never overtakes the one it corrects, but for a guest's, which goes last. */
  private async deliver(projectId: string, itemId: string): Promise<RelayResult> {
    const stays = (on: RelayWait) => ({ state: "waiting", on }) as const;
    try {
      const old = this.pending(projectId, itemId).filter((m) => m.at < Date.now() - EXPIRES_MS);
      this.settle(projectId, old.filter((m) => m.typed), "relayUnsure");
      this.settle(projectId, old.filter((m) => !m.typed), "relayLost");

      const typed = this.pending(projectId, itemId).filter((m) => m.typed);
      if (typed.length) {
        const result = await this.finish(projectId, typed);
        if (!this.open(projectId)) return stays("typed");
        // What was just said is not in the box with them.
        if (result.state === "waiting") return result.on === "typed" && this.asked && !typed.some((m) => m.id === this.asked) ? stays("unclear") : result;
        this.alone.delete(itemId);
        this.settle(projectId, typed, result.state === "delivered" ? "relayDelivered" : "relayUnsure");
      }

      let messages = this.pending(projectId, itemId);
      if (!messages.length) return { state: "delivered" };
      const session = this.sessionFor(projectId, itemId);
      // A turn that took one may read it yet, whatever became of the ticket or its session since.
      if ((typeof session === "string" || session.mode === "terminal") && this.inTurn(messages)) return stays("step");
      if (typeof session === "string") {
        if ((session === "relayNoSession" || session === "relayDeaf") && this.graced(itemId)) return stays("unclear");
        this.settle(projectId, messages, "relayLost");
        return { state: "refused", why: this.deps.words()(session, { key: messages[0]!.key }) };
      }
      const closed = this.knowsThePerson(projectId, session) ? messages.filter((m) => m.guest || m.unpaired) : [];
      if (closed.length) {
        this.settle(projectId, closed, "relayLost");
        messages = messages.filter((m) => !closed.includes(m));
        if (!messages.length || closed.some((m) => m.id === this.asked)) return { state: "refused", why: this.deps.words()("relayKnows", { key: closed[0]!.key }) };
      }
      const result = session.mode === "terminal" ? await this.toTerminal(projectId, session, messages) : await this.toConversation(projectId, session, messages);
      if (!this.open(projectId)) return result;
      this.alone.delete(itemId);
      if (result.state === "delivered" || result.state === "unsure") this.settle(projectId, messages, result.state === "delivered" ? "relayDelivered" : "relayUnsure");
      // The turn may have read it meanwhile.
      else if (this.asked && !this.pending(projectId, itemId).some((m) => m.id === this.asked)) return { state: "delivered" };
      return result;
    } catch (err) {
      if (!this.open(projectId)) return stays("unclear");
      const messages = this.pending(projectId, itemId);
      if (messages.some((m) => m.typed)) return stays("typed");
      const why = errorMessage(err);
      if (!this.alone.has(itemId)) this.deps.ctx.logger.warn(`passing a message on: ${why}`);
      // What cannot go for now may go in a moment, but the one being asked about is answered with the reason.
      const graced = this.graced(itemId);
      this.settle(projectId, graced ? messages.filter((m) => m.id === this.asked) : messages, "relayLost");
      return this.asked ? { state: "refused", why } : stays("unclear");
    }
  }

  /** Whether it was told what is the person's own: then nobody else goes on with it. */
  private knowsThePerson(projectId: string, session: SessionView): boolean {
    return !!this.deps.ctx.get("agent")?.heard.toldSession(projectId, session);
  }

  private inTurn(messages: RelayMessage[]): boolean {
    const runs = new Set(this.deps.ctx.get("agent")?.activeRuns().map((a) => a.run.id));
    return messages.some((m) => !!m.steered && runs.has(m.steered));
  }

  private graced(itemId: string): boolean {
    const since = this.alone.get(itemId) ?? Date.now();
    this.alone.set(itemId, since);
    return Date.now() - since < (this.deps.graceMs ?? GRACE_MS);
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

  private async toConversation(projectId: string, session: SessionView, messages: RelayMessage[]): Promise<RelayResult> {
    const agent = this.deps.ctx.get("agent") as Agent | undefined;
    const threadId = session.threadId!;
    if (!agent) return { state: "waiting", on: "stopped" };
    // Handed over before Tomrade, or this part of it, started again: the turn may have read it since.
    const before = messages.filter((m) => m.steered && !this.steered.has(m.id));
    if (before.length) {
      const read = new Set(agent.store.messages(projectId, threadId).map((m) => (m.block.type === "text" ? m.block.steerId : undefined)));
      this.settle(projectId, before.filter((m) => read.has(m.id)), "relayDelivered");
      messages = messages.filter((m) => !before.includes(m) || !read.has(m.id));
      for (const m of before) if (!read.has(m.id)) this.steered.set(m.id, m.steered!);
      if (!messages.length) return { state: "delivered" };
    }
    const running = () => agent.activeRuns().find((a) => a.thread.id === threadId)?.run.id;
    const active = running();
    if (active) {
      for (const m of messages) {
        // Read, or the turn over, while an earlier one was being taken.
        if (!this.waiting(projectId).includes(m)) continue;
        if (running() !== active) return { state: "waiting", on: "turn" };
        if (this.unanswered.has(m.id)) break;
        if (this.steered.get(m.id) === active) continue;
        this.steered.set(m.id, active);
        m.steered = active;
        this.keep(projectId, this.waiting(projectId));
        const refused = () => {
          if (this.steered.get(m.id) !== active) return;
          this.steered.delete(m.id);
          delete m.steered;
        };
        const taken = agent.steer(projectId, threadId, m.id, relayPrompt(m), undefined, "relay", m).catch(() => false);
        let timer: NodeJS.Timeout | undefined;
        const soon = await Promise.race([taken, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), this.deps.steerMs ?? STEER_MS); })]);
        clearTimeout(timer);
        if (soon === null) {
          this.unanswered.add(m.id);
          void taken.then((ok) => {
            this.unanswered.delete(m.id);
            if (!ok) refused();
          });
          break;
        }
        if (!soon) {
          refused();
          return { state: "waiting", on: "turn" };
        }
        if (!this.open(projectId)) break;
      }
      return { state: "waiting", on: "step" };
    }
    const thread = agent.store.thread(projectId, threadId);
    if (thread && agent.busyBeside(projectId, thread)) return { state: "waiting", on: "turn" };
    // An open question takes any message as its answer.
    if (agent.store.pending(projectId, threadId)) return { state: "waiting", on: "answer" };
    if (agent.parked(projectId, threadId)) return { state: "waiting", on: "limit" };
    // Said before the person stopped the work: that stop stands until the conversation goes on.
    if (!this.asked && !agent.store.mayWake(projectId, threadId)) return { state: "waiting", on: "stopped" };
    // A turn goes as the least trusted of those it speaks for, so each kind has its own. A guest's may be refused, and
    // waits behind the others; those go in the order they were said, or a word would overtake the one that corrects it.
    const all = messages;
    const others = all.filter((m) => !m.guest);
    if (others.length) {
      const change = others.findIndex((m) => !m.unpaired !== !others[0]!.unpaired);
      messages = change < 0 ? others : others.slice(0, change);
    }
    const from = messages.at(-1)!.from;
    agent.send(projectId, threadId, { kind: "text", text: promptOf(messages) }, { requestId: messages.map((m) => m.id).join("+"), source: { kind: "relay", ...(from ? { from } : {}), ...askerMarks({ guest: messages.some((m) => m.guest), unpaired: messages.some((m) => m.unpaired), overheard: messages.some((m) => m.overheard) }) } });
    if (messages.length < all.length) {
      this.settle(projectId, messages, "relayDelivered");
      return { state: "waiting", on: "turn" };
    }
    return { state: "delivered" };
  }

  /** Whether the session, or the row its pane is known by, waits on an answer of the person's. */
  private asks(projectId: string, ...ids: string[]): boolean {
    return ids.some((id) => !!this.deps.store.session(projectId, id)?.ask);
  }

  private async toTerminal(projectId: string, session: SessionView, messages: RelayMessage[]): Promise<RelayResult> {
    const at = this.paned(projectId, session).id;
    if (this.asks(projectId, session.id, at)) return { state: "waiting", on: "answer" };
    if (session.state === "error") return { state: "waiting", on: "stopped" };
    const box = await this.deps.panel.inputBox(projectId, at);
    if (!this.open(projectId) || box === null) return { state: "waiting", on: "unclear" };
    if (this.asks(projectId, session.id, at)) return { state: "waiting", on: "answer" };
    if (box !== "") return { state: "waiting", on: "draft" };
    // From here on it is told nothing more of the person's own, not even beside these words.
    if (messages.some(forOthers)) for (const one of [session, this.paned(projectId, session)]) this.deps.ctx.get("agent")?.heard.joinSession(projectId, one);
    // Noted before it goes: from here on a lost answer must not have it typed twice.
    for (const m of messages) m.typed = at;
    this.keep(projectId, this.waiting(projectId));
    const text = typedPromptOf(messages);
    await this.deps.panel.paste(projectId, at, text);
    // Seen the same twice: a long text may still be drawn at the first look.
    let last: string | null = null;
    const there = await this.look(projectId, at, (now) => {
      const settled = now !== null && now === last && holds(now, text);
      last = now;
      return settled;
    });
    if (!there) return { state: "waiting", on: "typed" };
    for (const m of messages) m.shown = last!;
    this.keep(projectId, this.waiting(projectId));
    return this.finish(projectId, messages);
  }

  /**
   * Text already pasted into an input box: sent with Enter while the box shows just what it showed then and the session
   * still works the ticket. Gone from there without that Enter, or no longer this session's to hear, nobody can tell.
   */
  private async finish(projectId: string, messages: RelayMessage[]): Promise<RelayResult> {
    const { store, panel } = this.deps;
    const at = messages[0]!.typed!;
    const own = bare(messages[0]!.shown ?? typedPromptOf(messages));
    const pane = store.session(projectId, at);
    if (!pane || pane.state === "ended" || pane.state === "lost" || this.deps.exited(projectId, at)) return { state: "unsure" };
    const box = await panel.inputBox(projectId, at);
    if (!this.open(projectId)) return { state: "waiting", on: "typed" };
    if (box === "") return { state: "unsure" };
    const session = this.sessionFor(projectId, messages[0]!.itemId);
    if (this.asks(projectId, at, ...(typeof session === "string" ? [] : [session.id]))) return { state: "waiting", on: "answer" };
    if (box === null) return { state: "waiting", on: "typed" };
    if (typeof session === "string" || this.paned(projectId, session).id !== at) return { state: "unsure" };
    // Told what is the person's own since it was typed: it is left there, for the person to send or not.
    if (this.knowsThePerson(projectId, session) && messages.some((m) => m.guest || m.unpaired)) return { state: "unsure" };
    // Never seen right after the paste, and not plainly it now: it may be a long one's placeholder, or the person's own.
    if (bare(box) !== own) return messages[0]!.shown || this.graced(messages[0]!.itemId) ? { state: "waiting", on: "typed" } : { state: "unsure" };
    await panel.enter(projectId, at);
    const gone = await this.look(projectId, at, (now) => now !== null && bare(now) !== own);
    return gone ? { state: "delivered" } : { state: "waiting", on: "typed" };
  }

  private async look(projectId: string, sessionId: string, seen: (box: string | null) => boolean): Promise<boolean> {
    const pause = this.deps.lookMs ?? LOOK_MS;
    // A backend slow to answer holds up the other tickets no longer than this.
    const end = Date.now() + Math.max(2 * LOOKS * pause, 1000);
    for (let i = 0; i < LOOKS && Date.now() < end; i++) {
      await new Promise((resolve) => setTimeout(resolve, pause));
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
  private settle(projectId: string, messages: RelayMessage[], how: "relayDelivered" | "relayUnsure" | "relayLost"): void {
    messages = messages.filter((m) => this.waiting(projectId).includes(m));
    if (!messages.length) return;
    this.drop(projectId, messages);
    for (const m of messages) if (m.from && m.id !== this.asked) this.deps.say(projectId, m.from, this.deps.words()(how, { key: m.key, text: clip(m.text, QUOTE_MAX) }));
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
