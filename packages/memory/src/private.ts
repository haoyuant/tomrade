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

/** One copy a day, the newest few kept. Written beside and then named, so one that was cut off is never taken for a copy. */
export function copyPrivate(db: ProjectDb, dir: string, now = new Date()): void {
  if (dir === ":memory:") return;
  const copies = path.join(dir, COPIES);
  const to = path.join(copies, `memory-${now.toISOString().slice(0, 10)}.db`);
  if (fs.existsSync(to)) return;
  fs.mkdirSync(copies, { recursive: true, mode: 0o700 });
  const half = `${to}.part`;
  fs.rmSync(half, { force: true });
  mine(half);
  db.handle.prepare("VACUUM INTO ?").run(half);
  fs.renameSync(half, to);
  for (const old of fs.readdirSync(copies).filter((name) => COPY.test(name)).sort().slice(0, -COPIES_KEPT)) fs.rmSync(path.join(copies, old), { force: true });
}
