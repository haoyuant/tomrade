import type { CopySides, CopyWriter, FoundCopies } from "@tomradex/storage";
import type { ProjectDb } from "@tomradex/db";
import { copyId, declinedId, declinedTextId, editsInFolder, editsOfMerge, hidden as hiddenIn, takenAwayId, textHash, type Copies, type OutsideEdit } from "./copies.js";
import { DECISIONS_DIR, fileOf, isNote, takeDecisions } from "./decisions.js";
import { LANDING, type Ledger, type Side, type Waiting } from "./ledger.js";
import { RULES_FILE, rulesFile, takeRules } from "./rules.js";
import { hashOf } from "./split.js";
import { ENTRIES, MARKS, NAMESPACE, TAKEN, copiesOf, entriesOf, knowCopies, markTaken, takenOf, type TableStore, type Taken } from "./tables.js";
import type { Change, Entry } from "./types.js";

const NOTES = `${DECISIONS_DIR}/`;
export const noteName = (rel: string): string => rel.slice(NOTES.length);

/** A project that has no folder. */
export const NOWHERE: FoundCopies = { files: new Map(), unread: [], rows: null, away: false };

/** Files from before there were entries, as the entries they will be. */
export interface Untaken {
  what: Taken;
  entries: Entry[];
  /** Notes with a header that does not read: they stay files. */
  unreadable: string[];
  /** The file or folder that is there and cannot be read, so nothing is known of it. */
  blocked: string | null;
}

/** Which file each entry is written to. Two machines may have given one name to two decisions: the later by its id gets one of its own. */
function filesOf<T extends Entry>(entries: readonly T[]): Map<string, T> {
  const files = new Map<string, T>();
  const taken = new Set<string>();
  for (const entry of entries.filter((other) => other.kind === "decision").sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const name = fileOf(entry);
    const suffix = hashOf(entry.id);
    let own = name;
    for (let length = 8; taken.has(folded(own)) && length <= suffix.length; length += 8) own = name.replace(/\.md$/, `-${suffix.slice(0, length)}.md`);
    taken.add(folded(own));
    files.set(`${NOTES}${own}`, entry);
  }
  return files;
}
// Some disks have one file for both spellings.
const folded = (name: string): string => name.normalize("NFC").toLowerCase();

/** The entries as files, with no more in them than there was before there were entries. */
function rendered(entries: readonly Entry[]): Copies {
  const files = new Map([...filesOf(entries)].map(([rel, entry]) => [rel, entry.body]));
  const rules = rulesFile(entries.filter((entry) => entry.kind === "rule" && entry.status === "active"));
  if (rules !== null) files.set(RULES_FILE, rules);
  return files;
}

/** What the files of a place should say by its own rows; null where those rows are from before there were entries. */
const ownOf = (place: FoundCopies): Copies | null => {
  const rows = place.rows?.get(ENTRIES);
  return rows ? rendered(entriesOf(rows)) : null;
};

/**
 * A project's rules and decisions as the files people read, in `.tomrade`. The entries are what counts; this writes them
 * out, takes in what was there before there were entries, and tells when somebody changed a file by another way.
 */
export class Folder implements CopyWriter {
  readonly id = "memory";
  readonly under = [RULES_FILE, DECISIONS_DIR];
  readonly rows = { namespace: NAMESPACE, tables: [ENTRIES, MARKS] };
  /** Entries a merge under way brings back although one side did away with them before there were entries. */
  private readonly gone = new Map<string, Entry[]>();

  constructor(
    private readonly deps: {
      db(projectId: string): ProjectDb;
      /** The project's folder as it is now, and where that is. */
      place(projectId: string, writer: CopyWriter): FoundCopies;
      dir(projectId: string): string | null;
      store: TableStore;
      ledger: Ledger;
      /** Entries, or what waits for the person, are others than before. */
      changed(projectId: string): void;
      /** Rows were written that are to go out. */
      wrote(projectId: string): void;
    }
  ) {}

  owns(rel: string): boolean {
    return rel === RULES_FILE || (rel.startsWith(NOTES) && isNote(noteName(rel)));
  }

  found(projectId: string): FoundCopies {
    return this.deps.place(projectId, this);
  }

  private entries(projectId: string): Entry[] {
    return this.deps.store.peek({ layer: "project", projectId }).entries;
  }

  /** The files a project's entries are in. */
  files(projectId: string): Copies {
    return rendered(this.entries(projectId));
  }

