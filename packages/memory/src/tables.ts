import type { Migration, PluginTableSpec, ProjectDb } from "@tomradex/db";
import { flawOf, inOrder, stored } from "./entry.js";
import { hashOf } from "./split.js";
import type { Change, CommitResult, Entry, Loaded, MemoryStore, Problem, Scope, Stored } from "./types.js";

export const NAMESPACE = "memory";
export const ENTRIES = "plugin_memory_entries";
export const MARKS = "plugin_memory_marks";

const ENTRY_COLUMNS = `
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  kind        TEXT NOT NULL,
  ord         REAL NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  status      TEXT NOT NULL,
  areas_json  TEXT NOT NULL DEFAULT '[]',
  confirmed   TEXT,
  meta_json   TEXT NOT NULL DEFAULT '{}',
  updated_at  INTEGER NOT NULL`;

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS plugin_memory_entries (${ENTRY_COLUMNS}
);
CREATE TABLE IF NOT EXISTS plugin_memory_copies (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plugin_memory_marks (
  id         TEXT PRIMARY KEY,
  project_id TEXT NOT NULL
);
`
  }
];

/**
 * Rules and decisions go wherever the project does, as their files always did. `copies` are the hashes of every file ever
 * written from them, by any machine: what tells such a file from one somebody edited. `marks` say what was taken in from
 * before there was this table, so no machine takes it in twice.
 */
export const TABLES = {
  plugin_memory_entries: {
    project: "project_id",
    export: { order: "id", always: true, latest: { clock: "updated_at", together: ["kind", "title", "body", "status", "areas_json", "confirmed"] } }
  },
  // Written for every project, a first-run one nobody has used too.
  plugin_memory_copies: { project: "project_id", untouched: "1", export: { order: "id", always: true, appendOnly: true } },
  plugin_memory_marks: { project: "project_id", untouched: "1", export: { order: "id", always: true, appendOnly: true } }
} as const satisfies Record<string, PluginTableSpec>;

interface Row {
  id: string;
  kind: string;
  ord: number;
  title: string;
  body: string;
  status: string;
  areas_json: string;
  confirmed: string | null;
  meta_json: string;
  updated_at: number;
}

/** A row as another machine or a merge has it; null where it is none. */
export function entryOf(row: Record<string, unknown>): Entry | null {
  try {
    const entry = toEntry(row as unknown as Row);
    return flawOf(entry) ? null : entry;
  } catch {
    return null;
  }
}

/** The entries among rows as a snapshot or another machine has them, in the order they are told: a file has them by id. */
export const entriesOf = (rows: readonly Record<string, unknown>[]): Entry[] => inOrder(rows.flatMap((row) => entryOf(row) ?? []));

const toEntry = (r: Row): Entry => ({
  id: r.id, kind: r.kind as Entry["kind"], order: r.ord, title: r.title, body: r.body, status: r.status as Entry["status"],
  areas: JSON.parse(r.areas_json) as string[], confirmed: r.confirmed, meta: JSON.parse(r.meta_json) as Record<string, unknown>, updatedAt: r.updated_at
});

/** A project's rows, read now: the store's own, and what `memory` may ask in the same moment as the rest of a write. */
export function readEntries(db: ProjectDb): { entries: Stored[]; unreadable: Problem[] } {
  const entries: Stored[] = [];
  const unreadable: Problem[] = [];
  for (const row of db.prepare("SELECT * FROM plugin_memory_entries").all() as Row[]) {
    const rev = hashOf(JSON.stringify(row));
    let entry: Entry;
    try {
      entry = toEntry(row);
    } catch {
      unreadable.push({ at: row.id, kind: row.kind, why: "its fields do not read", rev });
      continue;
    }
    const flaw = flawOf(entry);
    if (flaw) unreadable.push({ at: row.id, kind: row.kind, why: flaw, rev });
    else entries.push(stored(entry));
  }
  return { entries: inOrder(entries), unreadable };
}

export function commitEntries(db: ProjectDb, projectId: string, changes: readonly Change[]): CommitResult {
  return db.transaction(() => {
    const { entries, unreadable } = readEntries(db);
    const now = new Map(entries.map((entry) => [entry.id, entry]));
    const flawed = new Map(unreadable.map(({ at, rev }) => [at, rev]));
    const taken = db.prepare("SELECT 1 FROM plugin_memory_entries WHERE id = ?");
    const stale = changes.flatMap((change) => {
      const id = change.op === "put" ? change.entry.id : change.id;
      const there = now.get(id) ?? null;
      if (change.op === "remove" && flawed.get(id) === change.expected) return [];
      // One that is there but does not read is nobody's to write over.
      return (there?.rev ?? null) === change.expected && (there || !taken.get(id)) ? [] : [{ id, now: there }];
    });
    if (stale.length) return { ok: false, stale };
    const put = db.prepare(`INSERT INTO plugin_memory_entries (id, project_id, kind, ord, title, body, status, areas_json, confirmed, meta_json, updated_at)
      VALUES (@id, @projectId, @kind, @order, @title, @body, @status, @areas, @confirmed, @meta, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, ord = excluded.ord, title = excluded.title, body = excluded.body, status = excluded.status,
        areas_json = excluded.areas_json, confirmed = excluded.confirmed, meta_json = excluded.meta_json, updated_at = excluded.updated_at`);
    const remove = db.prepare("DELETE FROM plugin_memory_entries WHERE id = ?");
    const written: Stored[] = [];
    for (const change of changes) {
      if (change.op === "remove") {
        remove.run(change.id);
        continue;
      }
      const { rev: _rev, ...e } = change.entry as Stored;
      put.run({ id: e.id, projectId, kind: e.kind, order: e.order, title: e.title, body: e.body, status: e.status, areas: JSON.stringify(e.areas), confirmed: e.confirmed, meta: JSON.stringify(e.meta), updatedAt: e.updatedAt });
      written.push(stored(e));
    }
    return { ok: true, entries: written };
  });
}

/** What was taken in from the files that held it before there were entries. */
export const TAKEN = ["rules", "decisions"] as const;
export type Taken = (typeof TAKEN)[number];

const column = (db: ProjectDb, table: "copies" | "marks") => db.prepare(`SELECT id FROM plugin_memory_${table}`).all().map((row) => (row as { id: string }).id);
const add = (db: ProjectDb, table: "copies" | "marks", projectId: string, ids: readonly string[]) => {
  const insert = db.prepare(`INSERT OR IGNORE INTO plugin_memory_${table} (id, project_id) VALUES (?, ?)`);
  for (const id of ids) insert.run(id, projectId);
};

export const takenOf = (db: ProjectDb): Set<string> => new Set(column(db, "marks"));
export const markTaken = (db: ProjectDb, projectId: string, taken: readonly Taken[]): void => add(db, "marks", projectId, taken);
export const copiesOf = (db: ProjectDb): string[] => column(db, "copies");
export const knowCopies = (db: ProjectDb, projectId: string, hashes: readonly string[]): void => add(db, "copies", projectId, hashes);

/** The store Tomrade comes with: a project's entries are rows of the project, and travel, merge and go with it. */
export class TableStore implements MemoryStore {
  readonly info = { id: "memory-tables", title: "Tomrade", layers: ["project"], remote: false } as const;
  private readonly watching = new Map<string, Set<() => void>>();

  constructor(private readonly dbOf: (projectId: string) => ProjectDb) {}

  private project(scope: Scope): string {
    if (scope.layer !== "project") throw new Error(`${this.info.id} keeps no ${scope.layer} entries`);
    return scope.projectId;
  }

  peek(scope: Scope): Loaded {
    return readEntries(this.dbOf(this.project(scope)));
  }

  async load(scope: Scope): Promise<Loaded> {
    return this.peek(scope);
  }

  async commit(scope: Scope, changes: readonly Change[]): Promise<CommitResult> {
    return this.put(this.project(scope), changes);
  }

  /** `commit`, within the transaction the caller has open. */
  put(projectId: string, changes: readonly Change[]): CommitResult {
    const result = commitEntries(this.dbOf(projectId), projectId, changes);
    if (result.ok && changes.length) this.changed(projectId);
    return result;
  }

  watch(scope: Scope, changed: () => void): () => void {
    const projectId = this.project(scope);
    const listeners = this.watching.get(projectId) ?? new Set();
    this.watching.set(projectId, listeners.add(changed));
    return () => void listeners.delete(changed);
  }

  /** Rows came in another way: with the project's folder, or from another machine. */
  changed(projectId: string): void {
    for (const listener of [...(this.watching.get(projectId) ?? [])]) listener();
  }
}
