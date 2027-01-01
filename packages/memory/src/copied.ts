import type { ProjectDb } from "@tomradex/db";
import { projectsOf } from "./personal.js";
import { hashOf } from "./split.js";
import type { Place } from "./stores.js";
import type { Entry } from "./types.js";

export const COPIED_TABLES = `
CREATE TABLE IF NOT EXISTS personal_copied (source TEXT NOT NULL, folder TEXT NOT NULL, id TEXT NOT NULL, wrote TEXT, next TEXT, at INTEGER NOT NULL DEFAULT 0, took TEXT, offer TEXT, missing INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, folder, id));
`;

/** An answer that has not come for so long will not come. */
const LATE_MS = 3_600_000;

/** What is known of one entry in one copy. Every word in it is a hash. */
export interface Row {
  id: string;
  /** What Tomrade wrote there last. */
  wrote: string | null;
  /** What it is about to write: noted before the store is asked, as an answer that never came may still have been a yes. */
  next: string | null;
  at: number;
  /** What somebody else wrote there and the person was asked about, and the entry here that stands for it. */
  took: string | null;
  offer: string | null;
  /** It was deleted there, and the person has not said whether it is to go here too. */
  missing: 0 | 1;
}

/** What an entry has agents do. Where it stands, when it was written and its place among others are not a copy's to say. */
export const saidBy = ({ id, kind, title, body, areas, meta }: Entry): string => hashOf(JSON.stringify([id, kind, title, body, areas, projectsOf({ meta })]));

/** Whether an entry there is as Tomrade wrote it, or as the person was asked about it: either way nothing is lost with it. */
export const isSettled = (row: Row | undefined, said: string): boolean => !!row && [row.wrote, row.next, row.took].includes(said);

export const mayStillCome = ({ next, at }: Row): boolean => next !== null && Date.now() - at < LATE_MS;

/** What Tomrade did in which copy, by which it tells its own words there from somebody else's. */
export class Copied {
  constructor(private readonly db: ProjectDb) {}

  places(): Place[] {
    return (this.db.prepare("SELECT DISTINCT source, folder FROM personal_copied").all() as { source: string; folder: string }[]).map(({ source, folder }) => ({ source, folder: folder || null }));
  }

  rows({ source, folder }: Place): Map<string, Row> {
    const rows = this.db.prepare("SELECT id, wrote, next, at, took, offer, missing FROM personal_copied WHERE source = ? AND folder = ?").all(source, folder ?? "") as Row[];
    return new Map(rows.map((row) => [row.id, row]));
  }

  note({ source, folder }: Place, id: string, now: Partial<Omit<Row, "id">>): void {
    const row: Row = { wrote: null, next: null, at: 0, took: null, offer: null, missing: 0, ...this.rows({ source, folder }).get(id), ...now, id };
    this.db.prepare("INSERT OR REPLACE INTO personal_copied (source, folder, id, wrote, next, at, took, offer, missing) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(source, folder ?? "", id, row.wrote, row.next, row.at, row.took, row.offer, row.missing);
  }

  /** Whether another entry somewhere was offered by the same entry here. */
  isShared({ source, folder }: Place, { id, offer }: Row): boolean {
    return !!this.db.prepare("SELECT 1 FROM personal_copied WHERE offer = ? AND NOT (source = ? AND folder = ? AND id = ?)").get(offer, source, folder ?? "", id);
  }

  forget({ source, folder }: Place, id: string): void {
    this.db.prepare("DELETE FROM personal_copied WHERE source = ? AND folder = ? AND id = ?").run(source, folder ?? "", id);
  }
}
