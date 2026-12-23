import type { ProjectDb } from "@tomradex/db";
import type { Outcome, PickupEvent, PickupStanding, Stream } from "./rules.js";

export const MIGRATIONS = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS plugin_pickup_records (
  project_id   TEXT NOT NULL,
  mode         TEXT NOT NULL,
  event_id     TEXT NOT NULL,
  rule_id      TEXT NOT NULL,
  rule_hash    TEXT NOT NULL,
  source       TEXT NOT NULL,
  outcome      TEXT NOT NULL,
  reason       TEXT NOT NULL,
  quote        TEXT,
  title        TEXT NOT NULL,
  url          TEXT,
  who          TEXT,
  standing     TEXT,
  at           INTEGER NOT NULL,
  judged_at    INTEGER NOT NULL,
  recovered_at INTEGER,
  stream_key   TEXT,
  stream_from  INTEGER,
  stream_last  INTEGER,
  item_id      TEXT,
  wrong        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, mode, event_id, rule_id)
);
CREATE TABLE IF NOT EXISTS plugin_pickup_days (
  project_id TEXT NOT NULL,
  mode       TEXT NOT NULL,
  day        TEXT NOT NULL,
  count      INTEGER NOT NULL,
  PRIMARY KEY (project_id, mode, day)
);
`
  }
];

/** The rules are this machine's, and so is what came of them. */
export const TABLES = {
  plugin_pickup_records: { project: "project_id", export: false },
  plugin_pickup_days: { project: "project_id", export: false }
} as const;

/** `replay`: a rule tried on what already happened. */
export type Mode = "live" | "replay";

export interface PickupRecord {
  mode: Mode;
  eventId: string;
  ruleId: string;
  ruleHash: string;
  source: string;
  outcome: Outcome;
  reason: string;
  quote: string | null;
  title: string;
  url: string | null;
  who: string | null;
  standing: PickupStanding | null;
  at: number;
  judgedAt: number;
  recoveredAt: number | null;
  /** The ticket a person made of it from here. */
  itemId: string | null;
  /** The person said it should not have been taken. */
  wrong: boolean;
}

interface Row {
  mode: Mode;
  event_id: string;
  rule_id: string;
  rule_hash: string;
  source: string;
  outcome: Outcome;
  reason: string;
  quote: string | null;
  title: string;
  url: string | null;
  who: string | null;
  standing: PickupStanding | null;
  at: number;
  judged_at: number;
  recovered_at: number | null;
  item_id: string | null;
  wrong: number;
}

const toRecord = (r: Row): PickupRecord => ({
  mode: r.mode, eventId: r.event_id, ruleId: r.rule_id, ruleHash: r.rule_hash, source: r.source, outcome: r.outcome, reason: r.reason, quote: r.quote, title: r.title,
  url: r.url, who: r.who, standing: r.standing, at: r.at, judgedAt: r.judged_at, recoveredAt: r.recovered_at, itemId: r.item_id, wrong: !!r.wrong
});

export interface RecordKey {
  mode: Mode;
  eventId: string;
  ruleId: string;
}

export type NewRecord = RecordKey & { ruleHash: string; source: string; outcome: Outcome; reason: string; quote: string | null };

/** How many of a rule's records are shown. */
const SHOWN = 100;

export class PickupStore {
  constructor(private readonly db: (projectId: string) => ProjectDb) {}

  get(projectId: string, key: RecordKey): PickupRecord | null {
    const row = this.db(projectId).prepare("SELECT * FROM plugin_pickup_records WHERE project_id = ? AND mode = ? AND event_id = ? AND rule_id = ?").get(projectId, key.mode, key.eventId, key.ruleId) as Row | undefined;
    return row ? toRecord(row) : null;
  }

  list(projectId: string, ruleId: string, mode: Mode): PickupRecord[] {
    const rows = this.db(projectId)
      .prepare("SELECT * FROM plugin_pickup_records WHERE project_id = ? AND rule_id = ? AND mode = ? AND outcome != 'before' ORDER BY at DESC LIMIT ?")
      .all(projectId, ruleId, mode, SHOWN) as Row[];
    return rows.map(toRecord);
  }

  /** One decision per event and rule: a second one is dropped. */
  add(projectId: string, record: NewRecord, event: PickupEvent, now: number): void {
    this.db(projectId)
      .prepare(
        `INSERT OR IGNORE INTO plugin_pickup_records (project_id, mode, event_id, rule_id, rule_hash, source, outcome, reason, quote, title, url, who, standing, at, judged_at, recovered_at, stream_key, stream_from, stream_last)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        projectId, record.mode, record.eventId, record.ruleId, record.ruleHash, record.source, record.outcome, record.reason, record.quote, event.title, event.url, event.who, event.standing, event.at, now,
        event.recoveredAt, event.stream?.key ?? null, event.stream?.from ?? null, event.stream?.last ?? null
      );
  }

  /** What was still open has moved on. True when the person would see a difference. */
  follow(projectId: string, record: PickupRecord, event: PickupEvent, now: number): boolean {
    const db = this.db(projectId);
    if (event.stream) db.prepare("UPDATE plugin_pickup_records SET stream_last = ?, url = ? WHERE project_id = ? AND mode = ? AND event_id = ? AND rule_id = ?").run(event.stream.last, event.url, projectId, record.mode, record.eventId, record.ruleId);
    const outcome = record.outcome !== "waiting" ? record.outcome : event.state === "ready" ? "matched" : event.state === "recovered" ? "recovered" : "waiting";
    const recoveredAt = record.recoveredAt ?? event.recoveredAt;
    if (outcome === record.outcome && recoveredAt === record.recoveredAt) return false;
    const moved = outcome !== record.outcome;
    db.prepare("UPDATE plugin_pickup_records SET outcome = ?, reason = ?, judged_at = ?, recovered_at = ? WHERE project_id = ? AND mode = ? AND event_id = ? AND rule_id = ?").run(
      outcome, moved ? event.note : record.reason, moved ? now : record.judgedAt, recoveredAt, projectId, record.mode, record.eventId, record.ruleId
    );
    return true;
  }

  /** Events of a source that were still going on when last seen. */
  open(projectId: string, source: string): (Stream & { eventId: string })[] {
    return this.db(projectId)
      .prepare(
        `SELECT event_id AS eventId, stream_key AS key, MIN(stream_from) AS "from", MAX(stream_last) AS last FROM plugin_pickup_records
         WHERE project_id = ? AND mode = 'live' AND source = ? AND stream_key IS NOT NULL AND recovered_at IS NULL GROUP BY event_id, stream_key`
      )
      .all(projectId, source) as (Stream & { eventId: string })[];
  }

  recover(projectId: string, eventId: string, at: number, note: string): void {
    this.db(projectId)
      .prepare(
        `UPDATE plugin_pickup_records SET recovered_at = ?, reason = CASE outcome WHEN 'waiting' THEN ? ELSE reason END, outcome = CASE outcome WHEN 'waiting' THEN 'recovered' ELSE outcome END
         WHERE project_id = ? AND mode = 'live' AND event_id = ? AND recovered_at IS NULL`
      )
      .run(at, note, projectId, eventId);
  }

  clearReplay(projectId: string, ruleId: string): void {
    this.db(projectId).prepare("DELETE FROM plugin_pickup_records WHERE project_id = ? AND rule_id = ? AND mode = 'replay'").run(projectId, ruleId);
  }

  took(projectId: string, eventId: string, itemId: string): void {
    this.db(projectId).prepare("UPDATE plugin_pickup_records SET item_id = ? WHERE project_id = ? AND event_id = ?").run(itemId, projectId, eventId);
  }

  mark(projectId: string, key: RecordKey, wrong: boolean): void {
    this.db(projectId).prepare("UPDATE plugin_pickup_records SET wrong = ? WHERE project_id = ? AND mode = ? AND event_id = ? AND rule_id = ?").run(wrong ? 1 : 0, projectId, key.mode, key.eventId, key.ruleId);
  }

  /** What would have been taken since then and nobody has answered: neither made a ticket nor called wrong, and still so. */
  unanswered(projectId: string, since: number): { eventId: string; ruleId: string }[] {
    return this.db(projectId)
      .prepare(
        `SELECT event_id AS eventId, rule_id AS ruleId FROM plugin_pickup_records
         WHERE project_id = ? AND mode = 'live' AND outcome = 'matched' AND wrong = 0 AND item_id IS NULL AND recovered_at IS NULL AND judged_at > ? ORDER BY judged_at DESC, event_id`
      )
      .all(projectId, since) as { eventId: string; ruleId: string }[];
  }

  /** Judgements asked for on a day; kept, so a restart does not give the day a second allowance. */
  spent(projectId: string, mode: Mode, day: string): number {
    return (this.db(projectId).prepare("SELECT count FROM plugin_pickup_days WHERE project_id = ? AND mode = ? AND day = ?").get(projectId, mode, day) as { count: number } | undefined)?.count ?? 0;
  }

  spend(projectId: string, mode: Mode, day: string): void {
    const db = this.db(projectId);
    db.prepare("DELETE FROM plugin_pickup_days WHERE project_id = ? AND mode = ? AND day != ?").run(projectId, mode, day);
    db.prepare("INSERT INTO plugin_pickup_days (project_id, mode, day, count) VALUES (?, ?, ?, 1) ON CONFLICT(project_id, mode, day) DO UPDATE SET count = count + 1").run(projectId, mode, day);
  }
}
