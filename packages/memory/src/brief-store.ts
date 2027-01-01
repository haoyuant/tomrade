import type { Migration, PluginTableSpec, ProjectDb } from "@tomradex/db";
import { contentHash, fixed } from "./entry.js";
import { briefText, cleanFact, factsAfter, factsOf } from "./facts.js";
import { hashOf } from "./split.js";
import type { Change, CommitResult, Entry, Loaded, ReadyStore, Scope, Stored } from "./types.js";

/** Whether the brief travels is a tick of its own, so it has a namespace of its own. */
export const BRIEF = "brief";
export const BRIEF_TEXTS = "plugin_brief_texts";

/** Of a fact, by what it says: a person agreed to it, or a program read it from the repository's files. */
type Mark = "confirmed" | "scan";

export const BRIEF_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      db.exec(`
CREATE TABLE plugin_brief_texts (
  project_id TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE plugin_brief_kept (
  project_id TEXT PRIMARY KEY,
  body       TEXT NOT NULL,
  previous   TEXT
);
CREATE TRIGGER plugin_brief_kept_insert AFTER INSERT ON plugin_brief_texts BEGIN
  UPDATE plugin_brief_kept SET previous = body, body = NEW.body WHERE project_id = NEW.project_id AND body <> NEW.body;
  INSERT INTO plugin_brief_kept (project_id, body) SELECT NEW.project_id, NEW.body WHERE NOT EXISTS (SELECT 1 FROM plugin_brief_kept WHERE project_id = NEW.project_id);
END;
CREATE TRIGGER plugin_brief_kept_update AFTER UPDATE ON plugin_brief_texts BEGIN
  UPDATE plugin_brief_kept SET previous = body, body = NEW.body WHERE project_id = NEW.project_id AND body <> NEW.body;
END;`);
      // Where the brief was while it was one of the conversations' tables; a new project has none, nor one whose agent never ran.
      const columns = (db.prepare("SELECT name FROM pragma_table_info('plugin_agent_briefs')").all() as { name: string }[]).map(({ name }) => name);
      if (!columns.length) return;
      db.exec(`
INSERT INTO plugin_brief_kept (project_id, body, previous) SELECT project_id, body, ${columns.includes("previous_body") ? "previous_body" : "NULL"} FROM plugin_agent_briefs;
INSERT INTO plugin_brief_texts (project_id, body, updated_at) SELECT project_id, body, updated_at FROM plugin_agent_briefs;`);
    }
  },
  { version: 2, up: "CREATE TABLE plugin_brief_marks (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, mark TEXT NOT NULL);" }
];

export const BRIEF_TABLES = {
  plugin_brief_texts: { project: "project_id", export: { order: "project_id", private: true, byDefault: true } },
  // the one before the last change, whoever made it: what was taken out of a brief is not sent after it
  plugin_brief_kept: { project: "project_id", export: false },
  // what is known of a part beside its words, by their hash: an earlier Tomrade writes the text alone, and a part it changed has none
  plugin_brief_marks: { project: "project_id", export: { order: "id", private: true, byDefault: true } }
} as const satisfies Record<string, PluginTableSpec>;

const markId = (projectId: string, fact: Entry): string => hashOf(JSON.stringify([projectId, contentHash(fact)])).slice(0, 32);
/** Where it stands changes with what others stand before it, and is no change of its own. */
const revised = (fact: Entry): Stored => fixed({ ...fact, rev: hashOf(JSON.stringify([fact.id, fact.title, fact.body, fact.confirmed, fact.meta.from ?? null])) });

/** A project's brief, as entries of its text. */
export class BriefStore implements ReadyStore {
  readonly info = { id: "memory-brief", title: "Tomrade", layers: ["project"], remote: false } as const;
  private readonly watching = new Map<string, Set<() => void>>();
  /** Marks of words that were gone once something came in; a merge part by part may yet bring the words back. */
  private readonly dropped = new Map<string, Map<string, Mark>>();

  constructor(private readonly dbOf: (projectId: string) => ProjectDb) {}

  private of(scope: Scope): string {
    if (scope.layer !== "project") throw new Error(`${this.info.id} keeps no ${scope.layer} entries`);
    return scope.projectId;
  }

  private marks(projectId: string): Map<string, Mark> {
    return new Map((this.dbOf(projectId).prepare("SELECT id, mark FROM plugin_brief_marks WHERE project_id = ?").all(projectId) as { id: string; mark: Mark }[]).map(({ id, mark }) => [id, mark]));
  }

  /** The text, when it was written, and the one before it. */
  text(projectId: string): { body: string; updatedAt: number; previous: string | null } | null {
    const row = this.dbOf(projectId).prepare("SELECT t.body, t.updated_at AS updatedAt, k.previous FROM plugin_brief_texts t LEFT JOIN plugin_brief_kept k ON k.project_id = t.project_id WHERE t.project_id = ?").get(projectId);
    return (row as { body: string; updatedAt: number; previous: string | null } | undefined) ?? null;
  }

