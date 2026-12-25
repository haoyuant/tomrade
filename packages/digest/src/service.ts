import { Context, Service } from "cordis";
import { z } from "zod";
import type {} from "@tomradex/db";
import type {} from "@tomradex/items";
import type {} from "@tomradex/oplog";
import { defineTool, requireProjectId } from "@tomradex/tools";
import { backlogSource, staleFacts } from "./backlog.js";
import { AHEAD, chosen, type DigestFact, type DigestPosition, type DigestReading, type DigestSince, type DigestSource } from "./facts.js";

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

export const DigestConfig = z.preprocess(
  (value) => value ?? {},
  z.object({
    /** How many days nothing may happen on a ticket in Doing or Verifying before it is called stale. */
    staleDays: z.number().int().min(1).max(30).default(3),
    /** How long one source may take over its facts before a reading goes on without them. */
    sourceMs: z.number().int().min(50).default(20_000)
  })
);
export type DigestConfig = z.output<typeof DigestConfig>;

const DAY = 86_400_000;
/** How far back a project that was never told is read: a day, and no more than this many changes. */
const FIRST_LOOK = 500;

const iso = (at: number): string => new Date(at).toISOString();

/** What changed in a project since the person was last told, as facts its sources give, with no model. */
export class Digest extends Service {
  static provide = "digest";
  static inject = ["db", "items", "oplog"];
  static Config = DigestConfig;

  private readonly home: Context;
  private readonly sources = new Map<string, DigestSource>();

  constructor(
    ctx: Context,
    public readonly config: DigestConfig
  ) {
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
            "What changed in the project since the person was last told, gathered without a model: each ticket that moved (once, with where it started and where it ended up), the tickets agents filed, the tickets a closed blocker freed, the ones nothing has happened on for days, and what other plugins report: merges and green pull requests, failed sessions, what waits on the person, the inbox, and, in section `ahead`, what will go on by itself: pending wake-ups and tickets an auto run holds behind another. What another conversation's wake-up is for is not given: the Routines screen lists it for the person.",
            "Call it once when the person asks what is up, what happened or where things stand, instead of listing tickets and sessions yourself.",
            "`new` marks what was not told before; a fact that is not new still stands. `more` counts facts left out for length.",
            "Reading it counts as telling the person: the next reading, by you or by anything else, starts from here, so pass on everything that is new. Pass peek: true when you read for yourself and will not tell them."
          ].join(" "),
          input: z.object({
            peek: z.boolean().optional().describe("Read without counting it as told"),
            projectId: z.string().optional()
          }),
          execute: async (args, inv) => {
            const projectId = requireProjectId("read_digest", args.projectId, inv);
            const reading = await this.read(projectId);
            if (!args.peek) this.settle(projectId, reading.position, reading.asOf);
            return {
              since: iso(reading.since.at),
              asOf: iso(reading.asOf),
              new: reading.facts.filter((f) => f.new).length,
              more: reading.more,
              facts: reading.facts.map(({ id: _id, itemId: _itemId, threadId, at, ...fact }) => {
                const { conversation: _conversation, text: _text, ...plain } = fact.data;
                return { ...fact, ...(threadId && threadId !== inv.run?.threadId ? { data: plain } : {}), ...(at ? { at: iso(at) } : {}) };
              })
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
  async read(projectId: string, now = Date.now()): Promise<DigestReading> {
    const told = this.told(projectId);
    const since = told ? { seq: told.seq, at: told.at } : this.firstLook(projectId, now);
    const seq = this.home.oplog.since(projectId, since.seq).reduce((max, e) => Math.max(max, e.seq), since.seq);
    const sources = [...this.sources.values()];
    // One source's trouble, or its slowness, costs its own facts, not the digest.
    const given = await Promise.all(sources.map((source) => this.ask(source, () => source.facts(projectId, since, now), [])));
    const lastSeen = new Map<string, number>();
    for (const source of sources) {
      if (!source.activity) continue;
      const activity = await this.ask(source, () => source.activity!(projectId), new Map<string, number>());
      for (const [itemId, at] of activity) lastSeen.set(itemId, Math.max(lastSeen.get(itemId) ?? 0, at));
    }
    const all = [...given.flat(), ...staleFacts(this.home.items.listAll(projectId), lastSeen, now, this.config.staleDays)];
    const seen = new Set(told?.seen ?? []);
    const facts = chosen(all).map((f) => ({ ...f, new: f.section !== AHEAD && !seen.has(f.id) }));
    return { projectId, asOf: now, since, facts, more: all.length - facts.length, position: { seq, seen: facts.map((f) => f.id) } };
  }

  private async ask<T>(source: DigestSource, read: () => T | Promise<T>, without: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("took too long")), this.config.sourceMs);
        timer.unref?.();
      });
      return await Promise.race([Promise.resolve().then(read), late]);
    } catch (error) {
      this.home.logger("digest").warn(`source "${source.id}" failed: ${error instanceof Error ? error.message : String(error)}`);
      return without;
    } finally {
      clearTimeout(timer);
    }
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
