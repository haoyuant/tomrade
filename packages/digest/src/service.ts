import { Context, Service } from "cordis";
import { z } from "zod";
import type {} from "@tomradex/db";
import type {} from "@tomradex/items";
import type {} from "@tomradex/oplog";
import { defineTool, requireProjectId } from "@tomradex/tools";
import { backlogSource } from "./backlog.js";
import { capped, type DigestFact, type DigestPosition, type DigestReading, type DigestSince, type DigestSource } from "./facts.js";

declare module "cordis" {
  interface Context {
    digest: Digest;
  }
  interface Events {
    /** A project's position moved: what was read up to there counts as told. */
    "digest/settled"(projectId: string): void;
  }
}

const MIGRATIONS = [
  {
    version: 1,
    up: `
CREATE TABLE IF NOT EXISTS plugin_digest_positions (
  project_id TEXT PRIMARY KEY,
  seq        INTEGER NOT NULL,
  seen_json  TEXT NOT NULL,
  at         INTEGER NOT NULL
);
`
  }
];

/** Where the person was told is a fact about this machine: a second machine tells from its own position. */
const TABLES = { plugin_digest_positions: { project: "project_id", export: false } } as const;

const DAY = 86_400_000;
/** How far back a project that was never told is read: a day, and no more than this many changes. */
const FIRST_LOOK = 500;

const iso = (at: number): string => new Date(at).toISOString();

/** What changed in a project since the person was last told, as facts its sources give, with no model. */
export class Digest extends Service {
  static provide = "digest";
  static inject = ["db", "items", "oplog"];

  private readonly home: Context;
  private readonly sources = new Map<string, DigestSource>();

  constructor(ctx: Context) {
    super(ctx, "digest");
    this.home = ctx;
  }

  [Service.init]() {
    this.home.db.migrate("digest", MIGRATIONS, { tables: TABLES });
    this.source(backlogSource(this.home));
    this.home.inject(["tools"], (ctx) => {
      ctx.tools.register(
        defineTool({
          name: "read_digest",
          title: "What changed",
          description: [
            "What changed in the project since the person was last told, gathered without a model: each ticket that moved (once, with where it started and where it ended up), the tickets agents filed, and what other plugins report.",
            "Call it once when the person asks what is up, what happened or where things stand, instead of listing tickets and sessions yourself.",
            "`new` marks what was not told before; a fact that is not new still stands. `more` counts facts left out for length.",
            "Reading it counts as telling the person: the next reading, by you or by anything else, starts from here, so pass on everything that is new. Pass peek: true when you read for yourself and will not tell them."
          ].join(" "),
          input: z.object({
            peek: z.boolean().optional().describe("Read without counting it as told"),
            projectId: z.string().optional()
          }),
          execute: (args, inv) => {
            const projectId = requireProjectId("read_digest", args.projectId, inv);
            const reading = this.read(projectId);
            if (!args.peek) this.settle(projectId, reading.position, reading.asOf);
            return {
              since: iso(reading.since.at),
              asOf: iso(reading.asOf),
              new: reading.facts.filter((f) => f.new).length,
              more: reading.more,
              facts: reading.facts.map(({ id: _id, itemId: _itemId, at, ...fact }) => ({ ...fact, ...(at ? { at: iso(at) } : {}) }))
            };
          }
        })
      );
    });
  }

  /** Reversible: a source goes with the plugin that registered it. */
  source(source: DigestSource): () => void {
    if (this.sources.has(source.id)) throw new Error(`digest source "${source.id}" is already registered`);
    return this.ctx.effect(() => {
      this.sources.set(source.id, source);
      return () => {
        this.sources.delete(source.id);
      };
    }, `digest.source(${source.id})`);
  }

  /** The facts as they stand, and the position they reach. Nothing moves: `settle` says they were told. */
  read(projectId: string, now = Date.now()): DigestReading {
    const told = this.told(projectId);
    const since = told ? { seq: told.seq, at: told.at } : this.firstLook(projectId, now);
    const seq = this.home.oplog.since(projectId, since.seq).reduce((max, e) => Math.max(max, e.seq), since.seq);
    const all: DigestFact[] = [];
    for (const source of this.sources.values()) {
      try {
        all.push(...source.facts(projectId, since, now));
      } catch (error) {
        // One source's trouble costs its own facts, not the digest.
        this.home.logger("digest").warn(`source "${source.id}" failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const seen = new Set(told?.seen ?? []);
    const facts = capped(all).map((f) => ({ ...f, new: !seen.has(f.id) }));
    return { projectId, asOf: now, since, facts, more: all.length - facts.length, position: { seq, seen: facts.map((f) => f.id) } };
  }

  /** What a reading reached has been told: the next one starts there. */
  settle(projectId: string, position: DigestPosition, now = Date.now()): void {
    this.db(projectId)
      .prepare("INSERT INTO plugin_digest_positions (project_id, seq, seen_json, at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET seq = excluded.seq, seen_json = excluded.seen_json, at = excluded.at")
      .run(projectId, position.seq, JSON.stringify(position.seen), now);
    this.home.emit("digest/settled", projectId);
  }

  /** Where a project was last told; null when it never was. */
  told(projectId: string): (DigestPosition & { at: number }) | null {
    const row = this.db(projectId).prepare("SELECT seq, seen_json, at FROM plugin_digest_positions WHERE project_id = ?").get(projectId) as { seq: number; seen_json: string; at: number } | undefined;
    return row ? { seq: row.seq, seen: JSON.parse(row.seen_json) as string[], at: row.at } : null;
  }

  private firstLook(projectId: string, now: number): DigestSince {
    const at = now - DAY;
    const recent = this.home.oplog.recent(projectId, FIRST_LOOK);
    const fresh = recent.filter((e) => e.at > at);
    const seq = fresh.length ? Math.min(...fresh.map((e) => e.seq)) - 1 : recent.reduce((max, e) => Math.max(max, e.seq), 0);
    return { seq, at };
  }

  private db(projectId: string) {
    if (!this.home.db.has(projectId)) throw new Error("That project is not open on this machine");
    return this.home.db.for(projectId);
  }
}
