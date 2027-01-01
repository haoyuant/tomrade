import { inOrder } from "./entry.js";
import type { Change, CommitResult, Kind, Loaded, Problem, ReadyStore, Scope, Stored } from "./types.js";

/** What goes with the project, and what stays on this computer. */
export interface ShelfSet {
  project: ReadyStore;
  here: ReadyStore;
  brief: ReadyStore;
}
export type Shelf = keyof ShelfSet;

const scopeOf = (projectId: string): Scope => ({ layer: "project", projectId });
export const shelfOf = (kind: Kind): Shelf => (kind === "lesson" ? "here" : kind === "fact" ? "brief" : "project");

/** A project's entries as one, wherever each is kept. */
export class Shelves {
  constructor(private readonly on: ShelfSet) {}

  peek(projectId: string): Loaded {
    const here = only(this.on.here.peek(scopeOf(projectId)), "here");
    const project = only(this.on.project.peek(scopeOf(projectId)), "project", new Set(here.entries.map((entry) => entry.id)));
    // Its store makes the entries itself, each of them a fact.
    const facts = this.on.brief.peek(scopeOf(projectId)).entries;
    return { entries: inOrder([...project.entries, ...here.entries, ...facts]), unreadable: [...project.unreadable, ...here.unreadable.map((problem) => ({ ...problem, here: true }))] };
  }

  /** All of it or none: so whatever a commit changes is kept in one place. */
  async commit(projectId: string, changes: readonly Change[]): Promise<CommitResult> {
    const kinds = new Map(this.peek(projectId).entries.map((entry) => [entry.id, entry.kind]));
    const homes = new Set(changes.map((change) => shelfOf(change.op === "put" ? change.entry.kind : (kinds.get(change.id) ?? "rule"))));
    if (homes.size > 1) throw new Error("One write to the memory changes entries of one place");
    const [home] = homes;
    return home ? this.on[home].commit(scopeOf(projectId), changes) : { ok: true, entries: [] };
  }

  /** Removes what does not read from where it is, and nothing that has the same id elsewhere. */
  drop(projectId: string, shelf: Shelf, rows: readonly Problem[]): Promise<CommitResult> {
    return this.on[shelf].commit(scopeOf(projectId), rows.flatMap(({ at, rev }): Change[] => (rev ? [{ op: "remove", id: at, expected: rev }] : [])));
  }
}

/**
 * What belongs on a shelf. The project's rows are anybody's to write who has it: a lesson among them is none, whoever
 * put it there, nor is a row with the id of an entry kept here. What is of no kind this version knows is another's to
 * read, here as well: `other`, which nobody is offered to remove.
 */
function only({ entries, unreadable }: Loaded, shelf: Shelf, taken: ReadonlySet<string> = new Set()): Loaded {
  const belongs = (kind: string | undefined) => (shelf === "here" ? kind === "lesson" : kind === "rule" || kind === "decision");
  const isOurs = (entry: Stored) => belongs(entry.kind) && !taken.has(entry.id);
  const stray = (kind: string | undefined) => (shelf === "here" && (kind === "rule" || kind === "decision") ? "lesson" : "other");
  return {
    entries: entries.filter(isOurs),
    unreadable: [
      ...unreadable.map((problem) => (belongs(problem.kind) ? problem : { ...problem, kind: stray(problem.kind) })),
      ...entries.filter((entry) => !isOurs(entry)).map((entry) => ({ at: entry.id, kind: stray(entry.kind), rev: entry.rev, why: `a ${entry.kind} that does not belong here` }))
    ]
  };
}
