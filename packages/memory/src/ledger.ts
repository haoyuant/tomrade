import fs from "node:fs";
import path from "node:path";
import { ProjectDb } from "@tomradex/db";
import type { Entry } from "./types.js";

/** Who had something written, as told by the program and not by the agent. */
export interface Origin {
  by: string;
  /** The tool or screen it came by. */
  via: string;
  runId: string | null;
  /** The conversation, in Tomrade or in a terminal; all it recorded can be taken back at once. */
  session: string | null;
  /** The person's words as the agent passed them on, which nobody but the agent vouches for. */
  said: string | null;
}

/** One write, whatever it changed: `before` null for what was new, `after` null for what went. */
export interface Written {
  seq: number;
  projectId: string;
  at: number;
  label: string;
  origin: Origin;
  changes: { before: Entry | null; after: Entry | null }[];
  undoneAt: number | null;
}

/** `ask`: nobody could be asked. `held`: from someone, or a conversation, not to be taken at its word. `outside`: a file changed outside Tomrade. `contested`: two machines changed it, and this one lost. */
export type WaitReason = "ask" | "held" | "outside" | "contested";

/** Something told to no agent until the person has looked at it. */
export interface Waiting {
  id: string;
  projectId: string;
  why: WaitReason;
  /** For a file, where it is; else the kind of entry. */
  about: string;
  /** What it says; null for a file taken away. */
  text: string | null;
  /** What is to be written once the person agrees, less what is only known then. */
  entry: Entry | null;
  /** The decision number it replaces. */
  supersedes: string | null;
  origin: Origin | null;
  at: number;
}

/** Where a changed file was seen: lying in the folder, on one side of a merge, or on one that has not landed yet. */
export type Side = "file" | "merge" | "landing";

const TABLES = `
CREATE TABLE IF NOT EXISTS waiting (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  why         TEXT NOT NULL,
  about       TEXT NOT NULL,
  side        TEXT,
  text        TEXT,
  entry_json  TEXT,
  supersedes  TEXT,
  origin_json TEXT,
  run_id      TEXT,
  session     TEXT,
  at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS waiting_project ON waiting (project_id, at);
CREATE TABLE IF NOT EXISTS placed (
  project_id TEXT NOT NULL,
  path       TEXT NOT NULL,
  PRIMARY KEY (project_id, path)
);
CREATE TABLE IF NOT EXISTS agreed (
  project_id TEXT NOT NULL,
  entry_id   TEXT NOT NULL,
  entry_json TEXT NOT NULL,
  PRIMARY KEY (project_id, entry_id)
);
CREATE TABLE IF NOT EXISTS written (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   TEXT NOT NULL,
  at           INTEGER NOT NULL,
  label        TEXT NOT NULL,
  origin_json  TEXT NOT NULL,
  run_id       TEXT,
  session      TEXT,
  changes_json TEXT NOT NULL,
  undone_at    INTEGER
);
CREATE INDEX IF NOT EXISTS written_project ON written (project_id, seq);
`;
const VERSION = 1;

interface WaitingRow { id: string; project_id: string; why: WaitReason; about: string; text: string | null; entry_json: string | null; supersedes: string | null; origin_json: string | null; at: number }
interface WrittenRow { seq: number; project_id: string; at: number; label: string; origin_json: string; changes_json: string; undone_at: number | null }

const toWaiting = (r: WaitingRow): Waiting => ({
  id: r.id, projectId: r.project_id, why: r.why, about: r.about, text: r.text, entry: r.entry_json ? (JSON.parse(r.entry_json) as Entry) : null,
  supersedes: r.supersedes, origin: r.origin_json ? (JSON.parse(r.origin_json) as Origin) : null, at: r.at
});
const toWritten = (r: WrittenRow): Written => ({
  seq: r.seq, projectId: r.project_id, at: r.at, label: r.label, origin: JSON.parse(r.origin_json) as Origin, changes: JSON.parse(r.changes_json) as Written["changes"], undoneAt: r.undone_at
});

/**
 * What stays on this computer whatever store the entries are in: what waits for the person, who had what written, and
 * what they last agreed to. Not in a project's cache, which may be thrown away and made anew from its folder.
 */
export class Ledger {
  private readonly db: ProjectDb;

