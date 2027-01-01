/** What an entry is, which decides how it is confirmed and told (see `KINDS`). */
export type Kind = "rule" | "decision" | "fact" | "lesson";

/** Whose an entry is. Never written in the entry: where it is kept says it, so none can claim another. */
export type Layer = "project" | "personal";

/**
 * `proposed`: told, and marked as not agreed on. `active`: in force. `held`: told to nobody until a person looked at it.
 * `dormant`: set aside by the person, told to nobody of itself and still found by whoever searches. `withdrawn` and
 * `superseded`: told to nobody any more.
 */
export type Status = "proposed" | "active" | "held" | "dormant" | "withdrawn" | "superseded";

export const STATUSES: readonly Status[] = ["proposed", "active", "held", "dormant", "withdrawn", "superseded"];

/** What one entry says, as a store keeps it. */
export interface Entry {
  /** Never changes: merging, history and undo go by it. */
  id: string;
  kind: Kind;
  /** Where it stands among its kind, so a text taken apart goes back together as it was. */
  order: number;
  title: string;
  body: string;
  status: Status;
  /** What it settles, or where it applies. */
  areas: string[];
  /** The `contentHash` of what a person agreed to; null when nobody did. Other words than those are not agreed to. */
  confirmed: string | null;
  /** What the kind or a later version keeps beside: whoever does not know a key hands it on as it is. */
  meta: Record<string, unknown>;
  updatedAt: number;
}

/** An entry as it was read: `rev` differs whenever anything in it does. */
export interface Stored extends Entry {
  rev: string;
}

/** Which entries: a project's own, or the person's on this machine. */
export type Scope = { layer: "project"; projectId: string } | { layer: "personal" };

/** Something kept that could not be read. Said, never passed over: "cannot be read" is not "there is none". */
export interface Problem {
  /** The entry's id, or where it is kept. */
  at: string;
  /** What it says it is, for what that is worth; `other` where that is nothing that is kept there. */
  kind?: string;
  why: string;
  /** Kept on this computer, and not with the project. */
  here?: boolean;
  /** As an entry's: one that has it can be removed, though not read. */
  rev?: string;
}

export interface Loaded {
  entries: Stored[];
  unreadable: Problem[];
}

/** `expected` is the `rev` the change was made on; null for an entry that is new. */
export type Change = { op: "put"; entry: Entry; expected: string | null } | { op: "remove"; id: string; expected: string };

/** All of a commit, or none of it: `stale` are those that are not as the change expected, as they are now. */
export type CommitResult = { ok: true; entries: Stored[] } | { ok: false; stale: { id: string; now: Stored | null }[] };

/**
 * Where entries are kept, and nothing else: a store knows no gate, no confirmation, no history and no search, all of
 * which `memory` does over any store. It may be slow or away; `memory` answers from the last snapshot meanwhile.
 */
export interface MemoryStore {
  readonly info: {
    /** Stable across releases: the settings name it. */
    id: string;
    title: string;
    layers: readonly Layer[];
    /** What is kept leaves this computer by this store's own doing. */
    remote: boolean;
  };
  load(scope: Scope, signal?: AbortSignal): Promise<Loaded>;
  /** What `load` would give, for a store that need not wait for it. */
  peek?(scope: Scope): Loaded;
  commit(scope: Scope, changes: readonly Change[], signal?: AbortSignal): Promise<CommitResult>;
  /** Tells of changes others made; its own commits may be told as well. */
  watch(scope: Scope, changed: () => void): () => void;
  /** Lets go of what it holds open. Nothing is asked of it afterwards. */
  close?(): void | Promise<void>;
}

/** A store that answers at once: what is told before a turn cannot wait. */
export type ReadyStore = MemoryStore & Required<Pick<MemoryStore, "peek">>;

/** A way to keep entries that a plugin offers and the person chooses. Nothing is opened, nor given to it, before they did. */
export interface StoreSource {
  /** Stable across releases: the choice names it. */
  id: string;
  title: string;
  layers: readonly Layer[];
  /** It keeps them in a folder, which the person picks. */
  folder?: boolean;
  /** `folder` is the one picked, or null for a store that takes none. */
  open(folder: string | null): MemoryStore | Promise<MemoryStore>;
}
