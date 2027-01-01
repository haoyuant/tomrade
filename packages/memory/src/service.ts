import { randomBytes } from "node:crypto";
import { localeOf } from "@tomradex/contracts";
import { hasSecret, languageTag, type Author } from "@tomradex/domain";
import type { Db } from "@tomradex/db";
import type {} from "@tomradex/digest";
import type {} from "@tomradex/hub";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/oplog";
import type {} from "@tomradex/projects";
import type { SettingsSection } from "@tomradex/settings";
import type { ContestedRow } from "@tomradex/storage";
import { Context, Service } from "cordis";
import { z } from "zod";
import type { Asking, CallIdentity } from "@tomradex/tools";
import { decisionOf, type Decision, type DecisionInput, type DecisionStatus } from "./decisions.js";
import { Looks, untilMeta } from "./looks.js";
import { contentHash, isConfirmed, isTicket } from "./entry.js";
import { Brief } from "./brief.js";
import { BRIEF, BRIEF_MIGRATIONS, BRIEF_TABLES, BRIEF_TEXTS, BriefStore } from "./brief-store.js";
import { BRIEF_MAX_CHARS, briefMerged, briefText, namesOf, tidyBrief, type FactInput } from "./facts.js";
import { Folder, NOWHERE } from "./folder.js";
import { Keeper, PERSON, RULES_MAX_CHARS } from "./keeper.js";
import type { Elsewheres } from "./elsewhere.js";
import { servePersonal } from "./personal-screens.js";
import { OWN, Personal, type PersonalInput, type PersonalKind } from "./personal.js";
import { COPY_TABLES, PersonalCopy } from "./personal-copy.js";
import { LEDGER_TABLES, Ledger, type Origin } from "./ledger.js";
import { LESSONS_PER_SESSION, UNCHECKED_MAX, lessonEntry, lessonLine, lessonWords, lessonsToTell, sameLesson, whenOf, type LessonInput } from "./lessons.js";
import { copyPrivate, forgetAsides, forgetInCopies, forgetProject, openPrivate, noteBack, noteRemoved, REMOVED_TABLE, removedFrom } from "./private.js";
import { RULES_FILE } from "./rules.js";
import { Shelves } from "./shelves.js";
import { ENTRIES, MIGRATIONS, NAMESPACE, OWN_TABLE, TABLES, entryOf, ownStore, projectStore } from "./tables.js";
import { clip, oneLine, quoted, shown, visible } from "./text.js";
import { lessonFacts } from "./news.js";
import { Screens } from "./screens.js";
import { registerTools } from "./tools.js";
import { undoing } from "./undo.js";
import type { Kind, Layer, StoreSource, Stored } from "./types.js";
import { MEMORY_WORDS } from "./words.js";

/** Who hears what a conversation is told: the person alone, or others as well, as in a group chat or in work another account sent here. */
export type Audience = "person" | "others";

/** Who is told. A project's own entries are for whoever works in it; the person's own only for them. */
export interface Reader {
  /** Null where no project is named: only what is the person's own can be told then. */
  projectId: string | null;
  /** Others, where nothing is said: whoever cannot tell must not pass on what is the person's own. */
  audience?: Audience;
  /** What they are at, in words: where there is more than is told, what is nearest to it goes first. */
  about?: string;
}

/**
 * Where it is told, which decides what of it: before every turn, to an agent that connects from outside, at the start of
 * a ticket, to a session the person drives, as it opens or takes a ticket up, or to a model Tomrade itself asks something.
 */
export type Outlet = "turn" | "connect" | "ticket" | "session" | "model";
const TOLD: Record<Outlet, readonly Kind[]> = { turn: ["rule", "fact", "lesson"], connect: ["rule"], ticket: ["rule", "fact", "decision", "lesson"], session: ["fact", "decision", "lesson"], model: ["fact"] };
/** Given the brief whole; any other is told what it is about, and reads it with `recall`. */
const BRIEF_WHOLE: ReadonlySet<Outlet> = new Set(["turn", "model"]);
const PERSONAL_TOLD: Record<Outlet, readonly PersonalKind[]> = { turn: ["rule", "fact"], connect: ["rule"], ticket: ["rule", "fact"], session: ["fact"], model: [] };
/** Of so many parts of the brief that two machines changed, the person is asked about each. */
const ASKED_MAX = 10;
/** So much of what the person said is kept with an offer, for them to recognise it by. */
const SAID_MAX = 300;
/** What an agent reads as it connects is cut off by its client: rules past this together are left for it to fetch. */
export const CONNECT_RULES_MAX = 2000;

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

