import type { ItemStatus } from "@tomradex/domain";
import type { Judgement } from "./brief.js";
import { MAX_LOOKS, atWork, settledGoal, type ShiftGoal } from "./goal.js";
import type { WaitRefused } from "./wait.js";

/** Where a shift's agents work: a terminal pane the person can watch, or a background session in the assistant panel. */
export type ShiftMode = "terminal" | "run";

export interface ShiftSettings {
  mode: ShiftMode;
  engine?: string;
  options?: Record<string, unknown>;
  /** Background sessions only: a terminal agent runs as its own command says. */
  permissionMode?: string;
  concurrency: number;
  maxMinutes: number;
  /** Null sets no limit. Counts only what engines report, which terminal agents do not. */
  maxUsd: number | null;
  /** Failures in a row, with nothing delivered between them, before no new ticket starts. */
  maxFailures: number;
  autoMerge: boolean;
  /** The computer stays awake while the shift goes. */
  keepAwake: boolean;
  /** The morning report asks the worker model about each delivery; off, it says only what git says. */
  judge: boolean;
  /** Absent on a run from before there was a choice. */
  notify?: ShiftNotify;
  /** How many tickets found along the way may join the run; 0 or absent takes none. */
  maxInserts?: number;
  /** How many rounds of new tickets its goal may take; absent, the default. */
  maxRounds?: number;
  /** Absent on a run from before there was a choice: it waits. */
  whenLimited?: WhenLimited;
  /** Absent on a run from before there was a choice: the person. */
  approver?: Approver;
  /** While the run goes, its deliveries are reviewed by an agent, or not; absent goes as the project's settings say. */
  autoReview?: boolean;
  /** While the run goes, review findings go to the ticket's agent by themselves, or wait; absent goes as the project's settings say. */
  autoHandBack?: boolean;
}

/**
 * Who accepts a delivery that has no pull request to merge: the person, or the run's model, which accepts only
 * what it can see meets every criterion at low risk and leaves the rest to the person.
 */
export type Approver = "person" | "model";

/** When an agent runs out of quota: go on with the next agent that can, or wait for this one. */
export type WhenLimited = "switch" | "wait";

/** What stopped an agent: a limit a clock lifts, or an account nothing is left in. */
export type LimitCause = "limit" | "balance";

/** One move of a ticket from one agent to another. */
export interface EngineSwitch {
  from: string;
  to: string;
  cause: LimitCause;
  at: number;
}

/** Every step, or only what stops a ticket; the end is always told. */
export type ShiftNotify = "steps" | "stuck";

/** What one node of the plan does differently from the run; a field left out goes as the run goes. */
export interface NodeConfig {
  mode?: ShiftMode;
  engine?: string;
  options?: Record<string, unknown>;
  permissionMode?: string;
  autoMerge?: boolean;
  whenLimited?: WhenLimited;
  approver?: Approver;
}

export type TicketState = "queued" | "running" | "limited" | "needs-you" | "delivered" | "done" | "failed" | "skipped";
export type Halt = "stopped" | "deadline" | "budget" | "failures";

export type Why =
  | { kind: "waits-merge" | "waits-upstream" | "upstream-stuck" | "waits-person" | "waits-accept" | "waits-outside" | "waits-elsewhere"; keys: string[] }
  | { kind: "halted"; halt: Halt }
  | { kind: "asked" | "error" | "outage" | "gate" | "merge-refused" | "merge-conflict" | "blocked"; text: string }
  | { kind: "merge-dirty"; text: string; base: string; where: string }
  | { kind: "found"; fromKey: string; text: string }
  | { kind: "goal"; text: string }
  | { kind: "switched"; from: string; to: string; cause: LimitCause }
  | { kind: "review-errors"; n: number }
  | { kind: "review-unfinished"; text: string }
  | { kind: "no-engine"; engine: string }
  | { kind: "wait-refused"; key: string; reason: WaitRefused; text: string }
  | { kind: "waits-on"; key: string; text: string }
  | { kind: "stopped" | "ended" | "never-started" | "checks-failed" | "checks-unknown" | "checks-timeout" | "review-timeout" | "resumes-spent" | "stalled" | "overtime" | "conflict-unresolved" | "removed" | "edit-late" | "accept-yours" | "accept-no-model" | "accept-unmet" | "accept-risk" | "accepted-by-model" | "review-gate" | "waits-word" | "cut" | "cut-open" | "limit-left" };

