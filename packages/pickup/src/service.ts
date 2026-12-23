import { randomUUID } from "node:crypto";
import { Context, Service } from "cordis";
import { z } from "zod";
import { errorMessage } from "@tomradex/contracts";
import type {} from "@tomradex/db";
import type {} from "@tomradex/digest";
import { languageName, type Item } from "@tomradex/domain";
import type {} from "@tomradex/ipc";
import { NotAModelFailure, type LlmService } from "@tomradex/llm";
import type { SettingsSection } from "@tomradex/settings";
import { ciSource } from "./ci.js";
import { inboxSource } from "./inbox.js";
import { Answer, decide, judgeSystem, judgeUser, newTag, ruleHash, type Decision, type PickupEvent, type PickupRule } from "./rules.js";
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
  /** Where the last trial could not read further back, until the next one. */
  replayCut: { ruleId: string; at: number } | null;
}

export interface PickupRecordView extends PickupRecord {
  /** Judged under another wording of the rule. */
  stale: boolean;
  itemKey: string | null;
}

export interface PickupRecords {
  live: PickupRecordView[];
  /** What matched first. */
  replay: PickupRecordView[];
  /** The whole trial under the rule's present wording, shown or not. */
  tally: { matched: number; total: number };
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
/** This many failures in a row, each on another text, are the model's and not the texts'. */
const GIVE_UP_AFTER = 3;
/** After the model itself failed it is left alone this long: an outage must not use up the day. */
const REST_MS = 60 * 60_000;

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
  private readonly looking = new Map<string, { now: Promise<void>; next: Promise<void> | null }>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly problems = new Map<string, string>();
  private readonly replays = new Map<string, { ruleId: string; done: number; total: number; stop: AbortController }>();
  private readonly replayErrors = new Map<string, { ruleId: string; why: string }>();
  private readonly replayCuts = new Map<string, { ruleId: string; at: number }>();
  /** Until when a project's model is left alone and why, and how often each event failed. */
  private readonly resting = new Map<string, { until: number; why: string }>();
  private readonly failures = new Map<string, number>();
  /** The events the model had no answer for since its last one, for each project. */
  private readonly unanswered = new Map<string, Set<string>>();
  private readonly gone = new AbortController();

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
        this.gone.abort();
        for (const wait of this.settling.values()) clearTimeout(wait);
        for (const replay of this.replays.values()) replay.stop.abort();
      },
      "pickup look"
    );
    // Whatever kept the model from answering may just have been put right.
    this.home.on("settings/changed", () => this.resting.clear());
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
      ctx.ipc.handle("pickup.replay", (projectId, ruleId) => {
        // What stops it from beginning is told to whoever asked; the trial itself goes on behind.
        void this.replay(projectId, ruleId);
      });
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
    this.store.forget(projectId, ruleId);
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
      noModel: asks ? ((await this.noModel()) ?? this.rest(projectId)) : null,
      spent: this.store.spent(projectId, "live", dayOf(Date.now())),
      cap: CAPS.live,
      replay: replay ? { ruleId: replay.ruleId, done: replay.done, total: replay.total } : null,
      replayError: this.replayErrors.get(projectId) ?? null,
      replayCut: this.replayCuts.get(projectId) ?? null
    };
  }

  records(projectId: string, ruleId: string): PickupRecords {
    const rule = this.prefs(projectId).rules.find((r) => r.id === ruleId);
    const hash = rule ? ruleHash(rule) : null;
    const of = (mode: Mode): PickupRecordView[] =>
      this.store.list(projectId, ruleId, mode).map((record) => ({ ...record, stale: record.ruleHash !== hash, itemKey: record.itemId ? (this.home.items.get(projectId, record.itemId)?.key ?? null) : null }));
    return { live: of("live"), replay: of("replay"), tally: hash ? this.store.tally(projectId, ruleId, hash) : { matched: 0, total: 0 } };
  }

  mark(projectId: string, key: RecordKey, wrong: boolean): void {
    this.store.mark(projectId, key.eventId, key.ruleId, wrong);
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
    const prefs = this.prefs(projectId);
    const now = new Map(prefs.on ? prefs.rules.filter((rule) => rule.on).map((rule) => [rule.id, ruleHash(rule)]) : []);
    const waiting = now.size ? this.store.unanswered(projectId, since).filter((record) => now.get(record.ruleId) === record.ruleHash) : [];
    if (!waiting.length) return [];
    const count = new Set(waiting.map((record) => record.eventId)).size;
    const say = this.words();
    return [{ id: `pickup:${waiting[0]!.eventId}`, section: "pickup", data: { count, text: count === 1 ? say("digestOne", { title: waiting[0]!.title }) : say("digestMany", { count }) } }];
  }

  // ── live ───────────────────────────────────────────────────────────────────

  private active(projectId: string, sourceId: string): PickupRule[] {
    const prefs = this.prefs(projectId);
    return prefs.on ? prefs.rules.filter((rule) => rule.on && rule.since !== null && rule.source === sourceId) : [];
  }

  private async lookAll(): Promise<void> {
    // Side by side: a slow model or repository holds up only its own.
    await Promise.all(this.home.db.openIds().flatMap((projectId) => [...this.sources.keys()].map((sourceId) => this.look(projectId, sourceId))));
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

  /** One look at one source. While one is under way a single one more waits, for what came since. Without a rule that is on, it asks nothing. */
  look(projectId: string, sourceId: string): Promise<void> {
    const key = `${projectId}\n${sourceId}`;
    const going = this.looking.get(key);
    if (going) return (going.next ??= going.now.then(() => this.look(projectId, sourceId)));
    const now = this.lookNow(projectId, sourceId)
      .catch((error: unknown) => {
        if (this.gone.signal.aborted) return;
        this.problems.set(key, errorMessage(error));
        this.home.logger("pickup").warn(`looking at ${sourceId} failed: ${errorMessage(error)}`);
        this.home.emit("pickup/changed", projectId);
      })
      .finally(() => this.looking.delete(key));
    this.looking.set(key, { now, next: null });
    return now;
  }

  private async lookNow(projectId: string, sourceId: string): Promise<void> {
    const source = this.sources.get(sourceId);
    const rules = this.active(projectId, sourceId);
    const key = `${projectId}\n${sourceId}`;
    if (!source || !rules.length || !this.home.db.openIds().includes(projectId) || (await source.unavailable(projectId))) {
      if (this.problems.delete(key)) this.home.emit("pickup/changed", projectId);
      return;
    }
    const since = Math.min(...rules.map((rule) => rule.since!));
    const { events, recovered } = await source.live({ projectId, since, known: this.store.stretches(projectId, sourceId) });
    if (this.gone.signal.aborted) return;
    let moved = this.problems.delete(key);
    for (const { eventId, at, note } of recovered ?? []) {
      this.store.recover(projectId, eventId, at, note);
      moved = true;
    }
    // What failed before comes last, so it can not keep the others waiting.
    const failed = (event: PickupEvent) => this.failures.get(`${projectId}\n${event.id}`) ?? 0;
    for (const event of [...events].sort((a, b) => failed(a) - failed(b))) {
      moved = (await this.meet(projectId, source, event)) || moved;
      if (this.gone.signal.aborted) return;
    }
    if (moved) this.home.emit("pickup/changed", projectId);
  }

  /** One event against the rules on now. True when something was written that the person would see. */
  private async meet(projectId: string, source: PickupSource, event: PickupEvent): Promise<boolean> {
    let moved = false;
    const asks: PickupRule[] = [];
    for (const rule of this.active(projectId, source.id)) {
      const had = this.store.get(projectId, { mode: "live", eventId: event.id, ruleId: rule.id });
      if (had) moved = this.store.follow(projectId, had, event, rule.since!, Date.now()) || moved;
      else if (event.at < rule.since!) {
        // Remembered, so the rest of something already under way is not taken for something new.
        if (event.stream) this.record(projectId, "live", rule, event, { outcome: "before", reason: "", quote: null });
      } else if (event.state === "ready" && rule.condition) asks.push(rule);
      else {
        this.record(projectId, "live", rule, event, { outcome: event.state === "ready" ? "matched" : event.state, reason: event.note, quote: null });
        moved = true;
      }
    }
    // Neither a missing or failing model nor a used-up day decides anything: the event waits for a later look.
    if (!asks.length || this.rest(projectId) || !this.left(projectId, "live") || (await this.noModel()) || !this.spend(projectId, "live")) return moved;
    const { decisions, broke, down } = await this.judge(event, asks, this.gone.signal);
    if (this.gone.signal.aborted) return moved;
    const failure = `${projectId}\n${event.id}`;
    if (broke) {
      const row = (this.unanswered.get(projectId) ?? new Set()).add(event.id);
      this.unanswered.set(projectId, row);
      if (down || row.size >= GIVE_UP_AFTER) {
        this.unanswered.delete(projectId);
        this.resting.set(projectId, { until: Date.now() + REST_MS, why: decisions[0]!.reason });
        moved = true;
      }
      const times = (this.failures.get(failure) ?? 0) + 1;
      this.failures.set(failure, times);
      if (times < GIVE_UP_AFTER) return moved;
    } else this.unanswered.delete(projectId);
    this.failures.delete(failure);
    const now = new Map(this.active(projectId, source.id).map((rule) => [rule.id, ruleHash(rule)]));
    asks.forEach((rule, at) => {
      if (now.get(rule.id) === ruleHash(rule)) this.record(projectId, "live", rule, event, decisions[at]!);
    });
    return true;
  }

  private record(projectId: string, mode: Mode, rule: PickupRule, event: PickupEvent, decision: Decision): void {
    this.store.add(projectId, { mode, eventId: event.id, ruleId: rule.id, ruleHash: ruleHash(rule), source: rule.source, ...decision }, event, Date.now());
  }

  private rest(projectId: string): string | null {
    const rest = this.resting.get(projectId);
    return rest && rest.until > Date.now() ? rest.why : null;
  }

  private left(projectId: string, mode: Mode): boolean {
    return this.store.spent(projectId, mode, dayOf(Date.now())) < CAPS[mode];
  }

  private spend(projectId: string, mode: Mode): boolean {
    if (!this.left(projectId, mode)) return false;
    this.store.spend(projectId, mode, dayOf(Date.now()));
    return true;
  }

  // ── judging ────────────────────────────────────────────────────────────────

  private async noModel(): Promise<string | null> {
    const llm = this.home.get("llm") as LlmService | undefined;
    const worker = await llm?.worker();
    return worker?.ok ? null : (worker?.reason ?? this.words()("noModel"));
  }

  /** One call for every rule. Whatever goes wrong is not taken; `broke`: there was no answer; `down`: and that was the model's doing, not the text's. */
  private async judge(event: PickupEvent, rules: PickupRule[], signal: AbortSignal): Promise<{ decisions: Decision[]; broke: boolean; down: boolean }> {
    const say = this.words();
    try {
      const llm = this.home.get("llm") as LlmService;
      const tag = newTag();
      const answer = await llm.completeJson(Answer, {
        system: judgeSystem(languageName(this.home.settings.locale()), tag), user: judgeUser(event, rules, tag), maxTokens: 3_000, temperature: 0, repair: false, timeoutMs: JUDGE_MS, purpose: "pickup", signal
      });
      const decisions = decide(event, rules, answer).map((d) => (d.outcome === "unproven" ? { ...d, reason: say("unproven", { reason: d.reason }) } : d.outcome === "failed" ? { ...d, reason: say("noAnswer") } : d));
      return { decisions, broke: false, down: false };
    } catch (error) {
      return { decisions: rules.map(() => ({ outcome: "failed", reason: say("judgeFailed", { why: errorMessage(error).slice(0, 300) }), quote: null })), broke: true, down: !(error instanceof NotAModelFailure) };
    }
  }

  // ── replay ─────────────────────────────────────────────────────────────────

  /** Tries a rule on what already happened. It works with the rules off, since a person asks for each one. */
  replay(projectId: string, ruleId: string): Promise<void> {
    const rule = this.prefs(projectId).rules.find((r) => r.id === ruleId);
    const source = rule && this.sources.get(rule.source);
    if (!rule || !source) throw new Error(this.words()("unknownRule"));
    if (this.replays.has(projectId)) throw new Error(this.words()("replayRunning"));
    const state = { ruleId, done: 0, total: 0, stop: new AbortController() };
    this.replays.set(projectId, state);
    this.replayErrors.delete(projectId);
    this.replayCuts.delete(projectId);
    this.home.emit("pickup/changed", projectId);
    return this.tryAll(projectId, rule, source, state);
  }

  private async tryAll(projectId: string, rule: PickupRule, source: PickupSource, state: { ruleId: string; done: number; total: number; stop: AbortController }): Promise<void> {
    const ruleId = rule.id;
    try {
      const noModel = rule.condition ? await this.noModel() : null;
      if (noModel) throw new Error(noModel);
      const unavailable = await source.unavailable(projectId);
      if (unavailable) throw new Error(unavailable);
      const { events, cut } = await source.past(projectId, Date.now() - REPLAY_MS);
      if (state.stop.signal.aborted) return;
      this.store.clearReplay(projectId, ruleId);
      if (cut) this.replayCuts.set(projectId, { ruleId, at: cut });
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
      if (!state.stop.signal.aborted) this.replayErrors.set(projectId, { ruleId, why: errorMessage(error) });
    } finally {
      this.replays.delete(projectId);
      this.home.emit("pickup/changed", projectId);
    }
  }

  private async tryOn(projectId: string, rule: PickupRule, event: PickupEvent, signal: AbortSignal): Promise<Decision> {
    if (event.state !== "ready") return { outcome: event.state, reason: event.note, quote: null };
    if (!rule.condition) return { outcome: "matched", reason: event.note, quote: null };
    if (!this.spend(projectId, "replay")) return { outcome: "capped", reason: this.words()("capped", { max: CAPS.replay }), quote: null };
    return (await this.judge(event, [rule], signal)).decisions[0]!;
  }
}
