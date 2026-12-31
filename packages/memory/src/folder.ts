import fs from "node:fs";
import path from "node:path";
import { hashOf } from "./split.js";
import { findCopies, type CopySides, type CopyWriter, type FoundCopies } from "@tomradex/storage";
import type { ProjectDb } from "@tomradex/db";
import { copyHash, mergedEdits, outsideEdits, type Copies, type OutsideEdit } from "./copies.js";
import { DECISIONS_DIR, fileOf, isNote, takeDecisions } from "./decisions.js";
import type { Ledger, Side } from "./ledger.js";
import { RULES_FILE, rulesFile, takeRules } from "./rules.js";
import { TAKEN, copiesOf, knowCopies, markTaken, takenOf, type TableStore, type Taken } from "./tables.js";
import type { Change, Entry } from "./types.js";

const NOTES = `${DECISIONS_DIR}/`;
export const noteName = (rel: string): string => rel.slice(NOTES.length);

/** Files from before there were entries, as the entries they will be. */
export interface Untaken {
  what: Taken;
  entries: Entry[];
  /** Notes with a header that does not read: they stay files. */
  unreadable: string[];
  /** The file or folder that is there and cannot be read, so nothing is known of it. */
  blocked: string | null;
}

/**
 * A project's rules and decisions as the files people read, in `.tomrade`. The entries are what counts; this writes them
 * out, takes in what was there before there were entries, and tells when somebody changed a file by another way.
 */
export class Folder implements CopyWriter {
  readonly id = "memory";
  readonly under = [RULES_FILE, DECISIONS_DIR];