export interface ShiftTicket {
  itemId: string;
  key: string;
  title: string;
  state: TicketState;
  why: Why | null;
  threadId: string | null;
  /** The session it was typed into, one the person had open: there is no thread of the run's then. */
  sessionId?: string;
  /** Its start is under way: still set after the app has opened again, nobody heard which session came of it. */
  starting?: boolean;
  branch: string | null;
  startedAt: number | null;
  /** The last time Tomrade set its agent going: a session that has not spoken since is not yet judged. */
  nudgedAt: number | null;
  resumes: number;
  limitedUntil: number | null;
  merge: "none" | "waiting" | "merged" | "refused";
  /** The person was told that uncommitted changes hold its merge up; kept while it stays delivered, so each delivery says so once. */
  dirtyTold?: true;
  mergeAt: number | null;
  mergeWaits: number;
  /** The commit those looks were for, and the looks at its review: at work on it, and behind another ticket's. A newer commit starts them all over. */
  mergeHead?: string;
  reviewWaits?: number;
  reviewQueued?: number;
  /** Its agent has been sent back once to resolve a conflict with the default branch. */
  conflictRetried: boolean;
  config?: NodeConfig;
  /** Where `config` came from: the person's hand on this node, or a work rule by name. */
  configFrom?: { kind: "manual" } | { kind: "rule"; name: string };
  /** The agent its config named could not run, so it went as the run goes. */
  engineLost?: string;
  /** It was not on the plan: an agent found it, and the worker model said to do it now. */
  origin?: { fromId: string; fromKey: string; why: string };
  /** The check of the run's goal in this round found it missing. */
  forGoal?: { round: number; why: string };
  /** It joined a run already going, at this moment: the person added it, unless `forGoal` says the run did. */
  joinedAt?: number;
  /** It stopped, and the person put it back in the queue at this moment: it goes on where it was. */
  retriedAt?: number;
  /** Its agent said this ticket had to land first, and the run put it back in the queue to wait. Once a run. */
  waited?: { itemId: string; key: string; at: number; text: string };
  /** Its agent said so and the run could not wait: the reason it gives the person when it stops. */
  waitRefused?: { key: string; reason: WaitRefused; text: string };
  /** What stopped it, while it is limited. `noEngine`: no other agent could take it, so it waits this one out. An outage is no agent's limit: another would meet it too. */
  limit?: { cause: LimitCause | "outage"; noEngine?: boolean };
  /** Times the network or the provider failed it, since it was last put in the queue. */
  outages?: number;
  /** Oldest first; the last `to` is the agent it goes on with. */
  switches?: EngineSwitch[];
  /** Its agent's last word while it worked, for whoever takes over: a stop writes over the session's own. */
  said?: string;
  /** Delivered with no pull request: whose verdict it waits on, or that the run's model accepted it. */
  approval?: "person" | "model" | "accepted";
  /** The submission the run's model has given its verdict on, so it is asked once. */
  judged?: string;
  /** What the model saw in it, for the report. */
  judgement?: Judgement;
}

/** A problem an agent reported that did not join the run. */
export interface ShiftFinding {
  itemId: string;
  key: string;
  title: string;
  fromKey: string;
  why: string;
  /** It was already on the backlog, so nothing new was filed. */
  duplicate: boolean;
}

/** One thing that happened on the plan, kept with the run. */
export interface ShiftStep {
  at: number;
  kind: StepKind;
  itemId: string;
  key: string;
  title: string;
  why: Why | null;
}

export type StepKind = "started" | "limited" | "outage" | "delivered" | "gate" | "awaits-you" | "accepted" | "merged" | "refused" | "needs-you" | "failed" | "skipped" | "inserted" | "found" | "duplicate" | "joined" | "goal" | "removed" | "retried" | "waits" | "reconfigured" | "edit-refused" | "switched" | "cut";

export interface NightShift {
  id: string;
  projectId: string;
  settings: ShiftSettings;
  tickets: ShiftTicket[];
  /** Asked for in a conversation others hear: so are those of its tickets. */
  overheard?: true;
  status: "running" | "ended";
  /** What it is for, when it was told: at rest, it is checked against this before the run ends. */
  goal?: ShiftGoal;
  /** Why no new ticket starts; null while it goes on, and for a shift that simply finished. */
  halt: Halt | null;
  /** The person's word, with a stop, to end the agents at work too. */
  cut?: boolean;
  /** Keys of the tickets a halted run still waits for. */
  waitsFor?: string[];
  startedAt: number;
  deadlineAt: number;
  endedAt: number | null;
  failStreak: number;
  spentUsd: number;
  /** The morning report, in the project's Files, once it is written. */
  briefPath: string | null;
  /** Oldest first; absent on a run from before there were any. */
  steps?: ShiftStep[];
  found?: ShiftFinding[];
  /** Tickets taken off the plan, by id: their agents may have read them before. The steps, which say so too, are cut off. */
  removed?: string[];
}

