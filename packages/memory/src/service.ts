import { hasSecret, type Author, type UndoRecord, type UndoRunResult } from "@tomradex/domain";
import type { Db } from "@tomradex/db";
import type {} from "@tomradex/hub";
import type {} from "@tomradex/ipc";
import type { RunChange, UndoProvider } from "@tomradex/oplog";
import type {} from "@tomradex/projects";
import type { ContestedRow } from "@tomradex/storage";
import type { CallIdentity } from "@tomradex/tools";
import { Context, Service } from "cordis";
import { z } from "zod";
import { decisionOf, supersededBy, type Decision, type DecisionInput, type DecisionStatus } from "./decisions.js";
import { Folder, NOWHERE } from "./folder.js";
import { Keeper, PERSON, RULES_MAX_CHARS } from "./keeper.js";
import { Ledger, type Origin, type WaitReason, type Written } from "./ledger.js";
import { RULES_FILE } from "./rules.js";
import { hashOf } from "./split.js";
import { ENTRIES, MIGRATIONS, NAMESPACE, TABLES, TableStore, entryOf } from "./tables.js";
import { clip, oneLine, quoted, shown, visible } from "./text.js";
import type { Kind, Layer, Stored } from "./types.js";

/** Who is told. A project's own entries are for whoever works in it. */
export interface Reader {
  projectId: string;
}

/** Where it is told, which decides what of it: before every turn, to an agent that connects from outside, or at the start of a ticket. */
export type Outlet = "turn" | "connect" | "ticket";
const TOLD: Record<Outlet, readonly Kind[]> = { turn: ["rule"], connect: ["rule"], ticket: ["rule", "decision"] };

/** What is told of one kind, ready to be put into words around it. */
export interface Section {
  kind: Kind;
  layer: Layer;
  text: string;
  /** The same from turn to turn until somebody changes it, so it may go where a provider caches. */
  stable: boolean;
  /** What nobody has agreed to yet, to be told as that. */
  unconfirmed?: string;
  /** How many entries were left out: too long, or not to be read. */
  omitted: number;
  /** Some of it, or all, cannot be read: `text` is what is known, and not all there is. */
  unread?: true;
}

export interface Query {
  kind?: Kind;
  /** Words all of which the title or the text has. */
  text?: string;
  id?: string;
}

/** What a caller wants kept. */
export type Draft = { kind: "rule"; projectId: string; text: string } | { kind: "decision"; projectId: string; input: DecisionInput };

/** One call as it came in. What it claims of the person counts only as far as a `Witness` bears it out. */
export interface Caller {
  by: Author;
  /** The tool it came by. */
  via: string;
  run?: { id: string; projectId: string; threadId: string };
  connection?: string;
  /** What the call itself says of the conversation it is from. */
  identity?: CallIdentity;
  /** Puts a question to the person behind the call; null when they did not answer. */
  ask?(text: string, options: string[]): Promise<string | null>;
  /** The person's own words agreeing to it, as the agent passes them on. */
  said?: string;
}

/** A tool call as the memory judges it: who is behind it and over what it came. */
export const callerFrom = (inv: Pick<Caller, "by" | "run" | "connection" | "identity">, via: string): Caller => ({
  by: inv.by, via, ...(inv.run ? { run: { id: inv.run.id, projectId: inv.run.projectId, threadId: inv.run.threadId } } : {}), ...(inv.connection ? { connection: inv.connection } : {}), ...(inv.identity ? { identity: inv.identity } : {})
});

/** What is known of a call beside what it says itself. */
export interface Standing {
  /** Someone who is neither the person nor paired with this computer is behind it: they are not to be asked either. */
  stranger?: boolean;
  /** It has read what an outsider wrote, so the words it passes on may be theirs. A question Tomrade puts still counts: the person sees what they agree to. */
  outside?: boolean;
  /** Nobody is there: whatever it says the person said, they did not say now. */
  unattended?: boolean;
  /** The person wrote in this very run. */
  spoke?: boolean;
  /** The conversation it belongs to. */
  session?: string;
}
export type Witness = (projectId: string, caller: Caller) => Standing | null;

/**
 * `kept`: in force for every agent; `proposed`: a decision told as not agreed on yet. `there`: it was already. `declined`: the person said
 * no. `waits`: for the person, and told to nobody before. `held`: the same, as it came by someone or something not to be
 * taken at its word. `ask`: nothing was done, as the person's word is needed and the caller has to get it.
 */
