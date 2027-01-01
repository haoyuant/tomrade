import type { ProjectDb } from "@tomradex/db";
import { Copied, COPIED_TABLES, isSettled, mayStillCome, saidBy, type Row } from "./copied.js";
import { fromPlace, isPersonal, keepable, personalStanding, projectsOf, type Personal, type PersonalKind } from "./personal.js";
import { Stores, type OpenStore, type Place } from "./stores.js";
import type { Change, Entry, Loaded, ReadyStore, StoreSource, Stored } from "./types.js";
import type { MEMORY_WORDS } from "./words.js";

/** No copy: the person's own is in Tomrade alone. */
export const HERE = "here";
const PERSONAL = { layer: "personal" } as const;
/** A store may miss telling of a change; none is missed for longer than this. */
const LOOK_AGAIN_MS = 60_000;
const ROUNDS = 3;

export const COPY_TABLES = `
CREATE TABLE IF NOT EXISTS personal_place (one INTEGER PRIMARY KEY CHECK (one = 1), source TEXT NOT NULL, title TEXT NOT NULL, folder TEXT, at INTEGER NOT NULL);
${COPIED_TABLES}`;

interface Chosen extends Place {
  title: string;
  /** When the copy was last as it should be. */
  at: number;
}
export interface PlaceState extends Chosen {
  /** What is kept there may leave this computer. */
  remote: boolean;
  /** Why it cannot be reached now. Agents are told what is here, whatever becomes of the copy. */
  away: string | null;
  /** How many changes made there cannot be offered to the person: too long, with a key in them, or more than can wait. */
  odd: number;
}
/** What came of choosing a place. `asks`: what is kept there may leave this computer, so the person is asked first. */
export type Choice = { state: "copied"; n: number } | { state: "asks" } | { state: "there" } | { state: "here" };

const samePlace = (a: Place | null, b: Place): boolean => a?.source === b.source && a.folder === b.folder;
/** What goes out: words the person agreed to, and neither what waits for them nor who offered it. */
const outgoing = ({ rev: _rev, ...entry }: Stored): Entry => ({ ...entry, meta: { projects: projectsOf(entry) } });

/** The person's own here, as a copy is held against it. */
class Here {
  private readonly entries: Map<string, Stored>;
  /** What does not read here is not gone, and nothing says which it is. */
  private readonly isWhole: boolean;

  constructor({ entries, unreadable }: Loaded) {
    this.entries = new Map(entries.map((entry) => [entry.id, entry]));
    this.isWhole = !unreadable.length;
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  inUse(id: string): Stored | null {
    const entry = this.entries.get(id);
    return entry && personalStanding(entry) === "inUse" ? entry : null;
  }

  allInUse(): Stored[] {
    return [...this.entries.values()].filter((entry) => isPersonal(entry) && personalStanding(entry) === "inUse");
  }

  waits(id: string | null): boolean {
    const entry = id === null ? undefined : this.entries.get(id);
    return !!entry && personalStanding(entry) === "waits";
  }

  /** Deleted for good, and so is what stood for a change somebody made of it. */
  isGone(id: string, offer: string | null | undefined): boolean {
    return this.isWhole && !this.entries.has(id) && !(offer && this.entries.has(offer));
  }
}

/**
 * A copy of the person's own, in a place a plugin keeps. What is here stays what counts: agents are told it, and the
 * person changes it, whether or not the copy can be reached. What is in use here is written there. What somebody wrote
 * there is never taken over and never lost: it is offered to the person, and stands there until they answered.
 */
export class PersonalCopy {
  private readonly copied: Copied;
  private readonly stores: Stores;
  private open: { store: OpenStore; stop: () => void } | null = null;
  private away: string | null = null;
  private odd = 0;
  private turn: Promise<unknown> = Promise.resolve();
  private soon: NodeJS.Timeout | null = null;
  private lookedAt = 0;
  private closed = false;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly db: ProjectDb,
    private readonly here: ReadyStore,
    private readonly own: Personal,
    private readonly host: { words(): ReturnType<typeof MEMORY_WORDS>; warn(error: unknown): void; /** What the page shows of it is another. */ changed(): void; /** Between one look and the next that a change calls for. */ pauseMs: number }
  ) {
    this.copied = new Copied(db);
    this.stores = new Stores(PERSONAL, () => host.words(), (error) => host.warn(error));
    if (this.chosen) this.away = host.words()("placeNoPlugin");
    this.timer = setInterval(() => void this.look(), LOOK_AGAIN_MS);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    if (this.soon) clearTimeout(this.soon);
    this.shut();
  }