export interface SessionFacts {
  state: "running" | "waiting" | "idle" | "error" | "ended" | "lost";
  engine: string;
  headless: boolean;
  blocked: boolean;
  asks: boolean;
  summary: string | null;
  lastEventAt: number | null;
}

export interface TicketFacts {
  status: ItemStatus | null;
  /** Tickets that must land first, still open. */
  blockers: { itemId: string; key: string; /** Outside the run and already at work there: Doing or Verifying. */ elsewhere?: boolean }[];
  /** Its words were changed by a session that had read an outsider's, and the person has yet to read them. */
  rewritten?: true;
  session: SessionFacts | null;
  parkedUntil: number | null;
  interrupted: boolean;
  /** Its session stopped because the agent's account has nothing left. */
  outOfBalance: boolean;
  /** Its session stopped because the network or the provider was down. */
  outage: boolean;
  /** In review with nothing in git to merge: the submission that awaits a verdict, null when none was made. Absent when git carries the delivery. */
  handover?: { submission: string | null };
  /** The run was just stopped with its agent at work: ended, or `open` in a terminal window that only the person can close. */
  cut?: "ended" | "open";
}

export type Action = { kind: "start" | "continue" | "merge" | "switch" | "approve"; itemId: string };

export type TicketSettings = Pick<ShiftSettings, "mode" | "engine" | "options" | "permissionMode" | "autoMerge" | "whenLimited"> & { approver: Approver };

/** How one ticket goes: its own config over the run's, and the agent it moved to over both. Options and permissions belong to an engine, so another engine does not inherit them. */
export function settingsFor(settings: ShiftSettings, ticket: Pick<ShiftTicket, "config" | "switches">): TicketSettings {
  const moved = ticket.switches?.at(-1)?.to;
  const own: NodeConfig = moved ? { ...ticket.config, engine: moved, options: undefined, permissionMode: undefined } : (ticket.config ?? {});
  const mode = own.mode ?? settings.mode;
  const engine = own.engine ?? settings.engine;
  const sameEngine = engine === settings.engine;
  const options = own.options ?? (sameEngine ? settings.options : undefined);
  const permissionMode = mode === "run" ? (own.permissionMode ?? (sameEngine ? settings.permissionMode : undefined)) : undefined;
  const whenLimited = own.whenLimited ?? settings.whenLimited;
  return { mode, ...(engine ? { engine } : {}), ...(options ? { options } : {}), ...(permissionMode ? { permissionMode } : {}), autoMerge: own.autoMerge ?? settings.autoMerge, ...(whenLimited ? { whenLimited } : {}), approver: own.approver ?? settings.approver ?? "person" };
}

/** Every agent this ticket has stopped on, so that it never goes round them again. */
export const triedEngines = (t: Pick<ShiftTicket, "switches">, current: string): string[] => [...new Set([...(t.switches ?? []).map((s) => s.from), current])];

/** No agent is left to take it: a limit can still be waited out, a spent balance is the person's. */
export function outOfEngines(t: ShiftTicket, engine: string): ShiftTicket {
  if (t.limit?.cause === "balance") return { ...t, state: "needs-you", why: { kind: "no-engine", engine }, limitedUntil: null };
  return { ...t, limit: { cause: "limit", noEngine: true } };
}

/** What the agent taking over is told, in both modes: a terminal one has seen nothing of the ticket. */
export const takeOverLine = (from: string, cause: LimitCause, said: string | undefined): string =>
  [
    `${from} stopped on this ticket: ${cause === "balance" ? "its account has no balance left" : "it hit a usage limit"}. You take over on the same branch, in the same worktree.`,
    said ? `Its last note: ${said}` : "",
    "Its commits and any uncommitted changes are here and are part of the work: read git log and git status first, keep them, and go on from where it stopped."
  ].filter(Boolean).join("\n");

/** What the agent of a ticket put back in the queue is told when its turn comes again. */
export const retryLine = "The auto run put this ticket back in its queue after it stopped, and its turn has come again: whatever it waited on has landed. Bring your branch up to date with the default branch first, then carry on from where the work stopped.";