export type Result = { state: "kept" | "proposed"; entry: Stored } | { state: "there" | "declined" | "waits" | "held" | "ask" };

export interface RulesView {
  body: string;
  file: string | null;
  max: number;
  /** The file is there and cannot be read. */
  unread: boolean;
  /** How many rules and decisions are kept that do not read, and which, to name them by. */
  broken: number;
  brokenSeen: string;
  /** Rules that look as if they held a key. */
  secrets: string[];
}

/** Something the person is to look at. `why` beside the reasons to wait: `proposed`, a decision told as not agreed on; `changed`, a rule whose words changed without them. */
export interface WaitingView {
  id: string;
  /** Another whenever anything shown here is: the answer names what it was given to. */
  rev: string;
  why: WaitReason | "proposed" | "changed";
  kind: Kind;
  title: string;
  areas: string[];
  /** The decision that a yes to this one replaces. */
  supersedes: { id: string; title: string | null } | null;
  /** What it would say; null for something taken away. */
  text: string | null;
  /** What is told now. */
  now: string | null;
  file: string | null;
  by: string | null;
  said: string | null;
  at: number;
}

/** What one conversation had written, on the word it passed on. */
export interface RecordedView {
  session: string;
  by: string;
  at: number;
  entries: { label: string; said: string | null }[];
}

declare module "cordis" {
  interface Context {
    memory: Memory;
  }
  interface Events {
    /** What agents are told of a project, or what waits for the person there, is no longer what it was. */
    "memory/changed"(projectId: string): void;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    "memory.rules": (projectId: string) => RulesView;
    /** `seen`: the text the editor began from; other rules by now are not written over. */
    "memory.setRules": (projectId: string, body: string, seen: string) => RulesView;
    /** Removes the rules and decisions that do not read. */
    /** `seen`: `brokenSeen` as the person had it; others by now are not removed. */
    "memory.dropBroken": (projectId: string, seen: string) => void;
    "memory.waiting": (projectId: string) => WaitingView[];
    /** `rev`: of the view the person answered. */
    "memory.settle": (projectId: string, id: string, yes: boolean, rev: string) => void;
    "memory.recorded": (projectId: string) => RecordedView[];
    "memory.takeBack": (projectId: string, session: string) => UndoRunResult;
  }
  interface Broadcasts {
    "memory.changed": (projectId: string) => void;
  }
}

export const MemoryConfig = z.preprocess((value) => value ?? {}, z.object({
  /** Where what stays on this computer is kept: the account's own folder, not the cache. ":memory:" keeps it in RAM. */
  dir: z.string().default(":memory:")
}));
export type MemoryConfig = z.infer<typeof MemoryConfig>;

const RECORDED = 100;
/** Told at the start of every ticket: what nobody agreed to yet takes no more room than this. */
const PROPOSALS_TOLD = 20;
const desks = new WeakMap<Context, Keeper>();

/** One decision in a line of its own: a title or an area is anybody's to write, and stands among Tomrade's own words. */
const AREAS_TOLD = 8;
const told = (d: Decision): string => `${d.id} ${clip(oneLine(d.title), 120)}${d.areas.length ? ` [${d.areas.slice(0, AREAS_TOLD).map((area) => clip(oneLine(area), 40)).join(", ")}]` : ""}`;
/** One nobody agreed to is quoted whole: none of it may read as Tomrade's own words. */
const proposal = (d: Decision): string => `${d.id} ${quoted(d.title, 120)}${d.areas.length ? ` [${d.areas.slice(0, AREAS_TOLD).map((area) => quoted(area.replace(/[[\]]/g, ""), 40)).join(", ")}]` : ""}`;

/** What only the person may do with a project's memory: for the app's own screens, and for tests that stand in for them. */
export function deskOf(ctx: Context): Keeper {
  const desk = desks.get(ctx.root);
  if (!desk) throw new Error("memory is not running");
  return desk;
}

/**
 * What a project remembers for every agent that works in it: the only way in, and the only way out. Where entries are
 * kept is a store's business; who may write, what the person agreed to and what agents are told is decided here.
 */
