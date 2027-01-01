import fs from "node:fs";
import path from "node:path";
import { ProjectDb } from "@tomradex/db";

const FILE = "memory.db";
const COPIES = "copies";
const COPY = /^memory-\d{4}-\d{2}-\d{2}\.db$/;
const COPIES_KEPT = 7;
const VERSION = 1;

/**
 * The file for what stays on this computer. Not in a project's cache, which may be thrown away and made anew from its
 * folder: nothing else has what is in here. `dir` is the account's own; ":memory:" keeps it in RAM.
 */
export function openPrivate(dir: string, tables: string): ProjectDb {
  if (dir !== ":memory:") {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    mine(path.join(dir, FILE));
  }
  const db = new ProjectDb("memory", dir === ":memory:" ? dir : path.join(dir, FILE));
  try {
    if (Number(db.pragma("user_version")) > VERSION) throw new Error(`${path.join(dir, FILE)} was written by a newer Tomrade`);
    // What the person deletes is not to be found in the file afterwards.
    db.pragma("secure_delete = ON");
    db.exec(tables);
    db.pragma(`user_version = ${VERSION}`);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** There before SQLite makes it, as its own would be for everybody on this computer to read. */
function mine(file: string): void {
  fs.closeSync(fs.openSync(file, "a", 0o600));
  fs.chmodSync(file, 0o600);
}

export const REMOVED_TABLE = "CREATE TABLE IF NOT EXISTS removed (project_id TEXT PRIMARY KEY) WITHOUT ROWID;";
export const noteRemoved = (db: ProjectDb, projectId: string): void => void db.prepare("INSERT OR IGNORE INTO removed (project_id) VALUES (?)").run(projectId);
export const noteBack = (db: ProjectDb, projectId: string): void => void db.prepare("DELETE FROM removed WHERE project_id = ?").run(projectId);
/** The projects the person removed that have entries here still. One may have come back since. */
export const removedFrom = (db: ProjectDb): string[] => db.prepare(`SELECT project_id FROM removed WHERE project_id IN (${OF_A_PROJECT.map((table) => `SELECT project_id FROM ${table}`).join(" UNION ")})`).pluck().all() as string[];

/** Every table a project's words may be in, `Ledger`'s among them. */
const OF_A_PROJECT = ["entries", "waiting", "agreed", "written", "doubt"] as const;

/** Deletes a project's entries here, from the copies too. */
export function forgetProject(db: ProjectDb, dir: string, projectId: string): void {
  for (const table of OF_A_PROJECT) db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
  cleanCopies(db, dir, OF_A_PROJECT, "project_id = ?", projectId);
}

/** Takes what is only about a removed project out of the copies, as it is here: its entries stay until the person deletes them. */
export function forgetAsides(db: ProjectDb, dir: string, projectId: string): void {
  cleanCopies(db, dir, OF_A_PROJECT.filter((table) => table !== "entries"), "project_id = ?", projectId, true);
}

/** Takes a deleted entry of the person's own out of the copies as well: gone is gone. */
export const forgetInCopies = (db: ProjectDb, dir: string, id: string): void => cleanCopies(db, dir, ["entries"], "project_id = '' AND id = ?", id);

/** One that cannot be cleaned is thrown away; `spare`: not one that is merely in use, which goes with the days. */
function cleanCopies(db: ProjectDb, dir: string, tables: readonly string[], where: string, value: string, spare = false): void {
  if (dir === ":memory:") return;
  db.pragma("wal_checkpoint(TRUNCATE)");
  const copies = path.join(dir, COPIES);
  if (!fs.existsSync(copies)) return;
  dropHalves(copies);
  for (const name of fs.readdirSync(copies).filter((name) => COPY.test(name))) {
    const file = path.join(copies, name);
    try {
      const copy = new ProjectDb("memory-copy", file);
      try {
        copy.pragma("secure_delete = ON");
        const has = copy.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
        for (const table of tables) if (has.get(table)) copy.prepare(`DELETE FROM ${table} WHERE ${where}`).run(value);
        copy.pragma("wal_checkpoint(TRUNCATE)");
      } finally {
        copy.close();
      }
    } catch (error) {
      if (spare && (error as { code?: string }).code?.startsWith("SQLITE_BUSY")) continue;
      fs.rmSync(file, { force: true });
    }
  }
}

/** A copy that was cut off is none, and would be cleaned by nobody. */
function dropHalves(copies: string): void {
  for (const name of fs.readdirSync(copies).filter((name) => name.endsWith(".part"))) fs.rmSync(path.join(copies, name), { force: true });
}

/** One copy a day, the newest few kept. Written beside and then named, so one that was cut off is never taken for a copy. */
export function copyPrivate(db: ProjectDb, dir: string, now = new Date()): void {
  if (dir === ":memory:") return;
  const copies = path.join(dir, COPIES);
  const to = path.join(copies, `memory-${now.toISOString().slice(0, 10)}.db`);
  fs.mkdirSync(copies, { recursive: true, mode: 0o700 });
  dropHalves(copies);
  if (fs.existsSync(to)) return;
  const half = `${to}.part`;
  mine(half);
  db.handle.prepare("VACUUM INTO ?").run(half);
  fs.renameSync(half, to);
  for (const old of fs.readdirSync(copies).filter((name) => COPY.test(name)).sort().slice(0, -COPIES_KEPT)) fs.rmSync(path.join(copies, old), { force: true });
}