/** An entry an agent asked for, and whose it is. */
export type Recalled = Stored & { layer: Layer };

/** What a caller wants kept. */
export type Draft = { kind: "rule"; projectId: string; text: string } | { kind: "decision"; projectId: string; input: DecisionInput } | { kind: "lesson"; projectId: string; input: LessonInput } | { kind: "personal"; projectId: string; input: PersonalInput } | { kind: "fact"; projectId: string; input: FactInput; /** Read from the repository's files by a program, and not all of them. */ scan?: true };

/** One call as it came in. What it claims of the person counts only as far as a `Witness` bears it out. */
export interface Caller {
  by: Author;
  /** The tool it came by. */
  via: string;
  run?: { id: string; projectId: string; threadId: string };
  connection?: string;
  /** The conversation the call says it is of. */
  identity?: CallIdentity;
  /** Puts a question to the person behind the call; null when they did not answer. */
  ask?(text: string, options: string[], how?: Asking): Promise<string | null>;
  /** The person's own words agreeing to it, as the agent passes them on. */
  said?: string;
  /** What the tool was given: an agent's hooks announce the same, which tells whose call it is. */
  args?: unknown;
}

/** A tool call as the memory judges it: who is behind it and over what it came. */
export const callerFrom = (inv: Pick<Caller, "by" | "run" | "connection" | "identity">, via: string, args?: unknown): Caller => ({
  by: inv.by, via, ...(inv.run ? { run: { id: inv.run.id, projectId: inv.run.projectId, threadId: inv.run.threadId } } : {}), ...(inv.connection ? { connection: inv.connection } : {}), ...(inv.identity ? { identity: inv.identity } : {}), ...(args === undefined ? {} : { args })
});

/** What is known of a call beside what it says itself. */
export interface Standing {
  /** Someone who is neither the person nor paired with this computer is behind it: they are not to be asked either. */
  stranger?: boolean;
  /** It has read what an outsider wrote, so the words it passes on may be theirs. A question Tomrade puts still counts: the person sees what they agree to. */
  outside?: boolean;
  /** Others hear what it is told: nothing of the person's own goes there, nor whether there is any. */
  others?: boolean;
  /** Nobody is there: whatever it says the person said, they did not say now. */
  unattended?: boolean;
  /** The person wrote in this very run. */
  spoke?: boolean;
  /** The conversation it belongs to. */
  session?: string;
  /** Every session the same conversation has had, one for each ticket. */
  sessions?: readonly string[];
  /** The key of the ticket that conversation works on. */
  ticket?: string;
}
export type Witness = (projectId: string, caller: Caller) => Standing | null;

/**
 * `written`: the project's brief says it now, as what nobody has checked. `kept`: in force for every agent, a lesson as what nobody has checked; `proposed`: a decision told as not agreed on yet.
 * `there`: it was already, with `like` where the caller may know which, or `withdrawn` where the person took it out of use;
 * `passedOn`: they are shown the caller's words against it; `often`: conversation after conversation ran into it.
 * `resting`: the person set it aside. `declined`: the person said
 * no. `waits`: for the person, and told to nobody before. `held`: the same, as it came by someone or something not to be
 * taken at its word. `ask`: nothing was done, as the person's word is needed and the caller has to get it.
 */
export type Result = { state: "kept" | "proposed"; entry: Stored } | { state: "there"; like?: Stored; withdrawn?: true; passedOn?: true; often?: true } | { state: "written" | "declined" | "resting" | "waits" | "held" | "ask" };

declare module "cordis" {
  interface Context {
    memory: Memory;
  }
  interface Events {
    /** What agents are told of a project, or what waits for the person there, is no longer what it was. */
    "memory/changed"(projectId: string): void;
    /** The same of what is the person's own, which every project is told. */
    "memory/personal-changed"(): void;
    /** A caller was handed what is the person's own. */
    "memory/personal-told"(projectId: string, caller: Caller): void;
  }
}

