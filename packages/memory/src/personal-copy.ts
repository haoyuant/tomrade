import type { ProjectDb } from "@tomradex/db";
import { Copied, COPIED_TABLES, isOurs, mayStillCome, saidBy, type Row } from "./copied.js";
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
/** So many notes somebody else wrote are gone through each time: a folder full of them is not to hold up everything else. */
const FOREIGN_MAX = 200;

export const COPY_TABLES = `
CREATE TABLE IF NOT EXISTS personal_place (one INTEGER PRIMARY KEY CHECK (one = 1), source TEXT NOT NULL, title TEXT NOT NULL, folder TEXT, at INTEGER NOT NULL, agreed INTEGER NOT NULL DEFAULT 0);
${COPIED_TABLES}`;

interface Chosen extends Place {
  title: string;
  /** When the copy was last as it should be. */
  at: number;
  /** The person knows that what is kept there may leave this computer. */
  agreed: 0 | 1;
}
export interface PlaceState extends Omit<Chosen, "agreed"> {
  /** What is kept there may leave this computer. */
  remote: boolean;
  /** It may leave this computer since the person chose it, and they were not asked: nothing new is written there until they were. */
  asks: boolean;
  /** Why it cannot be reached now. Agents are told what is here, whatever becomes of the copy. */
  away: string | null;
  /** How many notes there cannot be offered to the person: too long, with a key in them, a second one of the same entry, or more than can wait. */
  odd: number;
}
/** What came of choosing a place. `asks`: what is kept there may leave this computer, so the person is asked first. */
export type Choice = { state: "copied"; n: number } | { state: "asks" } | { state: "there" } | { state: "here" };

const samePlace = (a: Place | null, b: Place): boolean => a?.source === b.source && a.folder === b.folder;
const inputOf = (note: Stored) => ({ kind: note.kind as PersonalKind, text: note.title, projects: projectsOf(note) });
/** What goes out: words the person agreed to, and neither what waits for them nor who offered it. */
const outgoing = ({ rev: _rev, ...entry }: Stored): Entry => ({ ...entry, meta: { projects: projectsOf(entry) } });

/** The person's own here, as a copy is held against it. */
class Here {
  private readonly entries: Map<string, Stored>;
  /** What does not read here is not gone, and nothing says which it is. */
  private readonly isWhole: boolean;
  private readonly taken: ReadonlySet<string>;

  constructor({ entries, unreadable }: Loaded) {
    this.entries = new Map(entries.map((entry) => [entry.id, entry]));
    this.taken = new Set(unreadable.map(({ at }) => at));
    this.isWhole = !unreadable.length;
  }

  get(id: string | null): Stored | null {
    return (id !== null && this.entries.get(id)) || null;
  }

  inUse(id: string | null): Stored | null {
    const entry = this.get(id);
    return entry && personalStanding(entry) === "inUse" ? entry : null;
  }

  allInUse(): Stored[] {
    return [...this.entries.values()].filter((entry) => isPersonal(entry) && personalStanding(entry) === "inUse");
  }

  waits(id: string | null): boolean {
    const entry = this.get(id);
    return !!entry && personalStanding(entry) === "waits";
  }

  isFree(id: string): boolean {
    return !this.entries.has(id) && !this.taken.has(id);
  }

  /** Deleted for good. */
  isGone(id: string): boolean {
    return this.isWhole && !this.entries.has(id);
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
    private readonly host: { words(): ReturnType<typeof MEMORY_WORDS>; /** Whether the person has personal memory at all. */ on(): boolean; warn(error: unknown): void; /** What the page shows of it is another. */ changed(): void; /** Between one look and the next that a change calls for. */ pauseMs: number }
  ) {
    this.copied = new Copied(db);
    this.stores = new Stores(PERSONAL, () => host.words(), (error) => this.warn(error));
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
    return (this.db.prepare("SELECT source, title, folder, at, agreed FROM personal_place").get() as Chosen | undefined) ?? null;
  }

