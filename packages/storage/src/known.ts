import type { ProjectDb } from "@tomradex/db";
import type { ProjectState } from "./state.js";

/**
 * What this machine knows of a plugin's table that always travels (`<namespace>/<table>`), noted in the cache beside its rows:
 * - `rows`: it has rows, and others have had some of them;
 * - `removed`: the last of those was taken away here, or by a merge made here, and that has yet to reach the others;
 * - `empty`: a snapshot said that it has none;
 * - `unknown`: none of these. A table that is empty then says nothing: a snapshot may have come without it, or its plugin was off.
 * Only `removed` and `empty` are sent out as an empty table, which every reader takes for a removal.
 */
export type Known = "rows" | "removed" | "empty" | "unknown";

/** A plugin's table as a state has it. */
export const rowsOf = (state: ProjectState, key: string): Record<string, unknown>[] | undefined => {
  const [ns, table] = key.split("/");
  return state.plugins?.[ns!]?.[table!];
};

const quoted = (key: string): string => `"${key.split("/")[1]!.replaceAll('"', '""')}"`;

/** Whether a table has rows here; null where there is no such table, or it cannot be read. */
export function hasRows(db: ProjectDb, key: string): boolean | null {
  try {
    return !!db.prepare(`SELECT 1 FROM ${quoted(key)} LIMIT 1`).get();
  } catch {
    return null;
  }
}

/** Whether notes are kept in this cache: not in one that could not be written to when it was opened. */
const noting = (db: ProjectDb): boolean => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tomrade_known'").get();

export function knownOf(db: ProjectDb): Map<string, Known> {
  if (!noting(db)) return new Map();
  return new Map((db.prepare("SELECT key, state FROM tomrade_known").all() as { key: string; state: Known }[]).map((row) => [row.key, row.state]));
}

export function noteKnown(db: ProjectDb, key: string, state: Known): void {
  if (!noting(db)) return;
  db.prepare("INSERT INTO tomrade_known (key, state) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state WHERE state <> excluded.state").run(key, state);
}

/** The caches whose notes began while they were open, as now. */
const begun = new WeakSet<ProjectDb>();

/**
 * Notes from here on when the last row of one of these tables goes, by whatever SQL. The triggers stay in the file: an
 * earlier Tomrade that opens it in between notes a removal too. `first` says what is known of a table not noted yet, and
 * whether the notes began only now: a plugin may register a while after its project was opened.
 */
export function watchKnown(db: ProjectDb, keys: string[], first: (key: string, fresh: boolean) => Known): void {
  // All or nothing: notes that were begun without what was known then would be taken for whole ones on the next start.
  const began = db.transaction(() => {
    const begins = !noting(db);
    if (begins) db.exec("CREATE TABLE tomrade_known (key TEXT PRIMARY KEY, state TEXT NOT NULL)");
    watch(db, keys, (key) => first(key, begins || begun.has(db)));
    return begins;
  });
  if (began) begun.add(db);
}

function watch(db: ProjectDb, keys: string[], first: (key: string) => Known): void {
  const master = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?");
  const noted = knownOf(db);
  for (const key of keys) {
    if (!noted.has(key)) noteKnown(db, key, first(key));
    if (hasRows(db, key) === null) continue;
    const table = quoted(key);
    const now = (state: Known, was: Known) => `BEGIN UPDATE tomrade_known SET state = '${state}' WHERE key = '${key.replaceAll("'", "''")}' AND state = '${was}'; END`;
    const triggers = { emptied: `AFTER DELETE ON ${table} WHEN NOT EXISTS (SELECT 1 FROM ${table}) ${now("removed", "rows")}`, filled: `AFTER INSERT ON ${table} ${now("rows", "removed")}` };
    for (const [kind, body] of Object.entries(triggers)) {
      const name = `tomrade_${kind}_${key}`;
      const made = `CREATE TRIGGER "${name.replaceAll('"', '""')}" ${body}`;
      const there = master.get(name) as { sql: string } | undefined;
      // One that went along with a table renamed away watches the wrong one.
      if (there?.sql === made) continue;
      if (there) db.exec(`DROP TRIGGER "${name.replaceAll('"', '""')}"`);
      db.exec(made);
    }
  }
}

/**
 * What is known of a table once a snapshot is taken in: `was` before that, `theirs` as the snapshot has it, `result` as it
 * was settled with what was here (the snapshot's own where nothing was), `here` whether the cache has rows now.
 */
export function knownAfter(was: Known | undefined, theirs: unknown[] | undefined, result: unknown[] | undefined, here: boolean): Known {
  // It says nothing of the table: what this machine has to say stands, and what it only had from a snapshot does not.
  if (!theirs) return here ? (was === "rows" || was === "removed" ? "rows" : "unknown") : was === "removed" ? "removed" : "unknown";
  if (!theirs.length) return "empty";
  // They have rows. That none are left was settled here, and they have yet to hear of it.
  if (result && !result.length) return "removed";
  // With the plugin off, its rows lie elsewhere.
  return here ? "rows" : "unknown";
}