  /** `dir` is the account's own; ":memory:" keeps it in RAM. */
  constructor(dir: string) {
    if (dir !== ":memory:") fs.mkdirSync(dir, { recursive: true });
    this.db = new ProjectDb("memory", dir === ":memory:" ? dir : path.join(dir, "memory.db"));
    const version = Number(this.db.pragma("user_version"));
    if (version > VERSION) {
      this.db.close();
      throw new Error(`${path.join(dir, "memory.db")} was written by a newer Tomrade`);
    }
    this.db.exec(TABLES);
    this.db.pragma(`user_version = ${VERSION}`);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(run: () => T): T {
    return this.db.transaction(run);
  }

  // ── waiting for the person ─────────────────────────────────────────────────

  waiting(projectId: string): Waiting[] {
    return (this.db.prepare("SELECT * FROM waiting WHERE project_id = ? AND side IS NOT 'landing' ORDER BY at, rowid").all(projectId) as WaitingRow[]).map(toWaiting);
  }

  oneWaiting(projectId: string, id: string): Waiting | null {
    const row = this.db.prepare("SELECT * FROM waiting WHERE project_id = ? AND id = ?").get(projectId, id) as WaitingRow | undefined;
    return row ? toWaiting(row) : null;
  }

  /** The same thing waiting already, by its id, goes on waiting as it is, only that it lies in the folder by now. False when nothing changed. */
  wait(item: Waiting, side: Side | null = null): boolean {
    return this.db.prepare(`INSERT INTO waiting (id, project_id, why, about, side, text, entry_json, supersedes, origin_json, run_id, session, at)
      VALUES (@id, @projectId, @why, @about, @side, @text, @entry, @supersedes, @origin, @runId, @session, @at) ON CONFLICT(id) DO UPDATE SET side = excluded.side WHERE waiting.side = 'merge' AND excluded.side = 'file'`)
      .run({ id: item.id, projectId: item.projectId, why: item.why, about: item.about, side, text: item.text, entry: item.entry && JSON.stringify(item.entry), supersedes: item.supersedes, origin: item.origin && JSON.stringify(item.origin), runId: item.origin?.runId ?? null, session: item.origin?.session ?? null, at: item.at }).changes > 0;
  }

  settle(projectId: string, id: string): boolean {
    return this.db.prepare("DELETE FROM waiting WHERE project_id = ? AND id = ?").run(projectId, id).changes > 0;
  }

  sided(projectId: string, side: Side): Waiting[] {
    return (this.db.prepare("SELECT * FROM waiting WHERE project_id = ? AND side = ? ORDER BY at, rowid").all(projectId, side) as WaitingRow[]).map(toWaiting);
  }

  /** All that waits of one conversation or run, taken back with the rest of it. */
  unwait(projectId: string, whose: Whose): number {
    const [column, value] = whoseColumn(whose);
    return this.db.prepare(`DELETE FROM waiting WHERE project_id = ? AND ${column} = ?`).run(projectId, value).changes;
  }

  // ── the files of a project as last found to be Tomrade's ───────────────────

  placed(projectId: string): Set<string> {
    return new Set(this.db.prepare("SELECT path FROM placed WHERE project_id = ?").pluck().all(projectId) as string[]);
  }

  place(projectId: string, rel: string, there: boolean): void {
    this.db.prepare(there ? "INSERT OR IGNORE INTO placed (project_id, path) VALUES (?, ?)" : "DELETE FROM placed WHERE project_id = ? AND path = ?").run(projectId, rel);
  }

  // ── what the person last agreed to ─────────────────────────────────────────

  agreed(projectId: string): Map<string, Entry> {
    return new Map((this.db.prepare("SELECT entry_id, entry_json FROM agreed WHERE project_id = ?").all(projectId) as { entry_id: string; entry_json: string }[]).map((r) => [r.entry_id, JSON.parse(r.entry_json) as Entry]));
  }

  agree(projectId: string, entry: Entry): void {
    this.db.prepare("INSERT INTO agreed (project_id, entry_id, entry_json) VALUES (?, ?, ?) ON CONFLICT(project_id, entry_id) DO UPDATE SET entry_json = excluded.entry_json WHERE entry_json <> excluded.entry_json").run(projectId, entry.id, JSON.stringify(entry));
  }

  forgetAgreed(projectId: string, id: string): void {
    this.db.prepare("DELETE FROM agreed WHERE project_id = ? AND entry_id = ?").run(projectId, id);
  }

  // ── what was written, for the history and to take it back ──────────────────

  write(entry: Omit<Written, "seq" | "undoneAt">): number {
    return Number(this.db.prepare("INSERT INTO written (project_id, at, label, origin_json, run_id, session, changes_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(entry.projectId, entry.at, entry.label, JSON.stringify(entry.origin), entry.origin.runId, entry.origin.session, JSON.stringify(entry.changes)).lastInsertRowid);
  }

  /** Newest first. */
  history(projectId: string, limit: number): Written[] {
    return (this.db.prepare("SELECT * FROM written WHERE project_id = ? ORDER BY seq DESC LIMIT ?").all(projectId, limit) as WrittenRow[]).map(toWritten);
  }

  /** Newest first, and only what still stands. */
  of(projectId: string, whose: Whose): Written[] {
    const [column, value] = whoseColumn(whose);
    return (this.db.prepare(`SELECT * FROM written WHERE project_id = ? AND ${column} = ? AND undone_at IS NULL ORDER BY seq DESC`).all(projectId, value) as WrittenRow[]).map(toWritten);
  }

  one(projectId: string, seq: number): Written | null {
    const row = this.db.prepare("SELECT * FROM written WHERE project_id = ? AND seq = ?").get(projectId, seq) as WrittenRow | undefined;
    return row ? toWritten(row) : null;
  }

  undone(seq: number, at: number | null): void {
    this.db.prepare("UPDATE written SET undone_at = ? WHERE seq = ?").run(at, seq);
  }

  /** What was undone can no longer be done again. */
  forgetUndone(projectId: string): void {
    this.db.prepare("DELETE FROM written WHERE project_id = ? AND undone_at IS NOT NULL").run(projectId);
  }
}

export type Whose = { runId: string } | { session: string };
const whoseColumn = (whose: Whose): ["run_id" | "session", string] => ("runId" in whose ? ["run_id", whose.runId] : ["session", whose.session]);
