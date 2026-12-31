import type { ProjectDb } from "@tomradex/db";
import type { ProjectState } from "./state.js";

/**
 * What this machine knows of a plugin's table that always travels (`<namespace>/<table>`), noted in the cache beside its rows:
 * - `rows`: it has rows others have seen;
 * - `removed`: the last of those was taken away here, and that has yet to reach the others;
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

export function knownOf(db: ProjectDb): Map<string, Known> {
  return new Map((db.prepare("SELECT key, state FROM tomrade_known").all() as { key: string; state: Known }[]).map((row) => [row.key, row.state]));
}

export function noteKnown(db: ProjectDb, key: string, state: Known): void {
  db.prepare("INSERT INTO tomrade_known (key, state) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state WHERE state <> excluded.state").run(key, state);
}

/** Notes from here on when the last row of one of these tables goes, by whatever SQL. `first` says what is known of one not noted yet. */
export function watchKnown(db: ProjectDb, keys: string[], first: (key: string) => Known): void {
  db.exec("CREATE TABLE IF NOT EXISTS tomrade_known (key TEXT PRIMARY KEY, state TEXT NOT NULL)");
  const noted = knownOf(db);
  for (const key of keys) {
    if (!noted.has(key)) noteKnown(db, key, first(key));
    if (hasRows(db, key) === null) continue;
    const [name, table] = [key.replaceAll('"', '""'), quoted(key)];
    const now = (state: Known, was: Known) => `BEGIN UPDATE tomrade_known SET state = '${state}' WHERE key = '${key.replaceAll("'", "''")}' AND state = '${was}'; END`;
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS "tomrade_emptied_${name}" AFTER DELETE ON main.${table} WHEN NOT EXISTS (SELECT 1 FROM ${table}) ${now("removed", "rows")}`);
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS "tomrade_filled_${name}" AFTER INSERT ON main.${table} ${now("rows", "removed")}`);
  }
}

/** What is known of a table once a snapshot is taken in: `was` before that, `theirs` as the snapshot has it, `here` whether there are rows by now. */
export function knownAfter(was: Known | undefined, theirs: unknown[] | undefined, here: boolean, loaded: boolean): Known {
  if (theirs && !theirs.length) return "empty";
  if (here) return theirs || was === "rows" || was === "removed" ? "rows" : "unknown";
  // Not in the snapshot, or its rows went here before; with the plugin off, rows that came lie elsewhere.
  return was === "removed" && loaded ? "removed" : "unknown";
}