export const MemoryConfig = z.preprocess((value) => value ?? {}, z.object({
  /** Where what stays on this computer is kept: the account's own folder, not the cache. ":memory:" keeps it in RAM. */
  dir: z.string().default(":memory:"),
  /** A copy whose store tells of changes without end, its own reading perhaps, is looked at no more often than this. */
  copyPauseMs: z.number().default(1_000)
}));
export type MemoryConfig = z.infer<typeof MemoryConfig>;

const COPY_EVERY_MS = 6 * 3_600_000;
interface Prefs {
  lessons: boolean;
  personal: boolean;
}
const [en, zh] = [MEMORY_WORDS("en"), MEMORY_WORDS("zh")];
const SECTION: SettingsSection<Prefs> = {
  id: "memory",
  title: en("settingsTitle"),
  description: en("settingsDescription"),
  schema: z.object({ lessons: z.boolean().default(true).meta({ title: en("lessonsTitle") }).describe(en("lessonsDescription")), personal: z.boolean().default(true).meta({ title: en("personalTitle") }).describe(en("personalDescription")) }),
  defaults: { lessons: true, personal: true },
  order: 18,
  scope: "machine",
  agent: "read",
  words: { zh: { title: zh("settingsTitle"), description: zh("settingsDescription"), fields: { lessons: { title: zh("lessonsTitle"), description: zh("lessonsDescription") }, personal: { title: zh("personalTitle"), description: zh("personalDescription") } } } }
};
/** Told at the start of every ticket: what nobody agreed to yet takes no more room than this. */
const PROPOSALS_TOLD = 20;
const desks = new WeakMap<Context, Keeper>();
const persons = new WeakMap<Context, Personal>();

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

