import { randomUUID } from "node:crypto";
import { Context, Service } from "cordis";
import { z } from "zod";
import { errorMessage } from "@tomradex/contracts";
import type {} from "@tomradex/db";
import type {} from "@tomradex/digest";
import { languageName, type Item } from "@tomradex/domain";
import type {} from "@tomradex/ipc";
import type { LlmService } from "@tomradex/llm";
import type { SettingsSection } from "@tomradex/settings";
import { ciSource } from "./ci.js";
import { inboxSource } from "./inbox.js";
import { Answer, decide, judgeSystem, judgeUser, ruleHash, type Decision, type PickupEvent, type PickupRule } from "./rules.js";
import type { PickupSource } from "./source.js";
import { MIGRATIONS, PickupStore, TABLES, type Mode, type PickupRecord, type RecordKey } from "./store.js";
import { PICKUP_WORDS, type PickupWords } from "./words.js";

export interface PickupRuleInput {
  id?: string;
  name: string;
  source: string;
  condition: string;
  on: boolean;
}

export interface PickupView {
  on: boolean;
  rules: PickupRule[];
  sources: { id: string; title: string; conditional: boolean; unavailable: string | null; /** Why the last look failed. */ problem: string | null }[];
  /** Why no condition can be checked now; rules without one go on. */
  noModel: string | null;
  /** Conditions checked today, and how many a day may have. */
  spent: number;
  cap: number;
  replay: { ruleId: string; done: number; total: number } | null;
  /** Why the last trial of a rule stopped early, until the next one. */
  replayError: { ruleId: string; why: string } | null;
}

export interface PickupRecordView extends PickupRecord {
  /** Judged under another wording of the rule. */
  stale: boolean;
  itemKey: string | null;
}

export interface PickupRecords {
  live: PickupRecordView[];
  replay: PickupRecordView[];
}

declare module "cordis" {
  interface Context {
    pickup: Pickup;
  }
  interface Events {
    "pickup/changed"(projectId: string): void;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    "pickup.view": (projectId: string) => PickupView;
    "pickup.setOn": (projectId: string, on: boolean) => PickupView;
    "pickup.save": (projectId: string, rule: PickupRuleInput) => PickupRule;
    "pickup.remove": (projectId: string, ruleId: string) => void;
    "pickup.records": (projectId: string, ruleId: string) => PickupRecords;
    "pickup.replay": (projectId: string, ruleId: string) => void;
    "pickup.stopReplay": (projectId: string) => void;
    "pickup.mark": (projectId: string, key: RecordKey, wrong: boolean) => void;
    "pickup.take": (projectId: string, key: RecordKey) => Item;
  }
  interface Broadcasts {
    "pickup.changed": (projectId: string) => void;
  }
}

export const PickupConfig = z.preprocess(
  (value) => value ?? {},
  z.object({
    intervalMs: z.number().int().min(50).default(5 * 60_000),
    /** How long a burst of changes at a source settles before it is read. */
    settleMs: z.number().int().min(0).default(1_500)
  })
);
export type PickupConfig = z.output<typeof PickupConfig>;

const MAX_CONDITION = 1_000;
const MAX_NAME = 60;
const MAX_RULES = 20;
/** Judgements a day, for each project: what arrives by itself, and what a person asked to try, apart. */
const CAPS: Record<Mode, number> = { live: 30, replay: 100 };
const REPLAY_MS = 90 * 86_400_000;
const JUDGE_MS = 120_000;
/** This many failures in a row are the model's, not the texts'. */
const GIVE_UP_AFTER = 3;

const RuleSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  condition: z.string().default(""),
  on: z.boolean().default(false),
  since: z.number().nullable().default(null)
});
const ProjectSchema = z.object({ on: z.boolean().default(false), rules: z.array(RuleSchema).default([]) });
type ProjectPrefs = z.output<typeof ProjectSchema>;
interface Prefs {
  projects: Record<string, ProjectPrefs>;
}

const en = PICKUP_WORDS("en");
const zh = PICKUP_WORDS("zh");
const SECTION: SettingsSection<Prefs> = {
  id: "pickup",
  title: en("sectionTitle"),
  description: en("sectionDescription"),
  schema: z.object({ projects: z.record(z.string(), ProjectSchema).default({}) }),
  defaults: { projects: {} },
  order: 19,
  // Two machines following the same rules would take the same thing twice.
  scope: "machine",
  // An agent must not widen what agents may be given to do.
  agent: "none",
  words: { zh: { title: zh("sectionTitle"), description: zh("sectionDescription") } }
};