export class Memory extends Service {
  static provide = "memory";
  static inject = ["db", "hub", "oplog"];
  static Config = MemoryConfig;

  private readonly home: Context;
  private readonly witnesses = new Set<Witness>();
  private readonly listeners = new Set<(projectId: string) => void>();
  /** Writes of a project go one at a time: each is made on what the one before left. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private keeper!: Keeper;

  constructor(
    ctx: Context,
    public readonly config: MemoryConfig
  ) {
    super(ctx, "memory");
    this.home = ctx;
  }

  [Service.init](): () => void {
    const ctx = this.home;
    const db = (projectId: string) => (ctx.db as Db).for(projectId);
    const ledger = new Ledger(this.config.dir);
    const store = new TableStore(db);
    const changed = (projectId: string) => this.changed(projectId);
    const folder = new Folder({
      db, store, ledger, changed,
      place: (projectId, writer) => ctx.get("storage")?.copies?.(projectId, writer) ?? NOWHERE,
      dir: (projectId) => ctx.get("storage")?.artifactDirFor(projectId) ?? null,
      wrote: (projectId) => void ctx.get("storage")?.wrote?.(projectId).catch((error: unknown) => ctx.logger.warn(error))
    });
    const keeper = (this.keeper = new Keeper(ctx, store, folder, ledger, changed));
    desks.set(ctx.root, keeper);
    (ctx.db as Db).migrate(NAMESPACE, MIGRATIONS, { tables: TABLES });
    ctx.oplog.provide(this.undoing());
    ctx.on("projects/removed", (projectId) => {
      this.turns.delete(projectId);
      ledger.forget(projectId);
    });
    ctx.inject(["storage"], (inner) => {
      inner.storage.writesCopies?.(folder);
      const heard = (projectId: string) => {
        keeper.keepAgreed(projectId);
        store.changed(projectId);
        changed(projectId);
      };
      inner.on("storage/imported", heard);
      inner.on("storage/contested", (projectId, rows) => this.contested(projectId, rows));
    });
    ctx.inject(["ipc"], (inner) => this.screens(inner));
    return () => {
      desks.delete(ctx.root);
      ledger.close();
    };
  }

  // ── for everyone ───────────────────────────────────────────────────────────

  /** What an agent is told, at once: whoever asks cannot wait, and it comes from what is at hand. */
  deliver({ projectId }: Reader, outlet: Outlet): Section[] {
    return TOLD[outlet].map((kind) => (kind === "rule" ? this.rulesTold(projectId) : this.decisionsTold(projectId)));
  }

  private rulesTold(projectId: string): Section {
    const { text, omitted, unread } = this.keeper.rules(projectId);
    // A file made by hand may be longer than an editor lets it get.
    const cut = text.length > RULES_MAX_CHARS;
    return { kind: "rule", layer: "project", text: visible(text.slice(0, RULES_MAX_CHARS)), stable: true, omitted: omitted + (cut ? 1 : 0), ...(unread ? { unread: true as const } : {}) };
  }

  private decisionsTold(projectId: string): Section {
    const { entries, unreadable, unread } = this.keeper.now(projectId);
    const decisions = entries.filter((entry) => entry.kind === "decision").map(decisionOf);
    const having = (status: DecisionStatus) => decisions.filter((d) => d.status === status);
    const proposed = having("proposed");
    const unconfirmed = proposed.slice(-PROPOSALS_TOLD).map(proposal).join("; ");
    const unclear = unread.some((file) => file !== RULES_FILE) || unreadable.some(({ kind }) => kind === "decision");
    return {
      kind: "decision", layer: "project", text: having("accepted").map(told).join("; "), ...(unconfirmed ? { unconfirmed } : {}), stable: true,
      omitted: Math.max(0, proposed.length - PROPOSALS_TOLD), ...(unclear ? { unread: true as const } : {})
    };
  }