export const MAX_RESUMES = 5;
/** Two minutes after the first outage, twice as long after each, half an hour at most: about three and a half hours in all. */
export const OUTAGE_WAIT_MS = 2 * 60_000;
export const OUTAGE_WAIT_MAX_MS = 30 * 60_000;
export const MAX_OUTAGES = 10;
/** Two minutes between looks at a pull request's checks, for an hour and a half. */
export const MERGE_WAIT_MS = 2 * 60_000;
export const MERGE_WAITS = 45;
/** Reviews go one at a time, so a run's deliveries queue: eight hours behind the others' before the merge is the person's. */
export const REVIEW_QUEUE_WAITS = 240;
/** Uncommitted changes where the merge would go are the person's to put away: looked at again this often, for as long as the run may start anything. */
export const DIRTY_WAIT_MS = 30_000;
/** A commit just seen is looked at again this soon: GitHub lists its checks within moments of a push. */
export const LISTED_WAIT_MS = 60_000;
export const START_GRACE_MS = 60_000;
export const NEVER_STARTED_MS = 5 * 60_000;
/** A terminal agent this long without a word holds a place the next ticket could use; it may yet speak up and count again. */
export const STALL_MS = 30 * 60_000;
/** How long past its deadline a shift waits for what is still at work before it stops watching. */
export const OVERTIME_MS = 60 * 60_000;

const WORKING = new Set<TicketState>(["running", "limited"]);

/** The network or the provider went down under it: it is tried again in a while, and out of tries it failed like any other. */
export function outage(t: ShiftTicket, text: string, now: number): ShiftTicket {
  const outages = (t.outages ?? 0) + 1;
  if (outages > MAX_OUTAGES) return { ...t, state: "failed", why: { kind: "error", text }, limitedUntil: null };
  return { ...t, state: "limited", why: { kind: "outage", text }, limit: { cause: "outage" }, limitedUntil: now + Math.min(OUTAGE_WAIT_MS * 2 ** (outages - 1), OUTAGE_WAIT_MAX_MS), outages };
}

function read(t: ShiftTicket, f: TicketFacts, now: number, switching: boolean, stopped: boolean, cut: boolean): ShiftTicket {
  if (t.state === "skipped" || t.state === "done") return t;
  if (f.status === null || f.status === "cancelled") return { ...t, state: "skipped", why: null };
  if (f.status === "done") return { ...t, state: "done", why: null, limitedUntil: null };
  if (f.status === "verifying" && t.state === "needs-you" && t.merge === "refused") return t;
  if (f.status === "verifying") return { ...t, state: "delivered", why: t.state === "delivered" ? t.why : null, limitedUntil: null };
  if (cut && (f.cut || WORKING.has(t.state))) return { ...t, state: "needs-you", why: { kind: f.cut === "open" ? "cut-open" : "cut" }, limitedUntil: null };
  if (cut || t.state === "queued") return t;
  // Nothing takes it up again but the person.
  if (t.why?.kind === "limit-left" && f.session?.state !== "running") return t;

  if (f.parkedUntil !== null) return { ...t, state: "limited", limitedUntil: f.parkedUntil, why: null, limit: t.limit && t.limit.cause !== "outage" ? t.limit : { cause: "limit" } };
  const s = f.session;
  if (t.state === "limited" && t.limit?.cause === "outage" && !s?.blocked) {
    const down = !s || s.state === "error" || s.state === "lost";
    // Only the run would have tried it again, and a stopped one does not.
    if (down && stopped) return { ...t, state: "failed", why: { kind: "error", text: t.why?.kind === "outage" ? t.why.text : "" }, limitedUntil: null };
    // A terminal agent says it is idle after the failure too, and a session from before this attempt says nothing of it; only work or a question ends the wait.
    const unheard = (s?.lastEventAt ?? 0) <= (t.nudgedAt ?? 0);
    if (!stopped && (down || ((!s.headless || unheard) && (s.state === "idle" || (s.state === "waiting" && !s.asks))))) return t;
  }
  // The limit has lifted, and a terminal agent waits for a word from Tomrade to go on.
  if (t.state === "limited" && (!s || (s.state === "error" && !f.outage))) return t;
  const since = t.nudgedAt ?? t.startedAt ?? now;
  if (!s) {
    // Stopped at a gate, it has no session and never will.
    if (t.state !== "running") return t;
    return now - since > NEVER_STARTED_MS ? { ...t, state: "failed", why: { kind: "never-started" } } : t;
  }
  if (s.blocked) return { ...t, state: "needs-you", why: { kind: "blocked", text: s.summary ?? "" } };
  // No clock lifts this, so it is no failure while another agent may take the ticket.
  if (s.state === "error" && f.outOfBalance && switching) return t.why?.kind === "no-engine" ? t : { ...t, state: "limited", limitedUntil: null, why: null, limit: { cause: "balance" } };
  if (s.state === "error" && f.outage && !stopped && t.state !== "failed") return outage(t, s.summary ?? "", now);
  if (s.state === "error") return { ...t, state: "failed", why: { kind: "error", text: s.summary ?? "" } };
  // The app closed on its background session. Cut off mid-turn it is taken up again; one that had turned to the person still waits for them.
  if (s.state === "lost" && f.interrupted && !stopped && (t.state === "running" || (t.state === "needs-you" && !isFailure(t)))) return { ...t, state: "running", why: null };
  if (s.state === "lost" && t.state === "needs-you") return t;
  if (s.state === "ended" || s.state === "lost") return { ...t, state: "failed", why: { kind: "ended" } };
  if (s.state === "waiting") return { ...t, state: "needs-you", why: s.asks ? { kind: "asked", text: s.summary ?? "" } : { kind: "stopped" } };
  // A background session rests idle once its run ended; a terminal one only went quiet.
  if (s.headless && s.state === "idle" && now - since > START_GRACE_MS) return { ...t, state: "needs-you", why: { kind: "stopped" } };
  if (s.state === "idle" && now - Math.max(s.lastEventAt ?? 0, since) > STALL_MS) return { ...t, state: "needs-you", why: { kind: "stalled" } };
  return { ...t, state: "running", why: null, ...(s.summary ? { said: s.summary } : {}) };
}

