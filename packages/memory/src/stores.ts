import { flawOf, stored } from "./entry.js";
import type { Change, CommitResult, Entry, Loaded, MemoryStore, Scope, StoreSource, Stored } from "./types.js";
import type { MEMORY_WORDS } from "./words.js";

const PATIENCE_MS = 10_000;
/** One that did not answer is asked again after this. Until then it is not: a dead disk would hold a thread for each time. */
const ASK_AGAIN_MS = 600_000;

/** Where entries are kept outside Tomrade: a plugin's store, and the folder it keeps them in, if any. */
export interface Place {
  source: string;
  folder: string | null;
}
type Words = ReturnType<typeof MEMORY_WORDS>;

/** A plugin's store that is open. What it answers was looked at, and it is not waited for without end. */
export interface OpenStore {
  remote: boolean;
  load(): Promise<Loaded>;
  commit(changes: readonly Change[]): Promise<CommitResult>;
  watch(changed: () => void): () => void;
  close(): void;
}

/** The stores plugins offer. None is opened before it is asked for, and each is trusted to keep, not to answer, nor to answer sense. */
export class Stores {
  private readonly sources = new Map<string, StoreSource>();
  private readonly silent = new Map<string, number>();

  constructor(
    private readonly scope: Scope,
    private readonly w: () => Words,
    private readonly warn: (error: unknown) => void
  ) {}

  add(source: StoreSource): () => void {
    if (this.sources.has(source.id)) throw new Error(`There is a memory store "${source.id}" already`);
    if (!source.layers.includes(this.scope.layer)) throw new Error(`The memory store "${source.id}" keeps nothing that can be kept elsewhere: only the ${this.scope.layer} layer can`);
    this.sources.set(source.id, source);
    // Started anew, its plugin may answer again.
    for (const key of this.silent.keys()) if ((JSON.parse(key) as [string])[0] === source.id) this.silent.delete(key);
    return () => void this.sources.delete(source.id);
  }

  has(id: string): boolean {
    return this.sources.has(id);
  }

  titleOf(id: string): string | null {
    return this.sources.get(id)?.title ?? null;
  }

  list(): { id: string; title: string; folder: boolean }[] {
    return [...this.sources.values()].map(({ id, title, folder }) => ({ id, title, folder: !!folder }));
  }

  async open(place: Place): Promise<OpenStore> {
    const source = this.sources.get(place.source);
    if (!source) throw new Error(this.w()("placeNoPlugin"));
    const letGo = (store: Partial<MemoryStore> | undefined) => void Promise.resolve().then(() => store?.close?.()).catch(this.warn);
    const store = (await this.within(place, async () => source.open(place.folder), letGo)) as Partial<MemoryStore> | undefined;
    if (!store?.info || !store.load || !store.commit || !store.watch) throw new Error(this.w()("placeOdd"));
    const { scope } = this;
    const asked = store as MemoryStore;
    return {
      remote: asked.info.remote,
      load: async () => this.sense(await this.within(place, (signal) => asked.load(scope, signal))),
      commit: async (changes) => {
        const result = (await this.within(place, (signal) => asked.commit(scope, changes, signal))) as CommitResult | undefined;
        if (result?.ok !== true && !(result?.ok === false && Array.isArray(result.stale))) throw new Error(this.w()("placeOdd"));
        return result;
      },
      watch: (changed) => asked.watch(scope, changed),
      close: () => letGo(asked)
    };
  }

  /** What is no entry is told apart; of two with one id the first is the one. */
  private sense(answer: Partial<Loaded> | undefined): Loaded {
    if (!Array.isArray(answer?.entries) || !Array.isArray(answer.unreadable)) throw new Error(this.w()("placeOdd"));
    const unreadable = [...answer.unreadable];
    const entries = new Map<string, Stored>();
    for (const entry of answer.entries) {
      const why = flawOf(entry) ?? (entries.has(entry.id) ? "there twice" : null);
      if (why) unreadable.push({ at: String((entry as Partial<Stored> | null)?.id ?? "?"), why });
      else entries.set(entry.id, stored(bare(entry)));
    }
    return { entries: [...entries.values()], unreadable };
  }

  /** `late` gets what comes once nobody waits for it any more. */
  private async within<T>({ source, folder }: Place, run: (signal: AbortSignal) => Promise<T>, late?: (answer: T) => void): Promise<T> {
    const key = JSON.stringify([source, folder]);
    const gaveUp = () => new Error(this.w()("placeSilent", { n: PATIENCE_MS / 1000 }));
    if (Date.now() - (this.silent.get(key) ?? -Infinity) < ASK_AGAIN_MS) throw gaveUp();
    const signal = AbortSignal.timeout(PATIENCE_MS);
    const running = run(signal);
    return Promise.race([
      running,
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => {
        this.silent.set(key, Date.now());
        void running.then((answer) => late?.(answer), () => {}).finally(() => this.silent.delete(key));
        reject(gaveUp());
      }, { once: true }))
    ]);
  }
}

const bare = ({ rev: _rev, ...entry }: Stored): Entry => entry;
