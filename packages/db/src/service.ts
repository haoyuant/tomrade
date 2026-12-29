import fs from "node:fs";
import path from "node:path";
import { Context, Service } from "cordis";
import { z } from "zod";
import { CORE_INDEXES_SQL, CORE_TABLES_SQL } from "./schema.js";
import { migrateCore } from "./migrate.js";
import { ProjectDb, ProjectNotOpenError } from "./project-db.js";
import { applyRegistration, ensureMigrationsTable, validateRegistration, type Migration, type MigrateOptions, type PluginRegistration } from "./registry.js";
import type { DbReader } from "@tomradex/contracts";
import type {} from "@tomradex/ipc";

declare module "cordis" {
  interface Context {
    db: Db;
  }
  interface Events {
    /** A project's file is open and migrated; plugins may read their tables. */
    "db/opened"(projectId: string): void;
    "db/closed"(projectId: string): void;
    /** A plugin's tables are declared and applied to every open file; it may be later than the files were read. */
    "db/registered"(namespace: string, scope: "project" | "hub"): void;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    /** Where this machine's caches live. Never the truth: every file here can be rebuilt. */
    "db.dir": () => string;
  }
}

export const DbConfig = z.object({
  /** The cache root: `<dir>/hub.db` and `<dir>/projects/<id>/project.db`. ":memory:" keeps everything in RAM. */
  dir: z.string().default(":memory:")
});
export type DbConfig = z.infer<typeof DbConfig>;

export const HUB_ID = "hub";

/** A cache taken out of use while another is made in its place. */
export interface AsideCache {
  /** Put it back, and drop what was made meanwhile. Not after `commit`. */
  restore(): void;
  /** The new one holds: from here on nothing brings this one back. */
  commit(): void;
  /** After `commit`: this one goes, or with `keep` stays on disk for `KEPT_DAYS`, out of use. Where it stays, or null. Never throws. */
  finish(keep: boolean): string | null;
}

/** How long a cache whose data could not all be carried over stays on disk. */
export const KEPT_DAYS = 30;
/** Lies beside a cache made in another's place until it holds; found on opening, the one set aside is the good one. */
const UNFINISHED = "unfinished";
/** On Windows a scanner or indexer may hold a file for a moment. */
const PATIENT = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;

/**
 * A pool, not a connection. Each project has its own SQLite file, which is a
 * cache of the project's folder; the Hub has one for hub-level plugin tables.
 * Repositories resolve a handle per call with `for(projectId)`.
 */
export class Db extends Service implements DbReader {
  static provide = "db";
  static Config = DbConfig;

  hub!: ProjectDb;

  private pool = new Map<string, ProjectDb>();
  private registry = new Map<string, PluginRegistration>();
  /** (namespace, projectId) pairs whose steps failed: the plugin's tables there are not to be trusted. */
  private failed = new Set<string>();
  /** Projects whose cache is aside just now; one found aside otherwise was left by a crash. */
  private aside = new Set<string>();
  private readonly home: Context;

  constructor(
    ctx: Context,
    public readonly config: DbConfig
  ) {
    super(ctx, "db");
    this.home = ctx;
  }