/** What only the person may do with what is their own: as `deskOf`. */
export function personalOf(ctx: Context): Personal {
  const own = persons.get(ctx.root);
  if (!own) throw new Error("memory is not running");
  return own;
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
  private readonly elsewheres = new Set<Elsewheres>();
  /** Writes of a project go one at a time: each is made on what the one before left. */
  private readonly turns = new Map<string, Promise<unknown>>();
  private keeper!: Keeper;
  private looks!: Looks;
  private own!: Personal;
  private copy!: PersonalCopy;
  private brief!: Brief;
  private briefs!: BriefStore;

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
    const own = openPrivate(this.config.dir, LEDGER_TABLES + OWN_TABLE + REMOVED_TABLE + COPY_TABLES);
    const ledger = new Ledger(own);
    const store = projectStore(db);
    const here = ownStore(own);
    const briefs = (this.briefs = new BriefStore(db));
    this.own = new Personal(here, () => {
      this.copy.lookSoon();
      this.personalChanged();
    }, (id, answered) => {
      if (answered) this.copy.dropped(id);
      ledger.forgetTraces(OWN, id);
      forgetInCopies(own, this.config.dir, id);
    });
    const beside = (this.copy = new PersonalCopy(own, here, this.own, {
      words: () => MEMORY_WORDS(languageTag(localeOf(ctx))), on: () => this.personalOn(), warn: (error) => ctx.logger.warn(error), changed: () => this.personalChanged(), pauseMs: this.config.copyPauseMs
    }));
    persons.set(ctx.root, this.own);
    const changed = (projectId: string) => this.changed(projectId);
    const folder = new Folder({
      db, store, ledger, changed,
      place: (projectId, writer) => ctx.get("storage")?.copies?.(projectId, writer) ?? NOWHERE,
      dir: (projectId) => ctx.get("storage")?.artifactDirFor(projectId) ?? null,
      wrote: (projectId) => void ctx.get("storage")?.wrote?.(projectId).catch((error: unknown) => ctx.logger.warn(error))
    });
    const keeper = (this.keeper = new Keeper(ctx, new Shelves({ project: store, here, brief: briefs }), folder, ledger, changed));
    const brief = (this.brief = new Brief(ctx, keeper, briefs));
    const looks = (this.looks = new Looks(ctx, keeper));
    desks.set(ctx.root, keeper);
    (ctx.db as Db).migrate(NAMESPACE, MIGRATIONS, { tables: TABLES });
    (ctx.db as Db).migrate(BRIEF, BRIEF_MIGRATIONS, { tables: BRIEF_TABLES });
    const copy = () => {
      try {
        copyPrivate(own, this.config.dir);
      } catch (error) {
        ctx.logger.warn(error);
      }
    };
    copy();
    const copying = setInterval(copy, COPY_EVERY_MS);
    copying.unref();
    // Only what the person removed: a project that is merely not on the list may be one whose list did not read.
    ctx.on("db/opened", (projectId) => noteBack(own, projectId));
    const removed = () => removedFrom(own).filter((id) => !!ctx.get("projects") && !ctx.get("projects")!.get(id));
    const inTurn = <T>(projectId: string, run: () => Promise<T>) => this.inTurn(projectId, run);
    ctx.oplog.provide(undoing(ctx, keeper, inTurn));
    ctx.on("projects/removed", (projectId, { forGood }) => {
      if (forGood) forgetProject(own, this.config.dir, projectId);
      else noteRemoved(own, projectId);
      this.turns.delete(projectId);
      ledger.forget(projectId, forGood);
      // Afterwards, and by itself: a copy that cannot be reached is no reason to keep the project.
      if (!forGood) setImmediate(() => {
        try {
          forgetAsides(own, this.config.dir, projectId);
        } catch (error) {
          ctx.logger.warn(error);
        }
      });
    });
    ctx.inject(["storage"], (inner) => {
      inner.storage.writesCopies?.(folder);
      const heard = (projectId: string) => {
        keeper.keepAgreed(projectId);
        store.changed(projectId);
        briefs.arrived(projectId);
        changed(projectId);
        // In its turn: what both sides wrote is told of after this, and puts back the parts only this computer has.
        void inTurn(projectId, async () => {
          if ((ctx.db as Db).has(projectId)) keeper.forgetGone(projectId);
        }).catch((error: unknown) => ctx.logger.warn(error));
      };
      inner.on("storage/imported", heard);
      inner.on("storage/contested", (projectId, rows) => this.contested(projectId, rows));
    });
    ctx.inject(["ipc"], (inner) => new Screens(ctx, keeper, looks, brief, { lessonsOn: () => this.lessonsOn(), inTurn }).serve(inner));
    ctx.inject(["ipc"], (inner) => servePersonal(inner, this.own, {
      on: () => this.personalOn(),
      inTurn: (run) => this.ownTurn(run),
      rulesOf: (projectId) => ((ctx.db as Db).has(projectId) ? keeper.told(projectId).filter((entry) => entry.kind === "rule") : []),
      elsewhere: async () => (await Promise.all([...this.elsewheres].map(async (texts) => {
        try {
          return await texts();
        } catch (error) {
          ctx.logger.warn(error);
          return [];
        }
      }))).flat(),
      left: () => removed().reduce((n, projectId) => n + here.peek({ layer: "project", projectId }).entries.length, 0),
      forgetLessons: async (projectId) => {
        for (const id of projectId === null ? removed() : [projectId]) {
          await inTurn(id, async () => forgetProject(own, this.config.dir, id));
          changed(id);
        }
      },
      ledger,
      copy: beside,
      words: () => keeper.words()
    }));
    ctx.inject(["settings"], (inner) => void inner.settings.register(SECTION));
    ctx.inject(["digest"], (inner) => void inner.digest.source({ id: "lessons", facts: (projectId) => (this.lessonsOn() && (ctx.db as Db).has(projectId) ? lessonFacts(keeper, projectId) : []) }));
    ctx.inject(["tools"], (inner) => registerTools(inner, this, {
      brief: (projectId) => brief.view(projectId),
      shortenBrief: (projectId, caller) => this.shortenBrief(projectId, caller),
      lessonsOn: () => this.lessonsOn(),
      opened: (projectId, ids, caller) => {
        const { stranger, outside, session } = this.standing(projectId, caller);
        if (!stranger && !outside && session) ledger.opened(projectId, ids);
      },
      review: (projectId, id, verdict, caller) => this.review(projectId, id, verdict, caller)
    }));
    return () => {
      clearInterval(copying);
      desks.delete(ctx.root);
      persons.delete(ctx.root);
      beside.close();
      own.close();
    };
  }

  // ── for everyone ───────────────────────────────────────────────────────────

  /** What an agent is told, at once: whoever asks cannot wait, and it comes from what is at hand. */
  deliver(reader: Reader, outlet: Outlet): Section[] {
    const { projectId, about } = reader;
    const project = projectId === null ? [] : TOLD[outlet].flatMap((kind) => {
      if (kind === "fact") return this.factsTold(projectId, BRIEF_WHOLE.has(outlet));
      if (kind === "lesson") return this.lessonsOn() ? [this.lessonsTold(projectId, about)] : [];
      return [kind === "rule" ? this.rulesTold(projectId) : this.decisionsTold(projectId)];
    });
    return [...project, ...this.personalTold(reader, outlet, project.find(({ kind }) => kind === "rule")?.text.length ?? 0)];
  }

  /** The person's own, only where nobody but them hears it. */
  private personalFor({ projectId, audience }: Reader, status: "active" | "dormant" = "active"): Stored[] {
    return audience === "person" && this.personalOn() ? this.own.agreed(projectId, status) : [];
  }

  private personalTold(reader: Reader, outlet: Outlet, before: number): Section[] {
    const mine = this.personalFor(reader);
    return PERSONAL_TOLD[outlet].flatMap((kind): Section[] => {
      const lines = mine.filter((entry) => entry.kind === kind).map((entry) => `- ${oneLine(entry.title)}`);
      if (!lines.length) return [];
      let room = outlet === "connect" ? CONNECT_RULES_MAX - before : Infinity;
      const fit = lines.filter((line) => (room -= line.length + 1) >= 0);
      return [{ kind, layer: "personal", text: fit.join("\n"), stable: true, omitted: lines.length - fit.length }];
    });
  }

  private personalOn(): boolean {
    return (this.home.get("settings")?.get().memory as Partial<Prefs> | undefined)?.personal ?? SECTION.defaults.personal;
  }

  private lessonsOn(): boolean {
    return (this.home.get("settings")?.get().memory as Partial<Prefs> | undefined)?.lessons ?? SECTION.defaults.lessons;
  }

  private lessonsTold(projectId: string, about?: string): Section {
    const inUse = this.keeper.lessonsInUse(projectId);
    const lines = lessonsToTell(inUse, about).map(lessonLine);
    return { kind: "lesson", layer: "project", text: lines.join("\n"), stable: true, omitted: inUse.length - lines.length };
  }

  private rulesTold(projectId: string): Section {
    const { text, omitted, unread } = this.keeper.rules(projectId);
    // A file made by hand may be longer than an editor lets it get.
    const cut = text.length > RULES_MAX_CHARS;
    return { kind: "rule", layer: "project", text: visible(text.slice(0, RULES_MAX_CHARS)), stable: true, omitted: omitted + (cut ? 1 : 0), ...(unread ? { unread: true as const } : {}) };
  }

  private factsTold(projectId: string, whole: boolean): Section[] {
    const facts = this.keeper.facts(projectId);
    return facts.length ? [{ kind: "fact", layer: "project", text: whole ? visible(briefText(facts)) : namesOf(facts), stable: true, omitted: 0 }] : [];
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

  /** Entries by their words or their id, as agents are given them. What waits for the person is not among them, nor a lesson they withdrew. */
  async recall(reader: Reader, query: Query = {}): Promise<Recalled[]> {
    const { projectId } = reader;
    const words = (query.text ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const has = (text: string) => words.every((word) => text.toLowerCase().includes(word));
    const on = this.lessonsOn();
    const project = projectId === null ? [] : this.keeper.told(projectId).filter((entry) => (entry.kind === "decision" ? entry.status !== "held" && entry.status !== "withdrawn" : entry.kind === "lesson" ? on && (entry.status === "active" || entry.status === "dormant") : entry.status === "active"));
    const given: Recalled[] = [...project.map((entry) => Object.freeze({ ...entry, layer: "project" as const })), ...[...this.personalFor(reader), ...this.personalFor(reader, "dormant")].map((entry) => Object.freeze({ ...entry, layer: "personal" as const }))];
    const found = given.filter((entry) => (!query.kind || entry.kind === query.kind) && (!query.id || entry.id === query.id) && has(`${entry.title}\n${entry.areas.join(" ")}\n${entry.body}`));
    // One that says it in its title comes first; else as they are kept.
    return words.length ? [...found.filter((entry) => has(entry.title)), ...found.filter((entry) => !has(entry.title))] : found;
  }

  /** The only way for an agent or a plugin to write. It cannot confirm anything: that is the person's, asked here or in the app. */
  remember(draft: Draft, caller: Caller): Promise<Result> {
    if (draft.kind === "rule") return this.rememberRule(draft, caller);
    if (draft.kind === "lesson") return this.rememberLesson(draft, caller);
    if (draft.kind === "personal") return this.offerPersonal(draft, caller);
    if (draft.kind === "fact") return this.rememberFacts(draft, caller);
    return this.inTurn(draft.projectId, () => this.rememberDecision(draft, caller));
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

  /** Who hears what a call is answered. */
  audienceOf(projectId: string, caller: Caller): Audience {
    const { stranger, others } = this.standing(projectId, caller);
    return stranger || others ? "others" : "person";
  }

  /** What is the person's own was handed to a caller, for who knows its conversation to note. */
  toldPersonal(projectId: string, caller: Caller): void {
    this.home.emit("memory/personal-told", projectId, caller);
  }

  /** Has a plugin that knows an agent hand over what the person told that agent outside Tomrade. It is read only as they ask for it. */
  elsewhere(texts: Elsewheres): () => void {
    return this.ctx.effect(() => {
      this.elsewheres.add(texts);
      return () => void this.elsewheres.delete(texts);
    }, "memory.elsewhere");
  }

  /** Offers the person a place to keep a copy of what is their own. It is opened, and given anything, only once they chose it in Settings. */
  store(source: StoreSource): () => void {
    return this.ctx.effect(() => this.copy.offer(source), `memory.store(${source.id})`);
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
    const session = all.find((said) => said.session)?.session ?? caller.run?.threadId;
    const ticket = all.find((said) => said.ticket)?.ticket;
    const sessions = [...new Set([...(session ? [session] : []), ...all.flatMap((said) => said.sessions ?? [])])];
    return {
      stranger: all.some((said) => said.stranger),
      outside: all.some((said) => said.outside),
      others: all.some((said) => said.others),
      unattended: all.some((said) => said.unattended),
      spoke: all.some((said) => said.spoke),
      ...(session ? { session } : {}),
      sessions,
      ...(ticket ? { ticket } : {})
    };
  }

  /** Whether the person's word, as the agent passes it on, counts: in a run of Tomrade's only where they spoke, and never where nobody is, or nothing tells which conversation it is from. */
  private spokenFor(caller: Caller, standing: Standing): boolean {
    return !!caller.said && !!(standing.session ?? caller.connection) && !standing.stranger && !standing.outside && !standing.unattended && (!caller.run || !!standing.spoke);
  }

  private originOf(caller: Caller, standing: Standing, said: string | null = null): Origin {
    return { by: caller.by, via: caller.via, runId: caller.run?.id ?? null, session: standing.session ?? caller.connection ?? null, said };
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
      if ((await caller.ask(w("proposeRule", { rule: line }), [add, skip], { whole: true })) !== add) return { state: "declined" };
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

  /** Of the brief, whose words every agent is given: what has an outsider's words in it, or comes from an agent nobody can name, waits. */
  private async rememberFacts({ projectId, input, scan }: Extract<Draft, { kind: "fact" }>, caller: Caller): Promise<Result> {
    const standing = this.standing(projectId, caller);
    this.refuseStranger(standing, caller);
    // Of a connection alone, nothing tells what it read before it was made.
    const doubted = standing.outside || (caller.by.startsWith("ai:") && !standing.session);
    const origin = this.originOf(caller, standing);
    return this.inTurn(projectId, async (): Promise<Result> => {
      const was = this.brief.body(projectId);
      // Somebody wrote one while the files were read.
      if (scan && was) return { state: "there" };
      const text = this.brief.with(projectId, input);
      if (doubted) return { state: this.keeper.waitWithFacts(projectId, "held", text, was, origin) ? "held" : "there" };
      // What an agent changes is shown as not checked. What it takes out would be seen nowhere.
      if (caller.by !== "human" && this.keeper.takesOut(projectId, text)) return { state: this.keeper.waitWithFacts(projectId, "removes", text, was, origin) ? "waits" : "there" };
      await this.keeper.editFacts(projectId, { text, was }, origin, { agreed: false, scan: !!scan });
      return { state: was === this.brief.body(projectId) ? "there" : "written" };
    });
  }

  /** What a model makes of it waits for the person, whoever asked; a stranger does not spend their model on it. */
  private async shortenBrief(projectId: string, caller: Caller): Promise<boolean> {
    const standing = this.standing(projectId, caller);
    this.refuseStranger(standing, caller);
    return this.brief.shorten(projectId, this.originOf(caller, standing));
  }

  private refuseStranger({ stranger }: Standing, { via }: Caller): void {
    if (stranger) throw new Error(`${via}: nothing was written. What every agent of this project goes by is set by the owner of this computer or someone paired with it, and this was asked for or answered by someone who is neither, or goes on from what such a person asked. Say so in your reply; the owner can ask for it themselves.`);
  }

  /** Only ever an offer: it would reach every project, so no word passed on by an agent counts for the person's. */
  private async offerPersonal({ projectId, input }: Extract<Draft, { kind: "personal" }>, caller: Caller): Promise<Result> {
    if (!this.personalOn()) throw new Error("The user turned personal memory off in Settings, so nothing was kept. Go on without it.");
    const standing = this.standing(projectId, caller);
    const others = !!standing.stranger || !!standing.others;
    const { by, via, session, said } = this.originOf(caller, standing, caller.said ?? null);
    const state = await this.ownTurn(() => this.own.offer(input, { by, via, projectId, session, said: said && !hasSecret(said) ? clip(oneLine(said), SAID_MAX) : null, doubted: others || !!standing.outside || !standing.session }));
    // Whoever is not the person alone does not learn what is there.
    return others ? { state: "held" } : { state };
  }

  private async rememberLesson({ projectId, input }: Extract<Draft, { kind: "lesson" }>, caller: Caller): Promise<Result> {
    if (!this.lessonsOn()) throw new Error("The user turned lessons off in Settings, so nothing was kept. Go on without it.");
    const said = lessonWords(input);
    const until = input.until?.trim() || null;
    // Asked before anything waits: what tells who calls is of this moment.
    const standing = this.standing(projectId, caller);
    // A conversation nobody can name may have read anything.
    const doubted = !!standing.stranger || !!standing.outside || !standing.session;
    const ticket = until !== null && isTicket(until) ? this.looks.openTicket(projectId, until) : null;
    // Which tickets are open is not for an outsider to find out.
    if (until !== null && !ticket && !doubted) throw new Error(`There is no open ticket ${until} in this project. Leave until out, or name one that is still open.`);
    const origin = this.originOf(caller, standing);
    const keeper = this.keeper;
    return this.inTurn(projectId, async (): Promise<Result> => {
      const at = input.replaces?.trim();
      // As agents are given them: other words the person has not agreed to are answered to nobody, and keep nobody's lesson out; one withdrawn does, by whomever.
      const there = keeper.told(projectId).filter((entry) => entry.kind === "lesson");
      const old = at ? there.find((lesson) => lesson.id === at) : undefined;
      if (at && !old) throw new Error(`There is no lesson ${at}`);
      const mayReplace = !!old && !doubted && old.status === "active" && !isConfirmed(old);
      const sessions = [...new Set([...(origin.session ? [origin.session] : []), ...(standing.sessions ?? [])])];
      const like = old && !mayReplace ? old : sameLesson(there.filter((lesson) => lesson !== old), said);
      if (like) {
        if (doubted) return { state: "there" };
        if (like.status !== "active" && like.status !== "dormant") return { state: "there", withdrawn: true };
        const words = contentHash({ kind: "lesson", title: said.title, body: said.body, areas: said.when ? [said.when] : [] });
        if (like === old && isConfirmed(old) && words !== contentHash(old)) {
          const passedOn = keeper.ledger.doubted(projectId, old.id, { id: words, ...said, by: caller.by, at: Date.now() }, { sessions, runId: origin.runId }, LESSONS_PER_SESSION);
          if (passedOn) this.changed(projectId);
          return { state: "there", like, ...(passedOn ? { passedOn } : {}) };
        }
        keeper.ledger.hit(projectId, like.id, sessions, origin.runId);
        this.changed(projectId);
        return { state: "there", like, ...(this.looks.due(projectId)(like, keeper.ledger.traces(projectId)(like.id)) === "often" ? { often: true as const } : {}) };
      }
      const theirs = keeper.lessonsOf(projectId, sessions);
      if (theirs.size >= LESSONS_PER_SESSION && !(old && theirs.has(old.id))) {
        throw new Error(`This conversation has already left ${LESSONS_PER_SESSION} lessons, which is all one may. Take the place of one of them with replaces, or tell the user.`);
      }
      if (!old && !doubted && keeper.lessonsInUse(projectId).filter((lesson) => !isConfirmed(lesson)).length >= UNCHECKED_MAX) {
        throw new Error(`${UNCHECKED_MAX} lessons nobody has checked are in use, and no more are kept until the user has looked at some in Project settings → Lessons. Tell them so.`);
      }
      const entry = lessonEntry(old?.id ?? randomBytes(5).toString("hex"), said, { from: input.from, ticket: standing.ticket ?? null, until: ticket ? untilMeta(ticket) : { ...(old?.meta.until ? { until: old.meta.until, ...(old.meta.untilId ? { untilId: old.meta.untilId } : {}) } : {}) } }, Date.now());
      if (doubted) {
        keeper.waitWithLesson(projectId, entry, origin);
        return { state: "held" };
      }
      const kept = await keeper.putLesson(projectId, entry, old ?? null, origin);
      keeper.ledger.hit(projectId, kept.id, sessions, origin.runId);
      return { state: "kept", entry: kept };
    });
  }

  /** The person is shown the lesson whole, and only their answer counts. */
  private async review(projectId: string, id: string, verdict: "confirm" | "withdraw", caller: Caller): Promise<boolean> {
    const lesson = this.keeper.lessons(projectId).find((entry) => entry.id === id);
    if (!lesson) throw new Error(`review_memory: there is no lesson ${id}; one that waits for the user is theirs to answer in Project settings → Lessons.`);
    const refuse = () => {
      if (this.standing(projectId, caller).stranger) throw new Error("review_memory: only the user confirms or withdraws lessons, in Project settings → Lessons.");
    };
    refuse();
    const w = this.keeper.words();
    const [leave, yes] = [w("leave"), w(verdict)];
    const when = whenOf(lesson);
    const answer = await caller.ask!(w(verdict === "confirm" ? "confirmAsk" : "withdrawAsk", { title: shown(lesson.title), when: when ? `${w("when", { when: shown(when) })}\n\n` : "", body: shown(lesson.body) }), [leave, yes], { whole: true });
    if (answer !== yes) return false;
    // Someone else in the chat may have pressed it.
    refuse();
    await this.inTurn(projectId, () => this.looks.judge(projectId, id, lesson.rev, verdict, undefined, { ...PERSON, via: caller.via }));
    return true;
  }

  // ── one after another ──────────────────────────────────────────────────────

  private inTurn<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(projectId) ?? Promise.resolve()).then(run);
    this.turns.set(projectId, turn.catch(() => {}));
    return turn;
  }

  /** The person's own is of no project, and goes one at a time as well. */
  private ownTurn<T>(run: () => Promise<T>): Promise<T> {
    return this.inTurn("", run);
  }

  private personalChanged(): void {
    this.home.emit("memory/personal-changed");
    this.home.get("ipc")?.send("memory.personalChanged");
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
        if (entry && (entry.kind === "rule" || entry.kind === "decision") && (!stands || stands.body !== entry.body)) this.keeper.lost(projectId, entry);
      }
    }
    for (const row of rows) if (row.namespace === BRIEF && row.table === BRIEF_TEXTS) this.contestedBrief(projectId, row);
  }

  /** Two machines wrote the brief: each part one of them changed is taken from that one; of a part both did, the one that lost is shown to the person, and so is the other brief where there is no room for both. Without a text both began from, nothing in either was taken out. */
  private contestedBrief(projectId: string, { base, ours, theirs, took }: ContestedRow): void {
    const now = this.brief.body(projectId);
    const bodyOf = (row: Record<string, unknown> | null) => (typeof row?.body === "string" ? row.body : null);
    // Told by who won, not by what stands: it may have been changed here since.
    const other = bodyOf(took === "ours" ? theirs : ours);
    if (other === null || tidyBrief(other) === now) return;
    const was = bodyOf(base) ?? "";
    const { text, unsettled } = briefMerged(projectId, was, other, now, "now");
    const fits = text.length <= BRIEF_MAX_CHARS || text.length <= now.length;
    if (text !== now && fits) {
      this.briefs.settle(projectId, text);
      this.keeper.keepAgreed(projectId);
      this.changed(projectId);
      void this.home.get("storage")?.wrote?.(projectId).catch((error: unknown) => this.home.logger.warn(error));
    }
    if (!fits) this.keeper.lostBrief(projectId, "crowded", other, was);
    else if (unsettled.length > ASKED_MAX) this.keeper.lostBrief(projectId, "contested", other, was);
    else for (const fact of unsettled) this.keeper.lost(projectId, fact);
  }
}

export default Memory;