  peek(scope: Scope): Loaded {
    const projectId = this.of(scope);
    const text = this.text(projectId);
    if (!text?.body.trim()) return { entries: [], unreadable: [] };
    const marks = this.marks(projectId);
    return { entries: factsOf(projectId, text.body, text.updatedAt).map((fact) => revised(this.marked(projectId, fact, marks))), unreadable: [] };
  }

  private marked(projectId: string, fact: Entry, marks: ReadonlyMap<string, Mark>): Entry {
    const mark = marks.get(markId(projectId, fact));
    return { ...fact, confirmed: mark === "confirmed" ? contentHash(fact) : null, ...(mark === "scan" ? { meta: { ...fact.meta, from: "scan" } } : {}) };
  }

  async load(scope: Scope): Promise<Loaded> {
    return this.peek(scope);
  }

  async commit(scope: Scope, changes: readonly Change[]): Promise<CommitResult> {
    const projectId = this.of(scope);
    const result = this.dbOf(projectId).transaction((): CommitResult => {
      const { entries } = this.peek(scope);
      const now = new Map(entries.map((entry) => [entry.id, entry]));
      const stale = changes.flatMap((change) => {
        const id = change.op === "put" ? change.entry.id : change.id;
        return (now.get(id)?.rev ?? null) === change.expected ? [] : [{ id, now: now.get(id) ?? null }];
      });
      if (stale.length) return { ok: false, stale };
      if (!changes.length) return { ok: true, entries: [] };
      const facts = factsAfter(entries, changes);
      this.write(projectId, briefText(facts), new Map(facts.flatMap((fact) => {
        const mark: Mark | null = fact.confirmed === contentHash(fact) ? "confirmed" : fact.meta.from === "scan" ? "scan" : null;
        return mark ? [[markId(projectId, fact), mark] as const] : [];
      })));
      const put = new Set(changes.flatMap((change) => (change.op === "put" ? [change.entry.id] : [])));
      return { ok: true, entries: this.peek(scope).entries.filter(({ id }) => put.has(id)) };
    });
    if (result.ok && changes.length) this.changed(projectId);
    return result;
  }

  private write(projectId: string, body: string, marks: ReadonlyMap<string, Mark>): void {
    const db = this.dbOf(projectId);
    db.prepare("INSERT INTO plugin_brief_texts (project_id, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at").run(projectId, body, Date.now());
    this.keepMarks(projectId, marks);
  }

  private keepMarks(projectId: string, marks: ReadonlyMap<string, Mark>): void {
    const db = this.dbOf(projectId);
    const there = this.marks(projectId);
    for (const id of there.keys()) if (!marks.has(id)) db.prepare("DELETE FROM plugin_brief_marks WHERE id = ?").run(id);
    for (const [id, mark] of marks) if (there.get(id) !== mark) db.prepare("INSERT INTO plugin_brief_marks (id, project_id, mark) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET mark = excluded.mark").run(id, projectId, mark);
  }

  /** Something came in with the project's folder. Marks of words that are not there any more are not to go out after them. */
  arrived(projectId: string): void {
    const marks = this.marks(projectId);
    const own = new Set(this.peek({ layer: "project", projectId }).entries.map((fact) => markId(projectId, fact)));
    const left = new Map([...marks].filter(([id]) => own.has(id)));
    this.dropped.set(projectId, new Map([...marks].filter(([id]) => !left.has(id))));
    if (left.size < marks.size) this.dbOf(projectId).transaction(() => this.keepMarks(projectId, left));
    this.changed(projectId);
  }

  /** The text two machines' changes come to, right after it `arrived`: what each had marked stands with its words. */
  settle(projectId: string, body: string): void {
    const here = this.marks(projectId);
    const marks = new Map([...(this.dropped.get(projectId) ?? []), ...here]);
    // Marked before it was cleaned, it says the same after.
    for (const fact of this.peek({ layer: "project", projectId }).entries) {
      const mark = here.get(markId(projectId, fact));
      if (mark) marks.set(markId(projectId, cleanFact(fact)), mark);
    }
    const own = new Set(factsOf(projectId, body, 0).map((fact) => markId(projectId, fact)));
    this.dbOf(projectId).transaction(() => this.write(projectId, body, new Map([...marks].filter(([id]) => own.has(id)))));
    this.changed(projectId);
  }

  watch(scope: Scope, changed: () => void): () => void {
    const projectId = this.of(scope);
    const listeners = this.watching.get(projectId) ?? new Set();
    this.watching.set(projectId, listeners.add(changed));
    return () => void listeners.delete(changed);
  }

  private changed(projectId: string): void {
    for (const listener of [...(this.watching.get(projectId) ?? [])]) listener();
  }
}
