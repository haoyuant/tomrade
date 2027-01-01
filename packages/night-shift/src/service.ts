import { createHash, randomUUID } from "node:crypto";
import { Context, Service } from "cordis";
import { z } from "zod";
import { languageName, languageTag, type Author, type DeliverySubmission, type Item, type LanguageTag } from "@tomradex/domain";
import { looksLikeOutage, looksOutOfBalance } from "@tomradex/agent";
import type {} from "@tomradex/alerts";
import type {} from "@tomradex/code-link";
import { briefTold } from "@tomradex/memory";
import type {} from "@tomradex/contributions";
import type { Caller, Origin, SessionView, StartOptions, StartResult } from "@tomradex/code-link";
import type {} from "@tomradex/change-review";
import type {} from "@tomradex/db";
import type {} from "@tomradex/files";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/items";
import type { LlmService } from "@tomradex/llm";
import type {} from "@tomradex/settings";
import { contract, errorMessage, localeOf } from "@tomradex/contracts";
import { defineTool, requireProjectId, type ToolInvocation } from "@tomradex/tools";
import { agentWords, HANDOVER_CHARS, Judgement, approveSystem, approveUser, judgeSystem, judgeUser, leftToPerson, renderBrief, type BriefSpend, type Delivery, type HandoverFile, type SpendLine, type AgentWords } from "./brief.js";
import { aheadFacts } from "./digest.js";
import { applyEdit, cannotRemove, cannotRetry, type ShiftEdit } from "./edit.js";
import { DEFAULT_MAX_ROUNDS, GOAL_CHARS, GoalReply, ROUND_TICKETS, atWork, concluded, goalMark, goalSystem, goalUser, newGoal, sameTitle, type ClosedTicket, type GoalAsk, type GoalCheck, type GoalPlan, type GoalVerdict } from "./goal.js";
import { DEFAULT_MAX_INSERTS, Triage, insertGate, insertedTicket, reportLine, triageSystem, triageUser, type NotInserted } from "./found.js";
import { askFirst, bothEnds, difference, excerpt, plain, waitProblems, type AskFirst, type NewTicket, type Wait } from "./replan.js";
import { match, type MatchDevice } from "@tomradex/dispatch";
import { PlanReply, placed, planCandidates, planSystem, planUser, readPlan, type Placer, type PlannerDevice, type ShiftPlan } from "./plan.js";
import { DIRTY_WAIT_MS, MAX_STEPS, MERGE_WAITS, MERGE_WAIT_MS, LISTED_WAIT_MS, REVIEW_QUEUE_WAITS, advance, atGate, awaitsPerson, begunLands, failTicket, unbegun, heldByChanges, isStuck, outOfEngines, outage, settingsFor, retryLine, stepsBetween, takeOverLine, triedEngines, type Action, type NightShift, type NodeConfig, type ShiftMode, type SessionFacts, type ShiftFinding, type ShiftStep, type ShiftTicket, type TicketFacts, type TicketSettings, type TicketState, type Why } from "./rules.js";
import { WorkRules, keptFrom, ruleConfig, ruleFor, type WorkRule } from "./work-rules.js";
import { REFUSED_TO_AGENT, cannotWait, parked, waitLine, waitedLine, type WaitOn, type WaitRefused } from "./wait.js";
import { NIGHT_SHIFT_WORDS } from "./words.js";

/** "Until it is done" still ends: a run nothing can finish must not stay open for good. */
export const MAX_HOURS = 72;
/** An agent on this computer answers all at once, and a long backlog takes it a while. */
const PLAN_TIMEOUT_MS = 5 * 60_000;
/** How long the morning report waits on its judgements before it goes out without the rest. */
const JUDGING_MS = 3 * 60_000;

/** An API's refusal arrives as a status and its JSON; the person needs the sentence inside. */
const plainError = (err: unknown): string => {
  const text = errorMessage(err);
  return (/"message"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? text).slice(0, 200);
};

const NodeConfigInput = z.object({
  mode: z.enum(["terminal", "run"]).optional(),
  engine: z.string().min(1).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  permissionMode: z.string().min(1).optional(),
  autoMerge: z.boolean().optional(),
  whenLimited: z.enum(["switch", "wait"]).optional(),
  approver: z.enum(["person", "model"]).optional()
});

export const NightShiftInput = z.object({
  itemIds: z.array(z.string().min(1)).min(1).max(50),
  /** Terminal panes or background sessions; absent goes as Start last went. */
  mode: z.enum(["terminal", "run"]).optional(),
  engine: z.string().min(1).optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  permissionMode: z.string().min(1).optional(),
  concurrency: z.number().int().min(1).max(8).default(2),
  maxMinutes: z.number().int().min(5).max(MAX_HOURS * 60).default(8 * 60),
  maxUsd: z.number().positive().nullable().default(null),
  maxFailures: z.number().int().min(1).max(20).default(3),
  autoMerge: z.boolean().default(false),
  keepAwake: z.boolean().default(true),
  judge: z.boolean().default(true),
  /** Dependencies from the plan the person took: written to the tickets as the run starts. */
  dependencies: z.array(z.object({ from: z.string().min(1), to: z.string().min(1) })).max(50).default([]),
  notify: z.enum(["steps", "stuck"]).default("steps"),
  /** Tickets found along the way that may join the run; 0 takes none. */
  maxInserts: z.number().int().min(0).max(10).default(DEFAULT_MAX_INSERTS),
  /** What the run is for: with one, it ends on whether that is reached, not on its list running out. */
  goal: z.string().trim().max(GOAL_CHARS).optional(),
  /** Rounds of new tickets the goal may take; 0 only checks it. */
  maxRounds: z.number().int().min(0).max(10).default(DEFAULT_MAX_ROUNDS),
  /** Nobody is there to wait for a limit overnight, so a new run moves on by default. */
  whenLimited: z.enum(["switch", "wait"]).default("switch"),
  /** Who accepts a delivery with no pull request; the model only on the person's word. */
  approver: z.enum(["person", "model"]).default("person"),
  /** The run's own word on agent reviews of its deliveries, for as long as it goes; absent goes as the project's settings say. Only the person sets it. */
  autoReview: z.boolean().optional(),
  autoHandBack: z.boolean().optional(),
  /** What the person set on single nodes, by ticket id. */
  nodes: z.record(z.string(), NodeConfigInput).default({})
});
export type NightShiftInput = z.input<typeof NightShiftInput>;

/** A change to a run going now. `stop` must be said: it ends an agent at work. */
export const NightShiftEdit = z.object({
  add: z.array(z.string().min(1)).max(50).default([]),
  remove: z.array(z.object({ itemId: z.string().min(1), stop: z.boolean().default(false) })).max(50).default([]),
  /** A node's config by ticket id; null clears it back to the run's. */
  nodes: z.record(z.string(), NodeConfigInput.nullable()).default({}),
  /** Tickets of the run that stopped, to put back in its queue. */
  retry: z.array(z.string().min(1)).max(50).default([]),
  /** What the run is for from now on, all of it; null ends its goal, absent leaves it. */
  goal: z.string().trim().min(1).max(GOAL_CHARS).nullable().optional()
});
export type NightShiftEdit = z.input<typeof NightShiftEdit>;

/**
 * A run an agent asked for, or a change to the one going, waiting on the person. It holds exactly what was shown to them, so a yes
 * can start nothing else; another ask replaces it, and it lapses by itself. Nothing an agent can call answers it.
 */
export interface ShiftProposal {
  id: string;
  projectId: string;
  tickets: { itemId: string; key: string; title: string }[];
  /** Where it runs, the agent, its permissions and its limits, in the person's language. */
  config: string[];
  /** Set when it changes the run going instead of starting one: what it would do, a line each, in the person's language. */
  change?: { shiftId: string; lines: string[]; /** It changes nothing in the plan: tickets of it were rewritten, and start only once the person has read them. */ rewrite?: true };
  /** All of it as one message, for a chat. */
  text: string;
  expiresAt: number;
}

/** A change to the run going as a session asks for it, its tickets named by id, or by `ref` where the change files them. */
interface Replan {
  create: NewTicket[];
  add: string[];
  waits: Wait[];
  remove: { itemId: string; stop: boolean }[];
  retry: string[];
  goal?: string | null;
}

/** What a check of the run's goal came to, waiting for a pass to act on it; null when nothing could check it. */
interface GoalAnswer {
  verdict: GoalVerdict;
  plan: GoalPlan;
  /** What it saw in the deliveries, for the report. */
  judgements: Map<string, Judgement>;
}

/** What the agent of the person's own session hears with their next words while a run goes. */
const RUN_GOING =
  "Tomrade: an auto run is going in this project. When the person asks for something new that agents can do on their own, it goes into that run, unless they want it done in this session: look for tickets that cover it (find_similar) and for what it depends on (night_shift_status, get_item), then make one edit_night_shift call with the tickets to create, the ones to add and what waits on what, and tell them what changed. When it changes what the run is for, pass the goal too. More of what this session already works on stays here, and so do questions.";

/** A yes pressed in a chat by someone not paired with this computer. */
const NOT_THEIRS = (what: "started" | "changed") => ({ [what]: false, why: "The yes came from someone not paired with this computer, so nothing was done. Only the person, or someone paired, can agree to this: say so." });
const EDIT_NOTE = "It reaches the run at its next pass; night_shift_status shows the plan as it stands. Tell the person what changed.";

/** A ticket the run is through with, however it went. */
const SETTLED: ReadonlySet<TicketState> = new Set(["delivered", "done", "failed", "skipped"]);

/** Long enough to find the message; a yes hours later would answer a plan that has gone stale. */
const PROPOSAL_MS = 30 * 60_000;

export interface NightShiftTicketView extends ShiftTicket {
  /** Why it stands where it does, in the person's language. */
  note: string | null;
  /** It stopped, and may go back in the run's queue. */
  canRetry: boolean;
}

export interface NightShiftStepView extends ShiftStep {
  /** Why it came to this, in the person's language. */
  note: string | null;
}

/** One step, said for a chat: it names the ticket, so it goes only to the person's own direct chat. */
export interface StepNotice {
  key: string;
  title: string;
  body: string;
  itemId: string;
  kind: ShiftStep["kind"];
}

type PlanAnswer = { reply: PlanReply | null; failed: string };

export interface NightShiftView extends Omit<NightShift, "tickets" | "steps" | "found"> {
  tickets: NightShiftTicketView[];
  steps: NightShiftStepView[];
  found: ShiftFinding[];
  counts: Record<TicketState, number>;
  /** Whether `spentUsd` is the whole of it: terminal agents, and some engines, report no cost. */
  costKnown: boolean;
  /** Deliveries that wait for the person: to accept one with no pull request, or to merge one at its review gate. */
  awaitsYou: number;
}

declare module "cordis" {
  interface Context {
    nightShift: NightShifts;
  }
  interface Events {
    "nightShift/changed"(projectId: string): void;
    /** A run waits on the person's yes; `answer` is theirs alone, so it goes only where a person presses it. */
    "nightShift/proposed"(proposal: ShiftProposal, ask: { title: string; yes: string; no: string; answer(yes: boolean): string }): void;
    "nightShift/ended"(shift: NightShiftView): void;
    /** The morning report is written: words for a phone or a chat, which carry no code. */
    "nightShift/briefed"(shift: NightShiftView, notice: { title: string; body: string }): void;
    /** Steps worth telling, and, when one stopped a ticket, words for a phone: numbers only, since a phone's message passes through someone else's service. */
    "nightShift/step"(shift: NightShiftView, notices: StepNotice[], stuck: { title: string; body: string } | null): void;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    "nightShift.current": (projectId: string) => NightShiftView | null;
    "nightShift.list": (projectId: string, limit?: number) => NightShiftView[];
    /** `fresh` asks the model even though nothing it would be shown has changed. */
    "nightShift.plan": (projectId: string, fresh?: boolean) => ShiftPlan;
    "nightShift.rules": (projectId: string) => WorkRule[];
    "nightShift.setRules": (projectId: string, rules: WorkRule[]) => WorkRule[];
    /** Which rule each open ticket falls under, by ticket id. */
    "nightShift.ruleMatches": (projectId: string) => Record<string, string>;
    "nightShift.start": (projectId: string, input: NightShiftInput) => NightShiftView;
    /** `now` ends the agents at work as well. */
    "nightShift.stop": (projectId: string, id: string, now?: boolean) => NightShiftView;
    "nightShift.edit": (projectId: string, id: string, edit: NightShiftEdit) => NightShiftView;
    "nightShift.proposal": (projectId: string) => ShiftProposal | null;
    /** The person's answer. It is never a tool: an agent must not be able to give it. */
    "nightShift.decide": (projectId: string, id: string, yes: boolean) => NightShiftView | null;
  }
  interface Broadcasts {
    "nightShift.changed": (projectId: string) => void;
    "nightShift.step": (projectId: string, notices: StepNotice[]) => void;
    "nightShift.proposed": (projectId: string, rewrite: boolean) => void;
  }
}