  // ── which place ────────────────────────────────────────────────────────────

  private get chosen(): Chosen | null {
    return (this.db.prepare("SELECT source, title, folder, at FROM personal_place").get() as Chosen | undefined) ?? null;
  }

  state(): PlaceState {
    const chosen = this.chosen;
    if (!chosen) return { source: HERE, title: "", folder: null, at: 0, remote: false, away: null, odd: 0 };
    return { ...chosen, title: this.titleOf(chosen), remote: this.open?.store.remote ?? false, away: this.away, odd: this.odd };
  }

  /** In the language of now, while its plugin is there to say it. */
  private titleOf({ source, title }: Pick<Chosen, "source" | "title">): string {
    return this.stores.titleOf(source) ?? title;
  }

  offered(): { id: string; title: string; folder: boolean }[] {
    return this.stores.list();
  }

  /** A plugin's store the person may choose, or did. */
  offer(source: StoreSource): () => void {
    if (source.id === HERE) throw new Error(`"${HERE}" is Tomrade's own place`);
    const remove = this.stores.add(source);
    void this.look();
    return () => {
      remove();
      if (this.chosen?.source !== source.id) return;
      this.shut();
      this.away = this.host.words()("placeNoPlugin");
      this.host.changed();
    };
  }

  /** Writes a copy there and keeps it up from then on; `HERE` ends that. A copy that was left stays where it is. */
  choose(source: string, folder: string | null, agreed: boolean): Promise<Choice> {
    return this.inTurn(async (): Promise<Choice> => {
      const place: Place = { source, folder };
      if (source === HERE ? !this.chosen : samePlace(this.chosen, place)) return { state: "there" };
      if (source === HERE) {
        this.shut();
        this.keep(null);
        return { state: "here" };
      }
      const store = await this.stores.open(place);
      let kept = false;
      try {
        if (store.remote && !agreed) return { state: "asks" };
        const title = this.stores.titleOf(source) ?? source;
        // Left before, it may have lost some since; now all of it is wanted there.
        const there = new Set((await store.load()).entries.map(({ id }) => id));
        for (const id of this.copied.rows(place).keys()) if (!there.has(id)) this.copied.note(place, id, { wrote: null, missing: 0 });
        const odd = await this.bring({ ...place, title }, store);
        const n = await this.arrived(place, store);
        this.shut();
        this.keep({ ...place, title, at: Date.now() });
        this.take(store);
        [this.odd, kept] = [odd, true];
        return { state: "copied", n };
      } finally {
        if (!kept) store.close();
      }
    }).finally(() => this.host.changed());
  }