/** A conflict its agent could not get past is the person's, however the agent stopped. */
function settle(t: ShiftTicket, f: TicketFacts, now: number, switching: boolean, stopped: boolean, cut: boolean): ShiftTicket {
  const next = read(t, f, now, switching, stopped, cut);
  // A stopped run goes on with nothing once a limit lifts, so it has nothing to wait for. A spent balance is told apart below.
  if (stopped && next.state === "limited" && next.limit?.cause !== "balance") {
    const { limit: _left, ...rest } = next;
    return { ...rest, state: "needs-you", why: { kind: "limit-left" }, limitedUntil: null };
  }
  if (t.conflictRetried && next.state === "failed") return { ...next, state: "needs-you", why: { kind: "conflict-unresolved" } };
  // It stopped as it was told to: what it said it waits on is the reason, not that it stopped.
  if (next.waitRefused && next.state === "needs-you" && next.why?.kind === "stopped") return { ...next, why: { kind: "wait-refused", ...next.waitRefused } };
  if (next.state === "limited" || !next.limit) return next;
  const { limit: _over, ...rest } = next;
  return rest;
}

const isFailure = (t: ShiftTicket) => t.state === "failed" || t.why?.kind === "conflict-unresolved" || t.why?.kind === "no-engine";

/**
 * A ticket that turned to the person with its session still there may go on: an agent that ended its turn waiting
 * on a long build picks up again, and so does one the person answers. What depends on it waits, and the run with it.
 */
const mayGoOn = (t: ShiftTicket, f: TicketFacts): boolean => t.state === "needs-you" && !isFailure(t) && !!f.session && f.session.state !== "ended";

/** Whether a ticket past the queue will still land by itself, or on the person's word, while the run may start anything. */
export function begunLands(t: ShiftTicket, f: TicketFacts, settings: ShiftSettings, halt: NightShift["halt"]): boolean {
  if (WORKING.has(t.state)) return true;
  if (mayGoOn(t, f)) return !halt;
  if (t.state !== "delivered") return false;
  // What waits on a verdict waits with it, for as long as the run may start anything.
  if (f.handover) return !halt;
  // Left for the person to merge, it is waited for as long as the run may start anything.
  return settingsFor(settings, t).autoMerge && halt !== "stopped" ? t.merge !== "refused" && (t.merge !== "merged" || !halt) : f.session?.state === "running" || !halt;
}

/** No agent works or has worked on it since it joined the queue: its first start is still to come, or was cut short by an outage. */
export const unbegun = (t: Pick<ShiftTicket, "state" | "threadId">): boolean => t.state === "queued" || (t.state === "limited" && !t.threadId);