export const MIGRATIONS = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS plugin_nightshift_shifts (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  status     TEXT NOT NULL,
  doc_json   TEXT NOT NULL,
  started_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_nightshift_project ON plugin_nightshift_shifts(project_id, started_at);
`
  },
  {
    version: 2,
    up: `
CREATE TABLE IF NOT EXISTS plugin_nightshift_rules (
  project_id TEXT PRIMARY KEY,
  doc_json   TEXT NOT NULL
);
`
  },
  {
    version: 3,
    up: `
CREATE TABLE IF NOT EXISTS plugin_nightshift_agents (
  project_id TEXT NOT NULL,
  thread_id  TEXT NOT NULL,
  PRIMARY KEY (project_id, thread_id)
);
INSERT OR IGNORE INTO plugin_nightshift_agents (project_id, thread_id)
  SELECT s.project_id, json_extract(t.value, '$.threadId') FROM plugin_nightshift_shifts s, json_each(s.doc_json, '$.tickets') t
  WHERE json_extract(t.value, '$.threadId') IS NOT NULL;
`
  }
];

/** A shift runs on the machine it was started on: its agents and worktrees are here, and a second machine must not run it again. */
export const TABLES = { plugin_nightshift_shifts: { project: "project_id", export: false }, plugin_nightshift_rules: { project: "project_id", export: { order: "project_id" } }, plugin_nightshift_agents: { project: "project_id", export: false } } as const;

export const NightShiftConfig = z.preprocess(
  (value) => value ?? {},
  z.object({
    /** How often a shift looks again when nothing told it to. */
    tickMs: z.number().int().min(50).default(15_000),
    /** How long a burst of session changes settles before a shift looks. */
    settleMs: z.number().int().min(0).default(2_000)
  })
);
export type NightShiftConfig = z.output<typeof NightShiftConfig>;

const OPEN_TO_START = new Set(["backlog", "todo", "doing", "verifying"]);
/** In review, a ticket is a delivery: the run reads it as one, so there is nothing to put back. */
const RETRYABLE = new Set(["backlog", "todo", "doing"]);

/** What a report came to, waiting for the run's next pass: only a pass writes a run, so a report never races one. */
type Arrival = { ticket: ShiftTicket; why: string; fromKey: string } | { finding: ShiftFinding } | { edit: ShiftEdit } | { verdict: Verdict } | { late: { itemId: string; threadId: string | null; sessionId: string; branch: string } } | { wait: { itemId: string; on: WaitOn; text: string; refused: WaitRefused | null } } | { checked: { mark: string; answer: GoalAnswer | null } } | { goalWord: { lines: string[]; yes: boolean } };
/** What the run's model made of a delivery with no pull request; null when no model answered. */
interface Verdict { itemId: string; submission: string; judgement: Judgement | null }

/** The submission a ticket in review waits for a verdict on. */
const awaiting = (item: Item): DeliverySubmission | null => {
  const last = item.evidence.submissions.at(-1);
  return last && !item.evidence.reviews.some((r) => r.submissionId === last.id) ? last : null;
};
const STATES: TicketState[] = ["queued", "running", "limited", "needs-you", "delivered", "done", "failed", "skipped"];

/** A ticket's own settings: the person's hand over a rule, field by field. */
function configOf(item: Pick<Item, "id"> & Item, rules: readonly WorkRule[], manual: NodeConfig | undefined): Pick<ShiftTicket, "config" | "configFrom"> {
  const rule = ruleFor(rules, item);
  const config: NodeConfig = { ...(rule ? ruleConfig(rule) : {}), ...manual };
  if (!Object.keys(config).length) return {};
  return { config, configFrom: manual && Object.keys(manual).length ? { kind: "manual" } : { kind: "rule", name: rule!.name } };
}

export class NightShifts extends Service {
  static provide = "nightShift";
  static inject = ["db", "items", "agent", "codeLink", "memory"];
  static Config = NightShiftConfig;

  private readonly home: Context;
  private ticking = false;
  private again = false;
  private settling: ReturnType<typeof setTimeout> | null = null;
  /** Projects with a shift going: a session's every word need not touch the database to learn there is none. */
  private readonly going = new Set<string>();
  private readonly arrivals = new Map<string, Arrival[]>();
  /** Submissions the run's model is reading now, so each is asked about once. */
  private readonly judging = new Set<string>();
  /** The check of each project's goal going on now. */
  private readonly checking = new Map<string, { mark: string; stop: AbortController }>();
  private readonly proposals = new Map<string, { view: ShiftProposal; go: (now: number) => NightShiftView | null; no?: () => void; timer: ReturnType<typeof setTimeout> }>();
  /** Each project's last plan and what the model was shown for it; a failed one is not kept. */
  private readonly plans = new Map<string, { asked: string; answer: Promise<PlanAnswer> }>();

  constructor(
    ctx: Context,
    public readonly config: NightShiftConfig
  ) {
    super(ctx, "nightShift");
    this.home = ctx;
  }

  [Service.init]() {
    this.home.db.migrate("nightshift", MIGRATIONS, { tables: TABLES });
    this.home.memory.witness((projectId, call) => ({ unattended: this.unattended(projectId, call) }));
    const timer = setInterval(() => void this.tick(), this.config.tickMs);
    this.home.effect(() => () => {
      clearInterval(timer);
      if (this.settling) clearTimeout(this.settling);
      for (const projectId of [...this.checking.keys()]) this.dropCheck(projectId);
    }, "night shift tick");
    const resume = (projectId: string) => {
      if (this.running(projectId)) {
        this.going.add(projectId);
        this.home.emit("nightShift/changed", projectId);
        this.kick();
      }
    };
    for (const projectId of this.home.db.openIds()) resume(projectId);
    this.home.on("db/opened", resume);
    // The account's other machines see that a run goes on here, and how far it has come.
    const tellDevices = () => contract(this.home, "cloudHub")?.reportActivity?.("nightShifts", this.home.db.openIds().flatMap((projectId) => {
      const shift = this.running(projectId);
      return shift ? [{ projectId, done: shift.tickets.filter((t) => SETTLED.has(t.state)).length, total: shift.tickets.length, startedAt: shift.startedAt }] : [];
    }));
    this.home.on("nightShift/changed", tellDevices);
    this.home.inject(["cloudHub"], tellDevices);
    this.home.on("codeLink/changed", (projectId) => {
      if (this.going.has(projectId)) this.kick();
    });
    // The run's settings already said what to do, and nobody is there to answer.
    this.home.on("agent/before-switch-offer", (thread) => (this.going.has(thread.projectId) && this.running(thread.projectId)?.tickets.some((t) => t.itemId === thread.itemId) ? true : undefined));
    // The person's own sessions hear that a run is going, so new work they ask for can join it.
    this.home.codeLink.promptNote(({ projectId, itemIds }) => {
      const shift = this.going.has(projectId) ? this.running(projectId) : null;
      if (!shift || shift.halt || shift.tickets.some((t) => itemIds.includes(t.itemId))) return null;
      return { key: `night-shift:${shift.id}`, text: RUN_GOING };
    });
    this.home.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("nightShift.current", (projectId) => ctx.nightShift.current(projectId));
      ctx.ipc.handle("nightShift.list", (projectId, limit) => ctx.nightShift.list(projectId, limit));
      ctx.ipc.handle("nightShift.plan", (projectId, fresh) => ctx.nightShift.plan(projectId, fresh));
      ctx.ipc.handle("nightShift.rules", (projectId) => ctx.nightShift.rules(projectId));
      ctx.ipc.handle("nightShift.setRules", (projectId, rules) => ctx.nightShift.setRules(projectId, rules));
      ctx.ipc.handle("nightShift.ruleMatches", (projectId) => ctx.nightShift.ruleMatches(projectId));
      ctx.ipc.handle("nightShift.start", (projectId, input) => ctx.nightShift.start(projectId, input));
      ctx.ipc.handle("nightShift.stop", (projectId, id, now) => ctx.nightShift.stop(projectId, id, now));
      ctx.ipc.handle("nightShift.edit", (projectId, id, edit) => ctx.nightShift.edit(projectId, id, edit));
      ctx.ipc.handle("nightShift.proposal", (projectId) => ctx.nightShift.proposal(projectId));
      ctx.ipc.handle("nightShift.decide", (projectId, id, yes) => ctx.nightShift.decide(projectId, id, yes));
      ctx.on("nightShift/changed", (projectId) => ctx.ipc.send("nightShift.changed", projectId));
      ctx.on("nightShift/proposed", (proposal) => ctx.ipc.send("nightShift.proposed", proposal.projectId, !!proposal.change?.rewrite));
      ctx.on("nightShift/step", (shift, notices) => {
        if (notices.length) ctx.ipc.send("nightShift.step", shift.projectId, notices);
      });
    });
    this.home.inject(["tools"], (ctx) => this.registerTools(ctx));
    this.home.inject(["digest"], (ctx) => void ctx.digest.source({ id: "nightShift", facts: (projectId) => {
      const shift = this.running(projectId);
      return aheadFacts(shift, (itemId) => this.openBlockers(shift!, this.home.items.get(projectId, itemId)));
    } }));
    // A run's own word on reviews holds for its tickets while it goes, and leaves everyone's settings as they were.
    this.home.inject(["changeReview"], (ctx) => {
      ctx.effect(() => ctx.changeReview.runPrefs((projectId, itemId) => {
        if (!this.going.has(projectId)) return null;
        const shift = this.running(projectId);
        if (!shift?.tickets.some((t) => t.itemId === itemId)) return null;
        const { autoReview, autoHandBack } = shift.settings;
        if (autoReview === undefined && autoHandBack === undefined) return null;
        return { ...(autoReview !== undefined ? { autoReview } : {}), ...(autoHandBack !== undefined ? { autoHandBack } : {}) };
      }), "night shift review prefs");
    });
    this.home.inject(["contributions"], (ctx) => {
      const w = () => NIGHT_SHIFT_WORDS(this.locale());
      ctx.contributions.command({ id: "nightShift.open", title: () => w()("commandTitle"), group: () => w()("commandGroup"), run: () => ({ opens: "night-shift" }) });
      ctx.contributions.statusItem({
        id: "night-shift",
        opens: "night-shift",
        icon: "i-terminal",
        title: () => w()("statusTitle"),
        text: ({ projectId }) => {
          const shift = projectId ? this.current(projectId) : null;
          if (!shift) return null;
          const progress = w()("statusText", { done: shift.counts.delivered + shift.counts.done, total: shift.tickets.length });
          const needsYou = shift.counts["needs-you"] + shift.awaitsYou;
          return needsYou ? `${progress} · ${w()("statusNeedsYou", { n: needsYou })}` : progress;
        }
      });
      ctx.on("nightShift/changed", () => ctx.contributions.changed());
    });
  }

  private locale(): LanguageTag {
    return languageTag(localeOf(this.home));
  }

  private rows(projectId: string, where: string, ...args: unknown[]): NightShift[] {
    if (!this.home.db.has(projectId)) return [];
    const rows = this.home.db.for(projectId).prepare(`SELECT doc_json FROM plugin_nightshift_shifts WHERE project_id = ? ${where}`).all(projectId, ...(args as never[])) as { doc_json: string }[];
    return rows.map((r) => JSON.parse(r.doc_json) as NightShift);
  }

  private running(projectId: string): NightShift | null {
    return this.rows(projectId, "AND status = 'running' ORDER BY started_at DESC LIMIT 1")[0] ?? null;
  }

  private save(shift: NightShift): void {
    this.home.db.for(shift.projectId).prepare("INSERT INTO plugin_nightshift_shifts (id, project_id, status, doc_json, started_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, doc_json = excluded.doc_json").run(shift.id, shift.projectId, shift.status, JSON.stringify(shift), shift.startedAt);
    // Kept past the run: its agents are not over with it.
    for (const { threadId } of shift.tickets) this.noteAgent(shift.projectId, threadId);
    this.home.emit("nightShift/changed", shift.projectId);
  }

  private noteAgent(projectId: string, threadId: string | null | undefined): void {
    if (threadId) this.home.db.for(projectId).prepare("INSERT OR IGNORE INTO plugin_nightshift_agents (project_id, thread_id) VALUES (?, ?)").run(projectId, threadId);
  }

  /** The threads runs of a project set going. */
  private agentsOf(projectId: string): Set<string> {
    return new Set(this.home.db.has(projectId) ? (this.home.db.for(projectId).prepare("SELECT thread_id FROM plugin_nightshift_agents WHERE project_id = ?").pluck().all(projectId) as string[]) : []);
  }

  private note(why: Why | null): string | null {
    if (!why) return null;
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const named = (full: "asked" | "error" | "blocked", bare: "askedBare" | "errorBare" | "blockedBare", text: string) => (text ? w(full, { text }) : w(bare));
    switch (why.kind) {
      case "waits-merge": return w("waitsMerge", { keys: why.keys.join(", ") });
      case "waits-upstream": return w("waitsUpstream", { keys: why.keys.join(", ") });
      case "upstream-stuck": return w("upstreamStuck", { keys: why.keys.join(", ") });
      case "waits-person": return w("waitsPerson", { keys: why.keys.join(", ") });
      case "waits-accept": return w("waitsAccept", { keys: why.keys.join(", ") });
      case "waits-outside": return w("waitsOutside", { keys: why.keys.join(", ") });
      case "waits-elsewhere": return w("waitsElsewhere", { keys: why.keys.join(", ") });
      case "halted": return w(why.halt === "stopped" ? "haltedStopped" : why.halt === "deadline" ? "haltedDeadline" : why.halt === "budget" ? "haltedBudget" : "haltedFailures");
      case "asked": return named("asked", "askedBare", why.text);
      case "error": return named("error", "errorBare", why.text);
      case "blocked": return named("blocked", "blockedBare", why.text);
      case "outage": return w("outage", { text: why.text });
      case "gate": return w("gate", { text: why.text });
      case "merge-refused": return w("mergeRefused", { text: why.text });
      case "merge-conflict": return w("mergeConflict", { text: why.text });
      case "merge-dirty": return w("mergeDirty", { base: why.base, where: why.where });
      case "stopped": return w("stopped");
      case "removed": return w("removed");
      case "cut": return w("cut");
      case "cut-open": return w("cutOpen");
      case "limit-left": return w("limitLeft");
      case "edit-late": return w("editLate");
      case "ended": return w("ended");
      case "never-started": return w("neverStarted");
      case "checks-failed": return w("checksFailed");
      case "checks-unknown": return w("checksUnknown");
      case "checks-timeout": return w("checksTimeout");
      case "review-timeout": return w("reviewTimeout");
      case "review-errors": return w("reviewErrors", { n: why.n });
      case "review-unfinished": return w("reviewUnfinished", { text: why.text });
      case "resumes-spent": return w("resumesSpent");
      case "stalled": return w("stalled");
      case "overtime": return w("overtime");
      case "conflict-unresolved": return w("conflictUnresolved");
      case "accept-yours": return w("acceptYours");
      case "review-gate": return w("reviewGate");
      case "waits-word": return w("waitsWord");
      case "accept-no-model": return w("acceptNoModel");
      case "accept-unmet": return w("acceptUnmet");
      case "accept-risk": return w("acceptRisk");
      case "accepted-by-model": return w("acceptedByModel");
      case "found": return w("foundFrom", { key: why.fromKey, text: why.text });
      case "goal": return plain(why.text);
      case "switched": return w(why.cause === "balance" ? "switchedBalance" : "switchedLimit", { from: this.engineTitle(why.from), to: this.engineTitle(why.to) });
      case "no-engine": return w("noEngine", { engine: this.engineTitle(why.engine) });
      case "waits-on": return w("waitsOn", { key: why.key, text: why.text });
      case "wait-refused": return w("waitRefused", { key: why.key, text: why.text, reason: w(`waitRefused_${why.reason}`, { key: why.key }) });
    }
  }

  private engineTitle(id: string): string {
    return this.home.agent.codeEngines().find((engine) => engine.id === id)?.title ?? id;
  }

  private view(shift: NightShift): NightShiftView {
    const counts = Object.fromEntries(STATES.map((s) => [s, shift.tickets.filter((t) => t.state === s).length])) as Record<TicketState, number>;
    const unpriced = this.home.agent.spentOn(shift.projectId, shift.tickets.map((t) => t.itemId), shift.startedAt).unpriced;
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const moved = (t: ShiftTicket) => t.switches?.at(-1);
    const open = shift.status === "running" && !shift.halt;
    const tickets = shift.tickets.map((t) => ({ ...t, canRetry: open && !this.cannotRetry(shift, t), note: this.note(t.why) ?? (t.limit?.noEngine ? w("noEngineWaits") : null) ?? this.note(moved(t) ? { kind: "switched", ...moved(t)! } : null) ?? (t.engineLost ? w("engineLost", { engine: t.engineLost }) : null) ?? (t.approval === "accepted" ? w("acceptedByModel") : null) }));
    const steps = (shift.steps ?? []).map((step) => ({ ...step, note: this.note(step.why) }));
    return { ...shift, tickets, steps, found: shift.found ?? [], counts, awaitsYou: shift.tickets.filter((t) => awaitsPerson(t) || atGate(t) || heldByChanges(t)).length, costKnown: shift.tickets.every((t) => settingsFor(shift.settings, t).mode === "run") && unpriced === 0 };
  }

  current(projectId: string): NightShiftView | null {
    const shift = this.running(projectId);
    return shift ? this.view(shift) : null;
  }

  list(projectId: string, limit = 10): NightShiftView[] {
    return this.rows(projectId, "ORDER BY started_at DESC LIMIT ?", limit).map((s) => this.view(s));
  }

  /** The project's work rules, in the order they are tried. */
  rules(projectId: string): WorkRule[] {
    if (!this.home.db.has(projectId)) return [];
    const row = this.home.db.for(projectId).prepare("SELECT doc_json FROM plugin_nightshift_rules WHERE project_id = ?").get(projectId) as { doc_json: string } | undefined;
    return row ? WorkRules.parse(JSON.parse(row.doc_json)) : [];
  }

  setRules(projectId: string, rules: WorkRule[]): WorkRule[] {
    const parsed = WorkRules.parse(rules);
    this.home.db.for(projectId).prepare("INSERT INTO plugin_nightshift_rules (project_id, doc_json) VALUES (?, ?) ON CONFLICT(project_id) DO UPDATE SET doc_json = excluded.doc_json").run(projectId, JSON.stringify(parsed));
    this.home.emit("nightShift/changed", projectId);
    return parsed;
  }

  ruleMatches(projectId: string): Record<string, string> {
    const rules = this.rules(projectId);
    return Object.fromEntries(planCandidates(this.home.items.listAll(projectId)).flatMap((item) => {
      const rule = ruleFor(rules, item);
      return rule ? [[item.id, rule.id]] : [];
    }));
  }

  /** The person's starting point for a run. It always answers: with no model, or a model that fails, it is the backlog's own facts. */
  async plan(projectId: string, fresh = false): Promise<ShiftPlan> {
    if (!this.home.db.has(projectId)) throw new Error("That project is not open on this machine");
    const items = this.home.items.listAll(projectId);
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const rules = this.rules(projectId);
    const byId = new Map(items.map((item) => [item.id, item]));
    // A rule that leaves a ticket out outranks the model: it is the person's standing word.
    const ruled = (plan: ShiftPlan): ShiftPlan => ({
      ...plan,
      nodes: plan.nodes.map((node) => {
        const item = byId.get(node.itemId);
        const rule = item ? ruleFor(rules, item) : null;
        return rule?.then.skip ? { ...node, suggested: false, why: w("ruleSkipped", { name: rule.name }) } : node;
      })
    });
    const generalUnjudged = w("generalUnjudged");
    // The account's computers, when there are others: where each ticket would run is the rules' to say first.
    const devices = this.devices();
    const place: Placer | undefined = devices.some((d) => !d.self)
      ? (item, picked) =>
          placed(match({ projectId, labels: item.labels, remote: this.remoteOf(projectId, item) }, devices, { excluded: keptFrom(rules, item), model: picked?.device ?? null }), picked, {
            label: w("placeLabel"),
            offline: (name) => w("placeOffline", { name }),
            busy: (name) => w("placeBusy", { name }),
            none: (found) =>
              found.why === "nobody" ? w("placeNobody", { wanted: found.wanted })
              : w(found.why === "excluded" ? "placeExcluded" : found.why === "no-agent" ? "placeNoAgent" : found.why === "project" ? "placeProject" : "placeNotAccepting", { name: found.name ?? found.wanted })
          })
      : undefined;
    // What the planner is told of them leaves out what changes by the minute, so the same plan is not asked for twice.
    const told: PlannerDevice[] = devices
      .filter((d) => !d.self && d.accept?.on)
      .map((d) => ({ name: d.name, platform: d.platform, agents: d.agents.filter((a) => a.ready).map((a) => a.id), repos: d.repos.length }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const llm = this.home.get("llm");
    const worker = llm ? await llm.worker().catch(() => null) : null;
    if (!llm || !worker?.ok) return ruled(readPlan(items, null, generalUnjudged, w("planNoEngine"), place));
    const system = planSystem(languageName(this.locale()), told.length > 0);
    const user = planUser(items, briefTold(this.home.memory, projectId), told);
    const asked = `${system}\n${user}`;
    const kept = this.plans.get(projectId);
    const { reply, failed } = await (!fresh && kept?.asked === asked ? kept.answer : this.askPlan(llm, projectId, asked, system, user));
    return ruled(readPlan(items, reply, generalUnjudged, w("planFailed", { detail: failed }), place));
  }

  /** The account's computers as its service last read them; none where there is no account. */
  private devices(): MatchDevice[] {
    return (this.home.get("cloudHub") as { devices?(): MatchDevice[] } | undefined)?.devices?.() ?? [];
  }

  /** The repository a ticket's workstream stands for, by its address. */
  private remoteOf(projectId: string, item: Item): string | null {
    const board = (this.home.get("boards") as { get(projectId: string, id: string): { repoId?: string | null } | null } | undefined)?.get(projectId, item.boardId);
    const repos = this.home.get("repos") as { get(projectId: string, id: string): { remote: string } | null } | undefined;
    return board?.repoId ? (repos?.get(projectId, board.repoId)?.remote ?? null) : null;
  }

  private askPlan(llm: LlmService, projectId: string, asked: string, system: string, user: string): Promise<PlanAnswer> {
    const answer: Promise<PlanAnswer> = llm
      .completeJson(PlanReply, { system, user, maxTokens: 4000, timeoutMs: PLAN_TIMEOUT_MS, purpose: "night-shift", ...this.defaultAgent() })
      .then(
        (reply) => ({ reply, failed: "" }),
        (err: unknown) => {
          this.home.logger.warn(`auto run plan: ${errorMessage(err)}`);
          if (this.plans.get(projectId)?.answer === answer) this.plans.delete(projectId);
          return { reply: null, failed: plainError(err) };
        }
      );
    this.plans.set(projectId, { asked, answer });
    return answer;
  }

  /** As in a conversation, the default engine does a run's thinking; one that runs on Tomrade's profiles leaves it to the worker. */
  private defaultAgent(): { preferEngine?: string } {
    const { agent } = this.home;
    const id = agent.answering(agent.settingsOf().defaultEngine);
    return agent.engineOf(id)?.usesModels ? {} : { preferEngine: id };
  }

  start(projectId: string, input: NightShiftInput, now = Date.now(), overheard = false): NightShiftView {
    const { parsed, tickets } = this.checked(projectId, input);
    // The person took these on the plan, so they are the person's writes, and undo takes them back.
    for (const { from, to } of parsed.dependencies) {
      const item = this.home.items.get(projectId, from);
      if (item && !item.blocks.includes(to)) this.home.items.update(projectId, from, { blocks: [...item.blocks, to] }, "human");
    }
    const { mode, engine, options, permissionMode } = this.runsAs(parsed);
    const shift: NightShift = {
      id: randomUUID(),
      projectId,
      settings: { mode, ...(engine ? { engine } : {}), ...(options ? { options } : {}), ...(permissionMode ? { permissionMode } : {}), concurrency: parsed.concurrency, maxMinutes: parsed.maxMinutes, maxUsd: parsed.maxUsd, maxFailures: parsed.maxFailures, autoMerge: parsed.autoMerge, keepAwake: parsed.keepAwake, judge: parsed.judge, notify: parsed.notify, maxInserts: parsed.maxInserts, maxRounds: parsed.maxRounds, whenLimited: parsed.whenLimited, approver: parsed.approver, ...(parsed.autoReview !== undefined ? { autoReview: parsed.autoReview } : {}), ...(parsed.autoHandBack !== undefined ? { autoHandBack: parsed.autoHandBack } : {}) },
      tickets,
      ...(overheard ? { overheard: true as const } : {}),
      ...(parsed.goal ? { goal: newGoal(parsed.goal) } : {}),
      status: "running",
      halt: null,
      startedAt: now,
      deadlineAt: now + parsed.maxMinutes * 60_000,
      endedAt: null,
      failStreak: 0,
      spentUsd: 0,
      briefPath: null
    };
    this.save(shift);
    this.going.add(projectId);
    this.kick(0);
    return this.view(shift);
  }

  /**
   * An agent found something outside its ticket. A ticket is filed unless the backlog already has it; whether it joins
   * the run is for the limits and then the worker model, never the agent that found it. Anything less than a clear yes stays in the backlog.
   * `files`: it is only filed, as what a guest of a group chat asked for is.
   */
  async report(projectId: string, fromKey: string, input: { title: string; body: string; workType?: "coding" | "general" }, { files = false } = {}): Promise<{ outcome: "inserted" | "later" | "duplicate"; key: string; why: string }> {
    const shift = this.running(projectId);
    const from = shift?.tickets.find((t) => t.key === fromKey.toUpperCase());
    if (!shift || !from) throw new Error(`No auto run is working on ${fromKey}: file it with create_item instead`);
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const pending = () => this.arrivals.get(projectId) ?? [];
    const arrive = (arrival: Arrival) => {
      this.arrivals.set(projectId, [...pending(), arrival]);
      this.kick(0);
    };

    const known = await this.duplicateOf(projectId, input);
    if (known) {
      arrive({ finding: { itemId: known.id, key: known.key, title: known.title, fromKey: from.key, why: w("foundDuplicate"), duplicate: true } });
      return { outcome: "duplicate", key: known.key, why: w("foundDuplicate") };
    }

    const found = this.home.items.get(projectId, from.itemId);
    if (!found) throw new Error(`${from.key} is no longer on the backlog: file it with create_item instead`);
    const workType = input.workType ?? "coding";
    // What an agent says it found may be what an outsider's ticket told it to say, `from` included: any ticket the run holds or held may be the one it worked on, and of one deleted meanwhile nobody can tell.
    const outside = this.heldOutside(shift);
    const body = `${input.body.trim()}\n\n${w("foundBody", { key: from.key })}`;
    const item = this.home.items.create({ projectId, boardId: found.boardId, parentId: found.parentId, title: input.title, body, status: "backlog", workType, by: "ai:night-shift" });
    if (outside) contract(this.home, "inbox")?.markOutside(item);
    const later = (why: string) => {
      arrive({ finding: { itemId: item.id, key: item.key, title: item.title, fromKey: from.key, why, duplicate: false } });
      return { outcome: "later" as const, key: item.key, why };
    };
    if (files) return later(w("notInserted_declined"));
    const gateWord = (gate: NotInserted) => w(`notInserted_${gate}`);
    const gate = insertGate(shift, from, pending().filter((a) => "ticket" in a).length);
    if (gate) return later(gateWord(gate));
    // The person's standing word holds with nobody there to overrule it.
    const rule = ruleFor(this.rules(projectId), item);
    if (rule?.then.skip) return later(w("ruleSkipped", { name: rule.name }));
    const llm = this.home.get("llm");
    const worker = llm ? await llm.worker().catch(() => null) : null;
    if (!llm || !worker?.ok) return later(w("notInserted_noModel"));
    const verdict = await llm
      .completeJson(Triage, { system: triageSystem(languageName(this.locale())), user: triageUser({ ...input, workType }, from, shift, briefTold(this.home.memory, projectId)), maxTokens: 600, timeoutMs: 120_000, purpose: "night-shift", ...this.defaultAgent() })
      .catch((err: unknown) => {
        this.home.logger.warn(`auto run triage: ${errorMessage(err)}`);
        return null;
      });
    if (!verdict) return later(w("notInserted_noModel"));
    const why = verdict.why.trim();
    if (verdict.decision !== "now") return later(why || w("notInserted_declined"));
    // Time passed while the model thought: the run may have stopped, or filled up.
    const now = this.running(projectId);
    const nowGate = now ? insertGate(now, from, pending().filter((a) => "ticket" in a).length) : "halted";
    if (nowGate) return later(gateWord(nowGate));
    arrive({ ticket: insertedTicket(item, from, why, configOf(item, this.rules(projectId), undefined)), why, fromKey: from.key });
    return { outcome: "inserted", key: item.key, why };
  }

  /**
   * An agent says its ticket cannot be delivered until another has landed. The run takes its word and asks only
   * whether the wait would end without a person: if so the ticket goes back in the queue behind that one, and if not
   * the reason it stops with names it. Either way the agent is told to end its turn.
   */
  wait(projectId: string, fromKey: string, onKey: string, text: string): { waiting: boolean; on: string; note: string } {
    const shift = this.running(projectId);
    const from = shift?.tickets.find((t) => t.key === fromKey.toUpperCase());
    const unheld = `do not change other tickets. Do what does not need ${onKey} and, if it is still open, say in your report that ${fromKey} waits on it and why`;
    if (!shift || !from) throw new Error(`No auto run is working on ${fromKey}: ${unheld}`);
    // Its first wait took effect and the agent did not end its turn.
    if (from.state === "queued" && from.waited) throw new Error(`${from.key} is back in the run's queue already: end your turn now and do nothing more on it. If it needs ${onKey} as well, say so as you end`);
    if (this.home.items.get(projectId, from.itemId)?.status === "cancelled") throw new Error(`${from.key} was cancelled: end your turn now and do nothing more on it`);
    if (from.state !== "running") throw new Error(`${from.key} is not at work in this run: ${unheld}${from.state === "delivered" && from.merge !== "merged" ? `. It counts as delivered and may be merged as it stands: if it must not land before ${onKey}, say that first` : ""}`);
    const upstream = this.home.items.getByKey(projectId, onKey.toUpperCase());
    if (!upstream) throw new Error(`${onKey} is not on the backlog: file it with report_finding first, and pass the key it returns`);
    if (upstream.id === from.itemId) throw new Error("A ticket cannot wait on itself");
    if (upstream.status === "done") return { waiting: false, on: upstream.key, note: `${upstream.key} is done already: bring your branch up to date with the default branch and go on.` };
    if (upstream.status === "cancelled") throw new Error(`${upstream.key} was cancelled, so nothing will land from it: go on without it, or say what you need with report_finding`);
    const pending = this.arrivals.get(projectId) ?? [];
    // What triage just let in joins at the next pass, the same one this reaches.
    const tickets = [...shift.tickets, ...pending.flatMap((a) => ("ticket" in a ? [a.ticket] : []))];
    const on: WaitOn = {
      itemId: upstream.id,
      key: upstream.key,
      elsewhere: (upstream.status === "doing" || upstream.status === "verifying") && !tickets.some((t) => t.itemId === upstream.id),
      cycle: this.dependsOn(projectId, upstream.id, from.itemId)
    };
    const refused = cannotWait({ ...shift, tickets }, from, on);
    if (!refused) this.home.items.addRelation(projectId, upstream.id, from.itemId, "ai:night-shift");
    this.arrivals.set(projectId, [...pending, { wait: { itemId: from.itemId, on, text: text.trim(), refused } }]);
    this.kick(0);
    if (refused) return { waiting: false, on: upstream.key, note: `The run cannot wait for ${upstream.key} by itself: ${REFUSED_TO_AGENT[refused]}. The person will be shown that this ticket waits on ${upstream.key}. End your turn now, and do not work around it.` };
    return { waiting: true, on: upstream.key, note: `Recorded: ${upstream.key} blocks ${from.key}. End your turn now and do nothing more on this ticket. The run continues this conversation once ${upstream.key} has merged.` };
  }

  /** Whether one ticket waits on another, directly or through others, as the backlog has it. */
  private dependsOn(projectId: string, itemId: string, onId: string): boolean {
    const seen = new Set<string>();
    const walk = [itemId];
    while (walk.length) {
      const id = walk.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const blockers = this.home.items.get(projectId, id)?.blockedBy ?? [];
      if (blockers.includes(onId)) return true;
      walk.push(...blockers);
    }
    return false;
  }

  private async duplicateOf(projectId: string, input: { title: string; body: string }): Promise<{ id: string; key: string; title: string } | null> {
    const exact = this.titled(projectId, input.title);
    if (exact) return exact;
    const tools = this.home.get("tools");
    const similar = (await tools?.execute("find_similar", { title: input.title, body: input.body }, { by: "ai:night-shift", projectId }).catch(() => null)) as { verdict?: string; matches?: { id: string }[] } | null | undefined;
    if (similar?.verdict !== "duplicate" || !similar.matches?.[0]) return null;
    const match = this.home.items.get(projectId, similar.matches[0].id);
    return match && match.status !== "done" && match.status !== "cancelled" ? match : null;
  }

  /** Lets what was reported since the last pass into the run, and says so. */
  private arrive(shift: NightShift, now: number): NightShift {
    const arrivals = this.arrivals.get(shift.projectId);
    if (!arrivals?.length) return shift;
    this.arrivals.delete(shift.projectId);
    let next = shift;
    const steps: ShiftStep[] = [];
    for (const arrival of arrivals) {
      if ("edit" in arrival) {
        const applied = applyEdit(next, arrival.edit, now);
        next = applied.shift;
        steps.push(...applied.steps);
        for (const ticket of applied.stopping) this.stopAgent(shift.projectId, ticket);
      } else if ("verdict" in arrival) {
        const ruled = this.rule(next, arrival.verdict);
        steps.push(...stepsBetween(next, ruled, now));
        next = ruled;
      } else if ("late" in arrival) {
        const { itemId, threadId, sessionId, branch } = arrival.late;
        next = { ...next, tickets: next.tickets.map((t) => (t.itemId === itemId && t.state !== "skipped" ? { ...t, threadId: threadId ?? t.threadId, sessionId: threadId ? undefined : sessionId, branch: branch || t.branch } : t)) };
      } else if ("wait" in arrival) {
        const { itemId, on, text } = arrival.wait;
        const ticket = next.tickets.find((t) => t.itemId === itemId);
        // It delivered or stopped in the meantime: what it does now says more than what it said then.
        if (ticket?.state !== "running") continue;
        const refused = arrival.wait.refused ?? cannotWait(next, ticket, on);
        const waits = refused ? { ...ticket, waitRefused: { key: on.key, reason: refused, text } } : parked(ticket, on, text, now);
        next = { ...next, tickets: next.tickets.map((t) => (t.itemId === itemId ? waits : t)) };
        if (!refused) steps.push({ at: now, kind: "waits", itemId, key: ticket.key, title: ticket.title, why: { kind: "waits-on", key: on.key, text } });
      } else if ("checked" in arrival || "goalWord" in arrival) {
        const settled = "checked" in arrival ? this.afterCheck(next, arrival.checked, now) : this.afterWord(next, arrival.goalWord, now);
        next = settled.shift;
        steps.push(...settled.steps);
      } else if ("ticket" in arrival) {
        next = { ...next, tickets: [...next.tickets, arrival.ticket] };
        steps.push({ at: now, kind: "inserted", itemId: arrival.ticket.itemId, key: arrival.ticket.key, title: arrival.ticket.title, why: { kind: "found", fromKey: arrival.fromKey, text: arrival.why } });
      } else {
        const { finding } = arrival;
        next = { ...next, found: [...(next.found ?? []), finding] };
        steps.push({ at: now, kind: finding.duplicate ? "duplicate" : "found", itemId: finding.itemId, key: finding.key, title: finding.title, why: { kind: "found", fromKey: finding.fromKey, text: finding.why } });
      }
    }
    next = { ...next, steps: [...(next.steps ?? []), ...steps].slice(-MAX_STEPS) };
    this.save(next);
    this.tell(next, steps);
    return next;
  }

  /** Whether someone not paired with this computer asked for what the calling run does: what a run works on goes as the person's own. */
  private byUnpaired(inv: ToolInvocation): boolean {
    return !!inv.run && this.home.agent.store.unpairedAsked(inv.run.projectId, inv.run.id);
  }

  /**
   * Whether nobody need be there to have said what a call says they did. While a run goes anywhere, or an agent it
   * set going is still there, that is every call from outside Tomrade: an agent can make itself look like the person's own
   * terminal, and can end the run, so nothing tells the two apart. Later its conversation still tells it, not the ticket it
   * holds now.
   */
  private unattended(projectId: string, call: Origin): boolean {
    if (call.run && this.home.agent.store.personSpokeIn(call.run.projectId, call.run.id)) return false;
    if (!call.run && this.going.size) return true;
    const { codeLink, db } = this.home;
    if (codeLink.threadsBehind(call).some((thread) => this.agentsOf(thread.projectId).has(thread.threadId))) return true;
    if (!call.run && db.openIds().some((of) => [...this.agentsOf(of)].some((threadId) => codeLink.isAtWork(of, threadId)))) return true;
    const at = call.run?.projectId;
    if (!at || !this.going.has(at)) return false;
    const working = codeLink.callerOf(projectId, call, null)?.working ?? [];
    return !!this.running(at)?.tickets.some((ticket) => working.includes(ticket.itemId));
  }

  /** Whether a shift going anywhere wants the computer kept awake. */
  wantsAwake(): boolean {
    return [...this.going].some((projectId) => this.running(projectId)?.settings.keepAwake);
  }

  /**
   * Where a run's agents work, and which: terminal panes, where the person can watch them and step in, unless
   * sessions are asked for; Start's last agent, unless the run names one or it cannot go where the run goes.
   */
  private runsAs(parsed: z.output<typeof NightShiftInput>): { mode: ShiftMode; engine?: string; options?: Record<string, unknown>; permissionMode?: string } {
    const mode = parsed.mode ?? "terminal";
    const remembered = parsed.engine ? null : this.home.codeLink.startDefaults();
    const kept = remembered?.engine && (mode !== "terminal" || this.home.agent.engineOf(remembered.engine)?.terminal?.mode !== "none") ? remembered : null;
    const engine = parsed.engine ?? kept?.engine;
    const options = parsed.options ?? kept?.options;
    const permissionMode = mode === "run" ? (parsed.permissionMode ?? kept?.permissionMode) : undefined;
    return { mode, ...(engine ? { engine } : {}), ...(options ? { options } : {}), ...(permissionMode ? { permissionMode } : {}) };
  }

  /** A run in the words the person answers: which tickets, and everything that decides how they go. */
  private describe(projectId: string, parsed: z.output<typeof NightShiftInput>, tickets: ShiftTicket[]): { config: string[]; text: string } {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const { mode, engine, permissionMode: permission } = this.runsAs(parsed);
    const config = [
      ...(parsed.goal ? [w("configGoal", { goal: plain(parsed.goal) }), parsed.maxRounds ? w("configRounds", { n: parsed.maxRounds }) : w("configNoRounds")] : []),
      w(mode === "terminal" ? "whereTerminal" : "whereRun"),
      w("configAgent", { agent: engine ? this.engineTitle(engine) : w("configAgentDefault") }),
      ...(permission ? [w("configPermission", { mode: permission })] : []),
      w("configLimits", { at: parsed.concurrency, hours: Math.round((parsed.maxMinutes / 60) * 10) / 10 }),
      w(parsed.autoMerge ? "configMerge" : "configNoMerge"),
      ...(parsed.approver === "model" ? [w("configApprover")] : []),
      ...(parsed.maxUsd !== null ? [w("configBudget", { amount: parsed.maxUsd })] : [])
    ];
    const lines = tickets.map((t) => `- ${t.key} ${t.title}`);
    return { config, text: [w("askStart", { n: tickets.length }), ...lines, "", config.join(" · ")].join("\n") };
  }

  /** Checks what `start` would, so an ask that cannot run says so now. */
  private checked(projectId: string, input: NightShiftInput): { parsed: z.output<typeof NightShiftInput>; tickets: ShiftTicket[] } {
    if (!this.home.db.has(projectId)) throw new Error("That project is not open on this machine");
    if (this.running(projectId)) throw new Error("An auto run is already going in this project: change its plan with edit_night_shift, or stop it and wait for it to end");
    const parsed = NightShiftInput.parse(input);
    const rules = this.rules(projectId);
    const taken = [...new Set(parsed.itemIds)].map((id) => this.take(projectId, id, rules, parsed.nodes[id]));
    const problems = taken.filter((t) => typeof t === "string");
    if (problems.length) throw new Error(`A night shift cannot take these: ${problems.join("; ")}`);
    return { parsed, tickets: taken.filter((t) => typeof t !== "string") };
  }

  /** The run an agent asked for, put to the person. It replaces any earlier ask, whose yes no longer counts. */
  propose(projectId: string, input: NightShiftInput, now = Date.now(), overheard = false): ShiftProposal {
    const { parsed, tickets } = this.checked(projectId, input);
    this.dropProposal(projectId);
    const view: ShiftProposal = { id: randomUUID(), projectId, tickets: tickets.map(({ itemId, key, title }) => ({ itemId, key, title })), ...this.describe(projectId, parsed, tickets), expiresAt: now + PROPOSAL_MS };
    const w = NIGHT_SHIFT_WORDS(this.locale());
    this.put(view, (at) => this.start(projectId, input, at, overheard), { title: w("proposalTitle"), yes: w("askYes"), started: w("proposalStarted"), declined: w("proposalDeclined") });
    return view;
  }

  /** A session's change to the run going, put to the person because their word on it cannot be taken as given. */
  private proposeChange(projectId: string, shiftId: string, lines: string[], make: () => void, now = Date.now(), own?: { about: "goal" | "rewrite"; until: number; no: () => void }): ShiftProposal {
    this.dropProposal(projectId);
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const view: ShiftProposal = { id: randomUUID(), projectId, tickets: [], config: [], change: { shiftId, lines, ...(own?.about === "rewrite" ? { rewrite: true } : {}) }, text: [w(own ? (own.about === "goal" ? "askGoal" : "askRewrite") : "askEdit"), ...lines].join("\n"), expiresAt: own?.until ?? now + PROPOSAL_MS };
    const say = own?.about === "rewrite"
      ? { title: w("rewriteTitle"), yes: w("rewriteYes"), no: w("rewriteNo"), started: w("rewriteTaken"), declined: w("rewriteDeclined") }
      : { title: w(own ? "goalAsksTitle" : "changeTitle"), yes: w("editYes"), started: w("changeMade"), declined: w("changeDeclined") };
    this.put(view, () => (make(), this.current(projectId)), say, own?.no);
    return view;
  }

  /** Holds what the person was shown until they answer it, and lets it be answered wherever they are. */
  private put(view: ShiftProposal, go: (now: number) => NightShiftView | null, say: { title: string; yes: string; no?: string; started: string; declined: string }, no?: () => void): void {
    const { projectId } = view;
    const timer = setTimeout(() => this.dropProposal(projectId, view.id), Math.max(0, view.expiresAt - Date.now()));
    timer.unref?.();
    this.proposals.set(projectId, { view, go, ...(no ? { no } : {}), timer });
    this.home.emit("nightShift/changed", projectId);
    const answer = (yes: boolean) => {
      this.decide(projectId, view.id, yes);
      return yes ? say.started : say.declined;
    };
    this.home.emit("nightShift/proposed", view, { title: say.title, yes: say.yes, no: say.no ?? NIGHT_SHIFT_WORDS(this.locale())("askNo"), answer });
  }

  /** A change to a run that has ended since is no longer anyone's to answer, nor is a start while another run goes. */
  proposal(projectId: string): ShiftProposal | null {
    const view = this.proposals.get(projectId)?.view ?? null;
    const going = this.running(projectId)?.id;
    return view && going !== view.change?.shiftId ? null : view;
  }

  private dropProposal(projectId: string, id?: string): void {
    const held = this.proposals.get(projectId);
    if (!held || (id && held.view.id !== id)) return;
    clearTimeout(held.timer);
    this.proposals.delete(projectId);
    this.home.emit("nightShift/changed", projectId);
  }

  /** The person's answer to the ask they were shown, and only that one. */
  decide(projectId: string, id: string, yes: boolean, now = Date.now()): NightShiftView | null {
    const held = this.proposals.get(projectId);
    if (!held || held.view.id !== id || held.view.expiresAt <= now) throw new Error(NIGHT_SHIFT_WORDS(this.locale())("proposalGone"));
    this.dropProposal(projectId);
    if (yes) return held.go(now);
    held.no?.();
    return null;
  }

  /** A ticket as a run takes it, or why it cannot, in the person's language. */
  private take(projectId: string, id: string, rules: readonly WorkRule[], manual: NodeConfig | undefined): ShiftTicket | string {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const item = this.home.items.get(projectId, id);
    if (!item) return w("takeGone", { id });
    if (item.kind !== "ticket") return w("takeEpic", { key: item.key });
    if (!OPEN_TO_START.has(item.status)) return w("takeStatus", { key: item.key, status: item.status });
    // Start would put a second prompt into the session already on it.
    if (this.home.codeLink.store.sessions(projectId, { itemId: item.id, live: true }).some((s) => s.state === "running" || s.state === "waiting")) return w("takeBusy", { key: item.key });
    return { itemId: item.id, key: item.key, title: item.title, state: "queued", why: null, threadId: null, branch: null, startedAt: null, nudgedAt: null, resumes: 0, limitedUntil: null, merge: "none", mergeAt: null, mergeWaits: 0, conflictRetried: false, ...configOf(item, rules, manual) };
  }

  /**
   * The person changes a run while it goes. All of it is checked here, so a refusal changes nothing, and it reaches
   * the run through the next pass, so it cannot race one. Whatever moved in between is left as it stands, and said.
   */
  edit(projectId: string, id: string, input: NightShiftEdit): NightShiftView {
    this.accept(projectId, this.checkedEdit(projectId, id, input).change);
    return this.view(this.running(projectId)!);
  }

  private accept(projectId: string, change: ShiftEdit): void {
    if (!change.add.length && !change.remove.length && !change.retry?.length && change.goal === undefined && !Object.keys(change.nodes).length) return;
    this.arrivals.set(projectId, [...(this.arrivals.get(projectId) ?? []), { edit: change }]);
    this.kick(0);
  }

  /** The run with what the next pass lets in already there: one busy with a start or a merge can hold a change for a while. */
  private expected(shift: NightShift): NightShift {
    const now = Date.now();
    return (this.arrivals.get(shift.projectId) ?? []).reduce((next, arrival) => {
      if ("edit" in arrival) return applyEdit(next, arrival.edit, now).shift;
      return "ticket" in arrival && !next.tickets.some((t) => t.itemId === arrival.ticket.itemId) ? { ...next, tickets: [...next.tickets, arrival.ticket] } : next;
    }, shift);
  }

  /** Checks what `edit` would, so a change that cannot be made is refused before the person is asked about it. */
  private checkedEdit(projectId: string, id: string, input: NightShiftEdit): { shift: NightShift; change: ShiftEdit } {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const going = this.running(projectId);
    if (!going || going.id !== id) throw new Error(w("editEnded"));
    if (going.halt) throw new Error(w("editHalted"));
    const shift = this.expected(going);
    const parsed = NightShiftEdit.parse(input);
    const inRun = new Map(shift.tickets.map((t) => [t.itemId, t]));
    const rules = this.rules(projectId);
    const problems: string[] = [];
    const add: ShiftTicket[] = [];
    for (const itemId of new Set(parsed.add)) {
      const known = inRun.get(itemId);
      const taken = known ? w("takeInRun", { key: known.key }) : this.take(projectId, itemId, rules, parsed.nodes[itemId] ?? undefined);
      if (typeof taken === "string") problems.push(taken);
      else add.push(taken);
    }
    for (const { itemId, stop } of parsed.remove) {
      const ticket = inRun.get(itemId);
      // On its way out already.
      if (!ticket && going.tickets.some((t) => t.itemId === itemId)) continue;
      const refused = ticket ? cannotRemove(ticket, stop) : "settled";
      if (refused) problems.push(w(refused === "working" ? "removeWorking" : "removeSettled", { key: ticket?.key ?? this.home.items.get(projectId, itemId)?.key ?? itemId }));
    }
    const retry = [...new Set(parsed.retry)];
    const leaving = new Set(parsed.remove.map((r) => r.itemId));
    for (const itemId of retry) {
      const ticket = inRun.get(itemId);
      const refused = !ticket ? w("retryOutside", { key: this.home.items.get(projectId, itemId)?.key ?? itemId }) : leaving.has(itemId) ? w("retryLeaving", { key: ticket.key }) : this.cannotRetry(shift, ticket);
      if (refused) problems.push(refused);
    }
    const nodes = Object.fromEntries(Object.entries(parsed.nodes).filter(([itemId]) => inRun.has(itemId)));
    for (const itemId of Object.keys(nodes)) if (inRun.get(itemId)!.state !== "queued") problems.push(w("nodeBegun", { key: inRun.get(itemId)!.key }));
    if (problems.length) throw new Error(w("editRefused", { problems: problems.join("; ") }));
    return { shift, change: { add, remove: parsed.remove.filter((r) => inRun.has(r.itemId)), nodes, retry, ...(parsed.goal !== undefined ? { goal: parsed.goal } : {}) } };
  }

  /**
   * All a session's change asks for, checked against the run and the backlog as they stand, with nothing written: the
   * change in the person's words, and why they are asked first, if they are. Throws with every problem at once.
   */
  private checkedReplan(projectId: string, id: string, change: Replan, caller: Caller | null): { shift: NightShift; lines: string[]; reasons: AskFirst[] } {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const { shift, change: edit } = this.checkedEdit(projectId, id, change);
    const made = new Map(change.create.map((ticket) => [ticket.ref, ticket]));
    const inRun = new Map(shift.tickets.map((t) => [t.itemId, t]));
    const items = new Map<string, Item | null>();
    const itemOf = (itemId: string) => {
      if (!items.has(itemId)) items.set(itemId, this.home.items.get(projectId, itemId));
      return items.get(itemId) ?? null;
    };
    const named = (one: string) => (made.has(one) ? `“${plain(made.get(one)!.title)}”` : (itemOf(one)?.key ?? one));
    const problems: string[] = [];
    if (made.size !== change.create.length) problems.push(w("refTwice"));
    const titles = change.create.map((ticket) => ticket.title.toLowerCase());
    if (new Set(titles).size !== titles.length) problems.push(w("titleTwice"));
    for (const ticket of change.create) if (ticket.boardId && !contract(this.home, "boards")?.get(projectId, ticket.boardId)) problems.push(w("boardGone", { id: ticket.boardId }));
    // Looked up again as it is made: while the person read, or another call was at it, the same ticket may have been filed.
    for (const ticket of change.create) {
      const known = this.titled(projectId, ticket.title);
      if (known) problems.push(w("createKnown", { title: ticket.title, key: known.key, known: known.title }));
    }
    const leaving = new Set(change.remove.map((r) => r.itemId));
    const joining = new Set([...made.keys(), ...change.add, ...change.retry]);
    problems.push(...waitProblems(change.waits, {
      blockedBy: (one) => itemOf(one)?.blockedBy ?? [],
      open: (one) => made.has(one) || !["done", "cancelled"].includes(itemOf(one)?.status ?? "done"),
      standing: (one) => (joining.has(one) ? "queued" : leaving.has(one) || !inRun.has(one) ? "out" : inRun.get(one)!.state === "queued" ? "queued" : "begun")
    }).map(({ wait, problem }) => w(`wait_${problem}`, { ticket: named(wait.ticket), on: named(wait.on) })));
    for (const on of new Set(change.waits.filter((wait) => !itemOf(wait.ticket)?.blockedBy.includes(wait.on)).map((wait) => wait.on))) {
      const item = itemOf(on);
      if (item?.kind === "epic") problems.push(w("takeEpic", { key: item.key }));
    }
    if (problems.length) throw new Error(w("editRefused", { problems: problems.join("; ") }));

    const inbox = contract(this.home, "inbox");
    const going = [...change.add, ...change.retry];
    const stopped = edit.remove.filter((r) => inRun.get(r.itemId)?.state !== "queued");
    const reasons = askFirst({
      outside: ((change.create.length + going.length > 0 || change.goal !== undefined) && !!caller?.outside) || going.some((itemId) => { const item = itemOf(itemId); return !!item && !!inbox?.fromOutside(item); }),
      stops: stopped.length > 0,
      reaches: change.create.length + going.length + change.waits.length > 0 || change.goal !== undefined,
      unknown: !caller,
      unasked: !!caller && !caller.asked
    });
    // Whoever read an outsider's text, or may have, may also have rewritten the ticket they name, so what an agent would work from is shown.
    const text = (body: string | null | undefined) => this.startOf(body);
    const theirs = (itemId: string) => {
      const item = itemOf(itemId);
      return item && (reasons.includes("outside") || reasons.includes("unknown")) ? (this.changeIn(item) ?? text(item.body)) : "";
    };
    const lines = [
      ...(change.goal ? [w("editGoal", { goal: plain(change.goal) })] : change.goal === null ? [w("editNoGoal")] : []),
      ...change.create.map((ticket) => w("editCreates", { title: plain(ticket.title) }) + text(ticket.body)),
      ...edit.add.map((t) => w("editAdds", { key: t.key, title: plain(t.title) }) + theirs(t.itemId)),
      ...change.retry.map((itemId) => w("editRetries", { key: inRun.get(itemId)!.key, title: plain(inRun.get(itemId)!.title) }) + theirs(itemId)),
      ...change.waits.map((wait) => w("editWaits", { ticket: named(wait.ticket), on: named(wait.on) })),
      ...edit.remove.map((r) => { const t = inRun.get(r.itemId)!; return w(t.state === "queued" ? "editRemoves" : "editStops", { key: t.key, title: plain(t.title) }); })
    ];
    return { shift, lines, reasons };
  }

  /** How a ticket's description starts, as an ask shows it after the title. */
  private startOf(body: string | null | undefined): string {
    if (!body?.trim()) return "";
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const { text, more } = excerpt(body);
    return w("editText", { text }) + (more ? ` ${w("editTextMore", { n: more })}` : "");
  }

  /** What a session that had read an outsider's ticket changed in this one, for the person to read; null when none did. */
  private changeIn(item: Item): string | null {
    const was = this.home.codeLink.rewritten(item.projectId, item.id);
    if (!was) return null;
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const { added, gone, hidden } = difference(was.body, item.body ?? "");
    const unseen = hidden + (difference(was.title, item.title).hidden);
    const shown = (text: string) => {
      const long = bothEnds(text);
      return long ? `${long.head}… ${w("rewriteMore", { n: long.more })} …${long.tail}` : text;
    };
    return [
      was.title === item.title ? "" : w("rewriteWas", { title: plain(was.title) }),
      added && w("rewriteNow", { text: shown(added) }),
      gone && w("rewriteGone", { text: shown(gone) }),
      unseen ? w("rewriteHidden", { n: unseen }) : "",
      !added && !gone && !unseen && was.title === item.title ? w("rewriteLayout") : ""
    ].join("");
  }

  /** Takes the person's yes for these tickets' words, as they read now: one changed before they answer is asked about again. */
  private wordsOf(projectId: string, itemIds: readonly string[]): () => void {
    const print = (itemId: string) => { const item = this.home.items.get(projectId, itemId); return JSON.stringify([item?.title, item?.body]); };
    const shown = itemIds.map((itemId) => [itemId, print(itemId)] as const);
    return () => {
      for (const [itemId, was] of shown) if (print(itemId) === was) this.home.codeLink.takeWords(projectId, itemId);
    };
  }

  /** An open ticket of the backlog under this very title. */
  private titled(projectId: string, title: string): Item | null {
    const same = title.trim().toLowerCase();
    return this.home.items.listAll(projectId).find((item) => item.status !== "done" && item.status !== "cancelled" && item.title.trim().toLowerCase() === same) ?? null;
  }

  /** The backlog has it already: that ticket joins, not a second one. */
  private async refuseDuplicates(projectId: string, create: readonly NewTicket[]): Promise<void> {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const known = await Promise.all(create.map(async (ticket) => ({ ticket, same: await this.duplicateOf(projectId, ticket) })));
    const problems = known.flatMap(({ ticket, same }) => (same ? [w("createKnown", { title: ticket.title, key: same.key, known: same.title })] : []));
    if (problems.length) throw new Error(w("editRefused", { problems: problems.join("; ") }));
  }

  /** The kind of work and the playbook an agent's new ticket gets, as `create_item` picks them; the pick is only advice. */
  private async recommended(projectId: string, change: Replan): Promise<Replan & { create: (NewTicket & { playbookId?: string | null })[] }> {
    const create = await Promise.all(change.create.map(async (ticket) => {
      const pick = await this.home.agent.recommendPlaybook(projectId, ticket, { keywordsOnly: true }).catch(() => null);
      return { ...ticket, ...(pick ? { playbookId: pick.playbookId, workType: ticket.workType ?? pick.workType } : {}) };
    }));
    return { ...change, create };
  }

  /**
   * Makes a session's change: the new tickets, the dependencies and the edit land together or not at all. Checked again
   * here, since the run and the backlog may have moved on since it was asked for; `asked` is what the person was shown,
   * and one that needs their word is made only as they read it.
   */
  private replan(projectId: string, id: string, change: Replan & { create: (NewTicket & { playbookId?: string | null })[] }, by: Author, caller: Caller | null, asked: { lines: readonly string[]; reasons: readonly AskFirst[] }, overheard = false) {
    const { edit, result } = this.file(projectId, id, change, by, caller, asked);
    this.accept(projectId, overheard ? { ...edit, overheard: true } : edit);
    this.kick(0);
    return result;
  }

  /** The writing half of `replan`: the tickets and their dependencies are on the backlog, and the edit is the caller's to bring to the run. */
  private file(projectId: string, id: string, change: Replan & { create: (NewTicket & { playbookId?: string | null })[] }, by: Author, caller: Caller | null, asked: { lines: readonly string[]; reasons: readonly AskFirst[] }) {
    const { items } = this.home;
    const { shift, lines, reasons } = this.checkedReplan(projectId, id, change, caller);
    if (reasons.length && (!asked.reasons.length || lines.join("\n") !== asked.lines.join("\n"))) throw new Error(NIGHT_SHIFT_WORDS(this.locale())("editMoved"));
    const keyOf = (itemId: string) => items.get(projectId, itemId)?.key ?? itemId;
    const queued = new Set(shift.tickets.filter((t) => t.state === "queued").map((t) => t.itemId));
    // One that begins before the pass reaches this is left at work: the person was not asked about stopping it.
    const remove = change.remove.map((r) => ({ ...r, stop: r.stop && !queued.has(r.itemId) }));
    return this.home.db.for(projectId).transaction(() => {
      const home = [...shift.tickets.map((t) => t.itemId), ...(shift.removed ?? [])].map((itemId) => items.get(projectId, itemId)?.boardId).find((boardId) => !!boardId);
      const ids = new Map<string, string>();
      const created = change.create.map(({ ref, boardId, body, ...ticket }) => {
        const board = boardId ?? home;
        if (!board) throw new Error("edit_night_shift: say which workstream a new ticket goes in (boardId): the run's own tickets are gone");
        const item = items.create({ ...ticket, body, projectId, boardId: board, status: "todo", by });
        // Who asked could not be told, so neither can what they had read.
        if (caller?.outside ?? true) contract(this.home, "inbox")?.markOutside(item);
        ids.set(ref, item.id);
        return { ref, key: item.key, title: item.title };
      });
      const idOf = (one: string) => ids.get(one) ?? one;
      const waits = change.waits.map((wait) => ({ ticket: idOf(wait.ticket), on: idOf(wait.on) }));
      for (const on of new Set(waits.map((wait) => wait.on))) {
        const { blocks } = items.get(projectId, on)!;
        const fresh = waits.filter((wait) => wait.on === on && !blocks.includes(wait.ticket)).map((wait) => wait.ticket);
        if (fresh.length) items.update(projectId, on, { blocks: [...blocks, ...new Set(fresh)] }, by);
      }
      const joining = [...ids.values(), ...change.add];
      const leaving = new Set(remove.map((r) => r.itemId));
      const stranded = [...queued].filter((itemId) => !leaving.has(itemId) && items.get(projectId, itemId)?.blockedBy.some((on) => leaving.has(on)));
      const waiting = [...new Set([...joining, ...change.retry, ...waits.map((wait) => wait.ticket), ...stranded])];
      const stillWaitsOn = this.unworked(shift, waiting, new Set([...joining, ...change.retry]), leaving);
      return { edit: this.checkedEdit(projectId, id, { add: joining, remove, retry: change.retry, ...(change.goal !== undefined ? { goal: change.goal } : {}) }).change, result: {
        ...(change.goal !== undefined ? { goal: change.goal } : {}),
        ...(created.length ? { created } : {}),
        added: change.add.map(keyOf),
        removed: change.remove.map((r) => keyOf(r.itemId)),
        ...(change.retry.length ? { retried: change.retry.map(keyOf) } : {}),
        ...(waits.length ? { waits: waits.map((wait) => ({ ticket: keyOf(wait.ticket), on: keyOf(wait.on) })) } : {}),
        ...(stillWaitsOn.length ? { stillWaitsOn } : {})
      } };
    });
  }

  /** What tickets of the plan wait on that nobody works on, so the wait would not end by itself. */
  private unworked(shift: NightShift, waiting: readonly string[], joining: ReadonlySet<string>, leaving: ReadonlySet<string>): { ticket: string; on: string; title: string; why: string }[] {
    return waiting.flatMap((itemId) => {
      const item = this.home.items.get(shift.projectId, itemId);
      return this.openBlockers(shift, item).flatMap((blocker) => {
        const inRun = shift.tickets.find((t) => t.itemId === blocker.itemId);
        const stopped = !!inRun && (inRun.state === "failed" || inRun.state === "skipped" || inRun.state === "needs-you");
        if (joining.has(blocker.itemId) || blocker.elsewhere || (inRun && !stopped && !leaving.has(blocker.itemId))) return [];
        return [{ ticket: item!.key, on: blocker.key, title: this.home.items.get(shift.projectId, blocker.itemId)?.title ?? "", why: stopped ? "it stopped in this run: retry it, or the person takes it" : "it is outside the run and nobody works on it: add it if an agent can do it, else tell the person it is theirs" }];
      });
    });
  }

  /** Why a ticket of the run cannot go back in its queue, in the person's language; null when it can. */
  private cannotRetry(shift: NightShift, ticket: ShiftTicket): string | null {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const refused = cannotRetry(ticket);
    if (refused) return w(refused === "going" ? "retryGoing" : "retrySettled", { key: ticket.key });
    const item = this.home.items.get(shift.projectId, ticket.itemId);
    if (!item) return w("takeGone", { id: ticket.key });
    if (!RETRYABLE.has(item.status)) return w("takeStatus", { key: item.key, status: item.status });
    const session = this.sessionFacts(shift, ticket);
    if (session?.state === "running") return w("takeBusy", { key: ticket.key });
    // A prompt sent now would be taken as the answer.
    if (session?.state === "waiting" && session.asks) return w("retryAsked", { key: ticket.key });
    return null;
  }

  /** It ends with what it did: the worktree and the branch stay as they are. */
  private stopAgent(projectId: string, ticket: ShiftTicket): void {
    // A thread parked on a limit would go on by itself when the limit lifts.
    if (ticket.threadId) this.home.agent.unpark(projectId, ticket.threadId);
    for (const session of this.home.codeLink.store.sessions(projectId, { itemId: ticket.itemId, live: true })) this.endSession(projectId, session.id, ticket.key);
  }

  private endSession(projectId: string, sessionId: string, key: string): void {
    void this.home.codeLink.stopSession(projectId, sessionId).catch((err: unknown) => this.home.logger.warn(`auto run could not stop ${key}: ${errorMessage(err)}`));
  }

  /** Whether ending the session ends its agent: not in a terminal with no pane to close, nor in one the person had open. */
  private closes(session: SessionView): boolean {
    return session.mode !== "terminal" || (!!session.herdrPane && !!session.threadId);
  }

  /**
   * Ends the sessions of a run stopped at once, and says whose agent was at work. It goes by the sessions, since a
   * ticket's state may be from before its agent took up work again; one that delivered and rests is left, and so is any
   * session the run did not start.
   */
  private endAgents(shift: NightShift): Map<string, "ended" | "open"> {
    const cut = new Map<string, "ended" | "open">();
    const { projectId } = shift;
    for (const ticket of shift.tickets) {
      // Off the run, it is the person's, and so is a session they have started on it since.
      if (ticket.why?.kind === "removed") continue;
      if (ticket.threadId) this.home.agent.unpark(projectId, ticket.threadId);
      const delivered = ["verifying", "done"].includes(this.home.items.get(projectId, ticket.itemId)?.status ?? "");
      for (const session of this.home.codeLink.store.sessions(projectId, { itemId: ticket.itemId, live: true })) {
        const own = ticket.sessionId ? session.id === ticket.sessionId : ticket.threadId ? session.threadId === ticket.threadId : !!ticket.starting && ticket.startedAt !== null && session.startedAt >= ticket.startedAt;
        if (!own) {
          // The person's own, which the run was only waiting on: it goes on.
          if (ticket.state === "running" && session.state === "running" && !cut.has(ticket.itemId)) cut.set(ticket.itemId, "open");
          continue;
        }
        if (!this.closes(session)) {
          // Silent for a while it reads as idle, and may still be at work; saying it ended would only hide that.
          if (session.state === "running" || (session.state === "idle" && !delivered)) cut.set(ticket.itemId, "open");
          continue;
        }
        const atWork = session.state === "running";
        if (delivered && !atWork) continue;
        if (atWork) cut.set(ticket.itemId, "ended");
        this.endSession(projectId, session.id, ticket.key);
      }
    }
    return cut;
  }

  /** No new ticket starts; what is at work finishes, or with `now` is ended by the next pass, once a start under way has its session. */
  stop(projectId: string, id: string, now = false): NightShiftView {
    const shift = this.running(projectId);
    if (!shift || shift.id !== id) throw new Error("That night shift is not going");
    const stopped = { ...shift, halt: "stopped" as const, ...(now ? { cut: true } : {}) };
    this.save(stopped);
    this.dropCheck(projectId);
    this.kick(0);
    return this.view(stopped);
  }

  private kick(delay = this.config.settleMs): void {
    if (this.settling) clearTimeout(this.settling);
    this.settling = setTimeout(() => {
      this.settling = null;
      void this.tick();
    }, delay);
  }

  private openBlockers(shift: NightShift, item: Item | null): TicketFacts["blockers"] {
    return (item?.blockedBy ?? []).flatMap((id) => {
      const upstream = this.home.items.get(shift.projectId, id);
      if (!upstream || upstream.status === "done" || upstream.status === "cancelled") return [];
      const elsewhere = (upstream.status === "doing" || upstream.status === "verifying") && !shift.tickets.some((t) => t.itemId === id);
      return [{ itemId: id, key: upstream.key, ...(elsewhere ? { elsewhere } : {}) }];
    });
  }

  private factsOf(shift: NightShift, now: number): (itemId: string) => TicketFacts {
    const { projectId } = shift;
    const cache = new Map<string, TicketFacts>();
    const read = (ticket: ShiftTicket): TicketFacts => {
      const item = this.home.items.get(projectId, ticket.itemId);
      const blockers = this.openBlockers(shift, item);
      const parked = ticket.threadId ? this.home.agent.parked(projectId, ticket.threadId) : null;
      const interrupted = !!ticket.threadId && !!this.home.agent.store.interruptedRun(projectId, ticket.threadId);
      // A limit past its time has lifted, whether or not its timer has said so yet.
      const session = this.sessionFacts(shift, ticket);
      // The thread goes on by itself a moment after its limit lifts, or after the app opens again: until it does, it is still held.
      const held = !!parked && (parked.until > now || (parked.resume && session?.state !== "running"));
      const handover = item?.status === "verifying" && !this.home.codeLink.deliveredInGit(projectId, ticket.itemId) ? { submission: awaiting(item)?.id ?? null } : null;
      return { status: item?.status ?? null, blockers, session, parkedUntil: held ? parked!.until : null, interrupted, ...(this.home.codeLink.rewritten(projectId, ticket.itemId) ? { rewritten: true as const } : {}), outOfBalance: session?.state === "error" && looksOutOfBalance(session.summary), outage: session?.state === "error" && looksLikeOutage(session.summary), ...(handover ? { handover } : {}) };
    };
    return (itemId) => {
      const known = cache.get(itemId);
      if (known) return known;
      const facts = read(shift.tickets.find((t) => t.itemId === itemId)!);
      cache.set(itemId, facts);
      return facts;
    };
  }

  private sessionFacts(shift: NightShift, ticket: ShiftTicket): SessionFacts | null {
    if (ticket.startedAt === null) return null;
    const mine = this.home.codeLink.store.sessions(shift.projectId, { itemId: ticket.itemId }).filter((s) => s.startedAt >= shift.startedAt || s.threadId === ticket.threadId);
    const latest = mine.sort((a, b) => b.startedAt - a.startedAt)[0];
    return latest ? { state: latest.state, engine: latest.agent, headless: latest.mode === "headless", blocked: !!latest.blocked, asks: !!latest.ask, summary: latest.summary, lastEventAt: latest.lastEventAt } : null;
  }

  /** Every project's shift, one pass each; a change while one runs asks for another. */
  async tick(now = Date.now()): Promise<void> {
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = true;
    try {
      for (const projectId of [...this.going]) {
        try {
          await this.pass(projectId, now);
        } catch (err) {
          this.home.logger.warn(`night shift in ${projectId}: ${errorMessage(err)}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    if (this.again) {
      this.again = false;
      this.kick(0);
    }
  }

  private async pass(projectId: string, now: number): Promise<void> {
    const running = this.running(projectId);
    if (!running) {
      this.going.delete(projectId);
      this.arrivals.delete(projectId);
      this.dropCheck(projectId);
      return;
    }
    const shift = this.arrive(running, now);
    const spent = this.home.agent.spentOn(projectId, shift.tickets.map((t) => t.itemId), shift.startedAt);
    const cut = shift.cut ? this.endAgents(shift) : null;
    const facts = this.factsOf(shift, now);
    const { shift: next, actions } = advance({ ...shift, spentUsd: spent.usd }, cut?.size ? (itemId) => ({ ...facts(itemId), ...(cut.has(itemId) ? { cut: cut.get(itemId) } : {}) }) : facts, now);
    if (JSON.stringify(next) !== JSON.stringify(shift)) this.save(next);
    // Its thread would go on by itself when the limit lifts, in a run that has stopped. One that only tells the person so is left to.
    for (const t of next.tickets) if (t.why?.kind === "limit-left" && t.threadId && this.home.agent.parked(projectId, t.threadId)?.resume) this.home.agent.unpark(projectId, t.threadId);
    let current = next;
    for (const action of actions) {
      const acted = this.stopped(shift) ? null : await this.act(current, action, now);
      // Not carried out after all: the ticket is as it was before this pass set it going.
      current = acted ?? { ...current, tickets: current.tickets.map((t) => (t.itemId === action.itemId ? (shift.tickets.find((was) => was.itemId === t.itemId) ?? t) : t)) };
      // Pressed meanwhile, Stop has written the row, and what is written over it keeps that word.
      if (this.stopped(shift)) current = { ...current, halt: "stopped", ...(this.running(projectId)?.cut ? { cut: true } : {}) };
      // Which session each came to is kept at once: the next start may take minutes, and the app may close under it.
      if (action.kind === "start") this.save(current);
    }
    const steps = stepsBetween(shift, current, now);
    if (steps.length) current = { ...current, steps: [...(current.steps ?? []), ...steps].slice(-MAX_STEPS) };
    if (current !== next) this.save(current);
    if (steps.length) this.tell(current, steps);
    this.followGoal(current);
    this.followAsks(current);
    if (current.status === "ended") {
      this.going.delete(projectId);
      this.home.emit("nightShift/changed", projectId);
      this.home.emit("nightShift/ended", this.view(current));
      void this.brief(current).catch((err) => this.home.logger.warn(`night shift report in ${projectId}: ${errorMessage(err)}`));
    } else if (current !== next) this.kick(0);
  }

  /** The check of the run's goal goes on beside the passes, once the run is at rest, and goes when the run has moved on from it. */
  private followGoal(shift: NightShift): void {
    if (shift.status === "running" && !shift.halt && shift.goal?.checking) this.checkGoal(shift);
    else this.dropCheck(shift.projectId);
  }

  /**
   * What the run itself waits on the person's word for: what its goal would add, or tickets in its queue whose words
   * they have yet to read. Asked as soon as it is known, not when the ticket's turn comes, for they may be gone by then.
   */
  private followAsks(shift: NightShift): void {
    const { projectId } = shift;
    const going = shift.status === "running" && !shift.halt;
    const goal = going ? shift.goal?.asked : undefined;
    const waiting = going && !goal ? shift.tickets.filter((t) => unbegun(t) && this.home.codeLink.rewritten(projectId, t.itemId)).flatMap((t) => this.home.items.get(projectId, t.itemId) ?? []) : [];
    const held = this.proposals.get(projectId);
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const lines = goal?.lines ?? (waiting.length ? [w("rewriteWhy"), ...waiting.map((item) => `${item.key} ${plain(item.title)}${this.changeIn(item) ?? ""}`)] : undefined);
    if (held?.no && held.view.change?.lines.join("\n") !== lines?.join("\n")) this.dropProposal(projectId, held.view.id);
    // An answer on its way to the next pass is not asked for again, and another ask is answered first.
    if (!lines || this.arrivals.get(projectId)?.length || this.proposals.has(projectId)) return;
    if (!goal) {
      const shown = waiting.map((item) => item.id);
      const no = () => {
        const run = this.running(projectId);
        // One that began meanwhile, or a run that starts nothing more, has nothing left to refuse.
        const remove = run?.id === shift.id && !run.halt ? run.tickets.filter((t) => shown.includes(t.itemId) && unbegun(t)).map((t) => ({ itemId: t.itemId, stop: t.state !== "queued" })) : [];
        if (remove.length) this.edit(projectId, shift.id, { remove });
      };
      this.proposeChange(projectId, shift.id, lines, this.wordsOf(projectId, shown), Date.now(), { about: "rewrite", until: shift.deadlineAt, no });
      return;
    }
    const word = (yes: boolean) => {
      this.arrivals.set(projectId, [...(this.arrivals.get(projectId) ?? []), { goalWord: { lines, yes } }]);
      this.kick(0);
    };
    this.proposeChange(projectId, shift.id, lines, () => word(true), Date.now(), { about: "goal", until: shift.deadlineAt, no: () => word(false) });
  }

  private dropCheck(projectId: string): void {
    this.checking.get(projectId)?.stop.abort();
    this.checking.delete(projectId);
  }

  /** Asks the run's model about the goal, once for the run as it stands and outside the pass; the answer comes back as an arrival. */
  private checkGoal(shift: NightShift): void {
    const { projectId } = shift;
    const mark = goalMark(shift);
    if (this.checking.get(projectId)?.mark === mark) return;
    this.dropCheck(projectId);
    const stop = new AbortController();
    this.checking.set(projectId, { mark, stop });
    void this.weighGoal(shift, stop.signal)
      .catch((err: unknown) => {
        if (!stop.signal.aborted) this.home.logger.warn(`auto run goal: ${errorMessage(err)}`);
        return null;
      })
      .then((answer) => {
        if (this.checking.get(projectId)?.stop !== stop) return;
        this.checking.delete(projectId);
        this.arrivals.set(projectId, [...(this.arrivals.get(projectId) ?? []), { checked: { mark, answer } }]);
        this.kick(0);
      });
  }

  /** The goal against what the run delivered, and what it would add; nothing is written here. */
  private async weighGoal(shift: NightShift, signal: AbortSignal): Promise<GoalAnswer | null> {
    const { projectId } = shift;
    const { items, codeLink } = this.home;
    const goal = shift.goal!;
    const llm = this.home.get("llm");
    const worker = llm ? await llm.worker().catch(() => null) : null;
    if (!llm || !worker?.ok) return null;
    const view = this.view(shift);
    const deliveries = await this.deliveries(view, signal);
    const judgements = new Map([...deliveries].flatMap(([itemId, d]) => (d.judgement ? [[itemId, d.judgement] as const] : [])));
    const inRun = new Set(shift.tickets.map((t) => t.itemId));
    const inbox = contract(this.home, "inbox");
    // An outsider's ticket nobody took in says nothing here, nor one rewritten after reading such a ticket: its title could steer the check.
    const beside = items.listAll(projectId).filter((item) => item.kind === "ticket" && !inRun.has(item.id) && !inbox?.fromOutside(item) && !codeLink.rewritten(projectId, item.id)).sort((a, b) => b.updatedAt - a.updatedAt);
    const takenOff = new Set(shift.removed);
    const over = (item: Item): ClosedTicket["how"] | null => (item.status === "done" || item.status === "cancelled" ? item.status : takenOff.has(item.id) ? "taken off this run by the person" : null);
    const open = beside.filter((item) => !over(item)).map((item) => ({ ...item, waitsOn: this.openBlockers(shift, item).map((b) => b.key) }));
    const closed = beside.flatMap(({ key, title, ...item }) => { const how = over({ key, title, ...item }); return how ? [{ key, title, how }] : []; }).sort((a, b) => Number(a.how === "done") - Number(b.how === "done"));
    const material = view.tickets.map((t) => ({
      key: t.key,
      title: t.title,
      state: t.state,
      // The run shows a cancelled ticket as not started, which would read as work still to do.
      note: items.get(projectId, t.itemId)?.status === "cancelled" ? "cancelled: the person does not want it" : t.note,
      merged: t.state === "done",
      round: t.forGoal?.round ?? null,
      body: items.get(projectId, t.itemId)?.body ?? null,
      said: this.saidOn(projectId, t.itemId),
      delivery: deliveries.get(t.itemId)
    }));
    const reply = await llm.completeJson(GoalReply, { system: goalSystem(languageName(this.locale())), user: goalUser(goal, material, open, closed, briefTold(this.home.memory, projectId)), maxTokens: 6000, timeoutMs: PLAN_TIMEOUT_MS, signal, purpose: "night-shift", ...this.defaultAgent() });
    const { why } = reply;
    const answer = (verdict: GoalVerdict, plan: Partial<GoalPlan> = {}): GoalAnswer => ({ verdict, judgements, plan: { create: [], add: [], waits: [], why, person: reply.person, left: [], ...plan } });
    if (reply.met) return answer(reply.person.length ? "person" : "met");
    if (!reply.tickets.length && !reply.add.length) return answer(reply.person.length ? "person" : "stuck");
    const named = (key: string) => items.getByKey(projectId, key.toUpperCase());
    if (goal.rounds >= (shift.settings.maxRounds ?? DEFAULT_MAX_ROUNDS)) return answer("rounds", { left: [...reply.tickets.map((t) => t.title), ...reply.add.map((key) => { const item = named(key); return item ? `${item.key} ${item.title}` : key; })] });
    const plan = await this.goalPlan(shift, reply, named);
    if (!plan.create.length && !plan.add.length) return answer(reply.person.length + plan.person.length ? "person" : "stuck", { person: [...reply.person, ...plan.person], left: plan.left });
    return answer("more", { ...plan, person: [...reply.person, ...plan.person] });
  }

  /**
   * What the model would add, as the run can take it: nothing the backlog has already, nothing a rule leaves out or the
   * person has turned down, and nothing that would start before what it waits on, or never. What a ticket waits on is
   * never brought in for it: the model left that one out, and it may be the person's.
   */
  private async goalPlan(shift: NightShift, reply: GoalReply, named: (key: string) => Item | null | undefined): Promise<Omit<GoalPlan, "why">> {
    const { projectId } = shift;
    const { items } = this.home;
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const rules = this.rules(projectId);
    const person = new Set<string>();
    const left = new Set<string>();
    const inRun = new Map(shift.tickets.map((t) => [t.itemId, t]));
    const nameOf = (item: Item) => `${item.key} ${item.title}`;
    const declined = (title: string) => !!shift.goal?.declined?.some((no) => sameTitle(no, title));
    const over = (item: Item) => item.status === "done" || item.status === "cancelled";
    const add = new Set<string>();
    const join = (item: Item): void => {
      if (add.has(item.id)) return;
      const rule = ruleFor(rules, item);
      const taken = item.status === "todo" || item.status === "backlog" ? this.take(projectId, item.id, rules, undefined) : w("takeStatus", { key: item.key, status: item.status });
      if (rule?.then.skip) person.add(`${nameOf(item)}: ${w("ruleSkipped", { name: rule.name })}`);
      else if (shift.removed?.includes(item.id)) left.add(w("goalTakenOff", { ticket: nameOf(item) }));
      else if (declined(item.title)) left.add(w("goalTurnedDown", { ticket: nameOf(item) }));
      else if (typeof taken === "string") left.add(taken);
      else add.add(item.id);
    };
    // More than a round takes, so one that must stay out leaves room for the next, and no more than can be weighed at once.
    for (const [at, key] of reply.add.entries()) {
      const item = named(key);
      if (!item || inRun.has(item.id)) continue;
      if (at < 4 * ROUND_TICKETS) join(item);
      else left.add(nameOf(item));
    }

    /** Each ref the reply uses, as an id or the ref of a ticket to file. What does not stand cannot be waited on. */
    const stands = new Map<string, string>();
    const wanted: NewTicket[] = [];
    const all = items.listAll(projectId);
    for (const { ref, title, body, workType } of reply.tickets) {
      const twin = wanted.find((made) => sameTitle(made.title, title));
      if (stands.has(ref)) left.add(title);
      else if (twin) stands.set(ref, twin.ref);
      if (twin || stands.has(ref)) continue;
      const same = all.filter((item) => sameTitle(item.title, title));
      // What was done before this run may be needed again, such as a release's notes; the model was shown that it is done.
      const known = same.find((item) => inRun.has(item.id)) ?? same.find((item) => !over(item)) ?? same.find((item) => item.status === "cancelled" || item.updatedAt >= shift.startedAt);
      const gone = known ? null : shift.tickets.find((t) => sameTitle(t.title, title) && !items.get(projectId, t.itemId));
      if (gone) left.add(w("goalDeleted", { ticket: `${gone.key} ${gone.title}` }));
      else if (!known && declined(title)) left.add(w("goalTurnedDown", { ticket: title }));
      if (gone || (!known && declined(title))) continue;
      const found = known ? null : await this.duplicateOf(projectId, { title, body });
      const item = known ?? (found ? items.get(projectId, found.id) : null);
      if (!item) {
        wanted.push({ ref, title, body, ...(workType ? { workType } : {}) });
        stands.set(ref, ref);
        continue;
      }
      if (over(item)) left.add(w(item.status === "done" ? "goalDone" : "goalCancelled", { ticket: nameOf(item) }));
      else if (inRun.has(item.id)) left.add(nameOf(item));
      else join(item);
      if (item.status !== "cancelled") stands.set(ref, item.id);
    }
    // The rules read each ticket as it would be filed, its kind of work included.
    const create = (await this.recommended(projectId, { create: wanted, add: [], waits: [], remove: [], retry: [] })).create.flatMap((made) => {
      const ticket = { ...made, workType: made.workType ?? ("coding" as const) };
      const rule = ruleFor(rules, { title: ticket.title, labels: [], workType: ticket.workType, priority: 0 } as unknown as Item);
      if (rule?.then.skip) person.add(`${ticket.title}: ${w("ruleSkipped", { name: rule.name })}`);
      return rule?.then.skip ? [] : [{ ...ticket, body: `${ticket.body}\n\n${w("goalBody")}` }];
    });

    const waits = reply.waits.map((wait) => ({ from: stands.get(wait.ticket) ?? named(wait.ticket)?.id ?? null, on: stands.get(wait.on) ?? named(wait.on)?.id ?? null }));
    const joins = (one: string) => add.has(one) || create.some((made) => made.ref === one);
    const waitsOf = (one: string) => [...(items.get(projectId, one)?.blockedBy ?? []).filter((id) => items.get(projectId, id)), ...waits.filter((wait) => wait.from === one && wait.on !== one).map((wait) => wait.on)];
    const factsOf = this.factsOf(shift, Date.now());
    /** Whether a wait on this would end without anyone being asked to start it. */
    const lands = (on: string | null, seen: readonly string[] = []): boolean => {
      if (on && joins(on)) return true;
      const item = on ? items.get(projectId, on) : null;
      if (!item) return false;
      if (over(item)) return true;
      if (item.kind === "epic" || seen.includes(item.id)) return false;
      const mine = inRun.get(item.id);
      if (!mine) return item.status === "doing" || item.status === "verifying";
      if (mine.state === "queued") return waitsOf(item.id).every((id) => lands(id, [...seen, item.id]));
      return begunLands(mine, factsOf(item.id), shift.settings, shift.halt);
    };
    const drop = (one: string) => {
      const at = create.findIndex((made) => made.ref === one);
      if (at >= 0) left.add(create.splice(at, 1)[0]!.title);
      else if (add.delete(one)) left.add(nameOf(items.get(projectId, one)!));
    };
    const joining = () => [...add, ...create.map((made) => made.ref)];
    // One that could not start stays out, and so does what waits on it: filed, it would only use up a round. Past what a round takes, the last goes first, and none that another waits on.
    for (;;) {
      const now = joining();
      const early = now.find((one) => !waitsOf(one).every((on) => lands(on)));
      const spare = now.length > ROUND_TICKETS ? ([...now].reverse().find((one) => !now.some((other) => other !== one && waitsOf(other).includes(one))) ?? now.at(-1)) : undefined;
      const out = early ?? spare;
      if (!out) break;
      drop(out);
    }
    const holds = waits.flatMap((wait) => (wait.from && wait.on && wait.from !== wait.on && joins(wait.from) && items.get(projectId, wait.on)?.kind !== "epic" ? [{ ticket: wait.from, on: wait.on }] : []));
    const bad = new Set(waitProblems(holds, {
      blockedBy: (one) => items.get(projectId, one)?.blockedBy ?? [],
      open: (one) => joins(one) || !["done", "cancelled"].includes(items.get(projectId, one)?.status ?? "done"),
      standing: () => "queued"
    }).map(({ wait }) => wait));
    return { create, add: [...add], waits: holds.filter((wait) => !bad.has(wait)), person: [...person], left: [...left] };
  }

  /** What the check of the goal came to, for the run it was made on; one that has moved on is checked again. */
  private afterCheck(shift: NightShift, { mark, answer }: { mark: string; answer: GoalAnswer | null }, now: number): { shift: NightShift; steps: ShiftStep[] } {
    if (!shift.goal || shift.halt) return { shift, steps: [] };
    const goal = { ...shift.goal, looks: shift.goal.looks + 1 };
    if (goalMark(shift) !== mark) return { shift: { ...shift, goal }, steps: [] };
    if (!answer) return { shift: { ...shift, goal: concluded(goal, "unjudged", { why: NIGHT_SHIFT_WORDS(this.locale())("goalNoModel"), person: [], left: [] }, now) }, steps: [] };
    const { verdict, plan, judgements } = answer;
    // What is merged stays as it was judged; a delivery may still change, so the report reads it again.
    const seen = { ...shift, goal, tickets: shift.tickets.map((t) => { const judgement = judgements.get(t.itemId); return judgement && t.state === "done" ? { ...t, judgement } : t; }) };
    if (verdict !== "more") return { shift: { ...seen, goal: concluded(goal, verdict, plan, now) }, steps: [] };
    return this.replenish(seen, plan, null, now);
  }

  /** The person's word on what the goal would add, for the lines they were shown and no other. */
  private afterWord(shift: NightShift, { lines, yes }: { lines: string[]; yes: boolean }, now: number): { shift: NightShift; steps: ShiftStep[] } {
    const asked = shift.goal?.asked;
    if (!asked || asked.lines.join("\n") !== lines.join("\n")) return { shift, steps: [] };
    if (yes && !shift.halt) return this.replenish(shift, asked, asked, now);
    // Stopped after their yes: nothing joins any more, and the report says what the check found.
    if (yes) return { shift: { ...shift, goal: { ...atWork(shift.goal!), checks: [...shift.goal!.checks, { at: now, verdict: "more", why: asked.why, added: [], person: asked.person, left: [...asked.left, ...asked.names] }] } }, steps: [] };
    const goal = concluded(shift.goal!, "declined", { ...asked, left: asked.names }, now);
    const titles = [...asked.create.map((made) => made.title), ...asked.add.flatMap((id) => this.home.items.get(shift.projectId, id)?.title ?? [])];
    return { shift: { ...shift, goal: { ...goal, declined: [...(goal.declined ?? []), ...titles] } }, steps: [] };
  }

  /**
   * One round: what the goal lacks is filed and joins the run in the same pass, or, where an outsider's text would reach
   * an agent, is put to the person first. `agreed` is what they said yes to, and it holds only for what they read.
   */
  private replenish(shift: NightShift, plan: GoalPlan, agreed: Pick<GoalAsk, "lines" | "seen"> | null, now: number): { shift: NightShift; steps: ShiftStep[] } {
    const { projectId } = shift;
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const goal = shift.goal!;
    const { codeLink } = this.home;
    const caller: Caller = { working: [], started: false, asked: true, outside: this.heldOutside(shift) || plan.add.some((id) => codeLink.heardOutsider(projectId, id)) || [...plan.add, ...shift.tickets.map((t) => t.itemId)].some((id) => codeLink.rewritten(projectId, id)) };
    const change = { create: plan.create, add: plan.add, waits: plan.waits, remove: [], retry: [] };
    const adding = plan.add.map((id) => this.home.items.get(projectId, id));
    const names = [...plan.create.map((made) => made.title), ...adding.flatMap((item) => (item ? [`${item.key} ${item.title}`] : []))];
    // The lines show the start of a ticket's text; the yes is to all of it.
    const seen = createHash("sha256").update(JSON.stringify(adding.map((item) => [item?.id, item?.title, item?.body]))).digest("hex");
    try {
      const { lines: changes, reasons } = this.checkedReplan(projectId, shift.id, change, caller);
      const lines = [...reasons.map((reason) => w(`askFirst_${reason}`)), w("goalLacks", { why: plain(plan.why) }), ...changes];
      if (reasons.length && (agreed?.lines.join("\n") !== lines.join("\n") || agreed.seen !== seen)) {
        const { create, add, waits, why, person, left } = plan;
        const { slipped: _slipped, ...rest } = atWork(goal);
        return { shift: { ...shift, goal: { ...rest, asked: { create, add, waits, why, person, left, lines, seen, names } } }, steps: [] };
      }
      const { edit } = this.file(projectId, shift.id, change, "ai:night-shift", caller, { lines: changes, reasons });
      // Their yes was to the text of each ticket it adds.
      if (agreed) for (const itemId of plan.add) codeLink.takeWords(projectId, itemId);
      const applied = applyEdit(shift, edit, now);
      const round = goal.rounds + 1;
      const joined = new Set(edit.add.map((t) => t.itemId));
      const check: GoalCheck = { at: now, verdict: "more", why: plan.why, added: edit.add.map(({ itemId, key, title }) => ({ itemId, key, title })), person: plan.person, left: plan.left };
      return {
        shift: { ...applied.shift, tickets: applied.shift.tickets.map((t) => (joined.has(t.itemId) ? { ...t, forGoal: { round, why: plan.why } } : t)), goal: { text: goal.text, rounds: round, looks: goal.looks, checks: [...goal.checks, check], ...(goal.declined ? { declined: goal.declined } : {}) } },
        steps: applied.steps.map((step) => ({ ...step, kind: "goal" as const, why: { kind: "goal" as const, text: plan.why } }))
      };
    } catch (err) {
      // The backlog moved on since the check, or while the person read. Nothing was filed; it is checked again as things stand, once.
      this.home.logger.warn(`auto run goal: ${errorMessage(err)}`);
      const next = goal.slipped ? concluded(goal, "stuck", { ...plan, left: [...plan.left, ...names] }, now) : { ...atWork(goal), slipped: true as const };
      return { shift: { ...shift, goal: next }, steps: [] };
    }
  }

  /** Whether an outsider's words may be in what the run's agents were given or read, and so in what a check of their work says. */
  private heldOutside(shift: NightShift): boolean {
    const inbox = contract(this.home, "inbox");
    if (!inbox) return false;
    return [...shift.tickets.map((t) => t.itemId), ...(shift.removed ?? [])].some((itemId) => {
      const item = this.home.items.get(shift.projectId, itemId);
      return !item || inbox.fromOutside(item) || this.home.codeLink.heardOutsider(shift.projectId, itemId);
    });
  }

  /** Tickets a run never reached are counted in the report; one message each would say nothing more. */
  private tell(shift: NightShift, steps: ShiftStep[]): void {
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const view = this.view(shift);
    // A delivery waiting to be accepted, or at its review gate, stops the run only where a ticket not begun waits on it.
    const holdsUp = (itemId: string) => shift.tickets.some((t) => t.state === "queued" && this.home.items.get(shift.projectId, t.itemId)?.blockedBy.includes(itemId));
    const stops = (step: ShiftStep) => isStuck(step.kind) || ((step.kind === "awaits-you" || step.kind === "gate") && holdsUp(step.itemId));
    const told = steps.filter((step) => step.kind !== "skipped" && (shift.settings.notify !== "stuck" || stops(step)));
    const notices = told.map((step) => {
      const word = w(`step_${step.kind}`);
      const note = this.note(step.why);
      return { key: `${shift.id}:${step.itemId}:${step.kind}:${step.at}`, title: `${step.key} ${step.title}`, body: note ? `${word}: ${note}` : word, itemId: step.itemId, kind: step.kind };
    });
    const stuck = steps.some(stops) ? { title: w("stuckTitle"), body: w("stuckBody", { attention: view.counts["needs-you"] + view.counts.failed + view.awaitsYou, done: view.counts.delivered + view.counts.done, total: shift.tickets.length }) } : null;
    this.home.emit("nightShift/step", view, notices, stuck);
  }

  /** What a ticket's agent said, as a model may be shown it; nothing when it cannot be read, which costs no report. */
  private saidOn(projectId: string, itemId: string): AgentWords | null {
    try {
      return agentWords(this.home.codeLink.review.lastWords(projectId, itemId));
    } catch (err) {
      this.home.logger.warn(`reading what an agent said last failed: ${errorMessage(err)}`);
      return null;
    }
  }

  /** One model call per delivery, all at once and within one deadline, and a report that stands without any of them. */
  private async deliveries(shift: NightShiftView, signal?: AbortSignal): Promise<Map<string, Delivery>> {
    const { codeLink, items } = this.home;
    const llm = shift.settings.judge ? this.home.get("llm") : null;
    const worker = llm ? await llm.worker().catch(() => null) : null;
    const deadline = AbortSignal.any([AbortSignal.timeout(JUDGING_MS), ...(signal ? [signal] : [])]);
    const delivered = shift.tickets.filter((t) => t.state === "delivered" || t.state === "done");
    const judged = await Promise.all(
      delivered.map(async (ticket): Promise<[string, Delivery]> => {
        const prUrl = codeLink.store.links(shift.projectId, ticket.itemId).find((l) => l.prUrl)?.prUrl ?? null;
        const diff = await codeLink.deliveryDiff(shift.projectId, ticket.itemId).catch(() => null);
        // What the model saw when it ruled on the delivery is the judgement; it is not asked twice.
        let judgement: Judgement | null = ticket.judgement ?? null;
        if (!judgement && llm && worker?.ok && diff) {
          const item = items.get(shift.projectId, ticket.itemId);
          judgement = await llm
            .completeJson(Judgement, { system: judgeSystem(languageName(this.locale())), user: judgeUser({ key: ticket.key, title: ticket.title, body: item?.body ?? null }, this.saidOn(shift.projectId, ticket.itemId), diff), maxTokens: 2000, timeoutMs: 120_000, signal: deadline, purpose: "night-shift", ...this.defaultAgent() })
            .catch((err: unknown) => {
              this.home.logger.warn(`night shift report on ${ticket.key}: ${deadline.aborted ? "not judged in time" : errorMessage(err)}`);
              return null;
            });
        }
        return [ticket.itemId, { prUrl, stat: diff?.stat ?? null, lines: diff?.lines ?? null, judgement }];
      })
    );
    return new Map(judged);
  }

  /** What the shift's runs cost by ticket and by agent; the report leaves the section out when nothing ran in the app. */
  private spend(shift: NightShift): BriefSpend {
    const { tickets, engines } = this.home.agent.spendByTicket(shift.projectId, shift.tickets.map((t) => t.itemId), shift.startedAt);
    const line = (t: { costUsd: number | null; runs: number; costUnknownRuns: number }): SpendLine => ({ usd: t.costUsd, runs: t.runs, unpriced: t.costUnknownRuns });
    return {
      tickets: new Map([...tickets].map(([itemId, s]) => [itemId, line(s.totals)])),
      agents: engines.map((e) => ({ title: e.title, ...line(e) }))
    };
  }

  /** Writes the morning report into the project's Files and tells the person; returns where it went. */
  async brief(shift: NightShift): Promise<string | null> {
    const view = this.view(shift);
    const w = NIGHT_SHIFT_WORDS(this.locale());
    const ended = new Date(shift.endedAt ?? Date.now());
    const pad = (n: number) => String(n).padStart(2, "0");
    const day = `${ended.getFullYear()}-${pad(ended.getMonth() + 1)}-${pad(ended.getDate())}`;
    const stamp = `${day} ${pad(ended.getHours())}-${pad(ended.getMinutes())}`;
    const body = renderBrief(view, await this.deliveries(view), w, day, this.spend(shift));
    const files = this.home.get("files");
    let briefPath: string | null = null;
    if (files) {
      briefPath = `${w("folder")}/${stamp}.md`;
      await files.write(shift.projectId, briefPath, body, { message: w("title", { date: day }) });
      this.save({ ...shift, briefPath });
    }
    const notice = { title: w("notifyTitle"), body: [w("notifyBody", { review: view.counts.delivered, merged: view.counts.done, attention: view.counts["needs-you"] + view.counts.failed }), ...(view.goal ? [w(view.goal.outcome === "met" ? "notifyGoalMet" : "notifyGoalOpen")] : [])].join(" · ") };
    this.home.get("alerts")?.notify(notice);
    this.home.emit("nightShift/briefed", { ...view, briefPath }, notice);
    return briefPath;
  }

  /** The person pressed Stop since the pass that holds `shift` read it: `stop` writes the row while a pass waits on a start or a merge. */
  private stopped(shift: NightShift): boolean {
    return shift.halt !== "stopped" && this.running(shift.projectId)?.halt === "stopped";
  }

  /** Null when the person stopped the run before the action took effect. */
  private async act(shift: NightShift, action: Action, now: number): Promise<NightShift | null> {
    const ticket = shift.tickets.find((t) => t.itemId === action.itemId)!;
    if (action.kind === "merge") return this.merge(shift, ticket, now);
    // Rewritten since this pass looked, while it was busy with others: the next one holds it.
    if ((action.kind === "start" || (action.kind === "continue" && !ticket.threadId)) && this.home.codeLink.rewritten(shift.projectId, ticket.itemId)) return null;
    if (action.kind === "approve") {
      this.judge(shift.projectId, ticket);
      return shift;
    }
    if (action.kind === "switch") return this.switchEngine(shift, ticket, now);
    const { how, engineLost } = await this.how(shift, ticket);
    if (this.stopped(shift)) return null;
    // Only a ticket with a conversation has anything to carry on from.
    const waited = ticket.waited && ticket.waited.at >= (ticket.retriedAt ?? 0) ? ticket.waited : null;
    const again = !ticket.threadId ? "" : waited ? `${waitedLine(waited.key)}\n\n` : ticket.retriedAt ? `${retryLine}\n\n` : "";
    // One an outage kept from starting has no conversation yet, and is told what any new one is.
    return this.launch(shift, ticket, action.kind === "start" || !ticket.threadId ? { ...how, message: `${again}${reportLine(ticket.key)}\n${waitLine(ticket.key)}` } : how, now, engineLost ? { engineLost } : {});
  }

  /**
   * The agent stopped on quota, so the next one takes the ticket where it stands: the same thread, branch and worktree,
   * with a session of its own. A ticket no agent is left for stays as `outOfEngines` says.
   */
  private async switchEngine(shift: NightShift, ticket: ShiftTicket, now: number): Promise<NightShift | null> {
    const { projectId } = shift;
    const onThread = this.home.codeLink.store.sessions(projectId, { itemId: ticket.itemId }).filter((s) => s.threadId === ticket.threadId);
    const from = onThread[0]?.agent ?? settingsFor(shift.settings, ticket).engine ?? "";
    const cause = ticket.limit?.cause === "balance" ? "balance" : "limit";
    const replace = (next: ShiftTicket): ShiftTicket[] => shift.tickets.map((t) => (t.itemId === ticket.itemId ? next : t));
    const capability = this.home.items.get(projectId, ticket.itemId)?.workType === "general" ? "general" : "code";
    const to = await this.home.codeLink.nextEngine(triedEngines(ticket, from), { capability, terminal: settingsFor(shift.settings, ticket).mode === "terminal" }).catch(() => null);
    if (this.stopped(shift)) return null;
    if (!to) {
      const next = outOfEngines(ticket, from);
      return { ...shift, tickets: replace(next), failStreak: shift.failStreak + (next.state === "needs-you" ? 1 : 0) };
    }
    const { limit: _over, ...rest } = ticket;
    const moved: ShiftTicket = { ...rest, state: "running", why: null, limitedUntil: null, nudgedAt: now, switches: [...(ticket.switches ?? []), { from, to, cause, at: now }] };
    // Its thread must not go on by itself when the limit lifts, nor its old agent be told to.
    if (ticket.threadId) this.home.agent.unpark(projectId, ticket.threadId);
    for (const session of onThread) await this.home.codeLink.stopSession(projectId, session.id);
    // Ahead of Start, which leaves a thread with an open question on its engine: nobody is there to answer it.
    if (ticket.threadId && this.home.agent.store.thread(projectId, ticket.threadId)) this.home.agent.setEngine(projectId, ticket.threadId, to);
    const { how } = await this.how(shift, moved);
    return this.launch({ ...shift, tickets: replace(moved) }, moved, { ...how, message: `${takeOverLine(this.engineTitle(from), cause, ticket.said)}\n\n${reportLine(ticket.key)}` }, now);
  }

  private async launch(shift: NightShift, ticket: ShiftTicket, opts: StartOptions, now: number, fields: Partial<ShiftTicket> = {}): Promise<NightShift> {
    const heard = ({ starting: _starting, ...t }: ShiftTicket): ShiftTicket => t;
    const patch = (more: Partial<ShiftTicket>): NightShift => ({ ...shift, tickets: shift.tickets.map((t) => (t.itemId === ticket.itemId ? { ...heard(t), ...more } : t)) });
    const refused = (text: string): NightShift => {
      const down = looksLikeOutage(text) ? outage(heard(ticket), text, now) : null;
      return down?.state === "limited" ? patch(down) : failTicket(patch({}), ticket.itemId, { kind: "gate", text });
    };
    // With nobody there to ask, work does not begin without the rules it is to go by.
    if (this.home.memory.deliver({ projectId: shift.projectId }, "ticket").some((section) => section.kind === "rule" && section.unread)) return refused(NIGHT_SHIFT_WORDS(this.locale())("rulesUnread"));
    try {
      const result = await this.home.codeLink.start(shift.projectId, ticket.itemId, { ...opts, ...(ticket.switches?.length ? { remember: false as const } : {}), ...(shift.overheard ? { overheard: true as const } : {}), late: (late) => this.cameLate(shift, ticket, late) });
      if (result.ok) return patch({ threadId: result.threadId ?? ticket.threadId, sessionId: result.threadId ? undefined : result.sessionId, branch: result.branch || ticket.branch, ...fields });
      // Something filed a dependency since the look: it waits like any other blocked ticket.
      // So does one another conversation is at work on, until that is done.
      if (result.gate === "blocked" || result.gate === "busy") return patch({ state: "queued", startedAt: null, nudgedAt: null });
      return refused(result.message);
    } catch (err) {
      return refused(errorMessage(err));
    }
  }

  /** A start given up on brought its agent up after all. The run takes note of it; one stopped at once meanwhile has nothing else to end it. */
  private cameLate(shift: NightShift, ticket: ShiftTicket, late: StartResult): void {
    if (!late.ok) return;
    const { projectId } = shift;
    this.noteAgent(projectId, late.threadId);
    if (this.running(projectId)?.id === shift.id) {
      this.arrivals.set(projectId, [...(this.arrivals.get(projectId) ?? []), { late: { itemId: ticket.itemId, threadId: late.threadId, sessionId: late.sessionId, branch: late.branch } }]);
      this.kick(0);
      return;
    }
    const session = this.home.codeLink.store.session(projectId, late.sessionId);
    if (session && this.closes(session) && this.list(projectId).find((s) => s.id === shift.id)?.cut) this.endSession(projectId, session.id, ticket.key);
  }

  /** How to start or go on with a ticket. An agent its config names that cannot run costs the node its config, not the ticket. */
  private async how(shift: NightShift, ticket: ShiftTicket): Promise<{ how: Omit<TicketSettings, "autoMerge" | "whenLimited" | "approver">; engineLost: string | null }> {
    // An agent it moved to was picked as able just now, and falling back would be to the one that stopped.
    const wanted = ticket.switches?.length ? undefined : ticket.config?.engine;
    const ready = wanted ? await this.home.agent.engineViews().then((views) => !!views.find((e) => e.id === wanted)?.ok).catch(() => false) : true;
    const config = ready ? ticket : { config: { ...ticket.config, engine: undefined, options: undefined, permissionMode: undefined } };
    const { autoMerge: _autoMerge, whenLimited: _whenLimited, approver: _approver, ...how } = settingsFor(shift.settings, { ...config, ...(ticket.switches ? { switches: ticket.switches } : {}) });
    return { how, engineLost: ready ? null : wanted! };
  }

  /**
   * Asks the run's model about a delivery with no pull request, once per submission and outside the pass, which
   * must not wait on a model. The answer comes back as an arrival, so only a pass acts on it.
   */
  private judge(projectId: string, ticket: ShiftTicket): void {
    const item = this.home.items.get(projectId, ticket.itemId);
    const submission = item ? awaiting(item) : null;
    if (!item || !submission) return;
    const asked = `${projectId}:${submission.id}`;
    if (this.judging.has(asked)) return;
    this.judging.add(asked);
    void this.judgement(projectId, item, submission)
      .catch((err: unknown) => {
        this.home.logger.warn(`auto run verdict on ${item.key}: ${errorMessage(err)}`);
        return null;
      })
      .then((judgement) => {
        this.judging.delete(asked);
        this.arrivals.set(projectId, [...(this.arrivals.get(projectId) ?? []), { verdict: { itemId: item.id, submission: submission.id, judgement } }]);
        this.kick(0);
      });
  }

  private async judgement(projectId: string, item: Item, submission: DeliverySubmission): Promise<Judgement | null> {
    const llm = this.home.get("llm");
    const worker = llm ? await llm.worker().catch(() => null) : null;
    if (!llm || !worker?.ok) return null;
    const user = approveUser({ key: item.key, title: item.title, body: item.body }, submission.report, await this.handedIn(projectId, item, submission));
    return llm.completeJson(Judgement, { system: approveSystem(languageName(this.locale())), user, maxTokens: 2000, timeoutMs: 120_000, purpose: "night-shift", ...this.defaultAgent() });
  }

  /** The files a submission names, as text and within what one prompt can carry. One that cannot be read is said to be so, never left out. */
  private async handedIn(projectId: string, item: Item, submission: DeliverySubmission): Promise<HandoverFile[]> {
    const files = this.home.get("files");
    const out: HandoverFile[] = [];
    let room = HANDOVER_CHARS;
    for (const id of submission.artifactIds) {
      const resource = item.evidence.resources.find((r) => r.id === id);
      if (!resource) continue;
      const content = files ? await files.readVersion(projectId, resource.file).catch(() => null) : null;
      const text = content?.encoding === "utf8" ? content.body.slice(0, room) : null;
      room -= text?.length ?? 0;
      out.push({ name: resource.name, text, truncated: !!content && text !== null && (content.truncated || text.length < content.body.length) });
    }
    return out;
  }

  /**
   * The model's verdict, acted on by the pass: accepted in the run's name when every criterion is shown met at low
   * risk, else left to the person with why. A delivery that moved on while the model read is left as it now stands.
   */
  private rule(shift: NightShift, verdict: Verdict): NightShift {
    const ticket = shift.tickets.find((t) => t.itemId === verdict.itemId);
    const item = this.home.items.get(shift.projectId, verdict.itemId);
    if (!ticket || ticket.state !== "delivered" || !item || item.status !== "verifying" || awaiting(item)?.id !== verdict.submission) return shift;
    const judged = { judged: verdict.submission, ...(verdict.judgement ? { judgement: verdict.judgement } : {}) };
    const patch = (fields: Partial<ShiftTicket>): NightShift => ({ ...shift, tickets: shift.tickets.map((t) => (t.itemId === ticket.itemId ? { ...t, ...judged, ...fields } : t)) });
    const left = leftToPerson(verdict.judgement);
    if (left) return patch({ approval: "person", why: { kind: left } });
    try {
      const w = NIGHT_SHIFT_WORDS(this.locale());
      const comment = [w("acceptedComment"), ...verdict.judgement!.criteria.map((c) => `- ${c.text}: ${c.evidence}`)].join("\n");
      this.home.items.reviewDelivery(shift.projectId, item.id, { submissionId: verdict.submission, decision: "accepted", comment }, item.version, "ai:night-shift");
      return patch({ approval: "accepted", why: null });
    } catch (err) {
      this.home.logger.warn(`auto run could not accept ${ticket.key}: ${errorMessage(err)}`);
      return patch({ approval: "person", why: { kind: "accept-yours" } });
    }
  }

  private async merge(shift: NightShift, ticket: ShiftTicket, now: number): Promise<NightShift | null> {
    const patch = (fields: Partial<ShiftTicket>): NightShift => ({ ...shift, tickets: shift.tickets.map((t) => (t.itemId === ticket.itemId ? { ...t, ...fields } : t)) });
    const refuse = (why: Why) => patch({ merge: "refused", mergeAt: null, why, dirtyTold: undefined });
    try {
      const { checks, head, unread, early } = await this.home.codeLink.prStanding(shift.projectId, ticket.itemId);
      if (this.stopped(shift)) return null;
      const looks = head && head !== ticket.mergeHead ? { mergeHead: head, mergeWaits: 0, reviewWaits: 0, reviewQueued: 0 } : { mergeWaits: ticket.mergeWaits, reviewWaits: ticket.reviewWaits ?? 0, reviewQueued: ticket.reviewQueued ?? 0 };
      const lookAgain = (spent: "checks-timeout" | "checks-unknown" | "review-timeout" = "checks-timeout", inMs = MERGE_WAIT_MS, count: "mergeWaits" | "reviewWaits" | "reviewQueued" = "mergeWaits") =>
        looks[count] >= (count === "reviewQueued" ? REVIEW_QUEUE_WAITS : MERGE_WAITS) ? refuse({ kind: spent }) : patch({ ...looks, merge: "waiting", mergeAt: now + inMs, why: null, [count]: looks[count] + 1 });
      if (checks === "failed") return refuse({ kind: "checks-failed" });
      if (unread) return lookAgain("checks-unknown");
      if (checks === "unknown") return refuse({ kind: "checks-unknown" });
      if (checks === "pending") return lookAgain();
      if (early) return lookAgain("checks-timeout", LISTED_WAIT_MS);
      const review = await this.home.get("changeReview")?.standing(shift.projectId, ticket.itemId, head);
      if (this.stopped(shift)) return null;
      if (review?.state === "waiting") return lookAgain("review-timeout", MERGE_WAIT_MS, review.queued ? "reviewQueued" : "reviewWaits");
      if (review?.state === "errors") return refuse({ kind: "review-errors", n: review.errors });
      if (review?.state === "unfinished") return refuse({ kind: "review-unfinished", text: review.why });
      const merged = await this.home.codeLink.merge(shift.projectId, ticket.itemId, { head: head ?? (review?.state === "clear" ? review.head : null), ...(ticket.dirtyTold ? { again: true } : {}) });
      if (merged.merged) return patch({ merge: "merged", mergeAt: null, why: null });
      // Commits pushed since have checks of their own to wait for.
      if (merged.cause === "moved") return lookAgain();
      if (merged.cause === "conflict") return await this.resolveConflict(shift, ticket, merged.message, now);
      if (merged.dirty && !shift.halt) return patch({ merge: "waiting", mergeAt: now + DIRTY_WAIT_MS, why: { kind: "merge-dirty", text: merged.message, ...merged.dirty }, dirtyTold: true });
      if (merged.dirty && ticket.dirtyTold) return patch({ merge: "refused", mergeAt: null, why: { kind: "merge-refused", text: merged.message } });
      return refuse({ kind: "merge-refused", text: merged.message });
    } catch (err) {
      return refuse({ kind: "merge-refused", text: errorMessage(err) });
    }
  }

  /** One trip back to its agent, in the place the shift runs; what depends on the ticket keeps waiting meanwhile. */
  private async resolveConflict(shift: NightShift, ticket: ShiftTicket, message: string, now: number): Promise<NightShift> {
    // A conflict is news, whatever held the merge up before.
    const patch = (fields: Partial<ShiftTicket>): ShiftTicket[] => shift.tickets.map((t) => (t.itemId === ticket.itemId ? { ...t, dirtyTold: undefined, ...fields } : t));
    const unresolved = (): NightShift => ({ ...shift, failStreak: shift.failStreak + 1, tickets: patch({ state: "needs-you", merge: "refused", mergeAt: null, conflictRetried: true, why: { kind: "conflict-unresolved" } }) });
    if (ticket.conflictRetried) return unresolved();
    const { how } = await this.how(shift, ticket);
    // A shift past its limits spends nothing more on it.
    if (shift.halt || this.stopped(shift)) return { ...shift, tickets: patch({ merge: "refused", mergeAt: null, why: { kind: "merge-conflict", text: message } }) };
    const entry = await this.home.codeLink.resolveMerge(shift.projectId, ticket.itemId, null, how, { late: (late) => this.cameLate(shift, ticket, late) }).catch(() => null);
    if (!entry?.ok) return unresolved();
    return { ...shift, tickets: patch({ state: "running", why: null, merge: "none", mergeAt: null, mergeWaits: 0, reviewWaits: 0, reviewQueued: 0, conflictRetried: true, nudgedAt: now, threadId: entry.threadId ?? ticket.threadId }) };
  }

  private registerTools(ctx: Context): void {
    ctx.tools.kit("night-shift", "an auto run: reach a goal by working through its tickets unattended, in dependency order, and change the plan while it goes");
    const keyToId = (projectId: string, key: string): string => {
      const item = ctx.items.getByKey(projectId, key.toUpperCase());
      if (!item) throw new Error(`no ticket ${key} in this project`);
      return item.id;
    };
    ctx.tools.register(
      defineTool({
        name: "plan_night_shift",
        kit: "night-shift",
        title: "Plan an auto run",
        readOnly: true,
        description: "What an auto run of this project's backlog would take: the tickets suggested, those left out and why, dependencies the backlog lacks, and how many to run at once. Show the person this before asking to start. It covers the whole backlog: for a goal, keep to the tickets the goal needs and what they wait on.",
        input: z.object({ projectId: z.string().optional() }),
        execute: async (args, inv) => {
          const plan = await this.plan(requireProjectId("plan_night_shift", args.projectId, inv));
          return { analyzed: plan.analyzed, why: plan.why, summary: plan.summary, suggested: plan.nodes.filter((n) => n.suggested).map((n) => n.key), leftOut: plan.nodes.filter((n) => !n.suggested && n.why).map((n) => ({ key: n.key, why: n.why })), dependencies: plan.proposed.map((e) => ({ before: e.fromKey, after: e.toKey, why: e.why })), concurrency: plan.concurrency, concurrencyWhy: plan.concurrencyWhy };
        }
      })
    );
    ctx.tools.register(
      defineTool({
        name: "start_night_shift",
        kit: "night-shift",
        title: "Ask to start an auto run",
        description:
          "Asks the person to start an auto run: this does not start one by itself, and you cannot answer for them. They see the tickets and settings and press Start, in the app or their direct chat. Calling again replaces the ask. Pass goal whenever the user stated one: with nothing left to do, the run's model checks it against what was delivered, files what is missing and goes on, until it is reached, needs the user or meets a limit. Once started it works through these tickets unattended, each with its own coding agent on its own branch, in dependency order, within the limits given. A ticket starts only when nothing it waits on is open. Upstream tickets must merge before what depends on them can start, so a chain runs only with autoMerge; without it the dependants are left waiting, not failed. autoMerge merges a delivery only once its pull request's checks pass and, where the person has agents review each delivery, once that review is over without errors. A delivery with no pull request (a document, general work) has nothing to merge: the person accepts it, and what depends on it waits for that; with approver set to model, the run's model accepts it when it can see every acceptance criterion met at low risk, and leaves anything else to the person. Before you ask, think through what these tickets depend on: open tickets they wait on, recorded (get_item lists blockedBy) or not (plan_night_shift names dependencies the backlog lacks), and work the goal needs that no ticket describes yet (create_item). Record each dependency that is missing: update_item on the ticket that comes first, with blocks set to everything it already blocks plus the one that waits (the list is replaced). The order of keys alone holds no ticket back. Put every one an agent can do into keys as well, ahead of what needs it: a ticket waiting on work outside the run never starts. Tell the person which ones need them instead. One run goes per project: when one is going, change its plan with edit_night_shift.",
        input: z.object({
          keys: z.array(z.string().min(1)).min(1).max(50).describe('Ticket keys in the order to try them, e.g. ["TOM-42", "TOM-43"]'),
          where: z.enum(["terminal", "session"]).optional().describe("terminal: each agent in a pane of the Terminal window. session: background sessions in the assistant panel. Absent: terminal, which is the default."),
          engine: z.string().min(1).optional().describe("The coding agent's engine id; absent goes as Start last went"),
          permissionMode: z.string().min(1).optional().describe("Sessions only. A mode that asks before acting stalls the ticket until morning."),
          concurrency: z.number().int().min(1).max(8).optional().describe("Tickets at work at once; 2 by default. plan_night_shift suggests a number"),
          maxHours: z.number().min(0.1).max(24).optional().describe("No new ticket starts after this long; 8 by default"),
          maxUsd: z.number().positive().optional().describe("No new ticket starts past this spend. Terminal agents report no cost, so it cannot hold them."),
          goal: z.string().trim().max(GOAL_CHARS).optional().describe("What the user wants reached, in their words, with how to tell that it is"),
          maxRounds: z.number().int().min(0).max(10).optional().describe("How many times the goal may add tickets; 3 by default, 0 only checks it"),
          maxFailures: z.number().int().min(1).max(20).optional().describe("Failures in a row before no new ticket starts; 3 by default"),
          autoMerge: z.boolean().optional().describe("Only when the user said so: merge each delivery once its checks pass"),
          whenLimited: z.enum(["switch", "wait"]).optional().describe("When an agent runs out of quota: switch to the next available agent (the default), or wait for it to recover"),
          approver: z.enum(["person", "model"]).optional().describe("Who accepts a delivery with no pull request. person (the default): the run waits for them. model: only when the user said so."),
          projectId: z.string().optional()
        }),
        execute: async (args, inv) => {
          const projectId = requireProjectId("start_night_shift", args.projectId, inv);
          const input: NightShiftInput = {
            itemIds: args.keys.map((key) => keyToId(projectId, key)),
            ...(args.where ? { mode: args.where === "terminal" ? ("terminal" as const) : ("run" as const) } : {}),
            ...(args.engine ? { engine: args.engine } : {}),
            ...(args.permissionMode ? { permissionMode: args.permissionMode } : {}),
            ...(args.concurrency ? { concurrency: args.concurrency } : {}),
            ...(args.maxHours ? { maxMinutes: Math.round(args.maxHours * 60) } : {}),
            ...(args.maxUsd ? { maxUsd: args.maxUsd } : {}),
            ...(args.goal ? { goal: args.goal } : {}),
            ...(args.maxRounds !== undefined ? { maxRounds: args.maxRounds } : {}),
            ...(args.maxFailures ? { maxFailures: args.maxFailures } : {}),
            ...(args.autoMerge ? { autoMerge: true } : {}),
            ...(args.whenLimited ? { whenLimited: args.whenLimited } : {}),
            ...(args.approver ? { approver: args.approver } : {})
          };
          const w = NIGHT_SHIFT_WORDS(this.locale());
          const overheard = this.home.codeLink.heardByOthers(projectId, { ...inv, via: "start_night_shift" });
          // Where the run can ask, the person answers here, in the conversation; a null is a cancelled call, and starts nothing.
          // Not from someone who is not paired: which agent runs, on what, and how freely, is the person's to say.
          if (inv.ask && !this.byUnpaired(inv)) {
            const { parsed, tickets } = this.checked(projectId, input);
            const { text } = this.describe(projectId, parsed, tickets);
            if ((await inv.ask(text, [w("askYes"), w("askNo")])) !== w("askYes")) return { started: false, why: "The person said no. Nothing started." };
            if (this.byUnpaired(inv)) return NOT_THEIRS("started");
            return { started: true, shift: this.start(projectId, input, Date.now(), overheard) };
          }
          const proposal = this.propose(projectId, input, Date.now(), overheard);
          return { started: false, awaiting: "the person", asked: proposal.text, expiresAt: new Date(proposal.expiresAt).toISOString(), note: "Nothing has started and you cannot start it: tell the person it waits for their Start, in the app or in their direct chat. If they want anything different, call this again; that replaces what they were asked." };
        }
      })
    );
    ctx.tools.register(
      defineTool({
        name: "edit_night_shift",
        kit: "night-shift",
        title: "Change the auto run's plan",
        description:
          "Changes the plan of the auto run going now, in one call and all or nothing: files new tickets (create) and puts them in the run, adds ones that exist (add), records what waits on what (waits), takes tickets off (remove), puts stopped ones back in the queue (retry), says what the run is for (goal). This is how something new the person wants reaches a run. First look: find_similar for tickets that cover it, get_item and night_shift_status for what they depend on. Then pass everything the goal needs, with each open ticket it waits on that an agent can do; order alone holds nothing back, only waits does. The change is made at once; tell the person what changed, and which tickets need them (stillWaitsOn names those outside the run). The person is asked first, and you cannot answer for them, when a ticket carries an outsider's text, when an agent at work would stop, or when their word cannot be seen. A ticket not begun leaves quietly; one at work leaves only with stop, which keeps its branch; a settled one stays as the run's record. retry is for a ticket that stopped short of a delivery: it keeps its branch and conversation and goes on once nothing it waits on is open, so \"restart A once B is done\" is one call: retry A, add B unless it is in the run, waits A on B. Stop the run and ask for a new one only when hardly a ticket of the plan stays, or the run's own settings (where it runs, the agent, the limits, merging) must change.",
        input: z.object({
          create: z.array(z.object({
            ref: z.string().trim().min(1).max(40).describe('A name for it within this call, for waits, e.g. "api"'),
            title: z.string().trim().min(1).max(200),
            body: z.string().trim().min(1).max(20_000).describe("The outcome and its acceptance criteria: all its agent has to go on"),
            workType: z.enum(["coding", "general"]).optional(),
            priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
            boardId: z.string().min(1).optional().describe("Its workstream; absent, that of the run's first ticket")
          })).max(20).optional().describe("Tickets to file and put in the run; none that the backlog already has"),
          add: z.array(z.string().min(1)).max(50).optional().describe('Keys of tickets to join the run, e.g. ["TOM-44"]'),
          waits: z.array(z.object({
            ticket: z.string().trim().min(1).describe("The one that waits: a ref, or the key of a ticket of the run not begun"),
            on: z.string().trim().min(1).describe("The one that must land first: a ref or a key")
          })).max(100).optional().describe("Dependencies to record, beside those the tickets have"),
          remove: z.array(z.string().min(1)).max(50).optional().describe("Keys of tickets to take off the plan"),
          retry: z.array(z.string().min(1)).max(50).optional().describe("Keys of tickets of this run that stopped, to put back in its queue"),
          stop: z.boolean().optional().describe("Only when the user said so: end the agent at work on a ticket being removed"),
          goal: z.string().trim().max(GOAL_CHARS).optional().describe("What the run is for, when the user changed that: the whole of it, replacing the earlier goal (night_shift_status shows it). Empty ends the goal, only on the user's word"),
          projectId: z.string().optional()
        }),
        execute: async (args, inv) => {
          const projectId = requireProjectId("edit_night_shift", args.projectId, inv);
          const shift = this.running(projectId);
          if (!shift) throw new Error("No auto run is going in this project: ask to start one with start_night_shift");
          const caller = this.home.codeLink.callerOf(projectId, inv, args);
          const own = caller?.working.find((itemId) => caller.started || shift.tickets.some((t) => t.itemId === itemId));
          if (own) throw new Error(`edit_night_shift: this session works on ${this.home.items.get(projectId, own)?.key ?? "a ticket"}, so it does not change the run. When its own ticket has to wait, it calls wait_for_ticket; other work it finds goes in with report_finding.`);
          const refs = new Set((args.create ?? []).map((made) => made.ref));
          const change: Replan = {
            create: args.create ?? [],
            add: (args.add ?? []).map((key) => keyToId(projectId, key)),
            waits: (args.waits ?? []).map((wait) => ({ ticket: refs.has(wait.ticket) ? wait.ticket : keyToId(projectId, wait.ticket), on: refs.has(wait.on) ? wait.on : keyToId(projectId, wait.on) })),
            remove: (args.remove ?? []).map((key) => ({ itemId: keyToId(projectId, key), stop: args.stop ?? false })),
            retry: (args.retry ?? []).map((key) => keyToId(projectId, key)),
            ...(args.goal !== undefined ? { goal: args.goal || null } : {})
          };
          if (change.goal === undefined && ![change.create, change.add, change.waits, change.remove, change.retry].some((part) => part.length)) throw new Error("edit_night_shift: name a ticket to create, to add, to remove or to retry, what waits on what, or the goal");
          const { lines, reasons } = this.checkedReplan(projectId, shift.id, change, caller);
          // Where the ask shows the tickets' text, a yes to it is a yes to that too.
          const read = reasons.includes("outside") || reasons.includes("unknown") ? this.wordsOf(projectId, [...change.add, ...change.retry]) : null;
          await this.refuseDuplicates(projectId, change.create);
          const filed = await this.recommended(projectId, change);
          const make = () => {
            const made = this.replan(projectId, shift.id, filed, inv.by, caller, { lines, reasons }, this.home.codeLink.heardByOthers(projectId, { ...inv, via: "edit_night_shift" }));
            read?.();
            return made;
          };
          // What joins the run runs as the run does, which someone who is not paired does not get to decide.
          const byUnpaired = this.byUnpaired(inv);
          if (!reasons.length && !byUnpaired) return { changed: true, ...make(), note: EDIT_NOTE };
          const w = NIGHT_SHIFT_WORDS(this.locale());
          const why = reasons.map((reason) => w(`askFirst_${reason}`));
          if (!inv.ask || byUnpaired) {
            const proposal = this.proposeChange(projectId, shift.id, [...why, ...lines], () => void make());
            return { changed: false, awaiting: "the person", asked: proposal.text, expiresAt: new Date(proposal.expiresAt).toISOString(), note: "Nothing has changed and you cannot make it so: tell the person it waits for their word, in the app or in their direct chat. If they want anything different, call this again; that replaces what they were asked." };
          }
          if ((await inv.ask([w("askEdit"), ...why, "", ...lines].join("\n"), [w("editYes"), w("askNo")])) !== w("editYes")) return { changed: false, why: "The person said no. The plan stays as it was." };
          if (this.byUnpaired(inv)) return NOT_THEIRS("changed");
          // The run moved on while they read: the change is checked again as it is made.
          return { changed: true, ...make(), note: EDIT_NOTE };
        }
      })
    );
    ctx.tools.register(
      defineTool({
        name: "report_finding",
        kit: "code",
        title: "Report a problem outside your ticket",
        description:
          "During an auto run: you found a real problem outside your own ticket. Say so here instead of fixing it. A ticket is filed unless one exists, and something other than you decides whether it joins the run. It does not change your ticket: go on with it, whatever the answer.",
        input: z.object({
          from: z.string().min(1).describe("The ticket you are working on, e.g. TOM-42"),
          title: z.string().min(1).max(200).describe("What is wrong, as a ticket title"),
          body: z.string().min(1).max(4000).describe("What you saw and where, enough for another agent to start from"),
          workType: z.enum(["coding", "general"]).optional().describe("general: no code, such as a document to write or something only a person can do"),
          projectId: z.string().optional()
        }),
        execute: (args, inv) => this.report(requireProjectId("report_finding", args.projectId, inv), args.from, { title: args.title, body: args.body, ...(args.workType ? { workType: args.workType } : {}) }, { files: this.byUnpaired(inv) })
      })
    );
    ctx.tools.register(
      defineTool({
        name: "wait_for_ticket",
        kit: "code",
        title: "Say your ticket waits on another",
        description:
          "During an auto run: your ticket cannot be delivered until another ticket has landed, because it needs that ticket's change or the two would undo each other. Say so here instead of working around it or stopping without a word. If that ticket does not exist yet, file it with report_finding first and pass the key it returns. Where the run can wait, your ticket goes back in its queue and this conversation is continued once the other has merged. Where it cannot, the person is told what your ticket waits on. End your turn right after this call either way. One wait a ticket: not for anything you can finish yourself.",
        input: z.object({
          from: z.string().min(1).describe("The ticket you are working on, e.g. TOM-42"),
          on: z.string().min(1).describe("The ticket that has to land first, e.g. TOM-57"),
          why: z.string().min(1).max(500).describe("What your ticket needs from it, in a sentence the person will read"),
          projectId: z.string().optional()
        }),
        execute: (args, inv) => this.wait(requireProjectId("wait_for_ticket", args.projectId, inv), args.from, args.on, args.why)
      })
    );
    ctx.tools.register(
      defineTool({
        name: "night_shift_status",
        kit: "night-shift",
        title: "Night shift status",
        description: "The project's night shift going now, else its last one: its goal and how each check of it came out, each ticket's state and why, what it spent, and why it stopped.",
        input: z.object({ projectId: z.string().optional() }),
        execute: (args, inv) => {
          const projectId = requireProjectId("night_shift_status", args.projectId, inv);
          return this.current(projectId) ?? this.list(projectId, 1)[0] ?? null;
        }
      })
    );
    ctx.tools.register(
      defineTool({
        name: "stop_night_shift",
        kit: "night-shift",
        title: "Stop the night shift",
        description: "Only on the user's word: no new ticket starts and nothing more is merged. What is at work finishes, unless `now` is set: then the run stops as it does otherwise, and the person is asked whether to end the agents at work; you cannot answer for them. A run already stopping can still be stopped now.",
        input: z.object({
          now: z.boolean().optional().describe("Only when the user said so: end the agents at work too. What they wrote stays on their branches"),
          projectId: z.string().optional()
        }),
        execute: async (args, inv) => {
          const projectId = requireProjectId("stop_night_shift", args.projectId, inv);
          const shift = this.running(projectId);
          if (!shift) throw new Error("No night shift is going in this project");
          const stopped = this.stop(projectId, shift.id);
          if (!args.now || shift.cut) return stopped;
          const w = NIGHT_SHIFT_WORDS(this.locale());
          const lines = [w("askFirst_stops"), w("stopsAll")];
          const now = () => (this.running(projectId)?.id === shift.id ? this.stop(projectId, shift.id, true) : stopped);
          if (!inv.ask) {
            const proposal = this.proposeChange(projectId, shift.id, lines, () => {
              if (this.running(projectId)?.id !== shift.id) throw new Error(w("editEnded"));
              now();
            });
            return { ...stopped, awaiting: "the person", asked: proposal.text, note: "The run is stopping: nothing new starts. Its agents still work, and you cannot end them: tell the person it waits for their word, in the app or in their direct chat." };
          }
          return (await inv.ask([w("askEdit"), ...lines].join("\n"), [w("editYes"), w("askNo")])) === w("editYes") && !this.byUnpaired(inv) ? now() : { ...stopped, why: "The person said no. The run is stopping, and what is at work finishes." };
        }
      })
    );
  }
}