  private keep(chosen: Chosen | null): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM personal_place").run();
      if (chosen) this.db.prepare("INSERT INTO personal_place (one, source, title, folder, at) VALUES (1, ?, ?, ?, ?)").run(chosen.source, chosen.title, chosen.folder, chosen.at);
    });
    [this.away, this.odd] = [null, 0];
  }

  /** A store that said yes and has not got it is none to rely on. */
  private async arrived(place: Place, store: OpenStore): Promise<number> {
    const says = new Map((await store.load()).entries.map((entry) => [entry.id, saidBy(entry)]));
    const rows = this.copied.rows(place);
    const all = new Here(this.here.peek(PERSONAL)).allInUse();
    const missing = all.filter(({ id }) => rows.get(id)?.wrote && !rows.get(id)!.took && says.get(id) !== rows.get(id)!.wrote).length;
    if (missing) throw new Error(this.host.words()("placeMissing", { n: missing, of: all.length }));
    return all.length;
  }

  private take(store: OpenStore): void {
    this.open = { store, stop: store.watch(() => this.lookSoon()) };
  }

  private shut(): void {
    const open = this.open;
    this.open = null;
    if (!open) return;
    try {
      open.stop();
    } catch (error) {
      this.host.warn(error);
    }
    open.store.close();
  }

  // ── keeping it up ──────────────────────────────────────────────────────────

  /** Something changed here, or there. */
  lookSoon(): void {
    if (this.closed) return;
    this.soon ??= setTimeout(() => {
      this.soon = null;
      void this.look();
    }, Math.max(0, this.lookedAt + this.host.pauseMs - Date.now()));
    this.soon.unref();
  }

  /** Never throws: a place that cannot be reached is said to be away, and is looked at again. */
  look(): Promise<void> {
    return this.inTurn(async () => {
      if (this.closed) return;
      this.lookedAt = Date.now();
      const shown = () => JSON.stringify([{ ...this.state(), at: 0 }, [...this.missing()]]);
      const before = shown();
      const chosen = this.chosen;
      if (chosen) await this.keepUp(chosen);
      if (this.closed) return;
      await this.clearLeft(chosen);
      this.lookedAt = Date.now();
      if (shown() !== before) this.host.changed();
    }).catch((error: unknown) => this.warn(error));
  }

  /** What was under way as Tomrade closed ends in an error, which is none. */
  private warn(error: unknown): void {
    if (!this.closed) this.host.warn(error);
  }

  private async keepUp(chosen: Chosen): Promise<void> {
    try {
      if (!this.open) {
        const store = await this.stores.open(chosen);
        // Nothing is given to a store whose plugin went while it opened.
        if (this.closed || !this.stores.has(chosen.source)) return store.close();
        this.take(store);
      }
      this.odd = await this.bring(chosen, this.open!.store);
      this.db.prepare("UPDATE personal_place SET at = ?").run(Date.now());
      this.away = null;
    } catch (error) {
      this.away = error instanceof Error ? error.message : String(error);
      this.shut();
    }
  }

  /** A copy that was left is not kept up, but what is deleted for good here goes there too. */
  private async clearLeft(chosen: Chosen | null): Promise<void> {
    for (const place of this.copied.places()) {
      if (samePlace(chosen, place) || !this.stores.has(place.source)) continue;
      const here = new Here(this.here.peek(PERSONAL));
      const gone = [...this.copied.rows(place).values()].filter(({ id, offer }) => here.isGone(id, offer));
      if (!gone.length) continue;
      try {
        const store = await this.stores.open(place);
        try {
          const there = await store.load();
          const changes = gone.flatMap(({ id }) => this.removal(place, there, id));
          if (changes.length && !(await store.commit(changes)).ok) continue;
          for (const { id } of changes) this.copied.forget(place, id);
        } finally {
          store.close();
        }
      } catch (error) {
        this.warn(error);
      }
    }
  }

  /** How one that is deleted here goes from a copy: not where somebody has made something else of it since. */
  private removal(place: Place, { entries, unreadable }: Loaded, id: string): (Change & { op: "remove" })[] {
    const row = this.copied.rows(place).get(id)!;
    const note = entries.find((entry) => entry.id === id);
    if (note && isSettled(row, saidBy(note))) return [{ op: "remove", id, expected: note.rev }];
    // One that does not read may be it, and one whose answer never came may be there yet.
    if (note || (!unreadable.length && !mayStillCome(row))) this.copied.forget(place, id);
    return [];
  }

  // ── one copy, held against what is here ────────────────────────────────────

  /** Makes a copy what it should be. How many changes somebody made there cannot be offered is what comes back. */
  private async bring(place: Place & { title: string }, store: OpenStore): Promise<number> {
    for (let round = 1; ; round++) {
      const there = await store.load();
      const odd = await this.ask(place, there);
      // Nothing is waited for between looking at what is here and noting what is to be written.
      const changes = this.db.transaction(() => this.due(place, there));
      if (!changes.length) return odd;
      const result = await store.commit(changes);
      if (result.ok) {
        this.db.transaction(() => {
          for (const change of changes) {
            if (change.op === "remove") this.copied.forget(place, change.id);
            else this.copied.note(place, change.entry.id, { wrote: saidBy(change.entry), next: null, took: null, offer: null, missing: 0 });
          }
        });
        return odd;
      }
      if (round === ROUNDS) throw new Error(this.host.words()("placeMovedOn"));
    }
  }

  /** Offers the person what somebody wrote there. */
  private async ask(place: Place & { title: string }, there: Loaded): Promise<number> {
    let odd = there.unreadable.length;
    for (const note of there.entries) {
      const row = this.copied.rows(place).get(note.id);
      const here = new Here(this.here.peek(PERSONAL));
      const now = here.inUse(note.id);
      const said = saidBy(note);
      if (isSettled(row, said) || (now && saidBy(now) === said)) {
        // Put back there as it was, there is nothing left to answer.
        if (row?.took && said !== row.took) await this.unask(place, row);
        continue;
      }
      const offer = isPersonal(note) && keepable(note)
        ? await this.own.take({ kind: note.kind as PersonalKind, text: note.title, projects: projectsOf(note) }, fromPlace(this.titleOf(place)), { id: note.id, of: here.has(note.id) ? note.id : null, before: row?.offer && !this.copied.isShared(place, row) ? row.offer : null })
        : null;
      if (offer === null) odd += 1;
      else this.copied.note(place, note.id, { took: said, offer, missing: 0 });
    }
    // Gone there before the person answered, there is nothing to ask either.
    const noted = new Set(there.entries.map(({ id }) => id));
    if (!there.unreadable.length) for (const row of this.copied.rows(place).values()) if (row.took && !noted.has(row.id)) await this.unask(place, row);
    return odd;
  }

  private async unask(place: Place, row: Row): Promise<void> {
    const isShared = this.copied.isShared(place, row);
    this.copied.note(place, row.id, { took: null, offer: null });
    if (row.offer && !isShared) await this.own.takeBack(row.offer);
  }

  /** What is to change there, noted as about to be. */
  private due(place: Place, there: Loaded): Change[] {
    const here = new Here(this.here.peek(PERSONAL));
    const rows = this.copied.rows(place);
    const changes: Change[] = [];
    const put = (entry: Stored, expected: string | null) => {
      changes.push({ op: "put", entry: outgoing(entry), expected });
      this.copied.note(place, entry.id, { next: saidBy(entry), at: Date.now() });
    };
    for (const note of there.entries) {
      const [now, row, said] = [here.inUse(note.id), rows.get(note.id), saidBy(note)];
      if (now && saidBy(now) === said) {
        if (row?.wrote !== said || row.next || row.took || row.missing) this.copied.note(place, note.id, { wrote: said, next: null, took: null, offer: null, missing: 0 });
      } else if (!isSettled(row, said) || (said === row!.took && here.waits(row!.offer))) continue;
      else if (now) put(now, note.rev);
      else if (this.isToGo(row!, said, here)) changes.push({ op: "remove", id: note.id, expected: note.rev });
    }
    const noted = new Set(there.entries.map(({ id }) => id));
    for (const entry of here.allInUse()) {
      if (noted.has(entry.id)) continue;
      const row = rows.get(entry.id);
      if (row?.wrote !== saidBy(entry)) put(entry, null);
      // One of those that do not read may be it.
      else if (!row.missing && !there.unreadable.length) this.copied.note(place, entry.id, { missing: 1 });
    }
    for (const row of rows.values()) if (!noted.has(row.id) && !here.inUse(row.id) && !there.unreadable.length && !mayStillCome(row)) this.copied.forget(place, row.id);
    return changes;
  }

  /** Turned down or deleted here, Tomrade's words go from there; somebody else's once they are deleted here for good, or stand there in another note. */
  private isToGo({ id, wrote, took, offer }: Row, said: string, here: Here): boolean {
    if (said !== took) return here.has(id) || here.isGone(id, null);
    return here.isGone(id, offer) || (wrote !== null && !here.has(id) && !!offer && !!here.inUse(offer));
  }

  /** Those deleted in the copy, which the person is asked about. */
  missing(): ReadonlySet<string> {
    const chosen = this.chosen;
    return new Set(chosen ? [...this.copied.rows(chosen).values()].filter(({ missing }) => missing).map(({ id }) => id) : []);
  }

  /** The person's answer that one is to stand there again. */
  putBack(id: string): Promise<void> {
    const chosen = this.chosen;
    if (chosen && this.missing().has(id)) this.copied.forget(chosen, id);
    return this.look();
  }

  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.turn.then(run);
    this.turn = turn.catch(() => {});
    return turn;
  }
}