  constructor(
    private readonly deps: {
      db(projectId: string): ProjectDb;
      artifactDir(projectId: string): string | null;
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
    const dir = this.deps.artifactDir(projectId);
    if (!dir) return { files: new Map(), unread: [] };
    // A folder that is not there, on a disk that is not in say, tells nothing of what is in it.
    return fs.existsSync(path.dirname(dir)) ? findCopies(dir, this) : { files: new Map(), unread: this.under };
  }

  /** What was not taken in yet. The time is the same on every machine: two may do it before they hear of each other. */
  untaken(projectId: string, there?: FoundCopies): Untaken[] {
    const done = takenOf(this.deps.db(projectId));
    const left = TAKEN.filter((what) => !done.has(what));
    if (!left.length) return [];
    const { files, unread } = there ?? this.found(projectId);
    return left.map((what): Untaken => {
      if (what === "rules") {
        const text = files.get(RULES_FILE);
        return { what, entries: text === undefined ? [] : takeRules(projectId, text, 0), unreadable: [], blocked: unread.includes(RULES_FILE) ? RULES_FILE : null };
      }
      const notes = new Map([...files].filter(([rel]) => rel !== RULES_FILE).map(([rel, text]) => [noteName(rel), text]));
      return { what, ...takeDecisions(projectId, notes, 0), blocked: unread.includes(DECISIONS_DIR) ? DECISIONS_DIR : null };
    });
  }

  /** Makes them entries, once; the files stay as they are. Whether there was any left to do. */
  take(projectId: string, there: FoundCopies = this.found(projectId)): boolean {
    const db = this.deps.db(projectId);
    const parts = this.untaken(projectId, there).filter((part) => !part.blocked);
    if (!parts.length) return false;
    db.transaction(() => {
      const have = new Set(this.deps.store.peek({ layer: "project", projectId }).entries.map((entry) => entry.id));
      this.deps.store.put(projectId, parts.flatMap((part) => part.entries).filter((entry) => !have.has(entry.id)).map((entry): Change => ({ op: "put", entry, expected: null })));
      const mine = (rel: string) => parts.some((part) => (part.what === "rules") === (rel === RULES_FILE));
      knowCopies(db, projectId, [...there.files].filter(([rel]) => mine(rel)).map(([, text]) => copyHash(text)));
      markTaken(db, projectId, parts.map((part) => part.what));
    });
    return true;
  }

  /** The entries as files. No more is in them than there was before there were entries. */
  private rendered(projectId: string): Copies {
    const { entries } = this.deps.store.peek({ layer: "project", projectId });
    const files = new Map(entries.filter((entry) => entry.kind === "decision").map((entry) => [`${NOTES}${fileOf(entry)}`, entry.body]));
    const rules = rulesFile(entries.filter((entry) => entry.kind === "rule" && entry.status === "active"));
    if (rules !== null) files.set(RULES_FILE, rules);
    return files;
  }

  /** Every text some machine wrote, or a person has looked at. */
  private known(projectId: string, rendered: Copies): Set<string> {
    return new Set([...copiesOf(this.deps.db(projectId)), ...[...rendered.values()].map(copyHash)]);
  }

  look(projectId: string, there: FoundCopies): void {
    const took = this.take(projectId, there);
    const noted = this.note(projectId, there);
    if (took) this.deps.wrote(projectId);
    if (took || noted) this.deps.changed(projectId);
  }

  /** Notes what somebody changed, and forgets what is so no longer. Whether that is news. */
  private note(projectId: string, there: FoundCopies): boolean {
    const { ledger } = this.deps;
    const rendered = this.rendered(projectId);
    const known = this.known(projectId, rendered);
    const hidden = (rel: string) => there.unread.some((path) => rel === path || rel.startsWith(`${path}/`));
    return ledger.transaction(() => {
      const placed = ledger.placed(projectId);
      const expected = new Map([...rendered].filter(([rel]) => placed.has(rel) && !hidden(rel)));
      // A merge is done by now: the rows of both sides are in, with what each had written out.
      const landed = ledger.sided(projectId, "landing").map((item): OutsideEdit => ({ path: item.about, text: item.text }));
      for (const item of ledger.sided(projectId, "landing")) ledger.settle(projectId, item.id);
      const stands = (edit: OutsideEdit) => (edit.text === null ? rendered.has(edit.path) : !known.has(copyHash(edit.text)));
      let news = false;
      for (const edit of landed.filter(stands)) news = this.wait(projectId, edit, "merge") || news;
      const edits = outsideEdits(there.files, expected, known);
      const ids = new Set(edits.map((edit) => this.idOf(projectId, edit, "file")));
      for (const item of ledger.sided(projectId, "file")) if (!ids.has(item.id) && !hidden(item.about)) news = ledger.settle(projectId, item.id) || news;
      for (const edit of edits) news = this.wait(projectId, edit, "file") || news;
      for (const rel of rendered.keys()) if (there.files.has(rel) && known.has(copyHash(there.files.get(rel)!))) ledger.place(projectId, rel, true);
      for (const rel of placed) if (!rendered.has(rel) && !there.files.has(rel) && !hidden(rel)) ledger.place(projectId, rel, false);
      return news;
    });
  }

  private idOf(projectId: string, edit: OutsideEdit, side: Side): string {
    // One that has not landed is not the same as one that lies in the folder already.
    return hashOf(JSON.stringify([projectId, side === "landing", edit.path, edit.text]));
  }

  private wait(projectId: string, edit: OutsideEdit, side: Side): boolean {
    return this.deps.ledger.wait({ id: this.idOf(projectId, edit, side), projectId, why: "outside", about: edit.path, text: edit.text, entry: null, supersedes: null, origin: null, at: Date.now() }, side);
  }

  /** Looked at by the person, whatever they said: it is written anew, and no other machine asks about the same words again. */
  settled(projectId: string, edit: OutsideEdit): void {
    if (edit.text === null) this.deps.ledger.place(projectId, edit.path, false);
    else knowCopies(this.deps.db(projectId), projectId, [copyHash(edit.text)]);
  }

  write(projectId: string, there: FoundCopies): ReadonlyMap<string, string | null> {
    this.look(projectId, there);
    const rendered = this.rendered(projectId);
    const known = this.known(projectId, rendered);
    const { ledger } = this.deps;
    const [lying, elsewhere] = (["file", "merge"] as const).map((side) => new Map(ledger.sided(projectId, side).map((item) => [item.about, item.text])));
    const placed = ledger.placed(projectId);
    const changes = new Map<string, string | null>();
    for (const rel of new Set([...rendered.keys(), ...placed, ...elsewhere!.keys()])) {
      if (lying!.has(rel) || there.unread.some((path) => rel === path || rel.startsWith(`${path}/`))) continue;
      const found = there.files.get(rel);
      // What the other side of a merge changed is put where it was, until the person has looked at it.
      const text = elsewhere!.has(rel) ? elsewhere!.get(rel)! : (rendered.get(rel) ?? null);
      if (text === null ? found !== undefined && known.has(copyHash(found)) : found === undefined || copyHash(found) !== copyHash(text)) changes.set(rel, text);
    }
    knowCopies(this.deps.db(projectId), projectId, [...rendered.values()].map(copyHash));
    return changes;
  }

  merging(projectId: string, sides: CopySides | null): void {
    const { ledger } = this.deps;
    ledger.transaction(() => {
      for (const item of ledger.sided(projectId, "landing")) ledger.settle(projectId, item.id);
      if (!sides) return;
      const known = this.known(projectId, this.rendered(projectId));
      for (const edit of mergedEdits(sides.base, sides.ours, sides.theirs, known)) this.wait(projectId, edit, "landing");
    });
  }
}