const dayOf = (now: number): string => new Date(now).toLocaleDateString("sv-SE");

/**
 * Rules for what may be taken on without being asked, held against what comes in. It only writes down what it would
 * have taken: no ticket is made, no agent started and nothing sent anywhere, unless a person then asks for a ticket.
 */
export class Pickup extends Service {
  static provide = "pickup";
  static inject = ["db", "settings", "items"];
  static Config = PickupConfig;

  private readonly home: Context;
  private readonly store: PickupStore;
  private readonly sources = new Map<string, PickupSource>();
  private readonly looking = new Map<string, Promise<void>>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly problems = new Map<string, string>();
  private readonly replays = new Map<string, { ruleId: string; done: number; total: number; stop: AbortController }>();
  private readonly replayErrors = new Map<string, { ruleId: string; why: string }>();

  constructor(
    ctx: Context,
    public readonly config: PickupConfig
  ) {
    super(ctx, "pickup");
    this.home = ctx;
    this.store = new PickupStore((projectId) => ctx.db.for(projectId));
  }

  [Service.init]() {
    this.home.db.migrate("pickup", MIGRATIONS, { tables: TABLES });
    this.home.settings.register(SECTION);
    const timer = setInterval(() => void this.lookAll(), this.config.intervalMs);
    timer.unref?.();
    this.home.effect(
      () => () => {
        clearInterval(timer);
        for (const wait of this.settling.values()) clearTimeout(wait);
        for (const replay of this.replays.values()) replay.stop.abort();
      },
      "pickup look"
    );
    this.home.inject(["inbox", "items"], (ctx) => {
      ctx.pickup.source(inboxSource(ctx, () => this.words()));
      ctx.on("inbox/changed", (projectId) => this.soon(projectId, "inbox"));
    });
    this.home.inject(["repos", "github", "boards", "items"], (ctx) => {
      ctx.pickup.source(ciSource(ctx, () => this.words()));
    });
    this.home.inject(["digest"], (ctx) => {
      ctx.digest.source({ id: "pickup", facts: (projectId, since) => this.facts(projectId, since.at) });
    });
    this.home.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("pickup.view", (projectId) => this.view(projectId));
      ctx.ipc.handle("pickup.setOn", (projectId, on) => this.setOn(projectId, on));
      ctx.ipc.handle("pickup.save", (projectId, rule) => this.save(projectId, rule));
      ctx.ipc.handle("pickup.remove", (projectId, ruleId) => this.remove(projectId, ruleId));
      ctx.ipc.handle("pickup.records", (projectId, ruleId) => this.records(projectId, ruleId));
      ctx.ipc.handle("pickup.replay", (projectId, ruleId) => void this.replay(projectId, ruleId));
      ctx.ipc.handle("pickup.stopReplay", (projectId) => this.replays.get(projectId)?.stop.abort());
      ctx.ipc.handle("pickup.mark", (projectId, key, wrong) => this.mark(projectId, key, wrong));
      ctx.ipc.handle("pickup.take", (projectId, key) => this.take(projectId, key));
      ctx.on("pickup/changed", (projectId) => ctx.ipc.send("pickup.changed", projectId));
    });
  }

  /** Where events come from; the last one registered under an id answers for it. */
  source(def: PickupSource): () => void {
    return this.ctx.effect(() => {
      this.sources.set(def.id, def);
      return () => {
        if (this.sources.get(def.id) === def) this.sources.delete(def.id);
      };
    }, `pickup.source(${def.id})`);
  }

  private words(): PickupWords {
    return PICKUP_WORDS(this.home.settings.locale());
  }

  // ── rules ──────────────────────────────────────────────────────────────────

  private prefs(projectId: string): ProjectPrefs {
    const all = this.home.settings.value("pickup") as Partial<Prefs> | undefined;
    return all?.projects?.[projectId] ?? { on: false, rules: [] };
  }

  private write(projectId: string, next: ProjectPrefs): void {
    const settings = this.home.settings.get();
    const now = (settings.pickup as Partial<Prefs> | undefined)?.projects ?? {};
    this.home.settings.set({ ...settings, pickup: { projects: { ...now, [projectId]: next } } });
    this.home.emit("pickup/changed", projectId);
  }

  async setOn(projectId: string, on: boolean): Promise<PickupView> {
    const prefs = this.prefs(projectId);
    if (prefs.on !== on) {
      const now = Date.now();
      // Turned on again it starts from then: what came while it was off was not asked for.
      this.write(projectId, { on, rules: prefs.rules.map((rule) => (on && rule.on ? { ...rule, since: now } : rule)) });
      if (on) this.soonAll(projectId);
    }
    return this.view(projectId);
  }

  save(projectId: string, input: PickupRuleInput): PickupRule {
    const say = this.words();
    const prefs = this.prefs(projectId);
    const was = input.id ? prefs.rules.find((rule) => rule.id === input.id) : undefined;
    if (input.id && !was) throw new Error(say("unknownRule"));
    const name = input.name.trim().slice(0, MAX_NAME);
    if (!name) throw new Error(say("nameNeeded"));
    const source = this.sources.get(input.source);
    if (!source && input.source !== was?.source) throw new Error(say("unknownSource"));
    const condition = source?.conditional === false ? "" : input.condition.trim();
    if (condition.length > MAX_CONDITION) throw new Error(say("tooLong", { max: MAX_CONDITION }));
    if (!was && prefs.rules.length >= MAX_RULES) throw new Error(say("tooMany", { max: MAX_RULES }));
    const goesOn = was?.on && was.source === input.source;
    const rule: PickupRule = { id: was?.id ?? randomUUID(), name, source: input.source, condition, on: input.on, since: input.on ? (goesOn ? was.since : Date.now()) : (was?.since ?? null) };
    // A trial under the old words says nothing about the new ones.
    if (was && ruleHash(was) !== ruleHash(rule) && this.replays.get(projectId)?.ruleId === rule.id) this.replays.get(projectId)!.stop.abort();
    this.write(projectId, { ...prefs, rules: was ? prefs.rules.map((r) => (r.id === rule.id ? rule : r)) : [...prefs.rules, rule] });
    if (prefs.on && rule.on) this.soon(projectId, rule.source);
    return rule;
  }

  remove(projectId: string, ruleId: string): void {
    const prefs = this.prefs(projectId);
    if (this.replays.get(projectId)?.ruleId === ruleId) this.replays.get(projectId)!.stop.abort();
    this.write(projectId, { ...prefs, rules: prefs.rules.filter((rule) => rule.id !== ruleId) });
  }

  // ── what the person sees ───────────────────────────────────────────────────

  async view(projectId: string): Promise<PickupView> {
    const { on, rules } = this.prefs(projectId);
    const asks = rules.some((rule) => rule.condition);
    const replay = this.replays.get(projectId);
    return {
      on,
      rules,
      sources: await Promise.all(
        [...this.sources.values()].map(async (source) => ({
          id: source.id, title: source.title(), conditional: source.conditional,
          unavailable: await source.unavailable(projectId).catch((error: unknown) => errorMessage(error)),
          problem: this.problems.get(`${projectId}\n${source.id}`) ?? null
        }))
      ),
      noModel: asks ? await this.noModel() : null,
      spent: this.store.spent(projectId, "live", dayOf(Date.now())),
      cap: CAPS.live,
      replay: replay ? { ruleId: replay.ruleId, done: replay.done, total: replay.total } : null,
      replayError: this.replayErrors.get(projectId) ?? null
    };
  }

  records(projectId: string, ruleId: string): PickupRecords {
    const rule = this.prefs(projectId).rules.find((r) => r.id === ruleId);
    const hash = rule ? ruleHash(rule) : null;
    const of = (mode: Mode): PickupRecordView[] =>
      this.store.list(projectId, ruleId, mode).map((record) => ({ ...record, stale: record.ruleHash !== hash, itemKey: record.itemId ? (this.home.items.get(projectId, record.itemId)?.key ?? null) : null }));
    return { live: of("live"), replay: of("replay") };
  }

  mark(projectId: string, key: RecordKey, wrong: boolean): void {
    this.store.mark(projectId, key, wrong);
    this.home.emit("pickup/changed", projectId);
  }

  /** The person wants it done: a ticket, the one it already has or a new one. Starting it stays the Start dialog's. */
  async take(projectId: string, key: RecordKey): Promise<Item> {
    const record = this.store.get(projectId, key);
    if (!record) throw new Error(this.words()("unknownRecord"));
    const has = record.itemId ? this.home.items.get(projectId, record.itemId) : null;
    if (has) return has;
    const source = this.sources.get(record.source);
    if (!source) throw new Error(this.words()("unknownSource"));
    const item = await source.take(projectId, record);
    this.store.took(projectId, record.eventId, item.id);
    this.home.emit("pickup/changed", projectId);
    return item;
  }

  private facts(projectId: string, since: number) {
    if (!this.prefs(projectId).on) return [];
    const events = [...new Set(this.store.unanswered(projectId, since).map((r) => r.eventId))];
    if (!events.length) return [];
    const newest = this.store.unanswered(projectId, since)[0]!;
    const title = this.store.get(projectId, { mode: "live", ...newest })?.title ?? "";
    const say = this.words();
    return [{ id: `pickup:${newest.eventId}`, section: "pickup", data: { count: events.length, text: events.length === 1 ? say("digestOne", { title }) : say("digestMany", { count: events.length }) } }];
  }

  // ── live ───────────────────────────────────────────────────────────────────

  private active(projectId: string, sourceId: string): PickupRule[] {
    const prefs = this.prefs(projectId);
    return prefs.on ? prefs.rules.filter((rule) => rule.on && rule.since !== null && rule.source === sourceId) : [];
  }

  private async lookAll(): Promise<void> {
    for (const projectId of this.home.db.openIds()) for (const sourceId of this.sources.keys()) await this.look(projectId, sourceId);
  }

  private soonAll(projectId: string): void {
    for (const sourceId of this.sources.keys()) this.soon(projectId, sourceId);
  }

  private soon(projectId: string, sourceId: string): void {
    const key = `${projectId}\n${sourceId}`;
    if (this.settling.has(key) || !this.active(projectId, sourceId).length) return;
    const wait = setTimeout(() => {
      this.settling.delete(key);
      void this.look(projectId, sourceId);
    }, this.config.settleMs);
    wait.unref?.();
    this.settling.set(key, wait);
  }

  /** One look at one source; a look under way is waited for, then what came since is read. Without a rule that is on, it asks nothing. */
  look(projectId: string, sourceId: string): Promise<void> {
    const key = `${projectId}\n${sourceId}`;
    const run = (this.looking.get(key) ?? Promise.resolve()).then(() => this.lookNow(projectId, sourceId)).catch((error: unknown) => {
      this.problems.set(key, errorMessage(error));
      this.home.logger("pickup").warn(`looking at ${sourceId} failed: ${errorMessage(error)}`);
      this.home.emit("pickup/changed", projectId);
    });
    this.looking.set(key, run);
    return run.finally(() => {
      if (this.looking.get(key) === run) this.looking.delete(key);
    });
  }

  private async lookNow(projectId: string, sourceId: string): Promise<void> {
    const source = this.sources.get(sourceId);
    const rules = this.active(projectId, sourceId);
    if (!source || !rules.length || !this.home.db.openIds().includes(projectId)) return;
    if (await source.unavailable(projectId)) return;
    const since = Math.min(...rules.map((rule) => rule.since!));
    const { events, recovered } = await source.live({ projectId, since, open: this.store.open(projectId, sourceId) });
    let moved = this.problems.delete(`${projectId}\n${sourceId}`);
    for (const { eventId, at, note } of recovered ?? []) {
      this.store.recover(projectId, eventId, at, note);
      moved = true;
    }
    for (const event of events) moved = (await this.meet(projectId, source, event)) || moved;
    if (moved) this.home.emit("pickup/changed", projectId);
  }

  /** One event against the rules on now. True when something was written that the person would see. */
  private async meet(projectId: string, source: PickupSource, event: PickupEvent): Promise<boolean> {
    let moved = false;
    const asks: PickupRule[] = [];
    for (const rule of this.active(projectId, source.id)) {
      const had = this.store.get(projectId, { mode: "live", eventId: event.id, ruleId: rule.id });
      if (had) moved = this.store.follow(projectId, had, event, Date.now()) || moved;
      else if (event.at < rule.since!) {
        // Remembered, so the rest of something already under way is not taken for something new.
        if (event.stream) this.record(projectId, "live", rule, event, { outcome: "before", reason: "", quote: null });
      } else if (event.state === "ready" && rule.condition) asks.push(rule);
      else {
        this.record(projectId, "live", rule, event, { outcome: event.state === "ready" ? "matched" : event.state, reason: event.note, quote: null });
        moved = true;
      }
    }
    // Neither a missing model nor a used-up day decides anything: the event waits for the next look.
    if (!asks.length || (await this.noModel()) || !this.spend(projectId, "live")) return moved;
    const decisions = await this.judge(event, asks);
    const now = new Map(this.active(projectId, source.id).map((rule) => [rule.id, ruleHash(rule)]));
    asks.forEach((rule, at) => {
      if (now.get(rule.id) === ruleHash(rule)) this.record(projectId, "live", rule, event, decisions[at]!);
    });
    return true;
  }

  private record(projectId: string, mode: Mode, rule: PickupRule, event: PickupEvent, decision: Decision): void {
    this.store.add(projectId, { mode, eventId: event.id, ruleId: rule.id, ruleHash: ruleHash(rule), source: rule.source, ...decision }, event, Date.now());
  }

  private spend(projectId: string, mode: Mode): boolean {
    const day = dayOf(Date.now());
    if (this.store.spent(projectId, mode, day) >= CAPS[mode]) return false;
    this.store.spend(projectId, mode, day);
    return true;
  }

  // ── judging ────────────────────────────────────────────────────────────────

  private async noModel(): Promise<string | null> {
    const llm = this.home.get("llm") as LlmService | undefined;
    const worker = await llm?.worker();
    return worker?.ok ? null : (worker?.reason ?? this.words()("noModel"));
  }

  /** One call for every rule. Whatever goes wrong is written down as not taken. */
  private async judge(event: PickupEvent, rules: PickupRule[], signal?: AbortSignal): Promise<Decision[]> {
    const say = this.words();
    try {
      const llm = this.home.get("llm") as LlmService;
      const answer = await llm.completeJson(Answer, {
        system: judgeSystem(languageName(this.home.settings.locale())), user: judgeUser(event, rules), maxTokens: 3_000, temperature: 0, repair: false, timeoutMs: JUDGE_MS, purpose: "pickup", signal
      });
      return decide(event, rules, answer).map((d) => (d.outcome === "unproven" ? { ...d, reason: say("unproven", { reason: d.reason }) } : d.outcome === "failed" ? { ...d, reason: say("noAnswer") } : d));
    } catch (error) {
      return rules.map(() => ({ outcome: "failed", reason: say("judgeFailed", { why: errorMessage(error).slice(0, 300) }), quote: null }));
    }
  }

  // ── replay ─────────────────────────────────────────────────────────────────

  /** Tries a rule on what already happened. It works with the rules off, since a person asks for each one. */
  async replay(projectId: string, ruleId: string): Promise<void> {
    const rule = this.prefs(projectId).rules.find((r) => r.id === ruleId);
    const source = rule && this.sources.get(rule.source);
    if (!rule || !source) throw new Error(this.words()("unknownRule"));
    if (this.replays.has(projectId)) throw new Error(this.words()("replayRunning"));
    const state = { ruleId, done: 0, total: 0, stop: new AbortController() };
    this.replays.set(projectId, state);
    this.replayErrors.delete(projectId);
    this.home.emit("pickup/changed", projectId);
    try {
      const noModel = rule.condition ? await this.noModel() : null;
      if (noModel) throw new Error(noModel);
      const unavailable = await source.unavailable(projectId);
      if (unavailable) throw new Error(unavailable);
      const events = await source.past(projectId, Date.now() - REPLAY_MS);
      if (state.stop.signal.aborted) return;
      this.store.clearReplay(projectId, ruleId);
      state.total = events.length;
      let failed = 0;
      for (const event of events) {
        if (state.stop.signal.aborted) return;
        const decision = await this.tryOn(projectId, rule, event, state.stop.signal);
        // Stopped while it was being judged: the answer was for a rule or a trial that is gone.
        if (state.stop.signal.aborted) return;
        this.record(projectId, "replay", rule, event, decision);
        state.done += 1;
        this.home.emit("pickup/changed", projectId);
        failed = decision.outcome === "failed" ? failed + 1 : 0;
        if (failed >= GIVE_UP_AFTER) throw new Error(decision.reason);
      }
    } catch (error) {
      this.replayErrors.set(projectId, { ruleId, why: errorMessage(error) });
    } finally {
      this.replays.delete(projectId);
      this.home.emit("pickup/changed", projectId);
    }
  }

  private async tryOn(projectId: string, rule: PickupRule, event: PickupEvent, signal: AbortSignal): Promise<Decision> {
    if (event.state !== "ready") return { outcome: event.state, reason: event.note, quote: null };
    if (!rule.condition) return { outcome: "matched", reason: event.note, quote: null };
    if (!this.spend(projectId, "replay")) return { outcome: "capped", reason: this.words()("capped", { max: CAPS.replay }), quote: null };
    return (await this.judge(event, [rule], signal))[0]!;
  }
}