  /** Entries by their words or their id. What waits for the person is not among them. */
  async recall({ projectId }: Reader, query: Query = {}): Promise<Stored[]> {
    const words = (query.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const has = (text: string) => words.every((word) => text.toLowerCase().includes(word));
    const found = this.keeper.now(projectId).entries.filter((entry) => (!query.kind || entry.kind === query.kind) && (!query.id || entry.id === query.id) && has(`${entry.title}\n${entry.areas.join(" ")}\n${entry.body}`));
    // One that says it in its title comes first; else as they are kept.
    return words.length ? [...found.filter((entry) => has(entry.title)), ...found.filter((entry) => !has(entry.title))] : found;
  }

  /** The only way for an agent or a plugin to write. It cannot confirm anything: that is the person's, asked here or in the app. */
  remember(draft: Draft, caller: Caller): Promise<Result> {
    return draft.kind === "rule" ? this.rememberRule(draft, caller) : this.inTurn(draft.projectId, () => this.rememberDecision(draft, caller));
  }

  onChange(listener: (projectId: string) => void): () => void {
    return this.ctx.effect(() => {
      this.listeners.add(listener);
      return () => void this.listeners.delete(listener);
    }, "memory.onChange");
  }

  /** Has a plugin that knows more of a call than the call says tell of it. Any that doubts it is enough. */
  witness(witness: Witness): () => void {
    return this.ctx.effect(() => {
      this.witnesses.add(witness);
      return () => void this.witnesses.delete(witness);
    }, "memory.witness");
  }

  // ── who may write what ─────────────────────────────────────────────────────

  private standing(projectId: string, caller: Caller): Standing {
    const all = [...this.witnesses].map((witness): Standing => {
      try {
        return witness(projectId, caller) ?? {};
      } catch (error) {
        // Who asks for it cannot be told, so it is not taken at its word.
        this.home.logger.warn(error);
        return { stranger: true };
      }
    });
    return {
      stranger: all.some((said) => said.stranger),
      outside: all.some((said) => said.outside),
      unattended: all.some((said) => said.unattended),
      spoke: all.some((said) => said.spoke),
      session: all.find((said) => said.session)?.session ?? caller.run?.threadId ?? caller.connection
    };
  }

  /** Whether the person's word, as the agent passes it on, counts: in a run of Tomrade's only where they spoke, and never where nobody is, or nothing tells which conversation it is from. */
  private spokenFor(caller: Caller, standing: Standing): boolean {
    return !!caller.said && !!standing.session && !standing.stranger && !standing.outside && !standing.unattended && (!caller.run || !!standing.spoke);
  }

  private originOf(caller: Caller, standing: Standing, said: string | null = null): Origin {
    return { by: caller.by, via: caller.via, runId: caller.run?.id ?? null, session: standing.session ?? null, said };
  }

  private async rememberRule({ projectId, text }: Extract<Draft, { kind: "rule" }>, caller: Caller): Promise<Result> {
    const line = oneLine(text).replace(/^[-*+]\s*/, "");
    if (!line) throw new Error("A rule needs words");
    if (this.keeper.sameRule(projectId, line)) return { state: "there" };
    // Refused before the person is asked for nothing.
    this.keeper.ruleFrom(projectId, line);
    const standing = this.standing(projectId, caller);
    const wait = (state: "waits" | "held", from = standing): Result => {
      this.keeper.waitWithRule(projectId, state === "held" ? "held" : "ask", line, this.originOf(caller, from, caller.said ?? null));
      return { state };
    };
    if (standing.stranger) return wait("held");
    if (standing.unattended) return wait("waits");
    if (caller.ask) {
      const w = this.keeper.words();
      const [add, skip] = [w("addRule"), w("skipRule")];
      if ((await caller.ask(w("proposeRule", { rule: line }), [add, skip])) !== add) return { state: "declined" };
      // Someone else in the chat may have pressed it.
      const after = this.standing(projectId, caller);
      if (after.stranger) return wait("held", after);
    } else if (!caller.said) return caller.run && !standing.spoke ? wait("waits") : { state: "ask" };
    else if (!this.spokenFor(caller, standing)) return wait(standing.outside ? "held" : "waits");
    // Only now: the question may have stood for hours, and nothing else waits for its answer. The rules may be others since.
    return this.inTurn(projectId, async (): Promise<Result> =>
      this.keeper.sameRule(projectId, line) ? { state: "there" } : { state: "kept", entry: await this.keeper.addRule(projectId, line, this.originOf(caller, standing, caller.ask ? null : (caller.said ?? null))) });
  }

  private async rememberDecision({ projectId, input }: Extract<Draft, { kind: "decision" }>, caller: Caller): Promise<Result> {
    const standing = this.standing(projectId, caller);
    if (standing.stranger || standing.outside) {
      this.keeper.waitWithDecision(projectId, input, this.originOf(caller, standing, caller.said ?? null));
      return { state: "held" };
    }
    const agreed = this.spokenFor(caller, standing);
    const entry = await this.keeper.addDecision(projectId, input, agreed, this.originOf(caller, standing, agreed ? caller.said! : null));
    return { state: entry.status === "proposed" ? "proposed" : "kept", entry };
  }

  // ── the person's side ──────────────────────────────────────────────────────

  private inTurn<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(projectId) ?? Promise.resolve()).then(run);
    this.turns.set(projectId, turn.catch(() => {}));
    return turn;
  }

  private changed(projectId: string): void {
    for (const listener of [...this.listeners]) listener(projectId);
    this.home.emit("memory/changed", projectId);
    this.home.get("ipc")?.send("memory.changed", projectId);
  }

  /** The other machine's words are in force; what they replaced here is kept for the person to see. */
  private contested(projectId: string, rows: ContestedRow[]): void {
    const now = new Map(this.keeper.now(projectId).entries.map((entry) => [entry.id, entry]));
    for (const row of rows) {
      if (row.namespace !== NAMESPACE || row.table !== ENTRIES) continue;
      for (const side of [row.ours, row.theirs]) {
        const entry = side && entryOf(side);
        const stands = entry && now.get(entry.id);
        if (entry && (!stands || stands.body !== entry.body)) this.keeper.lost(projectId, entry);
      }
    }
  }

  private rulesView(projectId: string): RulesView {
    const dir = this.home.get("storage")?.artifactDirFor(projectId);
    const { entries, unread } = this.keeper.now(projectId);
    return {
      body: this.keeper.rulesAsWritten(projectId),
      file: dir ? `${dir}/${RULES_FILE}` : null,
      max: RULES_MAX_CHARS,
      unread: unread.includes(RULES_FILE),
      broken: this.keeper.broken(projectId).length,
      brokenSeen: this.keeper.brokenSeen(projectId),
      secrets: entries.filter((entry) => entry.kind === "rule" && hasSecret(entry.body)).map((entry) => entry.title)
    };
  }

  private waitingViews(projectId: string): WaitingView[] {
    const { entries } = this.keeper.now(projectId);
    const rules = this.keeper.rulesAsWritten(projectId);
    const replaced = (number: string | null) => number === null ? null : { id: number, title: entries.find((entry) => entry.kind === "decision" && entry.meta.number === number)?.title ?? null };
    const view = (item: Omit<WaitingView, "rev">): WaitingView => {
      const said = {
        ...item, title: shown(item.title), areas: item.areas.map(shown), text: item.text === null ? null : shown(item.text), now: item.now === null ? null : shown(item.now),
        said: item.said === null ? null : shown(item.said), supersedes: item.supersedes && { id: shown(item.supersedes.id), title: item.supersedes.title && shown(item.supersedes.title) }
      };
      return { ...said, rev: hashOf(JSON.stringify([said.why, said.title, said.areas, said.supersedes, said.text, said.now])) };
    };
    const waiting = this.keeper.ledger.waiting(projectId).map((item): WaitingView => {
      const kind: Kind = item.entry?.kind ?? (item.about === RULES_FILE ? "rule" : "decision");
      const file = item.why === "outside" ? item.about : null;
      const old = file ? this.keeper.changedBy(projectId, item) : item.why === "contested" ? entries.find((entry) => entry.id === item.entry?.id) : undefined;
      const isRules = file === RULES_FILE;
      return view({
        id: item.id, why: item.why, kind, title: item.entry?.title ?? old?.title ?? item.about, areas: item.entry?.areas ?? [], supersedes: replaced(item.supersedes),
        text: isRules && item.text !== null ? this.keeper.rulesWith(projectId, item) : item.text, now: isRules ? rules : (old?.body ?? null), file,
        by: item.origin?.by ?? null, said: item.origin?.said ?? null, at: item.at
      });
    });
    const agreed = this.keeper.ledger.agreed(projectId);
    const unconfirmed = this.keeper.unconfirmed(projectId).map((entry) => view({
      id: entry.id, why: entry.kind === "rule" ? "changed" : "proposed", kind: entry.kind, title: entry.title, areas: entry.areas,
      supersedes: entry.kind === "decision" ? replaced(supersededBy(entry.body)) : null, text: entry.body,
      now: agreed.get(entry.id)?.body ?? null, file: null, by: null, said: null, at: entry.updatedAt
    }));
    return [...waiting, ...unconfirmed].sort((a, b) => a.at - b.at);
  }

  /** The person's answer to what they were shown, and to nothing it became since. */
  private async answer(projectId: string, id: string, yes: boolean, rev: string): Promise<void> {
    const view = this.waitingViews(projectId).find((item) => item.id === id);
    if (view && view.rev !== rev) throw new Error(this.keeper.words()("reviewMoved"));
    await this.keeper.settle(projectId, id, yes);
  }

  private recorded(projectId: string): RecordedView[] {
    const views = new Map<string, RecordedView>();
    for (const row of this.keeper.ledger.history(projectId, RECORDED)) {
      const { session, by, said } = row.origin;
      if (row.undoneAt !== null || !session) continue;
      const view = views.get(session) ?? { session, by, at: row.at, entries: [] };
      view.entries.push({ label: shown(row.label), said: said === null ? null : shown(said) });
      views.set(session, view);
    }
    return [...views.values()];
  }

  private screens(ctx: Context): void {
    const keeper = this.keeper;
    ctx.ipc.handle("memory.rules", (projectId) => this.rulesView(projectId));
    ctx.ipc.handle("memory.setRules", (projectId, body, seen) => this.inTurn(projectId, async () => {
      await keeper.editRules(projectId, body, PERSON, seen);
      return this.rulesView(projectId);
    }));
    ctx.ipc.handle("memory.dropBroken", (projectId, seen) => this.inTurn(projectId, () => keeper.dropBroken(projectId, seen)));
    ctx.ipc.handle("memory.waiting", (projectId) => this.waitingViews(projectId));
    ctx.ipc.handle("memory.settle", (projectId, id, yes, rev) => this.inTurn(projectId, () => this.answer(projectId, id, yes, rev)));
    ctx.ipc.handle("memory.recorded", (projectId) => this.recorded(projectId));
    ctx.ipc.handle("memory.takeBack", (projectId, session) => this.inTurn(projectId, () => keeper.takeBack(projectId, { session })));
  }

  // ── history and undo ───────────────────────────────────────────────────────

  private undoing(): UndoProvider {
    const keeper = this.keeper;
    const { ledger } = keeper;
    const opened = (projectId: string) => (this.home.db as Db).has(projectId);
    const rowOf = (projectId: string, id: string): Written => {
      const row = ledger.one(projectId, Number(id));
      if (!row) throw new Error(keeper.words()("undoGone"));
      return row;
    };
    const opOf = ({ changes }: Written): RunChange["op"] => (changes.every((c) => !c.before) ? "created" : changes.every((c) => !c.after) ? "deleted" : "updated");
    return {
      id: NAMESPACE,
      timeline: (projectId, limit) => (opened(projectId) ? ledger.history(projectId, limit).map((row): UndoRecord => ({
        ref: `${NAMESPACE}:${row.seq}`, provider: NAMESPACE, id: String(row.seq), entity: "memory", entityId: String(row.seq), op: opOf(row), label: row.label, target: null,
        by: row.origin.by as Author, at: row.at, runId: row.origin.runId, device: this.home.hub.deviceId, undoneAt: row.undoneAt, undoable: true
      })) : []),
      undo: async (projectId, id) => {
        const row = rowOf(projectId, id);
        await this.inTurn(projectId, () => keeper.revert(row));
        return keeper.words()("undid", { label: row.label });
      },
      redo: async (projectId, id) => {
        const row = rowOf(projectId, id);
        await this.inTurn(projectId, () => keeper.revert(row, true));
        return keeper.words()("redid", { label: row.label });
      },
      forget: (projectId) => ledger.forgetUndone(projectId),
      runChanges: (projectId, runId) => (opened(projectId) ? ledger.of(projectId, { runId }).reverse().map((row) => ({ key: row.label, label: "", op: opOf(row) })) : []),
      undoRun: async (projectId, runId) => (opened(projectId) ? this.inTurn(projectId, () => keeper.takeBack(projectId, { runId })) : { reverted: 0, kept: [] })
    };
  }
}

export default Memory;
