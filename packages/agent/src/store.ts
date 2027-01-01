import { randomBytes, randomUUID } from "node:crypto";
import type { Db, ProjectDb } from "@tomradex/db";
import type { Author } from "@tomradex/domain";
import type { Block, CardView, ParkView, PendingView, RunStatus, RunView, ThreadMessage, ThreadSummary, ThreadSurface } from "./thread.js";
import type { GeneralExecution } from "./workflow.js";
import { runTokens } from "./tokens.js";

const SURFACES: ThreadSurface[] = ["assistant", "code", "doctor", "probe"];

interface ParkedRow {
  thread_id: string;
  run_id: string | null;
  until: number;
  known: number;
  resume: number;
  attempt: number;
}

const toPark = (r: ParkedRow): ParkView => ({ threadId: r.thread_id, runId: r.run_id, until: r.until, known: !!r.known, resume: !!r.resume, attempt: r.attempt });

/** How a run the app's closing cut short stopped — not cancelled by anyone. */
const INTERRUPTED = "interrupted";
/** `stop` of a run its time limit ended; its status is `cancelled`, like a stopped one's. */
export const TIMED_OUT = "timed-out";
/** How a run another machine was driving stopped when this one took its conversation over. */
export const TAKEN_OVER = "taken-over";

/** Stamped by another machine; a run from before machines were stamped is this one's. */
const elsewhere = (r: { device?: string | null }, here: string | null): boolean => !!r.device && !!here && r.device !== here;