  state(): PlaceState {
    const chosen = this.chosen;
    if (!chosen) return { source: HERE, title: "", folder: null, at: 0, remote: false, asks: false, away: null, odd: 0 };
    const { agreed, ...place } = chosen;
    const remote = this.open?.store.remote ?? false;
    return { ...place, title: this.titleOf(chosen), remote, asks: remote && !agreed, away: this.away, odd: this.odd };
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
      if (source === HERE ? !this.chosen : samePlace(this.chosen, place)) {
        if (agreed) this.db.prepare("UPDATE personal_place SET agreed = 1").run();
        this.lookSoon();
        return { state: "there" };
      }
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
        const odd = await this.bring({ ...place, title }, store, agreed);
        const n = await this.arrived(place, store);
        this.shut();
        this.keep({ ...place, title, at: Date.now(), agreed: agreed ? 1 : 0 });
        this.hold(store);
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
      if (chosen) this.db.prepare("INSERT INTO personal_place (one, source, title, folder, at, agreed) VALUES (1, ?, ?, ?, ?, ?)").run(chosen.source, chosen.title, chosen.folder, chosen.at, chosen.agreed);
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

  /** One that cannot tell of changes is looked at by the clock. */
  private hold(store: OpenStore): void {
    let stop = () => {};
    try {
      stop = store.watch(() => this.lookSoon());
    } catch (error) {
      this.warn(error);
    }
    this.open = { store, stop };
  }

  private shut(): void {
    const open = this.open;
    this.open = null;
    if (!open) return;
    try {
      open.stop();
    } catch (error) {
      this.warn(error);
    }
    open.store.close();
  }

  // ── keeping it up ──────────────────────────────────────────────────────────

  /** The person is done with one that is no more. */
  dropped(id: string): void {
    this.copied.drop(id);
    this.lookSoon();
  }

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
      // Turned off, nothing goes there and nothing is asked; what is deleted still goes.
      const keptUp = this.host.on() ? chosen : null;
      if (keptUp) await this.keepUp(keptUp);
      if (this.closed) return;
      await this.clearLeft(keptUp);
      this.lookedAt = Date.now();
      if (shown() !== before) this.host.changed();
    }).catch((error: unknown) => this.warn(error));
  }

  /** What was under way as Tomrade closed ends in an error, which is none. A note is named by what it says, which is not for the log. */
  private warn(error: unknown): void {
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    if (!this.closed) this.host.warn(new Error(`memory: a copy of the person's own was not kept up (${String(code ?? name ?? "unknown")})`));
  }

  private async keepUp(chosen: Chosen): Promise<void> {
    try {
      if (!this.open) {
        const store = await this.stores.open(chosen);
        // Nothing is given to a store whose plugin went while it opened.
        if (this.closed || !this.stores.has(chosen.source)) return store.close();
        this.hold(store);
      }
      this.odd = await this.bring(chosen, this.open!.store, !!chosen.agreed);
      this.db.prepare("UPDATE personal_place SET at = ?").run(Date.now());
      this.away = null;
    } catch (error) {
      this.away = (error instanceof Error ? error.message : String(error)) || this.host.words()("placeOdd");
      this.shut();
    }
  }

  /** A copy that was left is not kept up, but what is deleted for good here goes there too. */
  private async clearLeft(chosen: Chosen | null): Promise<void> {
    for (const place of this.copied.places()) {
      if (samePlace(chosen, place) || !this.stores.has(place.source)) continue;
      const here = new Here(this.here.peek(PERSONAL));
      const gone = [...this.copied.rows(place).values()].filter((row) => row.dropped || (!row.took && here.isGone(row.id)));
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
    const row = this.copied.row(place, id)!;
    const note = entries.find((entry) => entry.id === id);
    if (note && (row.dropped ? saidBy(note) === row.took : isOurs(row, saidBy(note)))) return [{ op: "remove", id, expected: note.rev }];
    // One that does not read may be it, and one whose answer never came may be there yet.
    if (note || (!unreadable.length && !mayStillCome(row))) this.copied.forget(place, id);
    return [];
  }

  // ── one copy, held against what is here ────────────────────────────────────

  /** Makes a copy what it should be. How many changes somebody made there cannot be offered is what comes back. */
  private async bring(place: Place & { title: string }, store: OpenStore, agreed: boolean): Promise<number> {
    for (let round = 1; ; round++) {
      const there = await store.load();
      const odd = await this.ask(place, there);
      // Nothing is waited for between looking at what is here and noting what is to be written.
      const changes = this.db.transaction(() => this.due(place, there, agreed || !store.remote));
      if (!changes.length) return odd;
      const result = await store.commit(changes);
      if (result.ok) {
        this.db.transaction(() => {
          for (const change of changes) {
            if (change.op === "remove") this.copied.forget(place, change.id);
            else this.copied.note(place, change.entry.id, { wrote: saidBy(change.entry), next: null, took: null, offer: null, missing: 0, dropped: 0 });
          }
        });
        return odd;
      }
      if (round === ROUNDS) throw new Error(this.host.words()("placeMovedOn"));
    }
  }

  /** Offers the person what somebody wrote there. How many could not be is what comes back. */
  private async ask(place: Place & { title: string }, there: Loaded): Promise<number> {
    let odd = there.unreadable.length;
    let foreign = 0;
    const rows = this.copied.rows(place);
    for (const note of there.entries) {
      const row = rows.get(note.id);
      const now = new Here(this.here.peek(PERSONAL)).inUse(note.id);
      const said = saidBy(note);
      if (isOurs(row, said) || (now && saidBy(now) === said)) {
        // Put back there as it was, there is nothing left to answer.
        if (row?.took) await this.unask(place, row);
      } else if (++foreign > FOREIGN_MAX) odd += 1;
      else if (row?.took !== said || !this.isKnown(row, note)) {
        try {
          if (!(await this.askOf(place, note, row))) odd += 1;
        } catch (error) {
          this.warn(error);
          odd += 1;
        }
      }
    }
    // Gone there before the person answered, there is nothing to ask either.
    const noted = new Set(there.entries.map(({ id }) => id));
    if (!there.unreadable.length) for (const row of rows.values()) if (row.took && !noted.has(row.id)) await this.unask(place, row);
    return odd;
  }

  /** Whether what somebody wrote there is still before the person, was answered, or is said here anyway. */
  private isKnown({ offer, dropped }: Row, note: Stored): boolean {
    return !!dropped || this.own.entries().some(({ id }) => id === offer) || this.own.says(inputOf(note)) !== null;
  }

  private async askOf(place: Place & { title: string }, note: Stored, row: Row | undefined): Promise<boolean> {
    if (!isPersonal(note) || !keepable(note)) {
      // What they wrote there before is there no more.
      if (row?.took) await this.unask(place, row);
      return false;
    }
    const here = new Here(this.here.peek(PERSONAL));
    const from = here.get(note.id);
    const of = from && !here.waits(note.id) ? from : null;
    // Said by another already, a new one has nothing to ask. One made of an entry would change that one, so it does.
    const like = this.own.says(inputOf(note), true);
    if (like && (!of || like === of.id)) {
      if (row?.took) await this.unask(place, row);
      this.copied.note(place, note.id, { took: saidBy(note), offer: null, missing: 0, dropped: 0 });
      return true;
    }
    const offer = await this.own.take(inputOf(note), fromPlace(this.titleOf(place)), { id: here.isFree(note.id) ? note.id : null, of: of?.id ?? null, before: row?.offer ?? null });
    if (offer !== null) this.copied.note(place, note.id, { took: saidBy(note), offer, missing: 0, dropped: 0 });
    return offer !== null;
  }

  private async unask(place: Place, row: Row): Promise<void> {
    this.copied.note(place, row.id, { took: null, offer: null, dropped: 0 });
    if (row.offer) await this.own.takeBack(row.offer);
  }

  /** What is to change there, noted as about to be. */
  private due(place: Place, there: Loaded, mayWrite: boolean): Change[] {
    const here = new Here(this.here.peek(PERSONAL));
    const rows = this.copied.rows(place);
    const changes: Change[] = [];
    const put = (entry: Stored, expected: string | null) => {
      if (!mayWrite) return;
      changes.push({ op: "put", entry: outgoing(entry), expected });
      this.copied.note(place, entry.id, { next: saidBy(entry), at: Date.now() });
    };
    for (const note of there.entries) {
      const [now, row, said] = [here.inUse(note.id), rows.get(note.id), saidBy(note)];
      if (now && saidBy(now) === said) {
        if (row?.wrote !== said || row.next || row.took || row.missing) this.copied.note(place, note.id, { wrote: said, next: null, took: null, offer: null, missing: 0, dropped: 0 });
      } else if (!row || !(isOurs(row, said) || said === row.took) || (said === row.took && here.waits(row.offer))) continue;
      else if (now) put(now, note.rev);
      else if (this.isToGo(row, said, here)) changes.push({ op: "remove", id: note.id, expected: note.rev });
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

  /**
   * Turned down or deleted here, Tomrade's words go from there. Somebody else's go only as the person deleted them here
   * for good, or agreed to them and they stand there in a note of their own.
   */
  private isToGo({ id, took, offer, dropped }: Row, said: string, here: Here): boolean {
    if (said !== took) return !!here.get(id) || here.isGone(id);
    return !!dropped || (offer !== id && !!here.inUse(offer));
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