  /** What was not taken in yet. The time is the same on every machine: two may do it before they hear of each other. */
  untaken(projectId: string, there?: FoundCopies): Untaken[] {
    const done = takenOf(this.deps.db(projectId));
    const left = TAKEN.filter((what) => !done.has(what));
    if (!left.length) return [];
    const place = there ?? this.found(projectId);
    // A text Tomrade wrote from entries has nothing in it that is not one.
    const known = new Set(copiesOf(this.deps.db(projectId)));
    const files = new Map([...place.files].filter(([rel, text]) => !known.has(copyId(rel, text))));
    return left.map((what): Untaken => {
      if (what === "rules") {
        const text = files.get(RULES_FILE);
        return { what, entries: text === undefined ? [] : takeRules(projectId, text, 0), unreadable: [], blocked: place.unread.includes(RULES_FILE) ? RULES_FILE : null };
      }
      const notes = new Map([...files].filter(([rel]) => rel !== RULES_FILE).map(([rel, text]) => [noteName(rel), text]));
      // One note that does not read keeps no other from being taken in.
      return { what, ...takeDecisions(projectId, notes, 0), blocked: place.unread.includes(DECISIONS_DIR) ? DECISIONS_DIR : null };
    });
  }

  /** Makes them entries, once; the files stay as they are. Whether there was any left to do. */
  take(projectId: string, there: FoundCopies = this.found(projectId)): boolean {
    const db = this.deps.db(projectId);
    // On a branch without the project, or one Tomrade wrote anew there, that there is no file does not say there is none.
    const elsewhere = there.away || !!there.rows?.has(MARKS);
    const parts = this.untaken(projectId, there).filter((part) => !part.blocked && (part.entries.length > 0 || !elsewhere));
    if (!parts.length) return false;
    db.transaction(() => {
      const have = new Set(this.entries(projectId).map((entry) => entry.id));
      this.deps.store.put({ layer: "project", projectId }, parts.flatMap((part) => part.entries).filter((entry) => !have.has(entry.id)).map((entry): Change => ({ op: "put", entry, expected: null })));
      const mine = (rel: string) => parts.some((part) => (part.what === "rules") === (rel === RULES_FILE));
      knowCopies(db, projectId, [...there.files].filter(([rel]) => mine(rel)).map(([rel, text]) => copyId(rel, text)));
      markTaken(db, projectId, parts.map((part) => part.what));
    });
    return true;
  }

  /** Every text some machine wrote, or a person has looked at. */
  private known(projectId: string, now: Copies): Set<string> {
    return new Set([...copiesOf(this.deps.db(projectId)), ...[...now].map(([rel, text]) => copyId(rel, text))]);
  }

  look(projectId: string, there: FoundCopies): void {
    const settled = this.settleGone(projectId);
    const took = this.take(projectId, there);
    const noted = this.note(projectId, there);
    if (took || settled) this.deps.wrote(projectId);
    if (took || settled || noted) this.deps.changed(projectId);
  }