/** The whole of a shift's judgement: what the world now says of each ticket, and what to do next. */
export function advance(shift: NightShift, factsOf: (itemId: string) => TicketFacts, now: number): { shift: NightShift; actions: Action[] } {
  if (shift.status === "ended") return { shift, actions: [] };
  const { settings } = shift;
  const switches = (t: ShiftTicket) => settingsFor(settings, t).whenLimited === "switch";
  let failStreak = shift.failStreak;
  let tickets = shift.tickets.map((t) => {
    const next = { ...settle(t, factsOf(t.itemId), now, switches(t), shift.halt === "stopped", !!shift.cut) };
    if (next.dirtyTold && next.state !== "delivered") delete next.dirtyTold;
    if (isFailure(next) && !isFailure(t)) failStreak += 1;
    else if ((next.state === "delivered" || next.state === "done") && t.state !== "delivered" && t.state !== "done") failStreak = 0;
    return next;
  });

  let halt = shift.halt;
  if (!halt && now >= shift.deadlineAt) halt = "deadline";
  if (!halt && failStreak >= settings.maxFailures) halt = "failures";
  if (!halt && settings.maxUsd !== null && shift.spentUsd >= settings.maxUsd) halt = "budget";

  const actions: Action[] = [];
  const merging = (t: ShiftTicket) => settingsFor(settings, t).autoMerge && halt !== "stopped";
  tickets = tickets.map((t) => {
    const f = factsOf(t.itemId);
    // Nothing to merge and no checks to read: a verdict lands it, the model's where the run says so, else the person's.
    if (t.state === "delivered" && f.handover) {
      const { submission } = f.handover;
      if (settingsFor(settings, t).approver === "model" && submission && t.judged !== submission && halt !== "stopped") {
        if (f.session?.state !== "running") actions.push({ kind: "approve", itemId: t.itemId });
        return { ...t, approval: "model" as const, why: null };
      }
      if (t.approval === "person" && t.why) return t;
      return { ...t, approval: "person" as const, why: { kind: "accept-yours" as const } };
    }
    // A review gate: the person was to review and merge this one, and what waits on it goes on once they have.
    if (t.state === "delivered" && !settingsFor(settings, t).autoMerge) return t.why?.kind === "review-gate" ? t : { ...t, why: { kind: "review-gate" as const } };
    // Past its limits, or stopped, the run waits for no clean checkout: the merge is the person's.
    if (halt && heldByChanges(t)) return { ...t, merge: "refused" as const, mergeAt: null, why: { kind: "merge-refused" as const, text: t.why.text } };
    if (t.state === "delivered" && merging(t) && (t.merge === "none" || t.merge === "waiting") && (t.mergeAt ?? 0) <= now && f.session?.state !== "running") {
      actions.push({ kind: "merge", itemId: t.itemId });
      return t;
    }
    const outaged = t.state === "limited" && t.limit?.cause === "outage";
    if (t.state === "limited" && t.limit && !outaged && !t.limit.noEngine && switches(t)) {
      if (!halt) {
        actions.push({ kind: "switch", itemId: t.itemId });
        return t;
      }
      // A run past its limits brings in no other agent; a limit is still waited out as it always was.
      if (t.limit.cause === "balance") {
        failStreak += 1;
        return outOfEngines(t, f.session?.engine ?? "");
      }
    }
    const due = t.state === "limited" ? (outaged || settingsFor(settings, t).mode === "terminal") && (t.limitedUntil ?? 0) <= now : t.state === "running" && f.interrupted && now - (t.nudgedAt ?? 0) > START_GRACE_MS;
    // An outage kept it from starting, so no agent has begun on it: it is held as any in the queue is.
    if (due && f.rewritten && unbegun(t)) {
      const { limit: _over, ...rest } = t;
      return { ...rest, state: "queued" as const, why: null, startedAt: null, nudgedAt: null, limitedUntil: null };
    }
    if (!due || halt === "stopped") return t;
    // An outage has its own count, spent where it is met.
    if (!outaged && t.resumes >= MAX_RESUMES) {
      failStreak += 1;
      return { ...t, state: "failed" as const, why: { kind: "resumes-spent" as const }, limitedUntil: null };
    }
    actions.push({ kind: "continue", itemId: t.itemId });
    const { limit: _lifted, ...going } = t;
    return { ...going, state: "running" as const, why: null, resumes: t.resumes + (outaged ? 0 : 1), limitedUntil: null, nudgedAt: now };
  });

  const byId = new Map(tickets.map((t) => [t.itemId, t]));
  const willLand = (t: ShiftTicket, seen: Set<string>): boolean => {
    if (seen.has(t.itemId)) return false;
    const on = new Set(seen).add(t.itemId);
    return t.state === "queued" ? canStart(t, on) : begunLands(t, factsOf(t.itemId), settings, halt);
  };
  const canStart = (t: ShiftTicket, seen: Set<string>): boolean =>
    !halt &&
    factsOf(t.itemId).blockers.every((b) => {
      const upstream = byId.get(b.itemId);
      // one at work outside the run is waited for: its own session or its merge lands it
      return upstream ? willLand(upstream, seen) : !!b.elsewhere;
    });
  const whyWaiting = (t: ShiftTicket): Why | null => {
    const blockers = factsOf(t.itemId).blockers;
    const keys = (test: (upstream: ShiftTicket | undefined) => boolean) => blockers.filter((b) => test(byId.get(b.itemId))).map((b) => b.key);
    const outside = blockers.filter((b) => !byId.has(b.itemId) && !b.elsewhere).map((b) => b.key);
    if (outside.length) return { kind: "waits-outside", keys: outside };
    const handed = (u: ShiftTicket | undefined) => u?.state === "delivered" && !!factsOf(u.itemId).handover;
    const unmerged = keys((u) => u?.state === "delivered" && !handed(u) && !merging(u));
    if (unmerged.length) return { kind: "waits-merge", keys: unmerged };
    const person = keys((u) => !!u && !halt && (mayGoOn(u, factsOf(u.itemId)) || heldByChanges(u)));
    const stuck = keys((u) => !!u && !person.includes(u.key) && (u.state === "failed" || u.state === "needs-you" || u.state === "skipped" || (u.state === "delivered" && u.merge === "refused")));
    if (stuck.length) return { kind: "upstream-stuck", keys: stuck };
    if (person.length) return { kind: "waits-person", keys: person };
    const accept = keys((u) => handed(u) && u!.approval === "person");
    if (accept.length) return { kind: "waits-accept", keys: accept };
    const elsewhere = keys((u) => !u);
    if (elsewhere.length) return { kind: "waits-elsewhere", keys: elsewhere };
    return blockers.length ? { kind: "waits-upstream", keys: blockers.map((b) => b.key) } : factsOf(t.itemId).rewritten && !halt ? { kind: "waits-word" } : null;
  };

  let busy = tickets.filter((t) => WORKING.has(t.state)).length;
  const held = tickets.some((t) => t.state === "limited" && (t.limitedUntil ?? 0) > now);
  tickets = tickets.map((t) => {
    if (t.state !== "queued") return t;
    if (halt || held || busy >= settings.concurrency || factsOf(t.itemId).blockers.length || factsOf(t.itemId).rewritten) return { ...t, why: whyWaiting(t) };
    busy += 1;
    actions.push({ kind: "start", itemId: t.itemId });
    return { ...t, state: "running" as const, why: null, startedAt: now, nudgedAt: now, starting: true };
  });

  for (const t of tickets) byId.set(t.itemId, t);
  const { waitsFor: _waited, ...rest } = shift;
  // Agents go on past this; only the shift stops waiting for them, so it cannot stay open for good.
  if (now >= shift.deadlineAt + OVERTIME_MS) {
    const closed = tickets.map((t): ShiftTicket => (WORKING.has(t.state) || (t.state === "delivered" && t.merge === "waiting") ? { ...t, state: "needs-you", why: { kind: "overtime" }, limitedUntil: null } : t.state === "queued" ? { ...t, state: "skipped", why: t.why ?? { kind: "halted", halt: "deadline" } } : t));
    return { shift: { ...rest, ...(shift.goal ? { goal: settledGoal(shift.goal, now) } : {}), tickets: closed, halt: halt ?? "deadline", failStreak, status: "ended", endedAt: now }, actions: [] };
  }
  // A delivery waiting on the person keeps the run open only for what waits on it; one the model has yet to judge keeps it open itself.
  const landing = (t: ShiftTicket) => !shift.cut && (factsOf(t.itemId).handover ? t.approval === "model" : merging(t) ? willLand(t, new Set()) : factsOf(t.itemId).session?.state === "running");
  const working = tickets.filter((t) => WORKING.has(t.state) || (t.state === "delivered" && landing(t)));
  const active = actions.length > 0 || working.length > 0 || tickets.some((t) => t.state === "queued" && canStart(t, new Set()));
  const next: NightShift = { ...rest, tickets, halt, failStreak, ...(halt && active ? { waitsFor: working.map((t) => t.key) } : {}) };
  const { goal } = shift;
  if (active) return { shift: goal ? { ...next, goal: atWork(goal) } : next, actions };
  // Nothing is left to do: a run with a goal ends on what the check of it says, never on its list running out. One that may start nothing more has nothing to check it for.
  const spent = !!goal && !goal.outcome && !goal.asked && !halt && goal.looks >= MAX_LOOKS;
  if (goal && !goal.outcome && !halt && !spent) return { shift: { ...next, goal: goal.asked ? goal : { ...goal, checking: true } }, actions };
  const closed = tickets.map((t) => (t.state === "queued" ? { ...t, state: "skipped" as const, why: t.why ?? (halt ? { kind: "halted" as const, halt } : null) } : t));
  return { shift: { ...next, ...(goal ? { goal: { ...settledGoal(goal, now), ...(spent ? { outcome: "spent" as const } : {}) } } : {}), tickets: closed, status: "ended", endedAt: now }, actions };
}

