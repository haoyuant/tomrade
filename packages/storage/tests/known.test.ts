import { describe, expect, it } from "vitest";
import { knownAfter, type Known } from "../src/known.js";

/**
 * Every case of what is known of a table once a snapshot is taken in. Across: what the snapshot has of it and what came of
 * settling that with what was here (-, none, rows), and whether the cache has rows then.
 */
const NONE: unknown[] = [];
const ROWS: unknown[] = [{ id: "x" }];
const CASES = [
  // The snapshot says nothing of it: only what this machine has to say stands.
  { theirs: undefined, here: true, rows: "rows", removed: "rows", empty: "unknown", unknown: "unknown" },
  { theirs: undefined, here: false, rows: "unknown", removed: "removed", empty: "unknown", unknown: "unknown" },
  // It says that there are none.
  { theirs: NONE, here: true, rows: "empty", removed: "empty", empty: "empty", unknown: "empty" },
  { theirs: NONE, here: false, rows: "empty", removed: "empty", empty: "empty", unknown: "empty" },
  // It has rows, and some are left.
  { theirs: ROWS, result: ROWS, here: true, rows: "rows", removed: "rows", empty: "rows", unknown: "rows" },
  // They did not get into the cache: the plugin is off, or its table is gone.
  { theirs: ROWS, result: ROWS, here: false, rows: "unknown", removed: "unknown", empty: "unknown", unknown: "unknown" },
  // It has rows, and none are left.
  { theirs: ROWS, result: NONE, here: false, rows: "removed", removed: "removed", empty: "removed", unknown: "removed" }
] as const;

describe("what is known of a table once a snapshot is taken in", () => {
  it.each(CASES)("theirs $theirs, result $result, here $here", ({ theirs, here, ...row }) => {
    const results = theirs === ROWS ? [(row as { result: unknown[] }).result] : [undefined, NONE, ROWS];
    for (const was of ["rows", "removed", "empty", "unknown"] as Known[]) for (const result of results) expect([was, knownAfter(was, theirs as unknown[] | undefined, result, here)]).toEqual([was, row[was]]);
    for (const result of results) expect(knownAfter(undefined, theirs as unknown[] | undefined, result, here)).toBe(row.unknown);
  });
});
