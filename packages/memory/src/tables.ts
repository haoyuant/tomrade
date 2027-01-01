import type { Migration, PluginTableSpec, ProjectDb } from "@tomradex/db";
import { fixed, flawOf, inOrder, stored } from "./entry.js";
import { hashOf } from "./split.js";
import type { Change, CommitResult, Entry, Layer, Loaded, MemoryStore, Problem, Scope, Stored } from "./types.js";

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

/** Which rows of which file: `owner` is a project, or "" for what is the person's own. */
interface Rows {
  db: ProjectDb;
  table: string;
  owner: string;
}

function readEntries({ db, table, owner }: Rows): Loaded {
  const entries: Stored[] = [];
  const unreadable: Problem[] = [];
  for (const row of db.prepare(`SELECT * FROM ${table} WHERE project_id = ?`).all(owner) as Row[]) {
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
    else entries.push(fixed(stored(entry)));
  }
  return { entries: inOrder(entries), unreadable };
}

function commitEntries(rows: Rows, changes: readonly Change[]): CommitResult {
  const { db, table, owner } = rows;
  return db.transaction(() => {
    const { entries, unreadable } = readEntries(rows);
    const now = new Map(entries.map((entry) => [entry.id, entry]));
    const flawed = new Map(unreadable.map(({ at, rev }) => [at, rev]));
    const taken = db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`);
    const stale = changes.flatMap((change) => {
      const id = change.op === "put" ? change.entry.id : change.id;
      const there = now.get(id) ?? null;
      if (change.op === "remove" && flawed.get(id) === change.expected) return [];
      // One that is there but does not read is nobody's to write over.
      return (there?.rev ?? null) === change.expected && (there || !taken.get(id)) ? [] : [{ id, now: there }];
    });
    if (stale.length) return { ok: false, stale };
    const put = db.prepare(`INSERT INTO ${table} (id, project_id, kind, ord, title, body, status, areas_json, confirmed, meta_json, updated_at)
      VALUES (@id, @owner, @kind, @order, @title, @body, @status, @areas, @confirmed, @meta, @updatedAt)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, ord = excluded.ord, title = excluded.title, body = excluded.body, status = excluded.status,
        areas_json = excluded.areas_json, confirmed = excluded.confirmed, meta_json = excluded.meta_json, updated_at = excluded.updated_at`);
    const remove = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    const written: Stored[] = [];
    for (const change of changes) {
      if (change.op === "remove") {
        remove.run(change.id);
        continue;
      }
      const { rev: _rev, ...e } = change.entry as Stored;
      put.run({ id: e.id, owner, kind: e.kind, order: e.order, title: e.title, body: e.body, status: e.status, areas: JSON.stringify(e.areas), confirmed: e.confirmed, meta: JSON.stringify(e.meta), updatedAt: e.updatedAt });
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

/** Another whenever anything was written to the file, by this connection or by another. */
const stateOf = (db: ProjectDb): string => `${(db.prepare("SELECT total_changes() AS n").get() as { n: number }).n}:${db.pragma("data_version")}`;

/** Entries as rows of a table: a project's own, which travel, merge and go with it, or one in the account's own file on this computer. */
export class TableStore implements MemoryStore {
  private readonly watching = new Map<string, Set<() => void>>();
  /** What was read last, and of which state of the file: asked for several times before every turn. */
  private readonly read = new WeakMap<ProjectDb, Map<string, { state: string; loaded: Loaded }>>();

  constructor(
    readonly info: MemoryStore["info"],
    private readonly table: string,
    private readonly dbOf: (projectId: string) => ProjectDb
  ) {}

  private rows(scope: Scope): Rows {
    if (!this.info.layers.includes(scope.layer)) throw new Error(`${this.info.id} keeps no ${scope.layer} entries`);
    const owner = scope.layer === "project" ? scope.projectId : "";
    return { db: this.dbOf(owner), table: this.table, owner };
  }

  peek(scope: Scope): Loaded {
    const rows = this.rows(scope);
    // What a transaction has open may yet be rolled back, and nothing would tell.
    if (rows.db.handle.inTransaction) return readEntries(rows);
    const state = stateOf(rows.db);
    const read = this.read.get(rows.db) ?? new Map<string, { state: string; loaded: Loaded }>();
    this.read.set(rows.db, read);
    const last = read.get(rows.owner);
    if (last?.state === state) return last.loaded;
    const loaded = readEntries(rows);
    read.set(rows.owner, { state, loaded });
    return loaded;
  }

  async load(scope: Scope): Promise<Loaded> {
    return this.peek(scope);
  }

  async commit(scope: Scope, changes: readonly Change[]): Promise<CommitResult> {
    return this.put(scope, changes);
  }

  /** `commit`, within the transaction the caller has open. */
  put(scope: Scope, changes: readonly Change[]): CommitResult {
    const rows = this.rows(scope);
    const result = commitEntries(rows, changes);
    if (result.ok && changes.length) this.changed(rows.owner);
    return result;
  }

  watch(scope: Scope, changed: () => void): () => void {
    const { owner } = this.rows(scope);
    const listeners = this.watching.get(owner) ?? new Set();
    this.watching.set(owner, listeners.add(changed));
    return () => void listeners.delete(changed);
  }

  /** Rows came in another way: with the project's folder, or from another machine. */
  changed(owner: string): void {
    for (const listener of [...(this.watching.get(owner) ?? [])]) listener();
  }
}

const both: readonly Layer[] = ["project", "personal"];
export const projectStore = (dbOf: (projectId: string) => ProjectDb): TableStore => new TableStore({ id: "memory-tables", title: "Tomrade", layers: ["project"], remote: false }, ENTRIES, dbOf);
/** What stays on this computer: a project's under its id, the person's own under none. */
export const OWN_TABLE = `CREATE TABLE IF NOT EXISTS entries (${ENTRY_COLUMNS}\n);\nCREATE INDEX IF NOT EXISTS entries_project ON entries (project_id);`;
export const ownStore = (db: ProjectDb): TableStore => new TableStore({ id: "memory-here", title: "Tomrade", layers: both, remote: false }, "entries", () => db);
