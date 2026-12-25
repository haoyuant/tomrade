import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import type { Agent, CliHookEvent } from "@tomradex/agent";
import { errorMessage } from "@tomradex/contracts";
import type { Item } from "@tomradex/domain";
import type {} from "@tomradex/hub";
import type {} from "@tomradex/items";
import { CLI_HOOK_COVERAGE } from "@tomradex/plugin-sdk";
import { z } from "zod";
import type { SessionPanel } from "./panel.js";
import type { CodeLinkStore, SessionView } from "./store.js";
import { isSameConversation } from "./tools.js";
import type { CODE_WORDS } from "./words.js";

/** Where a session's messages wait, in its own folder, so a restart loses none. */
const WAITING_FILE = "messages.json";
/** One session holds this many at most; a hook's answer carries them all at once. */
const WAITING_MAX = 5;
/** After a session moves, its hooks are answered first: only what they left is typed. */
const SETTLE_MS = 1500;
const QUOTE_MAX = 80;

/** The hook events whose answer can carry a message to the agent. */
const CARRIERS = ["prompt", "post-tool", "stop"] as const satisfies readonly CliHookEvent[];
const carries = (event: CliHookEvent) => (CARRIERS as readonly CliHookEvent[]).includes(event);

const Message = z.object({ id: z.string(), itemId: z.string(), key: z.string(), text: z.string(), from: z.string().nullable(), title: z.string().nullable(), at: z.number() });
/** One thing said to a ticket's session from a conversation. */
export type RelayMessage = z.infer<typeof Message>;

/** What a message still waits for. */
export type RelayWait = "step" | "turn" | "hook" | "answer" | "draft" | "unclear" | "stopped" | "limit";
export type RelayResult =
  | { state: "delivered" }
  | { state: "waiting"; on: RelayWait }
  | { state: "refused"; why: string };

export interface RelayDeps {
  ctx: Context;
  store: CodeLinkStore;
  panel: Pick<SessionPanel, "inputBox" | "submit">;
  sessionDir(sessionId: string): string;
  words(): ReturnType<typeof CODE_WORDS>;
  /** A line of Tomrade's into the conversation the message came from. */
  say(projectId: string, threadId: string, text: string): void;
  settleMs?: number;
}

const clip = (text: string, max: number) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** The message as the agent reads it, saying where it came from and what it is not. */
export function relayPrompt(m: RelayMessage): string {
  const from = m.title ? `the conversation "${clip(m.title, QUOTE_MAX)}"` : "a conversation";
  return [
    `Tomrade: the person's message about ${m.key}, passed on by the assistant from ${from}:`,
    "",
    m.text,
    "",
    `Take it into account in your work on ${m.key}. It approves nothing you would otherwise ask the person for here, such as a permission or a merge.`
  ].join("\n");
}

const promptOf = (messages: RelayMessage[]) => messages.map(relayPrompt).join("\n\n");

/**
 * Messages to the session working a ticket, wherever it runs, each delivered once. A conversation takes one into its
 * running turn, or as its next. A terminal session hears it in the answer to its own hooks while it works, and has it
 * typed while it rests — only into an input box seen empty. What cannot go yet waits, and goes at the session's next
 * event; the conversation that sent it is told how that ended.
 */