export const MIGRATIONS = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS plugin_agent_threads (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  engine        TEXT NOT NULL,
  external_json TEXT NOT NULL DEFAULT '{}',
  waivers_json  TEXT NOT NULL DEFAULT '[]',
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_agent_messages (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  role       TEXT NOT NULL,
  block_json TEXT NOT NULL,
  run_id     TEXT,
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_agent_messages_thread ON plugin_agent_messages(thread_id, seq);
CREATE TABLE IF NOT EXISTS plugin_agent_runs (
  id         TEXT PRIMARY KEY,
  thread_id  TEXT NOT NULL,
  status     TEXT NOT NULL,
  engine     TEXT NOT NULL,
  stop       TEXT,
  error      TEXT,
  usage_json TEXT,
  cost_usd   REAL,
  changes    INTEGER NOT NULL DEFAULT 0,
  reverted   INTEGER NOT NULL DEFAULT 0,
  kept       INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_plugin_agent_runs_thread ON plugin_agent_runs(thread_id, started_at);
CREATE TABLE IF NOT EXISTS plugin_agent_ledger (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id    TEXT NOT NULL,
  seq       INTEGER NOT NULL,
  tool      TEXT NOT NULL,
  args_json TEXT NOT NULL,
  ok        INTEGER NOT NULL,
  summary   TEXT NOT NULL,
  ms        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_plugin_agent_ledger_run ON plugin_agent_ledger(run_id, seq);
CREATE TABLE IF NOT EXISTS plugin_agent_cards (
  thread_id  TEXT NOT NULL,
  card_id    TEXT NOT NULL,
  schema_id  TEXT NOT NULL,
  title      TEXT NOT NULL,
  data_json  TEXT NOT NULL,
  version    INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, card_id)
);
CREATE TABLE IF NOT EXISTS plugin_agent_pending (
  thread_id     TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  workflow      TEXT,
  step          TEXT,
  state_json    TEXT,
  question_json TEXT NOT NULL,
  accepts       TEXT NOT NULL DEFAULT 'text',
  waive_rule    TEXT,
  waive_on_json TEXT,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_agent_briefs (
  project_id TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`
  },
  {
    // A thread may stand on a workstream, and so on that workstream's repository.
    version: 2,
    up: "ALTER TABLE plugin_agent_threads ADD COLUMN board_id TEXT"
  },
  {
    // A thread may implement one ticket, on a branch of its own.
    version: 3,
    up: "ALTER TABLE plugin_agent_threads ADD COLUMN item_id TEXT; ALTER TABLE plugin_agent_threads ADD COLUMN branch TEXT;"
  },
  {
    // A terminal code session has a thread for worktree identity, but belongs
    // in the ticket's Code section rather than the Assistant panel.
    version: 4,
    up: "ALTER TABLE plugin_agent_threads ADD COLUMN surface TEXT NOT NULL DEFAULT 'assistant'"
  },
  { version: 5, up: "ALTER TABLE plugin_agent_threads ADD COLUMN permission_mode TEXT" },
  { version: 6, up: "ALTER TABLE plugin_agent_runs ADD COLUMN metrics_json TEXT" },
  { version: 7, up: "ALTER TABLE plugin_agent_threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0" },
  { version: 8, up: "ALTER TABLE plugin_agent_threads ADD COLUMN execution_json TEXT" },
  { version: 9, up: "ALTER TABLE plugin_agent_runs ADD COLUMN execution_json TEXT" },
  { version: 10, up: "ALTER TABLE plugin_agent_runs ADD COLUMN playbooks_json TEXT NOT NULL DEFAULT '[]'" },
  { version: 11, up: "ALTER TABLE plugin_agent_threads ADD COLUMN options_json TEXT" },
  {
    // A thread that hit a usage limit, until it lifts.
    version: 12,
    up: `CREATE TABLE IF NOT EXISTS plugin_agent_parked (
  thread_id  TEXT PRIMARY KEY,
  run_id     TEXT,
  until      INTEGER NOT NULL,
  known      INTEGER NOT NULL,
  resume     INTEGER NOT NULL,
  attempt    INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`
  },
  // A person brought the thread back from the archive; automatic archiving leaves it alone.
  { version: 13, up: "ALTER TABLE plugin_agent_threads ADD COLUMN restored INTEGER NOT NULL DEFAULT 0" },
  { version: 14, up: `CREATE TABLE plugin_agent_inputs (
    request_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    run_id TEXT NOT NULL, source_json TEXT, created_at INTEGER NOT NULL
  )` },
  // The brief one step back: a careless rewrite is undone, not lost.
  { version: 15, up: "ALTER TABLE plugin_agent_briefs ADD COLUMN previous_body TEXT" },
  // A conversation opened under another, to write its code in the background while that one goes on talking.
  { version: 16, up: "ALTER TABLE plugin_agent_threads ADD COLUMN parent_id TEXT" },
  // What a conversation said last, kept with it so a card shows it without reading the conversation.
  { version: 17, up: "ALTER TABLE plugin_agent_threads ADD COLUMN said TEXT" },
  // A run the app's closing interrupted, once the person waved it away instead of continuing.
  { version: 18, up: "ALTER TABLE plugin_agent_runs ADD COLUMN dismissed_at INTEGER" },
  // The machine a run is driven on: one another machine drives is never settled here.
  { version: 19, up: "ALTER TABLE plugin_agent_runs ADD COLUMN device TEXT" },
  // The engine the person chose to stay on when offered a move from it.
  { version: 20, up: "ALTER TABLE plugin_agent_threads ADD COLUMN switch_declined TEXT" },
  // The Tomrade a run was driven by; runs from before this stay without one.
  { version: 21, up: "ALTER TABLE plugin_agent_runs ADD COLUMN app_version TEXT" },
  // `overheard`: others hear what it says, or did once; who asked in it tells that for those there are. 2 is one from a chat, which may have been a group's: taken for heard until whoever keeps the chats says. `told_personal`: it knows what is the person's own.
  { version: 22, up: `ALTER TABLE plugin_agent_threads ADD COLUMN overheard INTEGER NOT NULL DEFAULT 0;
ALTER TABLE plugin_agent_threads ADD COLUMN told_personal INTEGER NOT NULL DEFAULT 0;
UPDATE plugin_agent_threads SET overheard = 1 WHERE id IN (SELECT thread_id FROM plugin_agent_inputs
  WHERE json_extract(source_json, '$.guest') = 'true' OR json_extract(source_json, '$.unpaired') = 'true' OR json_extract(source_json, '$.others') = 'true'
    OR json_extract(source_json, '$.dispatch') IS NOT NULL);
UPDATE plugin_agent_threads SET overheard = 2 WHERE overheard = 0 AND id IN (SELECT thread_id FROM plugin_agent_inputs WHERE json_extract(source_json, '$.connection') IS NOT NULL)` },
  // The conversation whose worktree this one shares, when it has none of its own.
  { version: 23, up: "ALTER TABLE plugin_agent_threads ADD COLUMN works_in TEXT" }
];

interface ThreadRow {
  execution_json: string | null;
  options_json: string | null;
  id: string;
  project_id: string;
  board_id: string | null;
  item_id: string | null;
  branch: string | null;
  parent_id: string | null;
  works_in: string | null;
  title: string;
  engine: string;
  surface: string;
  permission_mode: string | null;
  archived: number;
  restored: number;
  said?: string | null;
  external_json: string;
  waivers_json: string;
  created_at: number;
  updated_at: number;
}

interface RunRow {
  playbooks_json: string;
  execution_json: string | null;
  id: string;
  thread_id: string;
  status: RunStatus;
  engine: string;
  stop: string | null;
  error: string | null;
  usage_json: string | null;
  metrics_json: string | null;
  cost_usd: number | null;
  changes: number;
  reverted: number;
  kept: number;
  started_at: number;
  ended_at: number | null;
  dismissed_at?: number | null;
  device?: string | null;
  app_version?: string | null;
}

interface PendingRow {
  thread_id: string;
  kind: "ask" | "workflow" | "switch";
  workflow: string | null;
  step: string | null;
  state_json: string | null;
  question_json: string;
  accepts: "options" | "text";
  waive_rule: string | null;
  waive_on_json: string | null;
}

export interface PendingRecord extends PendingView {
  step: string | null;
  state: unknown;
  waiveRule: string | null;
  waiveOn: string[];
}

const toThread = (r: ThreadRow, engineOf: (id: string) => string = (id) => id): ThreadSummary => ({
  execution: r.execution_json ? JSON.parse(r.execution_json) : null,
  id: r.id,
  projectId: r.project_id,
  boardId: r.board_id ?? null,
  itemId: r.item_id ?? null,
  branch: r.branch ?? null,
  parentId: r.parent_id ?? null,
  ...(r.works_in ? { worksIn: r.works_in } : {}),
  title: r.title,
  engine: engineOf(r.engine),
  surface: SURFACES.includes(r.surface as ThreadSurface) ? (r.surface as ThreadSurface) : "assistant",
  permissionMode: r.permission_mode,
  options: r.options_json ? JSON.parse(r.options_json) : null,
  archived: r.archived === 1,
  restored: r.restored === 1,
  said: r.said ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});

const toRun = (r: RunRow, here: string | null = null): RunView => {
  const usage = r.usage_json ? (JSON.parse(r.usage_json) as RunView["usage"]) : null;
  const metrics = r.metrics_json ? (JSON.parse(r.metrics_json) as RunView["metrics"]) : null;
  return {
    playbooks: JSON.parse(r.playbooks_json ?? "[]"),
    execution: r.execution_json ? JSON.parse(r.execution_json) : null,
    id: r.id,
    threadId: r.thread_id,
    status: r.status,
    engine: r.engine,
    stop: r.stop,
    error: r.error,
    usage,
    tokens: runTokens(usage, metrics),
    costUsd: r.cost_usd,
    changes: r.changes,
    reverted: r.reverted === 1,
    keptOnRevert: r.kept,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    appVersion: r.app_version ?? null,
    ...(r.stop === INTERRUPTED ? { dismissedAt: r.dismissed_at ?? null } : {}),
    ...(r.status === "running" && elsewhere(r, here) ? { elsewhere: true } : {}),
    metrics
  };
};

/**
 * Table declarations for `ctx.db.migrate`: how each table's rows belong to a
 * project (deletion, the legacy split and export all read this), and whether
 * they travel in the project's folder. Cards and pending questions are one
 * machine's working state and never leave it. Conversations are `private`:
 * they never travel to a public repository.
 */
export const TABLES = {
  plugin_agent_threads: { project: "project_id", export: { order: "id", private: true } },
  plugin_agent_messages: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: { order: "thread_id, seq", appendOnly: true, private: true } },
  plugin_agent_runs: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: { order: "thread_id, started_at", private: true } },
  plugin_agent_ledger: { project: { via: "run_id", table: "plugin_agent_runs" }, export: { order: "run_id, seq", appendOnly: true, private: true } },
  plugin_agent_cards: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: false },
  plugin_agent_pending: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: false },
  // where the brief was until it got a namespace of its own, `brief`
  plugin_agent_briefs: { project: "project_id", export: false },
  // this machine's clock continues a parked thread; another machine would continue it twice
  plugin_agent_inputs: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: false },
  plugin_agent_parked: { project: { via: "thread_id", table: "plugin_agent_threads" }, export: false }
} as const;

/** Of a conversation: `overheard`, others hear it or did once; `told`, it knows what is the person's own. */
export type Mark = "overheard" | "told";
const MARKS: Record<Mark, string> = { overheard: "overheard", told: "told_personal" };
export const HEARD_MIGRATIONS = [{ version: 1, up: "CREATE TABLE plugin_heard_marks (conversation TEXT NOT NULL, mark TEXT NOT NULL, PRIMARY KEY (conversation, mark)) WITHOUT ROWID" }];
export const HEARD_TABLES = { plugin_heard_marks: { export: false } } as const;

/** The brief describes the project, not a conversation, so whether it travels is a choice of its own. */
export const BRIEF_MIGRATIONS = [
  {
    version: 1,
    up: `
CREATE TABLE plugin_brief_texts (
  project_id TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE plugin_brief_kept (
  project_id TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  previous   TEXT
);
INSERT INTO plugin_brief_kept (project_id, body, previous) SELECT project_id, body, previous_body FROM plugin_agent_briefs;
CREATE TRIGGER plugin_brief_kept_insert AFTER INSERT ON plugin_brief_texts BEGIN
  UPDATE plugin_brief_kept SET previous = body, body = NEW.body WHERE project_id = NEW.project_id AND body <> NEW.body;
  INSERT INTO plugin_brief_kept (project_id, body) SELECT NEW.project_id, NEW.body WHERE NOT EXISTS (SELECT 1 FROM plugin_brief_kept WHERE project_id = NEW.project_id);
END;
CREATE TRIGGER plugin_brief_kept_update AFTER UPDATE ON plugin_brief_texts BEGIN
  UPDATE plugin_brief_kept SET previous = body, body = NEW.body WHERE project_id = NEW.project_id AND body <> NEW.body;
END;
INSERT INTO plugin_brief_texts (project_id, body, updated_at) SELECT project_id, body, updated_at FROM plugin_agent_briefs;
`
  }
];

export const BRIEF_TABLES = {
  plugin_brief_texts: { project: "project_id", export: { order: "project_id", private: true, byDefault: true } },
  // the one before the last change, whoever made it: what was taken out of a brief is not sent after it
  plugin_brief_kept: { project: "project_id", export: false }
} as const;

/**
 * A ledger row's number, drawn at random: counted up, two machines that share the project's conversations give the same
 * one to different rows, and a merge takes them for one. 52 bits, so an earlier Tomrade, which goes on counting from the
 * highest, still gets numbers JavaScript holds exactly.
 */
const ledgerId = (): number => Number(randomBytes(8).readBigUInt64BE() >> 12n);

/** Of the runs `r`, not one the agent began while another waited for it: that other goes on after it, and says how the conversation was left. */
const NOT_WITHIN = `AND NOT EXISTS (SELECT 1 FROM plugin_agent_inputs i JOIN plugin_agent_runs o ON o.thread_id = r.thread_id AND o.id <> r.id AND o.started_at <= r.started_at
  AND (o.ended_at IS NULL OR o.ended_at > r.started_at) WHERE i.request_id = 'onward:' || r.id)`;

/**
 * Who set something going, where that is not the person at this computer or someone paired with it: `unpaired`, and
 * `guest` as well in a group chat, whose guests do not decide how freely the agent works either.
 */
export interface Asker {
  guest?: boolean;
  unpaired?: boolean;
  /** Others hear what comes of it, whoever asked: a group chat, or another account's work. What is the person's own stays out. */
  overheard?: boolean;
}

/** An asker as an input's source carries it. */
export const askerMarks = (by: Asker): Record<string, string> => ({ ...(by.guest ? { guest: "true" } : {}), ...(by.unpaired ? { unpaired: "true" } : {}), ...(by.overheard ? { overheard: "true" } : {}) });
const HEARD: readonly (keyof Asker)[] = ["guest", "unpaired", "overheard"];

/** Threads live in their project's file, so every read and write names the project first. */
export class AgentStore {
  constructor(
    private readonly pool: Db,
    /** The engine that answers for a stored engine id — another engine may have taken it in. */
    private readonly engineOf: (id: string) => string = (id) => id,
    /** This machine's device id, stamped on each run it begins; null when there is no Hub. */
    private readonly here: () => string | null = () => null,
    /** The Tomrade running here, stamped on each run it begins; null when it was not told. */
    private readonly appVersion: string | null = null
  ) {}

  private toThread = (r: ThreadRow): ThreadSummary => toThread(r, this.engineOf);
  private toRun = (r: RunRow): RunView => toRun(r, this.here());

  private db(projectId: string): ProjectDb {
    return this.pool.for(projectId);
  }

  /** Whether the project's file is open, so its rows can be read and written. */
  isOpen(projectId: string): boolean {
    return this.pool.has(projectId);
  }

  transaction<T>(projectId: string, work: () => T): T {
    return this.db(projectId).transaction(work);
  }

  /** `declined`: it turned down an offer and began nothing; `run_id` is the run the offer came from. */
  inputReceipt(projectId: string, requestId: string): { thread_id: string; fingerprint: string; run_id: string; declined: 0 | 1 } | undefined {
    return this.db(projectId).prepare("SELECT thread_id, fingerprint, run_id, json_extract(source_json, '$.declined') IS NOT NULL AS declined FROM plugin_agent_inputs WHERE request_id = ?")
      .get(requestId) as { thread_id: string; fingerprint: string; run_id: string; declined: 0 | 1 } | undefined;
  }

  recordInput(projectId: string, requestId: string, threadId: string, fingerprint: string, runId: string, source?: Record<string, string>): void {
    this.db(projectId).prepare("INSERT INTO plugin_agent_inputs (request_id, thread_id, fingerprint, run_id, source_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(requestId, threadId, fingerprint, runId, source ? JSON.stringify(source) : null, Date.now());
    if (HEARD.some((mark) => source?.[mark] === "true")) this.setOverheard(projectId, threadId);
  }

  /** From now on, and for good: what it was told before others joined it still knows. */
  setOverheard(projectId: string, threadId: string): void {
    this.mark("overheard", projectId, [threadId]);
  }

  /** It was told what is the person's own, and those it reports to may hear of it. */
  setTold(projectId: string, threadId: string): void {
    this.mark("told", projectId, this.wholeOf(projectId, threadId));
  }

  /** A session of an agent's own, by its own id, whether or not a conversation of Tomrade's goes on with it yet. */
  markSession(mark: Mark, externalId: string): void {
    this.note(mark, `session:${externalId}`);
  }

  sessionMarked(mark: Mark, externalId: string): boolean {
    return !!this.pool.hub.prepare("SELECT 1 FROM plugin_heard_marks WHERE conversation = ? AND mark = ?").get(`session:${externalId}`, mark);
  }

  /** A conversation, those it was opened under, and any other that goes on with the same session of its agent's. */
  wholeOf(projectId: string, threadId: string): string[] {
    const seen = new Set<string>();
    const next = [threadId];
    const parent = this.db(projectId).prepare("SELECT parent_id FROM plugin_agent_threads WHERE id = ?").pluck();
    for (let id = next.pop(); id !== undefined; id = next.pop()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const above = parent.get(id) as string | null | undefined;
      if (above) next.push(above);
      for (const session of Object.values(this.external(projectId, id))) next.push(...this.threadsOfExternal(projectId, session));
    }
    return [...seen];
  }

  /** The row travels with synced conversations, and an older Tomrade there writes it without the mark; what this computer noted stays. */
  marked(mark: Mark, projectId: string, threadIds: readonly string[]): boolean {
    const row = this.db(projectId).prepare(`SELECT ${MARKS[mark]} FROM plugin_agent_threads WHERE id = ?`).pluck();
    const noted = this.pool.hub.prepare("SELECT 1 FROM plugin_heard_marks WHERE conversation = ? AND mark = ?");
    return threadIds.some((id) => !!row.get(id) || !!noted.get(id, mark) || Object.values(this.external(projectId, id)).some((session) => !!noted.get(`session:${session}`, mark)));
  }

  private mark(mark: Mark, projectId: string, threadIds: readonly string[]): void {
    const row = this.db(projectId).prepare(`UPDATE plugin_agent_threads SET ${MARKS[mark]} = 1 WHERE id = ? AND ${MARKS[mark]} <> 1`);
    for (const id of threadIds) {
      row.run(id);
      this.note(mark, id);
    }
  }

  /** The conversations from a chat of which nothing told yet whether others hear it, a row for each chat they were in and each who wrote there. */
  heardUnsettled(projectId: string): { threadId: string; connection: string; tenant: string; conversation: string; actor: string | null }[] {
    return this.db(projectId).prepare(`SELECT DISTINCT t.id AS threadId, json_extract(i.source_json, '$.connection') AS connection, json_extract(i.source_json, '$.tenant') AS tenant, json_extract(i.source_json, '$.conversation') AS conversation, json_extract(i.source_json, '$.actor') AS actor
      FROM plugin_agent_threads t JOIN plugin_agent_inputs i ON i.thread_id = t.id WHERE t.overheard = 2 AND json_extract(i.source_json, '$.connection') IS NOT NULL`).all() as { threadId: string; connection: string; tenant: string; conversation: string; actor: string | null }[];
  }

  settleHeard(projectId: string, threadId: string, heard: boolean): void {
    if (heard) this.setOverheard(projectId, threadId);
    else this.db(projectId).prepare("UPDATE plugin_agent_threads SET overheard = 0 WHERE id = ? AND overheard = 2").run(threadId);
  }

  private note(mark: Mark, conversation: string): void {
    this.pool.hub.prepare("INSERT OR IGNORE INTO plugin_heard_marks (conversation, mark) VALUES (?, ?)").run(conversation, mark);
  }

  /** The work here was ended or taken elsewhere without a run that says so; the thread rests until its next run. */
  recordHold(projectId: string, threadId: string, terminal: boolean): void {
    this.recordInput(projectId, `hold:${randomUUID()}`, threadId, "", "", { kind: "hold", ...(terminal ? { terminal: "true" } : {}) });
  }

  /**
   * Whether something other than the person may start the thread's next turn: only when its latest run came to
   * its own end, ran out of time or was cut short by the app closing, and nobody ended the work since. Anything
   * else rests until the next run, so an ending this does not know of keeps the agent still.
   */
  mayWake(projectId: string, threadId: string): boolean {
    const db = this.db(projectId);
    const last = db.prepare(`SELECT status, stop, started_at FROM plugin_agent_runs r WHERE thread_id = ? ${NOT_WITHIN} ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(threadId) as Pick<RunRow, "status" | "stop" | "started_at"> | undefined;
    const itsOwn = !last || last.status === "done" || last.status === "asked" || last.status === "error" || (last.status === "cancelled" && (last.stop === INTERRUPTED || last.stop === TIMED_OUT));
    return itsOwn && !db.prepare("SELECT 1 FROM plugin_agent_inputs WHERE thread_id = ? AND json_extract(source_json, '$.kind') = 'hold' AND created_at >= ? LIMIT 1").get(threadId, last?.started_at ?? 0);
  }

  recordOnward(projectId: string, threadId: string, runId: string): void {
    this.recordInput(projectId, `onward:${runId}`, threadId, "", runId, { kind: "onward" });
  }

  /**
   * For a run the agent began by itself, everything it may be about: the runs of its thread before it, but for those that
   * only went on from others (its own, a wake-up it set, a limit that lifted), what was said into a running one (by the
   * id it was steered with), and each stay in a terminal, of which nothing more is known. Null for any other run.
   */
  beforeOnward(projectId: string, runId: string): string[] | null {
    const db = this.db(projectId);
    const own = db.prepare("SELECT i.rowid AS seq, i.thread_id AS threadId, r.started_at AS at, r.rowid AS run FROM plugin_agent_inputs i JOIN plugin_agent_runs r ON r.id = i.run_id WHERE i.request_id = ?")
      .get(`onward:${runId}`) as { seq: number; threadId: string; at: number; run: number } | undefined;
    if (!own) return null;
    // by order of writing too: the clock may have been set back
    return db.prepare(`SELECT id FROM plugin_agent_runs WHERE thread_id = @threadId AND id != @runId AND (started_at <= @at OR rowid < @run)
        AND id NOT IN (SELECT run_id FROM plugin_agent_inputs WHERE thread_id = @threadId AND json_extract(source_json, '$.kind') IN ('onward', 'wakeup', 'limit'))
      UNION SELECT COALESCE(json_extract(source_json, '$.steer'), request_id) FROM plugin_agent_inputs WHERE thread_id = @threadId AND (created_at <= @at OR rowid < @seq)
        AND (request_id LIKE 'steer:%' OR json_extract(source_json, '$.terminal') IS NOT NULL)`).pluck().all({ ...own, runId }) as string[];
  }

  /** How many runs the thread's agent began by itself since anything else began one or the person last wrote. */
  onwardInARow(projectId: string, threadId: string): number {
    const onward = "SELECT run_id FROM plugin_agent_inputs WHERE thread_id = @threadId AND json_extract(source_json, '$.kind') = 'onward'";
    const row = this.db(projectId).prepare(`SELECT COUNT(*) AS n FROM plugin_agent_runs WHERE thread_id = @threadId AND id IN (${onward}) AND started_at > @wrote
      AND started_at > COALESCE((SELECT MAX(started_at) FROM plugin_agent_runs WHERE thread_id = @threadId AND id NOT IN (${onward})), 0)`).get({ threadId, wrote: this.lastPersonInputAt(projectId, threadId) ?? 0 }) as { n: number };
    return row.n;
  }

  /** A word sent into a running turn, by the person or relayed: no run of its own and nothing to retry. */
  recordSteer(projectId: string, threadId: string, runId: string, kind: "person" | "relay", steer: string, by: Asker = {}): void {
    this.recordInput(projectId, `steer:${randomUUID()}`, threadId, "", runId, { kind, steer, ...askerMarks(by) });
  }

  /**
   * Whether a guest (someone in a group chat who is not paired with this computer) asked for what this run does: in what
   * began it or was said into it. One nobody asked for there (a wake-up, a background task that ended, findings sent
   * back) goes on from earlier work and does not say whose, so it is a guest's wherever one has spoken before.
   */
  guestAsked(projectId: string, runId: string): boolean {
    return this.askedMarked(projectId, runId, ["guest"]);
  }

  /**
   * As `guestAsked`, of anyone not paired with this computer, someone let into a direct chat included. Told for what a
   * run may write, so a word from someone paired does not make their own what began by itself after such a person's.
   */
  unpairedAsked(projectId: string, runId: string): boolean {
    return this.askedMarked(projectId, runId, ["guest", "unpaired"], true);
  }

  /** Who asked for what this run does, for what it sets going to be marked the same. */
  asker(projectId: string, runId: string): Asker {
    const threadId = this.db(projectId).prepare("SELECT thread_id FROM plugin_agent_runs WHERE id = ?").pluck().get(runId) as string | undefined;
    return { ...(this.guestAsked(projectId, runId) ? { guest: true } : {}), ...(this.unpairedAsked(projectId, runId) ? { unpaired: true } : {}), ...(threadId && this.marked("overheard", projectId, this.wholeOf(projectId, threadId)) ? { overheard: true } : {}) };
  }

  private askedMarked(projectId: string, runId: string, marks: (keyof Asker)[], lookBack = false): boolean {
    const db = this.db(projectId);
    const asked = `json_extract(source_json, '$.via') IS NULL AND json_extract(source_json, '$.auto') IS NULL AND COALESCE(json_extract(source_json, '$.kind'), '') NOT IN ('auto-start', 'onward', 'wakeup', 'limit', 'pr-feedback', 'hold')`;
    const marked = `(${marks.map((mark) => `COALESCE(json_extract(source_json, '$.${mark}'), '') = 'true'`).join(" OR ")})`;
    const own = db.prepare(`SELECT ${marked} AS marked, ${asked} AS asked, json_extract(source_json, '$.via') IS NULL AS began FROM plugin_agent_inputs WHERE run_id = ?`).all(runId) as { marked: number; asked: number; began: number }[];
    if (own.some((input) => input.marked)) return true;
    if (own.some((input) => input.asked) && !(lookBack && own.some((input) => input.began && !input.asked))) return false;
    // What was asked after it began is for a later run.
    return !!db.prepare(`SELECT 1 FROM plugin_agent_inputs WHERE thread_id = (SELECT thread_id FROM plugin_agent_runs WHERE id = @runId)
      AND rowid < COALESCE((SELECT MIN(rowid) FROM plugin_agent_inputs WHERE run_id = @runId), 9223372036854775807) AND ${marked} LIMIT 1`).pluck().get({ runId });
  }

  /** Whether the person wrote what started the run, or into it while it went; a permission pressed is no word of theirs. */
  personSpokeIn(projectId: string, runId: string): boolean {
    return !!this.db(projectId).prepare("SELECT 1 FROM plugin_agent_inputs WHERE run_id = ? AND json_extract(source_json, '$.kind') = 'person' AND json_extract(source_json, '$.via') IS NULL LIMIT 1").get(runId);
  }

  /** Whether a conversation was given an outsider's words: a ticket of theirs to review, or what others wrote in a group chat. */
  othersSpokeIn(projectId: string, threadId: string): boolean {
    return !!this.db(projectId).prepare("SELECT 1 FROM plugin_agent_inputs WHERE thread_id = ? AND json_extract(source_json, '$.others') = 'true' LIMIT 1").get(threadId);
  }

  lastPersonInputAt(projectId: string, threadId: string): number | null {
    const row = this.db(projectId).prepare("SELECT MAX(created_at) AS t FROM plugin_agent_inputs WHERE thread_id = ? AND json_extract(source_json, '$.kind') = 'person'").get(threadId) as { t: number | null };
    return row.t;
  }

  threads(projectId: string, surface: ThreadSurface | ThreadSurface[] | null = "assistant"): ThreadSummary[] {
    const surfaces = surface === null ? null : [surface].flat();
    const rows = surfaces
      ? (this.db(projectId).prepare(`SELECT * FROM plugin_agent_threads WHERE project_id = ? AND surface IN (${surfaces.map(() => "?").join(",")}) AND archived = 0 ORDER BY updated_at DESC`).all(projectId, ...surfaces) as ThreadRow[])
      : (this.db(projectId).prepare("SELECT * FROM plugin_agent_threads WHERE project_id = ? AND archived = 0 ORDER BY updated_at DESC").all(projectId) as ThreadRow[]);
    return rows.map(this.toThread);
  }

  /** Put away, newest first — so a conversation archived by mistake can be found and brought back. */
  archivedThreads(projectId: string, surface: ThreadSurface | ThreadSurface[] = "assistant"): ThreadSummary[] {
    const surfaces = [surface].flat();
    return (this.db(projectId).prepare(`SELECT * FROM plugin_agent_threads WHERE project_id = ? AND surface IN (${surfaces.map(() => "?").join(",")}) AND archived = 1 ORDER BY updated_at DESC`).all(projectId, ...surfaces) as ThreadRow[]).map(this.toThread);
  }

  /** One page of the open or the put-away conversations, newest first from `before` (the last row's time and id); never the whole table. */
  threadsPage(projectId: string, surface: ThreadSurface | ThreadSurface[], archived: boolean, before: { at: number; id: string } | null, limit: number): ThreadSummary[] {
    const surfaces = [surface].flat();
    const marks = surfaces.map(() => "?").join(",");
    const rows = before
      ? (this.db(projectId).prepare(`SELECT * FROM plugin_agent_threads WHERE project_id = ? AND surface IN (${marks}) AND archived = ? AND (updated_at < ? OR (updated_at = ? AND id < ?)) ORDER BY updated_at DESC, id DESC LIMIT ?`).all(projectId, ...surfaces, archived ? 1 : 0, before.at, before.at, before.id, limit) as ThreadRow[])
      : (this.db(projectId).prepare(`SELECT * FROM plugin_agent_threads WHERE project_id = ? AND surface IN (${marks}) AND archived = ? ORDER BY updated_at DESC, id DESC LIMIT ?`).all(projectId, ...surfaces, archived ? 1 : 0, limit) as ThreadRow[]);
    return rows.map(this.toThread);
  }

  /** The newest `limit` open or put-away conversations whose title holds `needle`, any case. */
  threadsMatching(projectId: string, surface: ThreadSurface | ThreadSurface[], archived: boolean, needle: string, limit: number): ThreadSummary[] {
    const surfaces = [surface].flat();
    const like = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
    const rows = this.db(projectId).prepare(`SELECT * FROM plugin_agent_threads WHERE project_id = ? AND surface IN (${surfaces.map(() => "?").join(",")}) AND archived = ? AND title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC, id DESC LIMIT ?`).all(projectId, ...surfaces, archived ? 1 : 0, like, limit) as ThreadRow[];
    return rows.map(this.toThread);
  }

  setArchived(projectId: string, id: string, archived: boolean, opts: { restored?: boolean } = {}): void {
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET archived = ?, restored = ?, updated_at = ? WHERE id = ?").run(archived ? 1 : 0, !archived && opts.restored ? 1 : 0, Date.now(), id);
  }

  deleteThread(projectId: string, id: string): void {
    const db = this.db(projectId);
    const runIds = (db.prepare("SELECT id FROM plugin_agent_runs WHERE thread_id = ?").all(id) as { id: string }[]).map((r) => r.id);
    for (const runId of runIds) db.prepare("DELETE FROM plugin_agent_ledger WHERE run_id = ?").run(runId);
    db.prepare("DELETE FROM plugin_agent_messages WHERE thread_id = ?").run(id);
    db.prepare("DELETE FROM plugin_agent_runs WHERE thread_id = ?").run(id);
    db.prepare("DELETE FROM plugin_agent_cards WHERE thread_id = ?").run(id);
    db.prepare("DELETE FROM plugin_agent_pending WHERE thread_id = ?").run(id);
    db.prepare("DELETE FROM plugin_agent_threads WHERE id = ?").run(id);
  }

  thread(projectId: string, id: string): ThreadSummary | null {
    const row = this.db(projectId).prepare("SELECT * FROM plugin_agent_threads WHERE id = ?").get(id) as ThreadRow | undefined;
    return row ? this.toThread(row) : null;
  }

  setExecution(projectId: string, threadId: string, execution: GeneralExecution): void {
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET execution_json = ? WHERE id = ?").run(JSON.stringify(execution), threadId);
  }

  recordPlaybook(projectId: string, runId: string, playbook: GeneralExecution["playbook"]): void {
    const run = this.run(projectId, runId);
    if (!run) return;
    const snapshots = run.playbooks ?? [];
    if (snapshots.some(p => p.id === playbook.id && p.digest === playbook.digest)) return;
    this.db(projectId).prepare("UPDATE plugin_agent_runs SET playbooks_json = ? WHERE id = ?").run(JSON.stringify([...snapshots, playbook]), runId);
  }

  createThread(projectId: string, engine: string, title = "", boardId: string | null = null, itemId: string | null = null, branch: string | null = null, surface: ThreadSurface = "assistant", parentId: string | null = null, worksIn: string | null = null): ThreadSummary {
    const now = Date.now();
    const id = randomUUID();
    this.db(projectId)
      .prepare("INSERT INTO plugin_agent_threads (id, project_id, board_id, item_id, branch, parent_id, works_in, title, engine, surface, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, projectId, boardId, itemId, branch, parentId, worksIn, title, engine, surface, now, now);
    return this.thread(projectId, id)!;
  }

  touchThread(projectId: string, id: string, fields: { title?: string; engine?: string; boardId?: string | null; itemId?: string | null; branch?: string | null; surface?: ThreadSurface; permissionMode?: string | null; options?: Record<string, unknown> | null } = {}): void {
    const db = this.db(projectId);
    if (fields.title !== undefined) db.prepare("UPDATE plugin_agent_threads SET title = ? WHERE id = ?").run(fields.title, id);
    if (fields.engine !== undefined) db.prepare("UPDATE plugin_agent_threads SET engine = ? WHERE id = ?").run(fields.engine, id);
    if (fields.boardId !== undefined) db.prepare("UPDATE plugin_agent_threads SET board_id = ? WHERE id = ?").run(fields.boardId, id);
    if (fields.itemId !== undefined) db.prepare("UPDATE plugin_agent_threads SET item_id = ? WHERE id = ?").run(fields.itemId, id);
    if (fields.branch !== undefined) db.prepare("UPDATE plugin_agent_threads SET branch = ? WHERE id = ?").run(fields.branch, id);
    if (fields.permissionMode !== undefined) db.prepare("UPDATE plugin_agent_threads SET permission_mode = ? WHERE id = ?").run(fields.permissionMode, id);
    if (fields.surface !== undefined) db.prepare("UPDATE plugin_agent_threads SET surface = ? WHERE id = ?").run(fields.surface, id);
    if (fields.options !== undefined) db.prepare("UPDATE plugin_agent_threads SET options_json = ? WHERE id = ?").run(fields.options && Object.keys(fields.options).length ? JSON.stringify(fields.options) : null, id);
    db.prepare("UPDATE plugin_agent_threads SET updated_at = ? WHERE id = ?").run(Date.now(), id);
  }

  /** What a conversation said last, set once a turn ends; its place in the lists stays as it was. */
  setSaid(projectId: string, id: string, said: string | null): void {
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET said = ? WHERE id = ?").run(said, id);
  }

  /** The last text a run said, read from that run's own messages newest first; null when it said nothing. */
  lastText(projectId: string, threadId: string, runId: string): string | null {
    const rows = this.db(projectId).prepare("SELECT block_json FROM plugin_agent_messages WHERE thread_id = ? AND run_id = ? AND role = 'agent' ORDER BY seq DESC LIMIT 200").all(threadId, runId) as { block_json: string }[];
    for (const row of rows) {
      const block = JSON.parse(row.block_json) as Block;
      if (block.type === "text" && block.text.trim()) return block.text;
    }
    return null;
  }

  /** Threads started from a ticket, newest first. */
  threadsForItem(projectId: string, itemId: string): ThreadSummary[] {
    return (this.db(projectId).prepare("SELECT * FROM plugin_agent_threads WHERE project_id = ? AND item_id = ? ORDER BY updated_at DESC").all(projectId, itemId) as ThreadRow[]).map(this.toThread);
  }

  /** The threads an agent's own session is of, by the id that agent gave it. */
  threadsOfExternal(projectId: string, externalId: string): string[] {
    const rows = this.db(projectId).prepare("SELECT t.id FROM plugin_agent_threads t, json_each(t.external_json) e WHERE e.value = ?").all(externalId) as { id: string }[];
    return rows.map((row) => row.id);
  }

  external(projectId: string, threadId: string): Record<string, string> {
    const row = this.db(projectId).prepare("SELECT external_json FROM plugin_agent_threads WHERE id = ?").get(threadId) as { external_json: string } | undefined;
    return row ? (JSON.parse(row.external_json) as Record<string, string>) : {};
  }

  /** Null forgets the engine's session. */
  setExternal(projectId: string, threadId: string, engine: string, sessionId: string | null): void {
    const map = this.external(projectId, threadId);
    if (sessionId === null) delete map[engine];
    else map[engine] = sessionId;
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET external_json = ? WHERE id = ?").run(JSON.stringify(map), threadId);
  }

  /** The engine whose limits the person said not to be asked about on this thread, until it works again or the thread moves on. */
  switchDeclined(projectId: string, threadId: string): string | null {
    const row = this.db(projectId).prepare("SELECT switch_declined FROM plugin_agent_threads WHERE id = ?").get(threadId) as { switch_declined: string | null } | undefined;
    return row?.switch_declined ?? null;
  }

  setSwitchDeclined(projectId: string, threadId: string, engine: string | null): void {
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET switch_declined = ? WHERE id = ?").run(engine, threadId);
  }

  waivers(projectId: string, threadId: string): Set<string> {
    const row = this.db(projectId).prepare("SELECT waivers_json FROM plugin_agent_threads WHERE id = ?").get(threadId) as { waivers_json: string } | undefined;
    return new Set(row ? (JSON.parse(row.waivers_json) as string[]) : []);
  }

  addWaiver(projectId: string, threadId: string, rule: string): void {
    const set = this.waivers(projectId, threadId);
    set.add(rule);
    this.db(projectId).prepare("UPDATE plugin_agent_threads SET waivers_json = ? WHERE id = ?").run(JSON.stringify([...set]), threadId);
  }

  /** Oldest first; `afterSeq` leaves out what a reader already holds (messages are only ever appended). */
  messages(projectId: string, threadId: string, afterSeq = 0): ThreadMessage[] {
    const rows = this.db(projectId).prepare("SELECT * FROM plugin_agent_messages WHERE thread_id = ? AND seq > ? ORDER BY seq ASC").all(threadId, afterSeq) as {
      id: string;
      thread_id: string;
      seq: number;
      role: ThreadMessage["role"];
      block_json: string;
      run_id: string | null;
      at: number;
    }[];
    return rows.map((r) => ({ id: r.id, threadId: r.thread_id, seq: r.seq, role: r.role, block: JSON.parse(r.block_json) as Block, runId: r.run_id, at: r.at }));
  }

  appendMessage(projectId: string, threadId: string, role: ThreadMessage["role"], block: Block, runId: string | null): ThreadMessage {
    const db = this.db(projectId);
    const id = randomUUID();
    const at = Date.now();
    // The insert takes the number itself, so no earlier read of the thread can hand out one already taken.
    const { seq } = db
      .prepare(
        "INSERT INTO plugin_agent_messages (id, thread_id, seq, role, block_json, run_id, at) SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ? FROM plugin_agent_messages WHERE thread_id = ? RETURNING seq"
      )
      .get(id, threadId, role, JSON.stringify(block), runId, at, threadId) as { seq: number };
    db.prepare("UPDATE plugin_agent_threads SET updated_at = ? WHERE id = ?").run(at, threadId);
    return { id, threadId, seq, role, block, runId, at };
  }

  /** The conversation's runs as they began, but one the agent began while another waited for it before that other: the last says how things stand. */
  runs(projectId: string, threadId: string): RunView[] {
    const db = this.db(projectId);
    const rows = db.prepare("SELECT * FROM plugin_agent_runs WHERE thread_id = ? ORDER BY started_at ASC").all(threadId) as RunRow[];
    const apart = new Set(db.prepare(`SELECT id FROM plugin_agent_runs r WHERE thread_id = ? ${NOT_WITHIN}`).pluck().all(threadId) as string[]);
    const ordered: RunRow[] = [];
    let waits = 0;
    for (const row of rows) {
      if (!apart.has(row.id)) ordered.splice(waits++, 0, row);
      else { waits = ordered.length; ordered.push(row); }
    }
    return ordered.map(this.toRun);
  }

  run(projectId: string, id: string): RunView | null {
    const row = this.db(projectId).prepare("SELECT * FROM plugin_agent_runs WHERE id = ?").get(id) as RunRow | undefined;
    return row ? this.toRun(row) : null;
  }

  /** The project a run belongs to, searched across open files — for a caller that only holds the run id. */
  projectOfRun(runId: string): string | null {
    for (const projectId of this.pool.openIds()) {
      if (this.db(projectId).prepare("SELECT 1 FROM plugin_agent_runs WHERE id = ?").get(runId)) return projectId;
    }
    return null;
  }

  /**
   * Runs left mid-flight by a killed process — no in-memory controller will ever cancel them. A background
   * conversation's interruption is its conclusion: `parentNote` words it for the conversation it reports to.
   * The runs stop as `interrupted`, and both notes say so, so the conversation can offer to go on. A run
   * `owned` by a controller in this process is still going and is left alone, and so is one another machine drives.
   * Returns the conversations interrupted.
   */
  reconcileInterrupted(projectId: string, note = "Interrupted — the app closed while this run was in progress.", parentNote?: (title: string) => string, owned: (runId: string) => boolean = () => false): string[] {
    const here = this.here();
    const stale = (this.db(projectId).prepare("SELECT id, thread_id, device FROM plugin_agent_runs WHERE status = 'running'").all() as { id: string; thread_id: string; device: string | null }[])
      .filter((run) => !owned(run.id) && !elsewhere(run, here));
    for (const { id } of stale) this.interruptRun(projectId, id, note, parentNote);
    return [...new Set(stale.map((s) => s.thread_id))];
  }

  /** Stops one running run as `interrupted`, with the notes `reconcileInterrupted` writes. Null when it is not running. */
  interruptRun(projectId: string, runId: string, note: string, parentNote?: (title: string) => string): RunView | null {
    const db = this.db(projectId);
    const row = db.prepare("SELECT thread_id FROM plugin_agent_runs WHERE id = ? AND status = 'running'").get(runId) as { thread_id: string } | undefined;
    if (!row) return null;
    const threadId = row.thread_id;
    db.prepare("UPDATE plugin_agent_runs SET status = 'cancelled', stop = ?, error = ?, ended_at = ? WHERE id = ?").run(INTERRUPTED, note, Date.now(), runId);
    this.appendMessage(projectId, threadId, "system", { type: "note", text: note, interrupted: true }, runId);
    const thread = db.prepare("SELECT title, parent_id FROM plugin_agent_threads WHERE id = ?").get(threadId) as { title: string; parent_id: string | null } | undefined;
    if (parentNote && thread?.parent_id && this.thread(projectId, thread.parent_id)) this.appendMessage(projectId, thread.parent_id, "system", { type: "note", text: parentNote(thread.title), threadFor: threadId, interrupted: true }, null);
    return this.run(projectId, runId);
  }

  /**
   * The run that left this conversation interrupted: its last run, when the app's closing cut it short and
   * nobody has continued, waved it away or archived the conversation since. Null otherwise.
   */
  interruptedRun(projectId: string, threadId: string): RunView | null {
    const row = this.db(projectId)
      .prepare(`SELECT r.* FROM plugin_agent_runs r JOIN plugin_agent_threads t ON t.id = r.thread_id WHERE r.thread_id = ? AND t.archived = 0 ${NOT_WITHIN} ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1`)
      .get(threadId) as RunRow | undefined;
    return row && row.stop === INTERRUPTED && row.dismissed_at == null ? this.toRun(row) : null;
  }

  /** The project's open conversations left interrupted (see `interruptedRun`), on these surfaces. */
  interruptedThreads(projectId: string, surface: ThreadSurface | ThreadSurface[] = "assistant"): ThreadSummary[] {
    const surfaces = [surface].flat();
    const rows = this.db(projectId)
      .prepare(
        `SELECT t.* FROM plugin_agent_threads t JOIN plugin_agent_runs r ON r.id = (SELECT id FROM plugin_agent_runs r WHERE thread_id = t.id ${NOT_WITHIN} ORDER BY started_at DESC, rowid DESC LIMIT 1)
         WHERE t.project_id = ? AND t.archived = 0 AND t.surface IN (${surfaces.map(() => "?").join(",")}) AND r.stop = ? AND r.dismissed_at IS NULL ORDER BY t.updated_at DESC`
      )
      .all(projectId, ...surfaces, INTERRUPTED) as ThreadRow[];
    return rows.map(this.toThread);
  }

  /** The person waved the interruption away: the conversation stays as it is, no longer interrupted. Returns the run, or null when it was not interrupted. */
  dismissInterrupted(projectId: string, threadId: string): RunView | null {
    const run = this.interruptedRun(projectId, threadId);
    if (!run) return null;
    this.db(projectId).prepare("UPDATE plugin_agent_runs SET dismissed_at = ? WHERE id = ?").run(Date.now(), run.id);
    return this.run(projectId, run.id);
  }

  beginRun(projectId: string, threadId: string, engine: string): RunView {
    const id = randomUUID();
    const execution = this.thread(projectId, threadId)?.execution;
    this.db(projectId).prepare("INSERT INTO plugin_agent_runs (id, thread_id, status, engine, started_at, execution_json, device, app_version) VALUES (?, ?, 'running', ?, ?, ?, ?, ?)").run(id, threadId, engine, Date.now(), execution ? JSON.stringify(execution) : null, this.here(), this.appVersion);
    return this.run(projectId, id)!;
  }

  /** The conversation's run another machine is driving now, as far as this copy knows; null when none is. */
  runningElsewhere(projectId: string, threadId: string): RunView | null {
    const rows = this.db(projectId).prepare("SELECT * FROM plugin_agent_runs WHERE thread_id = ? AND status = 'running'").all(threadId) as RunRow[];
    const row = rows.find((r) => elsewhere(r, this.here()));
    return row ? this.toRun(row) : null;
  }

  /** Whether another machine had the conversation's latest run: an agent here no longer knows all that was said. */
  lastRunElsewhere(projectId: string, threadId: string): boolean {
    const row = this.db(projectId).prepare("SELECT device FROM plugin_agent_runs WHERE thread_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(threadId) as Pick<RunRow, "device"> | undefined;
    return !!row && elsewhere(row, this.here());
  }

  /** Stops the run another machine was driving, so this machine can go on with its conversation; `note` says so there. */
  takeOverRun(projectId: string, runId: string, note: string): RunView | null {
    const db = this.db(projectId);
    const row = db.prepare("SELECT * FROM plugin_agent_runs WHERE id = ? AND status = 'running'").get(runId) as RunRow | undefined;
    if (!row || !elsewhere(row, this.here())) return null;
    db.prepare("UPDATE plugin_agent_runs SET status = 'cancelled', stop = ?, error = ?, ended_at = ? WHERE id = ?").run(TAKEN_OVER, note, Date.now(), runId);
    this.appendMessage(projectId, row.thread_id, "system", { type: "note", text: note }, runId);
    return this.run(projectId, runId);
  }

  endRun(
    projectId: string,
    id: string,
    fields: { status: RunStatus; stop?: string; error?: string; usage?: { inputTokens?: number; outputTokens?: number }; metrics?: RunView["metrics"]; costUsd?: number; changes: number }
  ): RunView {
    this.db(projectId)
      .prepare("UPDATE plugin_agent_runs SET status = ?, stop = ?, error = ?, usage_json = ?, metrics_json = ?, cost_usd = ?, changes = ?, ended_at = ? WHERE id = ?")
      .run(
        fields.status,
        fields.stop ?? null,
        fields.error ?? null,
        fields.usage ? JSON.stringify({ inputTokens: fields.usage.inputTokens ?? 0, outputTokens: fields.usage.outputTokens ?? 0 }) : null,
        fields.metrics ? JSON.stringify(fields.metrics) : null,
        fields.costUsd ?? null,
        fields.changes,
        Date.now(),
        id
      );
    return this.run(projectId, id)!;
  }

  markReverted(projectId: string, id: string, kept: number): RunView {
    this.db(projectId).prepare("UPDATE plugin_agent_runs SET reverted = 1, kept = ? WHERE id = ?").run(kept, id);
    return this.run(projectId, id)!;
  }

  appendLedger(projectId: string, runId: string, seq: number, tool: string, args: unknown, ok: boolean, summary: string, ms: number): void {
    this.db(projectId)
      .prepare("INSERT INTO plugin_agent_ledger (id, run_id, seq, tool, args_json, ok, summary, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(ledgerId(), runId, seq, tool, JSON.stringify(args ?? {}).slice(0, 4000), ok ? 1 : 0, summary.slice(0, 500), ms);
  }

  cards(projectId: string, threadId: string): CardView[] {
    const rows = this.db(projectId).prepare("SELECT * FROM plugin_agent_cards WHERE thread_id = ? ORDER BY updated_at ASC").all(threadId) as {
      thread_id: string;
      card_id: string;
      schema_id: string;
      title: string;
      data_json: string;
      version: number;
      updated_by: string;
      updated_at: number;
    }[];
    return rows.map((r) => ({
      threadId: r.thread_id,
      id: r.card_id,
      schema: r.schema_id,
      title: r.title,
      data: JSON.parse(r.data_json),
      version: r.version,
      updatedBy: r.updated_by as Author,
      updatedAt: r.updated_at
    }));
  }

  setCard(projectId: string, threadId: string, card: { id: string; schema: string; title: string; data: unknown }, by: Author | "human"): CardView {
    this.db(projectId)
      .prepare(
        `INSERT INTO plugin_agent_cards (thread_id, card_id, schema_id, title, data_json, version, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(thread_id, card_id) DO UPDATE SET
           schema_id = excluded.schema_id, title = excluded.title, data_json = excluded.data_json,
           version = plugin_agent_cards.version + 1, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
      )
      .run(threadId, card.id, card.schema, card.title, JSON.stringify(card.data ?? null), by, Date.now());
    return this.cards(projectId, threadId).find((c) => c.id === card.id)!;
  }

  pending(projectId: string, threadId: string): PendingRecord | null {
    const row = this.db(projectId).prepare("SELECT * FROM plugin_agent_pending WHERE thread_id = ?").get(threadId) as PendingRow | undefined;
    if (!row) return null;
    return {
      threadId: row.thread_id,
      kind: row.kind,
      workflow: row.workflow,
      step: row.step,
      state: row.state_json ? JSON.parse(row.state_json) : null,
      question: JSON.parse(row.question_json) as PendingRecord["question"],
      accepts: row.accepts,
      waiveRule: row.waive_rule,
      waiveOn: row.waive_on_json ? (JSON.parse(row.waive_on_json) as string[]) : []
    };
  }

  setPending(projectId: string, threadId: string, record: Omit<PendingRecord, "threadId">): void {
    this.db(projectId)
      .prepare(
        `INSERT INTO plugin_agent_pending (thread_id, kind, workflow, step, state_json, question_json, accepts, waive_rule, waive_on_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET
           kind = excluded.kind, workflow = excluded.workflow, step = excluded.step, state_json = excluded.state_json,
           question_json = excluded.question_json, accepts = excluded.accepts, waive_rule = excluded.waive_rule,
           waive_on_json = excluded.waive_on_json, created_at = excluded.created_at`
      )
      .run(
        threadId,
        record.kind,
        record.workflow,
        record.step,
        record.state === null ? null : JSON.stringify(record.state),
        JSON.stringify(record.question),
        record.accepts,
        record.waiveRule,
        JSON.stringify(record.waiveOn),
        Date.now()
      );
  }

  clearPending(projectId: string, threadId: string): void {
    this.db(projectId).prepare("DELETE FROM plugin_agent_pending WHERE thread_id = ?").run(threadId);
  }

  parked(projectId: string, threadId: string): ParkView | null {
    const row = this.db(projectId).prepare("SELECT * FROM plugin_agent_parked WHERE thread_id = ?").get(threadId) as ParkedRow | undefined;
    return row ? toPark(row) : null;
  }

  allParked(projectId: string): ParkView[] {
    return (this.db(projectId).prepare("SELECT * FROM plugin_agent_parked ORDER BY until ASC").all() as ParkedRow[]).map(toPark);
  }

  park(projectId: string, park: ParkView): void {
    this.db(projectId)
      .prepare("INSERT OR REPLACE INTO plugin_agent_parked (thread_id, run_id, until, known, resume, attempt, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(park.threadId, park.runId, park.until, park.known ? 1 : 0, park.resume ? 1 : 0, park.attempt, Date.now());
  }

  unpark(projectId: string, threadId: string): boolean {
    return this.db(projectId).prepare("DELETE FROM plugin_agent_parked WHERE thread_id = ?").run(threadId).changes > 0;
  }

  brief(projectId: string): string | null {
    return this.briefView(projectId)?.body ?? null;
  }

  briefView(projectId: string): { body: string; updatedAt: number; previous: string | null } | null {
    const row = this.db(projectId).prepare("SELECT t.body, t.updated_at, k.previous FROM plugin_brief_texts t LEFT JOIN plugin_brief_kept k ON k.project_id = t.project_id WHERE t.project_id = ?").get(projectId) as { body: string; updated_at: number; previous: string | null } | undefined;
    return row ? { body: row.body, updatedAt: row.updated_at, previous: row.previous } : null;
  }

  /** The body it replaces is kept as the previous one, by the table's own triggers; writing the same text again keeps nothing new. */
  setBrief(projectId: string, body: string): void {
    this.db(projectId)
      .prepare("INSERT INTO plugin_brief_texts (project_id, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at")
      .run(projectId, body, Date.now());
  }

  /** The previous body back as the current one; what it replaces becomes the previous. False when there is none. */
  restoreBrief(projectId: string): boolean {
    const previous = this.briefView(projectId)?.previous ?? null;
    if (previous === null) return false;
    this.setBrief(projectId, previous);
    return true;
  }

  changesOf(projectId: string, runId: string): number {
    return (this.db(projectId).prepare("SELECT COUNT(*) AS n FROM oplog WHERE run_id = ?").get(runId) as { n: number }).n;
  }

  /** What the run netted out to, per entity — the facts behind "Changed N". */
  changedEntities(projectId: string, runId: string): { key: string; label: string; op: "created" | "updated" | "deleted" }[] {
    const rows = this.db(projectId).prepare("SELECT entity, entity_id, op, before_json, after_json FROM oplog WHERE run_id = ? ORDER BY seq ASC").all(runId) as {
      entity: string;
      entity_id: string;
      op: string;
      before_json: string | null;
      after_json: string | null;
    }[];
    const net = new Map<string, { first: string; last: string; snap: { key?: string; name?: string; title?: string } }>();
    for (const row of rows) {
      const snap = JSON.parse(row.after_json ?? row.before_json ?? "{}") as { key?: string; name?: string; title?: string };
      const seen = net.get(row.entity_id);
      if (seen) {
        seen.last = row.op;
        if (row.after_json) seen.snap = snap;
      } else {
        net.set(row.entity_id, { first: row.op, last: row.op, snap });
      }
    }
    const out: { key: string; label: string; op: "created" | "updated" | "deleted" }[] = [];
    for (const { first, last, snap } of net.values()) {
      if (first === "create" && (last === "delete" || last === "purge")) continue; // net nothing
      const op = first === "create" ? "created" : last === "delete" ? "deleted" : "updated";
      out.push({ key: snap.key ?? snap.name ?? "·", label: snap.title ?? (snap.key ? "" : (snap.name ?? "")), op });
    }
    return out.slice(0, 60);
  }
}