  /** Notes what somebody changed, and forgets what is so no longer. Whether that is news. */
  private note(projectId: string, there: FoundCopies): boolean {
    const { ledger } = this.deps;
    const now = this.files(projectId);
    const known = this.known(projectId, now);
    const dir = this.deps.dir(projectId) ?? "";
    const hidden = (rel: string) => hiddenIn(there, rel);
    return ledger.transaction(() => {
      // No snapshot lies there: what was in this folder once says nothing of files that are missing now.
      if (!there.rows) for (const rel of ledger.placed(projectId, dir).keys()) if (!there.files.has(rel) && !hidden(rel)) ledger.place(projectId, dir, rel, null);
      const placed = ledger.placed(projectId, dir);
      let news = false;
      // A merge is done by now: the rows of both sides are in, with what each had written out.
      for (const [side, item] of LANDING.flatMap((one) => ledger.sided(projectId, one).map((item) => [one, item] as const))) {
        ledger.settle(projectId, item.id);
        // One the last common commit had not either may be the one the person said no to, and the file not back there yet.
        const stands = item.text === null ? now.has(item.about) && (side !== "missing" || (known.has(takenAwayId(item.about)) && !known.has(declinedTextId({ path: item.about, text: null }))))
          : side === "undoing" ? textHash(now.get(item.about) ?? "") !== textHash(item.text) : !known.has(copyId(item.about, item.text));
        if (stands) news = this.wait(projectId, { path: item.about, text: item.text, was: item.was }, "merge") || news;
      }
      const own = ownOf(there);
      const declined = (edit: OutsideEdit) => known.has(declinedId(edit));
      const answered = ({ about: path, text, was, again }: Waiting) => declined({ path, text, was }) || (!again && known.has(declinedTextId({ path, text })));
      const edits = editsInFolder(there, own, now, placed, known).filter((edit) => !declined(edit));
      for (const item of ledger.sided(projectId, "merge")) if (answered(item)) news = ledger.settle(projectId, item.id) || news;
      const away = edits.filter((edit) => edit.text === null).map((edit) => takenAwayId(edit.path)).filter((id) => !known.has(id));
      if (away.length) knowCopies(this.deps.db(projectId), projectId, away);
      const ids = new Set(edits.map((edit) => this.idOf(projectId, edit, "file")));
      for (const item of ledger.sided(projectId, "file")) if (!ids.has(item.id) && !hidden(item.about)) news = ledger.settle(projectId, item.id) || news;
      for (const edit of edits) news = this.wait(projectId, edit, "file") || news;
      const edited = new Set(edits.map((edit) => edit.path));
      for (const [rel, text] of there.files) if ((now.has(rel) || own?.has(rel)) && !edited.has(rel) && known.has(copyId(rel, text))) ledger.place(projectId, dir, rel, textHash(text));
      for (const rel of placed.keys()) if (!edited.has(rel) && !there.files.has(rel) && !hidden(rel)) ledger.place(projectId, dir, rel, null);
      return news;
    });
  }

  private idOf(projectId: string, edit: Pick<OutsideEdit, "path" | "text">, side: Side): string {
    // One that has not landed is not the same as one that lies in the folder already.
    return hashOf(JSON.stringify([projectId, side !== "file" && side !== "merge", edit.path, edit.text]));
  }

  private wait(projectId: string, edit: OutsideEdit, side: Side): boolean {
    const files = filesOf(this.entries(projectId));
    const here = files.get(edit.path);
    // Two decisions may have had one name, and only one of them has it now: it is the one whose words were changed.
    const of = edit.path === RULES_FILE ? null : ((here?.body === edit.was ? here : [...files.values()].find((entry) => entry.body === edit.was)) ?? here)?.id ?? null;
    return this.deps.ledger.wait({ id: this.idOf(projectId, edit, side), projectId, why: "outside", about: edit.path, text: edit.text, was: edit.was, of, entry: null, supersedes: null, origin: null, again: copiesOf(this.deps.db(projectId)).includes(declinedTextId(edit)), at: Date.now() }, side);
  }

  /**
   * Looked at by the person: it is written anew, and no other machine asks about the same words again. A no goes along
   * with the project, or a machine that has not answered yet would put the question here again with each of its commits.
   */
  settled(projectId: string, edit: OutsideEdit, yes: boolean): void {
    if (!yes) knowCopies(this.deps.db(projectId), projectId, [declinedId(edit), declinedTextId(edit)]);
    this.deps.ledger.place(projectId, this.deps.dir(projectId) ?? "", edit.path, edit.text === null ? null : textHash(edit.text));
    if (edit.text !== null) knowCopies(this.deps.db(projectId), projectId, [copyId(edit.path, edit.text)]);
  }

  write(projectId: string, there: FoundCopies): ReadonlyMap<string, string | null> {
    this.look(projectId, there);
    const now = this.files(projectId);
    const known = this.known(projectId, now);
    const { ledger } = this.deps;
    const dir = this.deps.dir(projectId) ?? "";
    const [lying, elsewhere] = (["file", "merge"] as const).map((side) => new Map(ledger.sided(projectId, side).map((item) => [item.about, item.text])));
    const changes = new Map<string, string | null>();
    // Only a file Tomrade had there is its to take away, or one the person said no to.
    const refused = [...there.files].filter(([path, text]) => known.has(declinedId({ path, text, was: null }))).map(([path]) => path);
    for (const rel of new Set([...now.keys(), ...ledger.placed(projectId, dir).keys(), ...elsewhere!.keys(), ...refused])) {
      if (lying!.has(rel) || hiddenIn(there, rel)) continue;
      const found = there.files.get(rel);
      // What the other side of a merge changed is put where it was, until the person has looked at it.
      const text = elsewhere!.has(rel) ? elsewhere!.get(rel)! : (now.get(rel) ?? null);
      if (text === null ? found !== undefined && known.has(copyId(rel, found)) : found === undefined || textHash(found) !== textHash(text)) changes.set(rel, text);
    }
    knowCopies(this.deps.db(projectId), projectId, [...now].map(([rel, text]) => copyId(rel, text)));
    return changes;
  }

