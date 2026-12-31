import type { Queryable } from "@tomradex/db";

type Row = Record<string, unknown>;

/** What SQLite puts in a column no value was given for. Asked of SQLite itself: it takes defaults no SELECT does, and gives them the column's type. */
function defaultOf(db: Queryable, type: string, value: string): unknown {
  // An expression is told without the parentheses it must have.
  for (const given of [value, `(${value})`]) {
    try {
      db.prepare(`CREATE TEMP TABLE tomrade_default (one INTEGER, value ${type} DEFAULT ${given})`).run();
    } catch {
      continue;
    }
    try {
      db.prepare("INSERT INTO temp.tomrade_default (one) VALUES (1)").run();
      return (db.prepare("SELECT value FROM temp.tomrade_default").all() as Row[])[0]!.value;
    } finally {
      db.prepare("DROP TABLE temp.tomrade_default").run();
    }
  }
  return null;
}

/**
 * A plugin's table after a rebuild: the folder's rows, with those added or changed here since both last had the same
 * (`before`) in place of them, unless the folder's changed since as well. Worked out before anything is written, so
 * no row is taken out again and takes those that hang on it along. `replaced` are the ones that gave way, for a plugin
 * that keeps what a row said before (the brief does). Rows go by the columns the table has here: one a row was written
 * without counts as its default, so a version that added a column has not changed every row.
 */
export function keptRows(db: Queryable, table: string, here: Row[], folder: Row[] | undefined, before: Row[] = []): { rows: Row[]; replaced: Row[] } {
  if (!folder) return { rows: here, replaced: [] };
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; dflt_value: string | null; pk: number }[];
  const defaults = new Map<string, unknown>();
  const missing = ({ name, type, dflt_value: value }: (typeof columns)[number]) => {
    if (!defaults.has(name)) defaults.set(name, value === null ? null : defaultOf(db, type, value));
    return defaults.get(name);
  };
  const whole = (row: Row): Row => Object.fromEntries(columns.map((c) => [c.name, c.name in row ? row[c.name] : missing(c)]));
  const key = columns.filter((c) => c.pk > 0).map((c) => c.name);
  const keyOf = (row: Row) => JSON.stringify((key.length ? key : columns.map((c) => c.name)).map((c) => row[c]));
  const same = (a: Row, b: Row, names: string[]) => JSON.stringify(names.map((c) => a[c])) === JSON.stringify(names.map((c) => b[c]));
  const all = columns.map((c) => c.name);

  const last = new Map(before.map((row) => whole(row)).map((row) => [keyOf(row), row]));
  const theirs = new Map<string, { row: Row; news: boolean }>();
  for (const given of folder) {
    const row = whole(given);
    const was = last.get(keyOf(row));
    // An earlier version writes a row without the columns it does not know; that alone is no change.
    theirs.set(keyOf(row), { row, news: !was || !same(row, was, all.filter((c) => c in given)) });
  }
  const ours: Row[] = [];
  const replaced: Row[] = [];
  for (const given of here) {
    const row = whole(given);
    const k = keyOf(row);
    const was = last.get(k);
    if (was && same(row, was, all)) continue;
    const other = theirs.get(k);
    if (other) replaced.push(other.news ? row : other.row);
    if (other?.news) continue;
    ours.push(row);
    theirs.delete(k);
  }
  // The folder's come last: where two rows cannot both be, the later one stands.
  return { rows: [...ours, ...[...theirs.values()].map(({ row }) => row)], replaced };
}
