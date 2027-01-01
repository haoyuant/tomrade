import { inOrder, stored, type Change, type CommitResult, type MemoryStore, type Scope, type Stored } from "@tomradex/memory";

/** Another store than Tomrade's own, for what must hold over any: it keeps entries in this process and answers late. */
export class RamStore implements MemoryStore {
  readonly info = { id: "ram", title: "RAM", layers: ["project", "personal"], remote: false } as const;
  private readonly kept = new Map<string, Map<string, Stored>>();
  private readonly watching = new Map<string, Set<() => void>>();
  /** Set to have every call fail, as a store that is away does. */
  down: string | null = null;

  private at(scope: Scope): string {
    return scope.layer === "project" ? `project:${scope.projectId}` : "personal";
  }

  private async there(scope: Scope): Promise<Map<string, Stored>> {
    await new Promise((resolve) => setTimeout(resolve, 1));
    if (this.down) throw new Error(this.down);
    const key = this.at(scope);
    if (!this.kept.has(key)) this.kept.set(key, new Map());
    return this.kept.get(key)!;
  }

  async load(scope: Scope) {
    return { entries: structuredClone(inOrder([...(await this.there(scope)).values()])), unreadable: [] };
  }

  async commit(scope: Scope, changes: readonly Change[]): Promise<CommitResult> {
    const kept = await this.there(scope);
    const stale = changes.flatMap((change) => {
      const id = change.op === "put" ? change.entry.id : change.id;
      const now = kept.get(id) ?? null;
      return (now?.rev ?? null) === change.expected ? [] : [{ id, now: structuredClone(now) }];
    });
    if (stale.length) return { ok: false, stale };
    const entries: Stored[] = [];
    for (const change of changes) {
      if (change.op === "remove") kept.delete(change.id);
      else {
        const { rev: _rev, ...entry } = structuredClone(change.entry) as Stored;
        kept.set(entry.id, stored(entry));
        entries.push(stored(entry));
      }
    }
    for (const listener of [...(this.watching.get(this.at(scope)) ?? [])]) listener();
    return { ok: true, entries };
  }

  watch(scope: Scope, changed: () => void): () => void {
    const listeners = this.watching.get(this.at(scope)) ?? new Set();
    this.watching.set(this.at(scope), listeners.add(changed));
    return () => void listeners.delete(changed);
  }
}
