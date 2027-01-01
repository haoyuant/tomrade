import fs from "node:fs";
import path from "node:path";
import { Context, Service } from "cordis";
import { z } from "zod";
import { CORE_INDEXES_SQL, CORE_TABLES_SQL } from "./schema.js";
import { migrateCore } from "./migrate.js";
import { ProjectDb, ProjectNotOpenError, ProjectPathError } from "./project-db.js";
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
    /** A plugin goes, and with it the word of what its tables are; for the last time they can be read as its own. */
    "db/unregistering"(namespace: string, scope: "project" | "hub"): void;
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
  /** The folder it is in until `finish`; null for one in memory. */
  dir: string | null;
  /** Put it back, and drop what was made meanwhile. Not after `commit`. */
  restore(): void;
  /** The new one holds: from here on nothing brings this one back. */
  commit(): void;
  /** After `commit`: this one goes, or with `keep` stays on disk for `KEPT_DAYS`, out of use. Where it stays, or null. Never throws. */
  finish(keep: boolean): string | null;
}

/** How long a cache whose data could not all be carried over stays on disk. */
export const KEPT_DAYS = 30;
/** Written into a cache set aside once the one in its place holds; without it, the one set aside is the good one. */
const SUPERSEDED = "superseded";
/** On Windows a scanner or indexer may hold a file for a moment. */
const PATIENT = { recursive: true, force: true, maxRetries: 5, retryDelay: 50 } as const;
/** Deletes a cache's folder, the database before the mark beside it: cut short or refused, what is left is not taken for another. */
const discard = (folder: string): void => {
  for (const name of ["project.db", "project.db-wal", "project.db-shm", ""]) fs.rmSync(path.join(folder, name), PATIENT);
};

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
  /** Why a cache could not be opened when it was last tried. */
  private shut = new Map<string, string>();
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
    return this.inMemory ? ":memory:" : path.join(this.folder("projects", projectId), "project.db");
  }

  has(projectId: string): boolean {
    return this.pool.has(projectId);
  }

  openIds(): string[] {
    return [...this.pool.keys()];
  }

  for(projectId: string): ProjectDb {
    const db = this.pool.get(projectId);
    if (!db) throw new ProjectNotOpenError(projectId, this.shut.get(projectId));
    return db;
  }

  /**
   * Open (creating if absent) a project's cache: core schema, core migration,
   * indexes, then every registered project-scope plugin migration.
   */
  open(projectId: string): ProjectDb {
    const existing = this.pool.get(projectId);
    if (existing) return existing;
    let db: ProjectDb | undefined;
    try {
      const file = this.pathFor(projectId);
      if (file !== ":memory:") {
        if (!this.aside.has(projectId)) this.recover(projectId);
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      db = new ProjectDb(projectId, file);
      db.exec(CORE_TABLES_SQL);
      migrateCore(db.handle);
      db.exec(CORE_INDEXES_SQL);
      ensureMigrationsTable(db);
    } catch (error) {
      db?.close();
      this.shut.set(projectId, error instanceof Error ? error.message : String(error));
      throw error;
    }
    this.shut.delete(projectId);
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
    // The one in use goes last: until then nothing old can take its place.
    const folders = this.inMemory ? [] : (["aside", "kept", "projects"] as const).map((kind) => this.folder(kind, projectId));
    this.close(projectId);
    this.shut.delete(projectId);
    for (const folder of folders) discard(folder);
  }

  /**
   * Take a project's cache out of use so another can be opened in its place, without losing it before that one holds:
   * a crash in between brings this one back on the next open. One that cannot be opened may be set aside as well.
   */
  setAside(projectId: string): AsideCache {
    const old = this.pool.get(projectId);
    this.aside.add(projectId);
    if (this.inMemory) {
      this.pool.delete(projectId);
      this.home.emit("db/closed", projectId);
      return {
        dir: null,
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
      if (fs.existsSync(aside)) {
        if (!fs.existsSync(path.join(aside, SUPERSEDED))) throw new Error(`the cache at ${aside} has yet to be brought back`);
        // One a finished rebuild could not clear away; what it held was carried over or told then.
        this.retire(projectId);
      }
      this.close(projectId);
      fs.mkdirSync(path.dirname(aside), { recursive: true });
      fs.renameSync(live, aside);
    } catch (error) {
      this.aside.delete(projectId);
      try {
        this.open(projectId);
      } catch {
        // It could not be opened before either; what stopped the rebuild is what to say.
      }
      throw error;
    }
    return {
      dir: aside,
      restore: () => {
        this.close(projectId);
        this.aside.delete(projectId);
        this.open(projectId);
      },
      commit: () => {
        // On disk before the other may go.
        this.for(projectId).pragma("wal_checkpoint(TRUNCATE)");
        fs.writeFileSync(path.join(aside, SUPERSEDED), "");
        this.aside.delete(projectId);
      },
      finish: (keep) => {
        try {
          const kept = this.retire(projectId);
          if (keep) return kept;
          discard(kept);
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
    const superseded = fs.existsSync(path.join(aside, SUPERSEDED));
    if (!superseded && fs.existsSync(aside)) {
      if (fs.existsSync(path.join(aside, "project.db"))) {
        discard(live);
        fs.renameSync(aside, live);
      } else discard(aside); // what a removal cut short left of an old one, its mark gone too
    }
    try {
      if (superseded) this.retire(projectId);
      const kept = this.folder("kept", projectId);
      if (!fs.existsSync(kept)) return;
      for (const at of fs.readdirSync(kept)) if (/^\d{13}$/.test(at) && Number(at) < Date.now() - KEPT_DAYS * 86_400_000) discard(path.join(kept, at));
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
    const root = path.join(this.config.dir, kind);
    const dir = path.join(root, projectId);
    // `remove` deletes this folder whole: it is right below `root` and named as the id is, so no other project's either.
    if (path.dirname(dir) !== root || path.basename(dir) !== projectId) throw new ProjectPathError(projectId);
    return dir;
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
        this.home.emit("db/unregistering", namespace, reg.scope);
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