  [Service.init](): () => void {
    if (!this.inMemory) fs.mkdirSync(this.config.dir, { recursive: true });
    this.hub = new ProjectDb(HUB_ID, this.inMemory ? ":memory:" : path.join(this.config.dir, "hub.db"));
    ensureMigrationsTable(this.hub);
    this.home.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("db.dir", () => ctx.db.config.dir);
    });
    return () => {
      for (const db of this.pool.values()) db.close();
      this.pool.clear();
      this.hub.close();
    };
  }

  private get inMemory(): boolean {
    return this.config.dir === ":memory:";
  }

  /** The cache file a project would live in, whether or not it is open. */
  pathFor(projectId: string): string {
    return this.inMemory ? ":memory:" : path.join(this.config.dir, "projects", projectId, "project.db");
  }

  has(projectId: string): boolean {
    return this.pool.has(projectId);
  }

  openIds(): string[] {
    return [...this.pool.keys()];
  }

  for(projectId: string): ProjectDb {
    const db = this.pool.get(projectId);
    if (!db) throw new ProjectNotOpenError(projectId);
    return db;
  }

  /**
   * Open (creating if absent) a project's cache: core schema, core migration,
   * indexes, then every registered project-scope plugin migration.
   */
  open(projectId: string): ProjectDb {
    const existing = this.pool.get(projectId);
    if (existing) return existing;
    const file = this.pathFor(projectId);
    if (file !== ":memory:") {
      if (!this.aside.has(projectId)) this.recover(projectId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    const db = new ProjectDb(projectId, file);
    db.exec(CORE_TABLES_SQL);
    migrateCore(db.handle);
    db.exec(CORE_INDEXES_SQL);
    ensureMigrationsTable(db);
    this.pool.set(projectId, db);
    for (const reg of this.registry.values()) {
      if (reg.scope === "project") this.apply(db, reg);
    }
    this.home.emit("db/opened", projectId);
    return db;
  }

  close(projectId: string): void {
    const db = this.pool.get(projectId);
    if (!db) return;
    db.close();
    this.pool.delete(projectId);
    this.home.emit("db/closed", projectId);
  }

  /** Close and delete the cache. The project's folder, where the truth is, is not touched here. */
  remove(projectId: string): void {
    this.close(projectId);
    if (!this.inMemory) for (const kind of ["projects", "aside", "kept"] as const) fs.rmSync(this.folder(kind, projectId), PATIENT);
  }

  /**
   * Take a project's cache out of use so another can be opened in its place, without losing it before that one holds:
   * a crash in between brings this one back on the next open.
   */
  setAside(projectId: string): AsideCache {
    const old = this.pool.get(projectId);
    this.aside.add(projectId);
    if (this.inMemory) {
      this.pool.delete(projectId);
      this.home.emit("db/closed", projectId);
      return {
        restore: () => {
          this.close(projectId);
          this.aside.delete(projectId);
          if (!old) return;
          this.pool.set(projectId, old);
          this.home.emit("db/opened", projectId);
        },
        commit: () => void this.aside.delete(projectId),
        finish: () => {
          old?.close();
          return null;
        }
      };
    }
    const live = this.folder("projects", projectId);
    const aside = this.folder("aside", projectId);
    try {
      // One a finished rebuild could not clear away; what it held was carried over or told then.
      if (fs.existsSync(aside)) this.retire(projectId);
      this.close(projectId);
      fs.mkdirSync(path.dirname(aside), { recursive: true });
      fs.renameSync(live, aside);
      fs.mkdirSync(live, { recursive: true });
      fs.writeFileSync(path.join(live, UNFINISHED), "");
    } catch (error) {
      this.aside.delete(projectId);
      this.open(projectId);
      throw error;
    }
    return {
      restore: () => {
        this.close(projectId);
        this.aside.delete(projectId);
        this.open(projectId);
      },
      commit: () => {
        // On disk before the other may go.
        this.for(projectId).pragma("wal_checkpoint(TRUNCATE)");
        fs.rmSync(path.join(live, UNFINISHED));
        this.aside.delete(projectId);
      },
      finish: (keep) => {
        try {
          const kept = this.retire(projectId);
          if (keep) return kept;
          fs.rmSync(kept, PATIENT);
        } catch (error) {
          this.home.logger.warn(`the old cache of ${projectId} could not be cleared away: ${error instanceof Error ? error.message : String(error)}`);
          if (keep) return aside;
        }
        return null;
      }
    };
  }

  /** Bring back a cache set aside by a rebuild that never finished; one whose replacement holds is left alone. */
  private recover(projectId: string): void {
    const live = this.folder("projects", projectId);
    const aside = this.folder("aside", projectId);
    if (fs.existsSync(aside) && (!fs.existsSync(path.join(live, "project.db")) || fs.existsSync(path.join(live, UNFINISHED)))) {
      fs.rmSync(live, PATIENT);
      fs.renameSync(aside, live);
    }
    try {
      const kept = this.folder("kept", projectId);
      if (!fs.existsSync(kept)) return;
      for (const at of fs.readdirSync(kept)) if (Number(at) < Date.now() - KEPT_DAYS * 86_400_000) fs.rmSync(path.join(kept, at), PATIENT);
    } catch {
      // the next opening tries again
    }
  }

  /** Move the cache set aside to where old ones wait, by the time they came. */
  private retire(projectId: string): string {
    const kept = path.join(this.folder("kept", projectId), String(Date.now()));
    fs.mkdirSync(path.dirname(kept), { recursive: true });
    fs.renameSync(this.folder("aside", projectId), kept);
    return kept;
  }

  private folder(kind: "projects" | "aside" | "kept", projectId: string): string {
    return path.join(this.config.dir, kind, projectId);
  }

  /**
   * Registers a plugin's tables and migrations. An effect: the registration is
   * gone with the plugin, though nothing drops a table. Applied now to every
   * open file of the namespace's scope, and to each one opened later.
   */
  migrate(namespace: string, steps: Migration[], options?: MigrateOptions): () => void {
    const reg = validateRegistration(namespace, steps, options);
    if (this.registry.has(namespace)) throw new Error(`ctx.db.migrate("${namespace}") is already registered`);
    return this.ctx.effect(() => {
      this.registry.set(namespace, reg);
      if (reg.scope === "hub") this.apply(this.hub, reg);
      else for (const db of this.pool.values()) this.apply(db, reg);
      this.home.emit("db/registered", namespace, reg.scope);
      return () => {
        this.registry.delete(namespace);
      };
    }, `db.migrate(${namespace})`);
  }

  registrations(scope?: "project" | "hub"): PluginRegistration[] {
    return [...this.registry.values()].filter((r) => !scope || r.scope === scope);
  }

  /** Whether a namespace's tables in one file are usable (its steps all ran). */
  healthy(namespace: string, projectId: string): boolean {
    return !this.failed.has(`${namespace} ${projectId}`);
  }

  private apply(db: ProjectDb, reg: PluginRegistration): void {
    try {
      applyRegistration(db, reg);
      this.failed.delete(`${reg.namespace} ${db.projectId}`);
    } catch (error) {
      // One plugin's bad step must not take a project — or the plugin — down.
      this.failed.add(`${reg.namespace} ${db.projectId}`);
      this.home.logger.warn(`plugin migration ${reg.namespace} failed on ${db.projectId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