  wrote(projectId: string, landed: ReadonlyMap<string, string | null>): void {
    const { ledger } = this.deps;
    const dir = this.deps.dir(projectId) ?? "";
    ledger.transaction(() => {
      const elsewhere = new Set(ledger.sided(projectId, "merge").map((item) => item.about));
      for (const [rel, text] of landed) if (!elsewhere.has(rel)) ledger.place(projectId, dir, rel, text === null ? null : textHash(text));
    });
  }

  merging(projectId: string, sides: CopySides | null): void {
    const { ledger } = this.deps;
    this.gone.delete(projectId);
    ledger.transaction(() => {
      for (const item of LANDING.flatMap((side) => ledger.sided(projectId, side))) ledger.settle(projectId, item.id);
      if (!sides) return;
      const known = this.known(projectId, this.files(projectId));
      const put = ledger.placed(projectId, this.deps.dir(projectId) ?? "");
      const told = [{ place: sides.ours, own: ownOf(sides.ours), put }, { place: sides.theirs, own: ownOf(sides.theirs) }];
      for (const edit of editsOfMerge(told, sides.base, known)) if (!known.has(declinedId(edit))) this.wait(projectId, edit, edit.missing ? "missing" : edit.undone ? "undoing" : "landing");
    });
    if (sides) this.gone.set(projectId, goneSince(projectId, sides));
  }

  private settleGone(projectId: string): boolean {
    const gone = this.gone.get(projectId) ?? [];
    this.gone.delete(projectId);
    if (!gone.length) return false;
    const now = new Map(this.deps.store.peek({ layer: "project", projectId }).entries.map((entry) => [entry.id, entry]));
    // One changed since it was taken in is somebody's by now.
    const drop = gone.flatMap((was) => {
      const entry = now.get(was.id);
      return entry && entry.body === was.body ? [{ op: "remove" as const, id: entry.id, expected: entry.rev }] : [];
    });
    if (drop.length) this.deps.store.put({ layer: "project", projectId }, drop);
    return drop.length > 0;
  }
}

/**
 * Where both machines took their files in before they heard of each other, the last common commit has files and no
 * rows, so rows alone cannot tell what one of them had done away with by then: the merge would bring it back. Only what
 * is gone from the files of that side as well was done away with there: a file it could not read was never taken in.
 */
function goneSince(projectId: string, { base, ours, theirs }: CopySides): Entry[] {
  if (base.rows?.has(MARKS) !== false) return [];
  const sides = [ours, theirs].map((place) => {
    const taken = new Set((place.rows?.get(MARKS) ?? []).map((row) => row.id));
    const rows = entriesOf(place.rows?.get(ENTRIES) ?? []);
    const have = new Set(rows.map((entry) => entry.id));
    const written = takeRules(projectId, place.files.get(RULES_FILE) ?? "", 0);
    const times = (entries: readonly Entry[], { body }: Entry) => entries.filter((entry) => entry.kind === "rule" && entry.body === body).length;
    // By their number: of two rules that say the same, the file does not tell which is left.
    const lies = (entry: Entry, what: Taken, rel: string) => (what === "rules" ? times(written, entry) > times(rows, entry) : place.files.has(rel));
    return (entry: Entry, what: Taken, rel: string) => taken.has(what) && !have.has(entry.id) && !hiddenIn(place, rel) && !lies(entry, what, rel);
  });
  const were: [Entry, Taken, string][] = [
    ...takeRules(projectId, base.files.get(RULES_FILE) ?? "", 0).map((entry): [Entry, Taken, string] => [entry, "rules", RULES_FILE]),
    ...[...base.files].filter(([rel]) => rel !== RULES_FILE).flatMap(([rel, text]) => takeDecisions(projectId, new Map([[noteName(rel), text]]), 0).entries.map((entry): [Entry, Taken, string] => [entry, "decisions", rel]))
  ];
  return were.filter(([entry, what, rel]) => sides.some((left) => left(entry, what, rel))).map(([entry]) => entry);
}