export class Relay {
  private readonly held = new Map<string, RelayMessage[]>();
  /** Messages a running turn took and has not read yet, each with its run. */
  private readonly steered = new Map<string, string>();
  /** One delivery at a time per session. */
  private readonly busy = new Map<string, Promise<unknown>>();
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: RelayDeps) {
    const { ctx } = deps;
    ctx.on("agent/event", (threadId, event) => {
      const id = event.type === "message" && event.message.block.type === "text" ? event.message.block.steerId : undefined;
      if (id && this.steered.has(id)) this.read(event.type === "message" ? event.message.threadId : threadId, id);
    });
    ctx.on("agent/run-started", (_run, thread) => this.moved(thread.projectId, thread.id));
    ctx.on("agent/run-ended", (_run, thread) => this.moved(thread.projectId, thread.id));
    ctx.effect(() => () => {
      for (const timer of this.timers.values()) clearTimeout(timer);
      this.timers.clear();
    });
  }

  /** `text` to the session working the ticket, now if it can take it, else at its next chance. */
  async send(projectId: string, item: Item, text: string, from: { threadId: string; title: string | null } | null): Promise<RelayResult> {
    const w = this.deps.words();
    if (item.status === "done" || item.status === "cancelled") return { state: "refused", why: w("relayClosed", { key: item.key }) };
    const session = this.sessionOf(projectId, item.id);
    if (typeof session === "string") return { state: "refused", why: w(session, { key: item.key }) };
    if (this.waiting(session.id).length >= WAITING_MAX) return { state: "refused", why: w("relayFull", { key: item.key, n: WAITING_MAX }) };
    const message: RelayMessage = { id: `relay:${randomUUID()}`, itemId: item.id, key: item.key, text, from: from?.threadId ?? null, title: from?.title ?? null, at: Date.now() };
    this.keep(session.id, [...this.waiting(session.id), message]);
    return this.attempt(projectId, session.id, message.id);
  }

  /** What still waits for the ticket's sessions on this machine, oldest first. */
  pending(projectId: string, itemId: string): RelayMessage[] {
    return this.deps.store.sessions(projectId, { itemId }).flatMap((s) => this.waiting(s.id)).filter((m) => m.itemId === itemId).sort((a, b) => a.at - b.at);
  }

  /**
   * What waits for a terminal session, for the answer to a hook it just posted: taken off here, so nothing else sends
   * it too. Its conversation's other sessions, on tickets worked in parallel, hear theirs through the same hook.
   */
  take(session: SessionView, event: CliHookEvent): { text: string; notice: string } | null {
    if (session.mode !== "terminal" || !carries(event)) return null;
    const others = session.externalId ? this.deps.store.sessions(session.projectId, { live: true, externalId: session.externalId }) : [];
    const rows = [session, ...others.filter((s) => s.id !== session.id && s.mode === "terminal" && isSameConversation(s, session))];
    const taken: RelayMessage[] = [];
    for (const row of rows) {
      const mine = this.current(row);
      if (!mine.length) continue;
      this.keep(row.id, []);
      taken.push(...mine);
    }
    if (!taken.length) return null;
    for (const m of taken) this.tell(session.projectId, m, "relayDelivered");
    const w = this.deps.words();
    return { text: promptOf(taken), notice: taken.map((m) => w("relayNotice", { key: m.key, text: clip(m.text, QUOTE_MAX) })).join("\n") };
  }

  /** The project's sessions moved: what waits for a terminal one is tried again once its hooks had their answer. */
  sweep(projectId: string): void {
    for (const [sessionId, messages] of this.held) {
      if (!messages.length || this.timers.has(sessionId)) continue;
      const session = this.deps.store.session(projectId, sessionId);
      if (session?.mode !== "terminal") continue;
      const timer = setTimeout(() => {
        this.timers.delete(sessionId);
        void this.attempt(projectId, sessionId);
      }, this.deps.settleMs ?? SETTLE_MS);
      timer.unref?.();
      this.timers.set(sessionId, timer);
    }
  }

  /** A terminal session is over: what it never heard is said to have been lost. */
  ended(session: SessionView): void {
    if (session.mode !== "terminal") return;
    for (const m of this.waiting(session.id)) this.tell(session.projectId, m, "relayLost");
    this.keep(session.id, []);
  }

  /** The one session here to tell: the ticket's newest live one, else the background one whose conversation can go on; or why there is none. */
  private sessionOf(projectId: string, itemId: string): SessionView | "relayNoSession" | "relayElsewhere" | "relayDeaf" {
    const { ctx, store } = this.deps;
    const all = store.sessions(projectId, { itemId }).sort((a, b) => b.startedAt - a.startedAt);
    const live = (s: SessionView) => s.state !== "ended" && s.state !== "lost";
    const here = all.filter((s) => s.device === ctx.hub.deviceId);
    const talks = (s: SessionView) => s.mode === "headless" && !!s.threadId && !!ctx.get("agent")?.store.thread(projectId, s.threadId);
    const session = here.find((s) => live(s) && (s.mode === "terminal" || talks(s))) ?? here.find(talks);
    if (!session) return all.some(live) ? "relayElsewhere" : "relayNoSession";
    if (session.mode === "terminal" && !CARRIERS.some((event) => CLI_HOOK_COVERAGE[event].answers.includes(session.agent))) return "relayDeaf";
    return session;
  }

  /**
   * Everything waiting for the session, in the order it was said and together: a later word never overtakes the one it
   * corrects. `asked` is the message just sent, whose outcome is answered rather than told.
   */
  private attempt(projectId: string, sessionId: string, asked?: string): Promise<RelayResult> {
    const run = (this.busy.get(sessionId) ?? Promise.resolve()).then(async (): Promise<RelayResult> => {
      const messages = this.waiting(sessionId);
      if (!messages.length || (asked && !messages.some((m) => m.id === asked))) return this.gone(projectId, sessionId);
      const session = this.deps.store.session(projectId, sessionId);
      let result: RelayResult;
      try {
        if (!session) result = this.nobody(messages[0]!);
        else result = session.mode === "terminal" ? await this.toTerminal(projectId, session, messages) : await this.toConversation(projectId, session, messages, !!asked);
      } catch (err) {
        result = { state: "refused", why: errorMessage(err) };
      }
      if (result.state === "waiting") return result;
      this.drop(sessionId, messages);
      for (const m of messages) if (m.id !== asked) this.tell(projectId, m, result.state === "delivered" ? "relayDelivered" : "relayLost");
      return result;
    });
    const settled = run.catch(() => undefined).then(() => {
      if (this.busy.get(sessionId) === settled) this.busy.delete(sessionId);
    });
    this.busy.set(sessionId, settled);
    return run;
  }

  private nobody(message: RelayMessage): RelayResult {
    return { state: "refused", why: this.deps.words()("relayNoSession", { key: message.key }) };
  }

  /** A message no longer waiting: a hook took it, or its session ended with it. */
  private gone(projectId: string, sessionId: string, message?: RelayMessage): RelayResult {
    const session = this.deps.store.session(projectId, sessionId);
    return session && session.state !== "ended" ? { state: "delivered" } : message ? this.nobody(message) : { state: "refused", why: "the session ended" };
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
        if (await agent.steer(projectId, threadId, m.id, relayPrompt(m))) continue;
        this.steered.delete(m.id);
        return { state: "waiting", on: "turn" };
      }
      return { state: "waiting", on: "step" };
    }
    for (const m of messages) this.steered.delete(m.id);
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
    const rests = (s: SessionView | null) => !!s && (s.state === "waiting" || s.state === "idle") && !s.ask;
    if (session.state === "ended" || session.state === "lost") return this.nobody(messages[0]!);
    if (session.ask) return { state: "waiting", on: "answer" };
    if (session.state === "error") return { state: "waiting", on: "stopped" };
    if (!rests(session)) return { state: "waiting", on: "hook" };
    const box = await this.deps.panel.inputBox(projectId, session.id);
    // It may have moved, or its hook taken them, while the screen was read.
    const still = this.waiting(session.id);
    if (messages.some((m) => !still.includes(m))) return this.gone(projectId, session.id, messages[0]);
    if (!rests(this.deps.store.session(projectId, session.id))) return { state: "waiting", on: "hook" };
    if (box !== "empty") return { state: "waiting", on: box ?? "unclear" };
    // Off the list before they are typed: the prompt's own hook would hand them over a second time.
    this.drop(session.id, messages);
    if (await this.deps.panel.submit(projectId, session.id, promptOf(messages)).catch(() => false)) return { state: "delivered" };
    this.keep(session.id, [...messages, ...this.waiting(session.id)]);
    return { state: "waiting", on: "unclear" };
  }

  /** A conversation's run began or ended: its session's messages are tried again. */
  private moved(projectId: string, threadId: string): void {
    for (const session of this.deps.store.sessions(projectId, { threadId }).filter((s) => s.mode === "headless")) {
      if (this.waiting(session.id).length) void this.attempt(projectId, session.id);
    }
  }

  /** The turn reached a steered message. */
  private read(threadId: string, id: string): void {
    this.steered.delete(id);
    for (const [sessionId, messages] of this.held) {
      const message = messages.find((m) => m.id === id);
      if (!message) continue;
      this.drop(sessionId, [message]);
      const projectId = this.deps.ctx.db.openIds().find((p) => this.deps.store.session(p, sessionId)?.threadId === threadId);
      if (projectId) this.tell(projectId, message, "relayDelivered");
    }
  }

  /** A session's messages about tickets it still works; one it moved on from is told as lost. */
  private current(session: SessionView): RelayMessage[] {
    const messages = this.waiting(session.id);
    const mine = messages.filter((m) => session.itemIds.includes(m.itemId));
    if (mine.length < messages.length) {
      for (const m of messages) if (!mine.includes(m)) this.tell(session.projectId, m, "relayLost");
      this.keep(session.id, mine);
    }
    return mine;
  }

  private tell(projectId: string, message: RelayMessage, how: "relayDelivered" | "relayLost"): void {
    if (message.from) this.deps.say(projectId, message.from, this.deps.words()(how, { key: message.key, text: clip(message.text, QUOTE_MAX) }));
  }

  private waiting(sessionId: string): RelayMessage[] {
    const known = this.held.get(sessionId);
    if (known) return known;
    let read: RelayMessage[] = [];
    try {
      read = z.array(Message).parse(JSON.parse(fs.readFileSync(this.file(sessionId), "utf8")));
    } catch {
      // none kept, or a file nobody can read
    }
    this.held.set(sessionId, read);
    return read;
  }

  private drop(sessionId: string, gone: RelayMessage[]): void {
    this.keep(sessionId, this.waiting(sessionId).filter((m) => !gone.includes(m)));
  }

  private keep(sessionId: string, messages: RelayMessage[]): void {
    const had = this.held.get(sessionId)?.length;
    this.held.set(sessionId, messages);
    const file = this.file(sessionId);
    try {
      if (messages.length) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(messages));
      } else if (had) fs.rmSync(file, { force: true });
    } catch (err) {
      this.deps.ctx.logger.warn(`keeping messages for session ${sessionId}: ${errorMessage(err)}`);
    }
  }

  private file(sessionId: string): string {
    return path.join(this.deps.sessionDir(sessionId), WAITING_FILE);
  }
}