/** A run keeps its last steps: enough to read back, and no more than its row should carry. */
export const MAX_STEPS = 300;

export const isStuck = (kind: StepKind): boolean => kind === "needs-you" || kind === "failed" || kind === "refused";

/** A delivery that waits for the person to accept it. */
export const awaitsPerson = (t: Pick<ShiftTicket, "state" | "approval">): boolean => t.state === "delivered" && t.approval === "person";

/** A delivery stopped at its review gate: it waits for the person to review and merge it. */
export const atGate = (t: Pick<ShiftTicket, "state" | "why">): boolean => t.state === "delivered" && t.why?.kind === "review-gate";

/** A delivery whose merge waits for the person to put uncommitted changes away. */
export const heldByChanges = (t: ShiftTicket): t is ShiftTicket & { why: Extract<Why, { kind: "merge-dirty" }> } => t.state === "delivered" && t.merge === "waiting" && t.why?.kind === "merge-dirty";

const STEP_OF: Partial<Record<TicketState, StepKind>> = { limited: "limited", delivered: "delivered", done: "merged", "needs-you": "needs-you", failed: "failed", skipped: "skipped" };

/** What changed between two looks at a run, once each: a state a ticket stays in says nothing new. */
export function stepsBetween(before: NightShift, after: NightShift, at: number): ShiftStep[] {
  const was = new Map(before.tickets.map((t) => [t.itemId, t]));
  return after.tickets.flatMap((t): ShiftStep[] => {
    const prior = was.get(t.itemId);
    const step = (kind: StepKind): ShiftStep => ({ at, kind, itemId: t.itemId, key: t.key, title: t.title, why: t.why });
    const moved = t.switches?.at(-1);
    if (moved && t.switches!.length > (prior?.switches?.length ?? 0)) return [{ ...step("switched"), why: { kind: "switched", from: moved.from, to: moved.to, cause: moved.cause } }];
    // Said when the wait began, whatever it waited on in between, and also when a run at its end gives up on it.
    if (t.dirtyTold && (heldByChanges(t) || t.merge === "refused")) return prior?.dirtyTold ? [] : [step("refused")];
    if (t.merge === "refused" && prior?.merge !== "refused") return [step("refused")];
    if (awaitsPerson(t) && !(prior && awaitsPerson(prior))) return [step("awaits-you")];
    if (atGate(t) && !(prior && atGate(prior))) return [step("gate")];
    if (t.state === "done" && prior?.state !== "done" && t.approval) return [{ ...step("accepted"), why: t.approval === "accepted" ? { kind: "accepted-by-model" } : null }];
    if (prior?.state === t.state) return [];
    if (t.state === "running") return prior?.state === "queued" ? [step("started")] : [];
    if (t.state === "needs-you" && (t.why?.kind === "cut" || t.why?.kind === "cut-open" || t.why?.kind === "limit-left")) return [step("cut")];
    const kind = t.state === "limited" && t.limit?.cause === "outage" ? "outage" : STEP_OF[t.state];
    return kind ? [step(kind)] : [];
  });
}

/** What Tomrade tried for a ticket did not take: it counts against the shift like any other failure. */
export function failTicket(shift: NightShift, itemId: string, why: Why): NightShift {
  return { ...shift, failStreak: shift.failStreak + 1, tickets: shift.tickets.map((t) => (t.itemId === itemId ? { ...t, state: "failed", why } : t)) };
}
