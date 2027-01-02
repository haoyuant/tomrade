import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Context, Service } from "cordis";
import { z } from "zod";
import type { Db, PluginRegistration, ProjectDb } from "@tomradex/db";
import { FolderTakenError, type CatalogProject, type Hub, type RemoteRef } from "@tomradex/hub";
import type {} from "@tomradex/settings";
import type {} from "@tomradex/alerts";
import type { Oplog } from "@tomradex/oplog";
import type {} from "@tomradex/contributions";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/projects";
import type {} from "@tomradex/write";
import type {} from "./channels.js";
import { GitFolder, GitMissingError, GitTooOldError, InTheWayError, SyncRecorder, UnderWayError, UnreadableNameError, clearStaleIndexLock, underWayIn, cleanRemote, gitRunner, sameFolder, sameRepository, shownRemote, type Git, type GitCredential, type Held, type Landing, type PushResult, type SyncTrace } from "@tomradex/git";
import { HUB_MANIFEST, HubManifestUnreadableError, emptyHub, hubProjectOf, mergeHubManifests, parseHubManifest, readHubManifest, sameHubProject, usableProjects, writeHubManifest, writeOwn, type HubManifest, type HubBackend } from "./hub.js";
import { LOG_DIR, appendLog, compactLog, mendLogs, parseLog, parseOpId, readLogs, toLine, type DeviceLog, type LogLine } from "./log.js";
import { CORE_RULES, commonState, evidenceAttention, mergeStates, mergeUnread, saysSame, withSameLabels, type Attention, type ConflictNote, type LogOp, type MergeResult, type MergeState, type Renumbered, type TableRule } from "./merge.js";
import { Restorer, fetchProject, type Adoption, type RestoreEntry, type RestoreSummary } from "./restore.js";
import {
  ARTIFACT_DIR,
  COMMITTED,
  type ParseOptions,
  KEPT,
  ConflictMarkersError,
  artifactStamp,
  columnsOf,
  DEFAULT_LOG_WINDOW_DAYS,
  MANIFEST,
  MOVED,
  PLUGINS_DIR,
  STATE_DIR,
  TornArtifactError,
  broughtForward,
  digestState,
  exportState,
  hasArtifact,
  hasMoved,
  lessEmptied,
  importPlugins,
  importState,
  folded,
  isOwnPath,
  isSnapshotPath,
  movedTo,
  parseArtifact,
  primaryKeyOf,
  projectIdOf,
  projectInManifest,
  readArtifact,
  readPart,
  hidesFromGit,
  refreshSupportFiles,
  refuseLinkedArtifact,
  restoreLf,
  stateParts,
  writeArtifact,
  type ExportOptions,
  type ProjectManifest,
  type ProjectState,
  type Oddity,
  type Taking
} from "./state.js";
import { keptRows } from "./kept.js";
import { belowArtifact, findCopies, noCopies, placeOf, putCopies, snapshotFiles, type CopySides, type CopyWriter, type FoundCopies } from "./copies.js";
import { LocalDigests } from "./digests.js";
import { hasRows, knownAfter, knownOf, noteKnown, rowsOf, watchKnown, type Known } from "./known.js";
import { agreed, decided, laterTicks, listOf, listedOnly, recordedIn, type Ticks } from "./ticks.js";
import {
  NewerSchemaError,
  ForeignProjectError,
  HubUnconfiguredError,
  SharedCheckoutError,
  UnknownProviderError,
  UnpublishedEditsError,
  type AttentionView,
  type ConnectionState,
  type GitOrigin,
  type LocalOnly,
  type RebuildResult,
  type RemoteVisibility,
  type SetupCheck,
  type StorageInfo,
  type StorageProvider,
  type StorageProviderView,
  type StorageStatus,
  type SyncState,
  type SyncSummary
} from "./types.js";
import { STORAGE_WORDS } from "./words.js";
import { LinkedPathError, bestEffort, contract, errorMessage, localeOf, writeFileAtomic, type StorageReader } from "@tomradex/contracts";

/** How each commit of Tomrade's begins, the first of a repository it made included. */
const COMMIT_PREFIX = "tomrade: ";

/** Of a catalog entry, what says which plugin data travels. */
type Travels = Pick<CatalogProject, "exports" | "awaiting" | "keptExports" | "ticks" | "visibility" | "git">;
type Settled = Omit<Travels, "visibility" | "git">;

/** A plugin's row as each machine had it when both had changed it; null where one had deleted it. What this machine has changed since is as it is now. `base`: as both had it last. `took`: whose stands. */
export interface ContestedRow {
  namespace: string;
  table: string;
  base: Record<string, unknown> | null;
  ours: Record<string, unknown> | null;
  theirs: Record<string, unknown> | null;
  took: "ours" | "theirs";
}

/** A part of the project that git keeps out of what is committed. */
class LeftOutError extends Error {
  constructor(readonly at: string) {
    super(`git leaves ${at} out`);
    this.name = "LeftOutError";
  }
}

const standsAt = (dir: string, head: string | null): string => `${head ?? ""} ${dir}`;

/** What a commit says of the project, and `at` which one the snapshot is, where it is one as committed. */
interface Said {
  state: ProjectState;
  logs: DeviceLog[];
  at: string | null;
  /** Rows of plugins that both sides of a merge by hand had changed, and which merge: whoever did it may not have seen them. */
  contested?: { merge: string; row: ContestedRow }[];
}

/** The rows of plugins among them, each once. */
function contestedIn(conflicts: readonly ConflictNote[]): ContestedRow[] {
  const rows = new Map<string, ContestedRow>();
  for (const { table, entityId, took, rows: both } of conflicts) {
    const slash = table.indexOf("/");
    if (slash > 0) rows.set(`${table}\0${entityId}`, { namespace: table.slice(0, slash), table: table.slice(slash + 1), ...both, took });
  }
  return [...rows.values()];
}

/** What the folder holds, for the next change in it to be told by. */
interface Stands {
  state: ProjectState | null;
  digest: string | null;
}

/**
 * Lines beside the cache that outlive a stop: the folder is being `changing`; the commit `read` up to; a commit whose files
 * landed and whose data is still `owed` to the cache; something was taken into the cache and is `unwritten` in the folder.
 */
type Note = "changing" | "read" | "owed" | "unwritten";

/**
 * States beside the cache: what this machine and the folder last had in `common`, where the published copy is not that; and
 * the base of a merge with the remote whose files are `landing` in the folder, until the cache has it all.
 */
type Beside = "common" | "landing";

const digestOf = (state: ProjectState): string => state.manifest.snapshot?.digest ?? digestState(state);

const countedIn = (state: ProjectState): Record<string, number> => state.manifest.snapshot?.checkpoint ?? {};

/** The lines of a log that a snapshot with this checkpoint does not reflect yet. */
const opsAfter = (log: DeviceLog, checkpoint: Record<string, number>): LogOp[] =>
  log.ops.flatMap((op) => {
    const id = parseOpId(op.id);
    return id && id.seq > (checkpoint[id.device] ?? 0) ? [{ device: id.device, deviceSeq: id.seq, at: op.at, by: op.by, entity: op.entity, entityId: op.entityId, op: op.op, patch: op.patch }] : [];
  });

/** Whether the snapshot lies in the folder as a commit has it. What the commit has not is no part of that. */
const sameSnapshot = (committed: Map<string, string>, dir: string): boolean =>
  [...committed].every(([rel, body]) => {
    if (!isSnapshotPath(rel.split(path.sep).join("/"))) return true;
    const file = path.join(dir, rel);
    return fs.existsSync(file) && fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") === body.replace(/\r\n/g, "\n");
  });

/** The word of a snapshot whose files are not of one piece, or not whole: what a merge by hand leaves. Not of one that is from a newer build. */
const isSpoilt = (error: unknown): boolean => error instanceof TornArtifactError || error instanceof ConflictMarkersError || error instanceof SyntaxError;

const union = (...lists: (string[] | null)[]): string[] => [...new Set(lists.flatMap((list) => list ?? []))].sort();

/** The ticks a person gave; the others are told by the lists themselves. */
const given = (ticks: Ticks): Ticks => Object.fromEntries(Object.entries(ticks).filter(([, tick]) => tick.at > 0));

const tablesOf = (plugins: ProjectState["plugins"], which: (ns: string, table: string) => boolean): ProjectState["plugins"] =>
  Object.fromEntries(
    Object.entries(plugins)
      .map(([ns, byTable]) => [ns, Object.fromEntries(Object.entries(byTable).filter(([table]) => which(ns, table)))] as const)
      .filter(([, byTable]) => Object.keys(byTable).length)
  );

/** Table by table, the last that has it. */
const laidOver = (...layers: (ProjectState["plugins"] | undefined)[]): ProjectState["plugins"] =>
  Object.fromEntries(union(...layers.map((layer) => Object.keys(layer ?? {}))).map((ns) => [ns, Object.assign({}, ...layers.map((layer) => layer?.[ns]))]));

const sameOddity = (a: Oddity, b: Oddity | null | undefined): boolean => a.kind === b?.kind && a.claims === b.claims && a.rest === b.rest;

/** SQLite's word that the file itself is damaged, not that something is in its way. */
const isBroken = (error: unknown): boolean => /^SQLITE_(NOTADB|CORRUPT)/.test(String((error as { code?: unknown } | null)?.code));

const HUB_COMMIT = `${COMMIT_PREFIX}hub`;
/** What Tomrade writes at the top of the Hub, each merged by a rule of its own. */
const HUB_OWN = new Set([HUB_MANIFEST, "settings.json", ".gitignore"]);
/** Of how many folders a project left the last state there is kept. */
const LEFT_KEPT = 5;
const LEFT_DIR = "left";

// "synced" with writes still waiting reads as ahead.
const STATE_WORD: Record<SyncState, Extract<Parameters<ReturnType<typeof STORAGE_WORDS>>[0], `state${string}`>> = {
  local: "stateLocal",
  synced: "stateAhead",
  ahead: "stateAhead",
  behind: "stateBehind",
  diverged: "stateDiverged",
  syncing: "stateSyncing",
  offline: "stateOffline",
  error: "stateError",
  unavailable: "stateUnavailable"
};

declare module "cordis" {
  interface Context {
    storage: Storage;
  }
  interface Events {
    "storage/registered"(providerId: string): void;
    "storage/unregistered"(providerId: string): void;
    "storage/synced"(projectId: string, status: StorageStatus): void;
    /** A merge committed with delivery evidence that disagrees with itself; the list is what still needs a person. */
    "storage/attention"(projectId: string, notes: Attention[]): void;
    /** The folder's copy replaced the local rows; caches for this project are stale. */
    "storage/imported"(projectId: string): void;
    /** The app's first window has loaded, or it opens none: work that would slow the first screen can start. */
    "app/started"(): void;
    /** A project the Hub named came back to this machine. */
    "storage/restored"(projectId: string): void;
    /** Rows of a plugin's tables that two machines both changed, once the project is as the merge settled them. */
    "storage/contested"(projectId: string, rows: ContestedRow[]): void;
  }
}

export const StorageConfig = z.preprocess(
  (value) => value ?? {},
  z.object({
    /** Which git to run. A GUI-launched app has a thin PATH; the user can name one in Settings. */
    gitBinary: z.string().default("git"),
    /** The log is written through at once; the snapshot follows after this quiet period… */
    snapshotIdleMs: z.number().int().min(0).default(5_000),
    /** …and no later than this after the first unpublished write. */
    snapshotMaxMs: z.number().int().min(0).default(30_000),
    /** Watch each project's `.tomrade/` for changes made by someone else (a pull, a sync tool). */
    watch: z.boolean().default(true),
    /** Backstop sweep: publish anything the timers missed. 0 disables. */
    reconcileMs: z.number().int().min(0).default(300_000),
    /** Bring back, without being asked, every project the Hub names and this machine lacks. */
    autoRestore: z.boolean().default(true),
    /** How long a remote's answer to "who can read you?" stands before the next push asks again. */
    visibilityMs: z.number().int().min(0).default(600_000),
    /** How long the remote's answer stands for a status read; it doubles while nothing moves, up to five minutes. */
    remoteFreshMs: z.number().int().min(0).default(30_000),
    /** After the remote could not be reached, the first wait before asking again; it doubles each time, up to ten minutes. */
    remoteRetryMs: z.number().int().min(0).default(15_000),
    /** How long a folder may disagree with its manifest and still read as mid-sync; past it, the status is an error and the person is told once. */
    tornErrorMs: z.number().int().min(0).default(600_000),
    /** The boot reconcile waits for the app's first window to load (`app/started`), at most this long. 0 starts it at once. */
    bootWaitMs: z.number().int().min(0).default(0)
  })
);
export type StorageConfig = z.infer<typeof StorageConfig>;

const LOCAL: StorageStatus = { state: "local", location: null, lastSyncAt: null };
const DAY = 86_400_000;
const QUIET_MAX_MS = 300_000;
const RETRY_MAX_MS = 600_000;
/** A publish or a refresh about to act on the remote takes an answer this young, such as the one a refresh just got. */
const ACT_FRESH_MS = 2_000;

type RemoteProbe = "exists" | "absent" | "offline";
/** One folder's remote branch: the ask under way, and the last answer. */
interface RemoteAsk {
  pending: Promise<RemoteProbe> | null;
  probe: RemoteProbe | null;
  at: number;
  /** Answers in a row in which the remote did not move. */
  quiet: number;
  /** Answers in a row in which it could not be reached. */
  failures: number;
  /** The answer came with a fetch, not from our own push: something to act on. */
  fetched: boolean;
}


export const slugOf = (name: string): string =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "project";

/** What Tomrade itself puts at the top of a project's folder, or no one would miss. */
const OWN_NAMES = [ARTIFACT_DIR, ".git", ".gitignore", ".DS_Store"];

/**
 * The project's folder is the truth; the cache follows it. This service keeps
 * the two in step: every write lands in the folder's log at once and in its
 * snapshot shortly after; a change made to the folder by anyone else is read
 * back in. Git is driven only in folders Tomrade made for a project alone.
 */
export class Storage extends Service implements StorageReader {
  static provide = "storage";
  static inject = ["db", "hub", "oplog"];
  static Config = StorageConfig;

  /** Resolves when the boot reconcile has run; tests await it. */
  ready: Promise<void> = Promise.resolve();

  private registry = new Map<string, StorageProvider>();
  private copyWriters = new Map<string, CopyWriter>();
  private connectedProviders = new Set<string>();
  private watchers = new Map<string, fs.FSWatcher>();
  private watchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private maxTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** After our own write the watcher hears an echo; ignore events until then. */
  private quietUntil = new Map<string, number>();
  private publishing = new Set<string>();
  /** Each project's folder and git work, one at a time; see `inTurn`. */
  private turns = new Map<string, Promise<void>>();
  /** The turn running for a project, step by step; and what the last one that reached its remote did. */
  private readonly recorders = new Map<string, SyncRecorder>();
  private readonly traces = new Map<string, SyncTrace>();
  /** Why the folder's last commit or push failed, until one succeeds: the folder is ahead of git whatever the digests say. */
  private gitFailed = new Map<string, string>();
  /** Why the last push was turned away or broke off, until one lands: the commits wait here, the status says so. */
  private pushFailed = new Map<string, { state: "offline" | "error"; detail: string }>();
  private hubPushFailed: { state: "offline" | "error"; detail: string } | null = null;
  private lastState = new Map<string, SyncState>();
  private lastStatus = new Map<string, StorageStatus>();
  /** Base snapshots for projects whose cache is in memory (tests). */
  private publishedMem = new Map<string, ProjectState>();
  private besideMem = new Map<string, ProjectState | null>();
  private carries = new Map<string, { key: string; plugins: ProjectState["plugins"] | undefined }>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private hubWriteTimer: ReturnType<typeof setTimeout> | null = null;
  private hubWriting: Promise<unknown> = Promise.resolve();
  /** Why the Hub folder's manifest cannot be read, until it reads again: nothing is written over it meanwhile. */
  private hubUnreadable: string | null = null;
  /** Projects removed on purpose on this machine; the Hub's catalog must not bring them back. */
  private tombstones = new Map<string, number>();
  private attentionByProject = new Map<string, Attention[]>();
  /** Folders whose files do not match their manifest: since when, and whether the person has been told. */
  private torn = new Map<string, { since: number; told: boolean }>();
  /** Each folder's logs as last taken in, so another machine's history is read once it moves, and only then. */
  private logsSeen = new Map<string, string>();
  /** A folder's digest as status last read it, kept while its files are the ones it read. */
  private folderSeen = new Map<string, { stamp: string; digest: string | null }>();
  /** How a folder's files differ from its manifest where its last commit's do too; see `settleFolder`. */
  private settledAs = new Map<string, Oddity>();
  /** The local digest as status last computed it, kept row by row. */
  private digests = new LocalDigests();
  /** The last reason a project's folder was not read or written, so the log says it once rather than on every try. */
  private gaveUpWhy = new Map<string, string>();
  /** Counts the questions of who can read a remote, and per project the latest one settled: an answer to an earlier one comes too late. */
  private asks = 0;
  private readonly answered = new Map<string, number>();
  private closing = false;
  /** The project whose cache is being made again just now. */
  private rebuilding: string | null = null;
  private hubBackend: HubBackend | null = null;
  private restorer!: Restorer;

  useHubBackend(backend: HubBackend): () => void {
    if (this.hubBackend) throw new Error("A Hub backend is already installed");
    this.hubBackend = backend;
    return () => { this.hubBackend = null; };
  }
  private readonly home: Context;
  private readonly runGit: Git;

  constructor(
    ctx: Context,
    public readonly config: StorageConfig
  ) {
    super(ctx, "storage");
    this.home = ctx;
    this.runGit = gitRunner(config.gitBinary, undefined, () => this.credentials());
  }

  [Service.init]() {
    this.restorer = new Restorer({
      manifest: () => this.hubManifest(),
      known: (id) => this.onThisMachine(id) || this.tombstones.has(id),
      provider: (id) => this.registry.get(id) ?? null,
      git: this.runGit,
      projectsDir: () => (this.hub.dir ? path.join(this.hub.dir, "projects") : null),
      folderFor: (name) => this.folderFor(name),
      adopt: (id, dir, remote, how) => this.adopt(id, dir, remote, how),
      changed: () => this.home.get("ipc")?.send("storage.restoresChanged"),
      restored: (id) => this.restored(id),
      warn: (m) => this.home.logger.warn(`storage: ${m}`),
      auto: this.config.autoRestore
    });
    this.noteDeclared();
    this.home.on("write/committed", (intent) => this.onCommitted(intent.projectId));
    // An undo or redo moves rows without a write; the folder is stale all the same.
    this.home.on("oplog/reverted", (projectId) => this.onCommitted(projectId));
    this.home.on("projects/created", (project) => void this.materialize(project.id).catch((e) => this.warn(project.id, e)));
    this.home.on("projects/removed", (projectId) => {
      this.forget(projectId);
      this.tombstones.set(projectId, Date.now());
      this.hubBackend?.removeProject(projectId);
      this.scheduleHubWrite();
    });
    this.home.on("hub/configured", () => void this.reconcileAll("configured").then(() => this.restoreMissing()));
    // A plugin that loads after its project's folder was read takes in what it missed before it reads its own tables.
    this.home.on("db/registered", (namespace, scope) => {
      if (scope !== "project") return;
      this.noteDeclared();
      for (const id of (this.ctx.db as Db).openIds()) this.watchKnown(id);
      for (const entry of this.hub.catalog.projects()) if (entry.unimported.includes(namespace) || entry.awaiting.includes(namespace)) this.takeInLate(entry.id);
    });
    this.home.on("db/unregistering", (namespace, scope) => {
      if (scope === "project") for (const entry of this.hub.catalog.projects()) this.keepLeaving(entry, namespace);
    });
    for (const id of (this.ctx.db as Db).openIds()) this.watchKnown(id);
    this.home.on("db/opened", (projectId) => {
      this.watchKnown(projectId);
      this.takeInLate(projectId);
    });
    // A destination switched on late may be the one a waiting project needs.
    this.home.on("storage/registered", (providerId) => {
      this.requeue((e) => e.state === "needs-provider" && e.provider?.id === providerId);
      for (const entry of this.hub.catalog.projects()) {
        if (entry.remote?.provider !== providerId) continue;
        const waited = this.lastState.get(entry.id) === "offline" ? this.reconcile(entry.id).catch((error) => this.warn(entry.id, error)) : Promise.resolve();
        void waited.then(() => this.notify(entry.id));
      }
    });
    this.home.on("storage/unregistered", (providerId) => {
      for (const entry of this.hub.catalog.projects()) if (entry.remote?.provider === providerId) this.notify(entry.id);
    });

    if (this.config.reconcileMs > 0) {
      // A pass slower than the interval is not joined by another: their turns would pile up, and a write's publish would wait behind them all.
      let sweeping = false;
      this.reconcileTimer = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        void this.reconcileAll("reconcile").finally(() => (sweeping = false));
      }, this.config.reconcileMs);
      this.reconcileTimer.unref?.();
    }

    this.home.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("storage.providers", () => ctx.storage.describe());
      ctx.ipc.handle("storage.info", (projectId) => ctx.storage.info(projectId));
      ctx.ipc.handle("storage.status", (projectId) => ctx.storage.statusFor(projectId));
      ctx.ipc.handle("storage.attention", (projectId) => ctx.storage.attentionViews(projectId));
      ctx.ipc.handle("storage.setFolder", (projectId, dir) => ctx.storage.setFolder(projectId, dir));
      ctx.ipc.handle("storage.claim", (projectId) => ctx.storage.claim(projectId));
      ctx.ipc.handle("storage.settleHeld", (projectId, paths, to) => ctx.storage.settleHeld(projectId, paths, to));
      ctx.ipc.handle("storage.setAutoCommit", (projectId, on) => ctx.storage.setAutoCommit(projectId, on));
      ctx.ipc.handle("storage.setLocalOnly", (projectId, what, on) => ctx.storage.setLocalOnly(projectId, what, on));
      ctx.ipc.handle("storage.setExports", (projectId, namespaces, shown) => ctx.storage.setExports(projectId, namespaces, shown));
      ctx.ipc.handle("storage.bind", (projectId, providerId, config) => ctx.storage.bind(projectId, providerId, config));
      ctx.ipc.handle("storage.unbind", (projectId) => ctx.storage.unbind(projectId));
      ctx.ipc.handle("storage.sync", (projectId) => ctx.storage.sync(projectId));
      ctx.ipc.handle("storage.attach", (dir) => ctx.storage.attach(dir));
      ctx.ipc.handle("storage.attachRemote", (providerId, config) => ctx.storage.attachRemote(providerId, config));
      ctx.ipc.handle("storage.rebuild", (projectId) => ctx.storage.rebuild(projectId));
      ctx.ipc.handle("storage.browse", (providerId) => ctx.storage.browse(providerId));
      ctx.ipc.handle("storage.draft", (providerId, name) => ctx.storage.draft(providerId, name));
      ctx.ipc.handle("storage.exists", (providerId, config) => ctx.storage.exists(providerId, config));
      ctx.ipc.handle("storage.create", (providerId, config) => ctx.storage.create(providerId, config));
      ctx.ipc.handle("storage.setupCheck", (projectId, branch) => ctx.storage.setupCheck(projectId, branch));
      ctx.ipc.handle("storage.connection", (providerId) => ctx.storage.connection(providerId));
      ctx.ipc.handle("storage.connect", (providerId, secret) => ctx.storage.connect(providerId, secret));
      ctx.ipc.handle("storage.signIn", (providerId) => ctx.storage.signIn(providerId));
      ctx.ipc.handle("storage.disconnect", (providerId) => ctx.storage.disconnect(providerId));
      ctx.ipc.handle("storage.hubInfo", () => ctx.storage.hubInfo());
      ctx.ipc.handle("storage.hubBind", (providerId, config) => ctx.storage.bindHub(providerId, config));
      ctx.ipc.handle("storage.hubUnbind", () => ctx.storage.unbindHub());
      ctx.ipc.handle("storage.hubSync", () => ctx.storage.syncHub());
      ctx.ipc.handle("storage.hubAttachAll", () => ctx.storage.attachAll());
      ctx.ipc.handle("storage.restores", () => ctx.storage.restores());
      ctx.ipc.handle("storage.restore", (projectId) => ctx.storage.restore(projectId));
      ctx.ipc.handle("storage.locate", (projectId, dir) => ctx.storage.locate(projectId, dir));
      ctx.ipc.handle("storage.removeFromHub", (projectId) => ctx.storage.removeFromHub(projectId));
    });

    this.home.inject(["contributions"], (ctx) => {
      ctx.contributions.statusItem({
        id: "storage",
        text: ({ projectId }) => {
          if (!projectId) return null;
          const entry = ctx.storage.entry(projectId);
          if (!entry?.dir) return null;
          const state = ctx.storage.cachedState(projectId);
          const where = entry.git === "dedicated" && entry.remote ? entry.remote.provider : path.basename(entry.dir);
          const waiting = ctx.storage.pending(projectId)?.count ?? 0;
          if (state === "synced" && !waiting) return where;
          const w = STORAGE_WORDS(localeOf(ctx));
          const word = w(STATE_WORD[state]);
          // How many of this machine's writes have not left it yet: the number to worry about before quitting.
          return waiting ? `${where} · ${word} · ${w("unsynced", { n: waiting })}` : `${where} · ${word}`;
        }
      });
    });

    for (const entry of this.hub.catalog.projects()) {
      this.holdLogged(entry);
      this.holdPublished(entry);
    }
    this.ready = this.untilStarted().then(() => (this.closing ? undefined : this.reconcileAll("boot")));
    // Destinations register just after this service; let them arrive before anything is judged missing.
    let restoreBoot: ReturnType<typeof setTimeout> | null = null;
    void this.ready.then(() => {
      if (this.closing) return;
      restoreBoot = setTimeout(() => void this.restoreMissing(), 1_000);
      restoreBoot.unref?.();
    });

    return () => {
      this.closing = true;
      this.restorer.close();
      if (restoreBoot) clearTimeout(restoreBoot);
      if (this.reconcileTimer) clearInterval(this.reconcileTimer);
      if (this.hubWriteTimer) clearTimeout(this.hubWriteTimer);
      for (const t of [...this.idleTimers.values(), ...this.maxTimers.values(), ...this.watchTimers.values()]) clearTimeout(t);
      this.idleTimers.clear();
      this.maxTimers.clear();
      this.watchTimers.clear();
      for (const w of this.watchers.values()) w.close();
      this.watchers.clear();
    };
  }

  /**
   * Until the app's first window has loaded, at most `bootWaitMs`: the boot reconcile reads every project's folder in
   * this process, which the first screen's own asks are waiting on. The cache already holds what that screen shows.
   */
  private untilStarted(): Promise<void> {
    const ms = this.config.bootWaitMs;
    if (!ms) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        off();
        resolve();
      };
      const timer = setTimeout(done, ms);
      const off = this.home.on("app/started", done);
    });
  }

  // ── plumbing ────────────────────────────────────────────────────────────────

  private get hub(): Hub {
    return this.ctx.hub;
  }

  private get oplog(): Oplog {
    return this.ctx.oplog;
  }

  private db(projectId: string): ProjectDb {
    return (this.ctx.db as Db).for(projectId);
  }

  private warn(projectId: string, error: unknown): void {
    this.home.logger.warn(`storage: ${projectId}: ${errorMessage(error)}`);
  }

  /** An error as the person reads it; `where` is the branch that was being taken in. */
  private why(error: unknown, where = ""): string {
    const w = STORAGE_WORDS(localeOf(this.home));
    if (error instanceof LinkedPathError) return w("linked", { at: error.at });
    if (error instanceof InTheWayError) return w("overFiles", { at: error.at, where });
    if (error instanceof LeftOutError) return w("leftOut", { at: error.at });
    if (error instanceof UnreadableNameError) return w("unreadableName", { at: error.at, where });
    if (error instanceof UnderWayError) return error.what === "conflict" ? w("unresolved") : w("underWay", { what: error.what });
    if (error instanceof GitTooOldError) return w("gitTooOld");
    return errorMessage(error);
  }

  private inWords(error: unknown, where?: string): Error {
    const why = this.why(error, where);
    return error instanceof Error && why === errorMessage(error) ? error : new Error(why, { cause: error });
  }

  /** The catalog's row for a project, or null when this machine does not know it. */
  entry(projectId: string): CatalogProject | null {
    return this.hub.catalog.project(projectId);
  }

  private mustEntry(projectId: string): CatalogProject {
    const entry = this.entry(projectId);
    if (!entry) throw new Error(`Project ${projectId} is not on this machine`);
    return entry;
  }

  private git(dir: string): GitFolder {
    return new GitFolder(this.runGit, dir);
  }

  private get mcpBase(): string | null {
    return contract(this.ctx, "mcp")?.url ?? null;
  }

  private mcpUrl(projectId: string): string | null {
    const base = this.mcpBase;
    return base ? `${base}/${projectId}` : null;
  }

  /**
   * Run `work` once the project's earlier work is done. Two publishes that met
   * — the periodic catch-up and a write's own — both staged everything, and
   * the one that committed second found nothing left and failed. Whatever runs
   * here calls the `…InTurn` methods, never `publish` or `refresh`, which would
   * wait for the turn it holds.
   */
  private inTurn<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(projectId) ?? Promise.resolve()).then(async () => {
      // First of all: the work may be what takes the project off that remote.
      await bestEffort(this.keepPublic(projectId), this.home.logger, `keeping which remote of ${projectId} is public`);
      return this.recorded(projectId, work);
    });
    const done = turn.then(
      () => undefined,
      () => undefined
    );
    this.turns.set(projectId, done);
    void done.then(() => {
      if (this.turns.get(projectId) === done) this.turns.delete(projectId);
    });
    return turn;
  }

  /** A turn's exchange with the remote, told to the window as it goes and kept for it to read once over. */
  private async recorded<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const recorder = new SyncRecorder((progress) => this.home.get("ipc")?.send("storage.progress", projectId, progress));
    this.recorders.set(projectId, recorder);
    try {
      return await work();
    } catch (error) {
      recorder.fail();
      throw error;
    } finally {
      this.recorders.delete(projectId);
      const trace = recorder.finish();
      if (recorder.located) this.traces.set(projectId, trace);
    }
  }

  private quiet(projectId: string, ms = 1_500): void {
    this.quietUntil.set(projectId, Date.now() + ms);
  }

  private notify(projectId: string): void {
    const ipc = this.home.get("ipc");
    ipc?.send("storage.changed", projectId);
  }

  private readonly remoteAsks = new Map<string, RemoteAsk>();

  /**
   * ls-remote, then fetch: at most one at a time per folder and branch, joined
   * by whoever asks meanwhile. A status read takes the last answer while it is
   * fresh; an unreachable remote is asked again only after a growing wait.
   */
  private askRemote(dir: string, branch: string, use: "status" | "act", recorder?: SyncRecorder): Promise<RemoteProbe> {
    const key = `${dir}\0${branch}`;
    let ask = this.remoteAsks.get(key);
    if (!ask) this.remoteAsks.set(key, (ask = { pending: null, probe: null, at: 0, quiet: 0, failures: 0, fetched: false }));
    if (ask.pending) return ask.pending;
    // A clock set back makes every answer stale rather than fresh for ever.
    const age = Date.now() - ask.at;
    if (ask.probe === "offline" && age >= 0 && age < this.retryAfter(ask.failures)) return Promise.resolve("offline");
    const base = this.config.remoteFreshMs;
    const fresh = use === "act" ? (ask.fetched ? Math.min(ACT_FRESH_MS, base) : 0) : Math.min(base * 2 ** Math.min(ask.quiet, 10), Math.max(base, QUIET_MAX_MS));
    if (ask.probe && ask.probe !== "offline" && age >= 0 && age < fresh) return Promise.resolve(ask.probe);
    const current = ask;
    current.pending = (async () => {
      const g = this.git(dir);
      const seen = await g.seen(branch);
      recorder?.step("reaching");
      let probe = await g.probe(branch, "origin", recorder?.stderr);
      if (probe === "exists") {
        recorder?.step("fetching");
        if (!(await g.fetch(branch, "origin", recorder?.stderr))) probe = "offline";
      }
      if (probe === "offline") recorder?.fail();
      if (probe !== "offline") {
        const now = probe === "exists" ? await g.tip(branch) : null;
        // Not what it was with something added: the repository there may be another one by now, for others to read.
        if (seen && seen !== now && !(now && (await g.follows(seen, now)))) this.doubtVisibility(dir);
        if (now && now !== seen) await g.noteSeen(branch, now);
        else if (seen && !now) await g.forgetTips();
        current.quiet = now === seen ? current.quiet + 1 : 0;
      }
      current.failures = probe === "offline" ? current.failures + 1 : 0;
      if (probe === "offline") this.home.logger.info(`storage: cannot reach the remote of ${dir}; asking again in ${Math.round(this.retryAfter(current.failures) / 1000)} s`);
      Object.assign(current, { probe, at: Date.now(), fetched: probe === "exists" });
      return probe;
    })().finally(() => (current.pending = null));
    return current.pending;
  }

  private retryAfter(failures: number): number {
    return Math.min(this.config.remoteRetryMs * 2 ** Math.min(Math.max(failures - 1, 0), 10), RETRY_MAX_MS);
  }

  /** Our push just landed: the remote holds what we hold, and it moved. */
  private pushedTo(dir: string, branch: string): void {
    this.remoteAsks.set(`${dir}\0${branch}`, { pending: null, probe: "exists", at: Date.now(), quiet: 0, failures: 0, fetched: false });
  }

  private remember(projectId: string, status: StorageStatus): StorageStatus {
    this.lastState.set(projectId, status.state);
    this.lastStatus.set(projectId, status);
    const trace = this.traces.get(projectId);
    const progress = this.recorders.get(projectId)?.progress();
    return { ...status, ...(trace ? { trace } : {}), ...(progress ? { progress } : {}) };
  }

  /** Moves whenever this device writes to the project: compare two readings to tell whether a call wrote. */
  writeMark(projectId: string): number {
    return (this.ctx.db as Db).has(projectId) ? this.ownTop(projectId) : 0;
  }

  /** This device's newest own oplog row, by its device sequence: what a publish now would carry. */
  private ownTop(projectId: string): number {
    const row = this.db(projectId).prepare("SELECT MAX(device_seq) AS m FROM oplog WHERE device = ?").get(this.hub.deviceId) as { m: number | null };
    return row.m ?? 0;
  }

  private markSynced(projectId: string, upTo: number): void {
    const entry = this.entry(projectId);
    if (entry && (entry.syncedDeviceSeq ?? -1) < upTo) this.hub.catalog.patchProject(projectId, { syncedDeviceSeq: upTo });
  }

  /**
   * Writes made here that have not reached where the project is shared — the remote, or the
   * folder when there is none. Null when this machine cannot tell yet (never published since
   * the count began) or the project does not sync at all.
   */
  pending(projectId: string): { count: number; since: number | null } | null {
    const entry = this.entry(projectId);
    if (!entry?.dir || entry.syncedDeviceSeq === null || !(this.ctx.db as Db).has(projectId)) return null;
    const row = this.db(projectId).prepare("SELECT COUNT(*) AS n, MIN(at) AS first FROM oplog WHERE device = ? AND device_seq > ?").get(this.hub.deviceId, entry.syncedDeviceSeq) as { n: number; first: number | null };
    return { count: row.n, since: row.first };
  }

  /** What an agent or the quit dialog is told about a project's sync, without touching the network. */
  syncSummary(projectId: string): SyncSummary {
    const entry = this.entry(projectId);
    if (!entry?.dir) return { state: "local", location: null, detail: undefined, lastSyncAt: null, pending: null };
    const status = this.lastStatus.get(projectId);
    return { state: this.cachedState(projectId), location: status?.location ?? entry.dir, detail: status?.detail, lastSyncAt: entry.lastSyncAt, pending: this.pending(projectId) };
  }

  /** Every project's unsynced writes on this device, for the quit dialog. */
  pendingAll(): { projectId: string; name: string; count: number }[] {
    return this.hub.catalog
      .projects()
      .filter((entry) => entry.dir && (this.ctx.db as Db).has(entry.id))
      .map((entry) => ({ projectId: entry.id, name: entry.name, count: this.pending(entry.id)?.count ?? 0 }))
      .filter((p) => p.count > 0);
  }

  /** The last computed state, for surfaces that must answer synchronously. */
  cachedState(projectId: string): SyncState {
    return this.lastState.get(projectId) ?? (this.entry(projectId)?.dir ? "synced" : "local");
  }

  /** `<dir>/.tomrade`, for whoever reads what travels beside the state files (playbooks, docs). */
  artifactDirFor(projectId: string): string | null {
    const dir = this.entry(projectId)?.dir;
    return dir ? path.join(dir, ARTIFACT_DIR) : null;
  }

  // ── providers ────────────────────────────────────────────────────────────────

  /** Reversible: the provider, and its option in every project sheet, goes with the plugin that registered it. */
  register<C>(provider: StorageProvider<C>): () => void {
    if (this.registry.has(provider.id)) throw new Error(`storage provider "${provider.id}" is already registered`);
    // A remote's config is written into the project's folder; a secret in it would be too.
    const schema = z.toJSONSchema(provider.configSchema) as { properties?: Record<string, { format?: string }> };
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      if (field.format === "password") throw new Error(`storage provider "${provider.id}" puts a secret in its config ("${name}"); register a settings section instead`);
    }
    return this.ctx.effect(() => {
      this.registry.set(provider.id, provider as StorageProvider);
      this.home.emit("storage/registered", provider.id);
      return () => {
        this.registry.delete(provider.id);
        this.home.emit("storage/unregistered", provider.id);
      };
    }, `storage.register(${provider.id})`);
  }

  /** Has a plugin's rows written out as files beside them; the files stay when the plugin goes. */
  writesCopies(writer: CopyWriter): () => void {
    if (this.copyWriters.has(writer.id)) throw new Error(`copies of "${writer.id}" are already written`);
    return this.ctx.effect(() => {
      this.copyWriters.set(writer.id, writer);
      return () => void this.copyWriters.delete(writer.id);
    }, `storage.writesCopies(${writer.id})`);
  }

  /**
   * A plugin wrote rows that travel with the project: nothing else tells, as only core writes are in the log. Its files
   * are there when this settles; they are committed with the rows, on the usual schedule.
   */
  async wrote(projectId: string): Promise<void> {
    this.schedule(projectId);
    await this.inTurn(projectId, async () => {
      const dir = this.entry(projectId)?.dir;
      // A conflict may be known to git's index alone.
      if (dir && this.copyWriters.size && this.entry(projectId)?.git === "dedicated" && (await this.personAt(dir).catch(() => null))) return;
      if (dir && this.copyWriters.size && !this.isTheirs(projectId) && hasArtifact(dir) && this.reads(projectId, dir)) this.putCopiesIn(projectId, dir, this.copiesToWrite(projectId, dir));
    });
  }

  /** A plugin's files and rows as the project's folder has them now. */
  copies(projectId: string, writer: CopyWriter): FoundCopies {
    const entry = this.entry(projectId);
    if (!entry?.dir) return noCopies();
    // Known from a snapshot, on this machine: that there is none now tells nothing of the project.
    const seen = entry.lastPublishedDigest !== null && entry.lastPublishedDigest !== undefined;
    if (!fs.existsSync(entry.dir) || this.linkProblem(entry.dir)) return noCopies(writer.under, seen);
    const found = findCopies(path.join(entry.dir, ARTIFACT_DIR), writer);
    const place = found.rows ? found : { ...found, away: seen };
    // What lies there while the person is at it is no text to go by.
    return this.isTheirs(projectId) ? { ...place, unread: [...writer.under, ...place.unread] } : place;
  }

  private putCopiesIn(projectId: string, dir: string, copies: ReadonlyMap<string, string | null>): void {
    if (!copies.size) return;
    this.quiet(projectId);
    const landed = new Map(copies);
    for (const { rel, error } of putCopies(path.join(dir, ARTIFACT_DIR), copies)) {
      landed.delete(rel);
      this.home.logger.warn(`storage: ${projectId}: ${rel} not written — ${errorMessage(error)}`);
    }
    this.eachWriter(projectId, (writer) => writer.wrote(projectId, new Map([...landed].filter(([rel]) => writer.owns(rel)))));
  }

  get(providerId: string): StorageProvider {
    const provider = this.registry.get(providerId);
    if (!provider) throw new UnknownProviderError(providerId);
    return provider;
  }

  has(providerId: string): boolean {
    return this.registry.has(providerId);
  }

  describe(): StorageProviderView[] {
    return [...this.registry.values()]
      .map((p) => ({
        id: p.id,
        title: p.title,
        description: p.description,
        schema: z.toJSONSchema(p.configSchema) as Record<string, unknown>,
        defaults: p.defaults,
        settingsSection: p.settingsSection,
        browsable: typeof p.browse === "function",
        creatable: typeof p.draft === "function",
        connection: p.connection?.prompt
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  browse(providerId: string): Promise<{ label: string; config: unknown }[]> {
    const provider = this.get(providerId);
    return provider.browse ? provider.browse() : Promise.resolve([]);
  }

  async draft(providerId: string, name: string): Promise<unknown> {
    const provider = this.get(providerId);
    if (!provider.draft) throw new Error(`"${provider.title}" cannot make a destination from a name`);
    return provider.draft(name);
  }

  /** Whether the destination is already there; false when the provider cannot tell. */
  async exists(providerId: string, rawConfig: unknown): Promise<boolean> {
    const provider = this.get(providerId);
    return (await provider.exists?.(provider.configSchema.parse(rawConfig))) ?? false;
  }

  /** Make a destination that is not there yet; false when it is, and then it is not touched. */
  async create(providerId: string, rawConfig: unknown): Promise<boolean> {
    const provider = this.get(providerId);
    if (!provider.create) throw new Error(`${provider.title} cannot make a repository`);
    return provider.create(provider.configSchema.parse(rawConfig));
  }

  async setupCheck(projectId: string, branch?: string): Promise<SetupCheck> {
    const entry = this.mustEntry(projectId);
    const { dir } = entry;
    const beside = branch ? await this.besideData(projectId, branch) : null;
    const claims = await this.claimable(entry);
    // In somebody's own repository nothing but Tomrade's subtree is committed, and pushing is theirs; one that could be claimed would go whole.
    if (!dir || (entry.git === "shared" && !claims)) return { others: [], heldPrivate: false, back: [], branch: beside, refused: null };
    const g = this.git(dir);
    const own = (await g.origin(true)) === "dedicated";
    const plugins = path.join(ARTIFACT_DIR, "plugins");
    const registrations = (this.ctx.db as Db).registrations("project");
    const known = registrations.map((r) => r.namespace);
    // What others ticked, and what a plugin that is not loaded left, goes along whatever is ticked here: it is named like anything else.
    const unknown = new Set([...Object.keys(this.carried(projectId, entry, registrations) ?? {}), ...(own ? await g.everUnder(plugins, known) : [])]);
    const others = [...(await g.wouldSend(OWN_NAMES)), ...[...unknown].sort().map((ns) => `${plugins.split(path.sep).join("/")}/${ns}`)];
    // What travels by itself is only worth a word where a person took it back.
    const privates = this.exportable().filter((e) => e.private && (this.needsTick(e.namespace) || !entry.exports.includes(e.namespace))).map((e) => path.join(plugins, e.namespace));
    const heldPrivate = own && (await g.everHeld(privates));
    const back = claims ? this.settledAt(entry, "dedicated", true).exports.filter((ns) => !entry.exports.includes(ns)) : [];
    return { others, heldPrivate, back, branch: beside, refused: this.refusedNow(projectId) };
  }

  /** Why the project's data cannot get a remote now, said before a repository is made for it. */
  private refusedNow(projectId: string): string | null {
    try {
      this.refuseOff(projectId);
      return null;
    } catch (error) {
      return errorMessage(error);
    }
  }

  /** Whether a branch beside the project's data can be taken for something else: asked now, since a repository may have been made public or the branch pushed from elsewhere. */
  private async besideData(projectId: string, branch: string): Promise<"free" | "taken" | "public" | "unknown"> {
    const asked = Date.now();
    await this.checkVisibility(projectId, true);
    const entry = this.mustEntry(projectId);
    if (!entry.dir || !entry.remote || entry.git !== "dedicated" || (entry.visibilityAt ?? 0) < asked) return "unknown";
    if (entry.visibility !== "private") return entry.visibility === "public" ? "public" : "unknown";
    const target = await this.remoteOf(entry);
    if (!target || target.branch === branch) return target ? "taken" : "unknown";
    const found = await this.git(entry.dir).probe(branch, target.url);
    return found === "absent" ? "free" : found === "exists" ? "taken" : "unknown";
  }

  async connection(providerId: string): Promise<ConnectionState> {
    const provider = this.get(providerId);
    return this.connected(providerId, provider.connection ? await provider.connection.status() : { connected: true });
  }

  async connect(providerId: string, secret: string): Promise<ConnectionState> {
    const provider = this.get(providerId);
    // Another account may reach what this one could not, so a connect always retries.
    this.connectedProviders.delete(providerId);
    return this.connected(providerId, provider.connection ? await provider.connection.connect(secret) : { connected: true });
  }

  /** Begin a sign-in finished in the browser; `connection()` reports when it lands. */
  async signIn(providerId: string): Promise<ConnectionState> {
    const connection = this.get(providerId).connection;
    if (!connection?.signIn) throw new Error(`storage provider "${providerId}" has no sign-in`);
    return connection.signIn();
  }

  async disconnect(providerId: string): Promise<void> {
    this.connectedProviders.delete(providerId);
    await this.get(providerId).connection?.disconnect();
  }

  /** The account may be what a project waiting to come back needed: on the turn to connected — a sign-in landing, say — those try again. */
  private connected(providerId: string, state: ConnectionState): ConnectionState {
    if (!state.connected) this.connectedProviders.delete(providerId);
    else if (!this.connectedProviders.has(providerId)) {
      this.connectedProviders.add(providerId);
      this.requeue((e) => e.provider?.id === providerId && (e.state === "needs-connection" || e.state === "failed"));
    }
    return state;
  }

  // ── the folder ───────────────────────────────────────────────────────────────

  /** A fresh folder under the Hub for a project, named after it, never colliding. */
  private folderFor(name: string): string {
    const dir = this.hub.folderFor(name);
    if (!dir) throw new HubUnconfiguredError();
    return dir;
  }

  /** Give a project without a folder one, and write it. No-op until the Hub is configured. */
  async materialize(projectId: string): Promise<void> {
    const entry = this.entry(projectId);
    if (!entry || entry.dir || !this.hub.dir) return;
    const dir = this.folderFor(entry.name || projectId);
    fs.mkdirSync(dir, { recursive: true });
    const off = (ns: string) => entry.ticks[ns]?.on === false;
    this.hub.catalog.patchProject(projectId, { dir, git: "none", exports: union(entry.exports, this.defaultExports("none").filter((ns) => !off(ns))) });
    await this.publish(projectId, "create");
    this.watch(projectId);
  }

  /** Namespaces that travel by default: in a folder of Tomrade's own all but those a person ticks; none inside someone's code checkout. */
  private defaultExports(origin: GitOrigin): string[] {
    if (origin === "shared") return [];
    return this.exportable().map((e) => e.namespace).filter((ns) => !this.needsTick(ns));
  }

  /** What the user can choose to carry. Tables declared `always` travel regardless, so they are not a choice. */
  private exportable(): { namespace: string; tables: string[]; private: boolean }[] {
    return (this.ctx.db as Db)
      .registrations("project")
      .map((r) => {
        const chosen = Object.entries(r.tables).filter(([, s]) => s.export && !s.export.always);
        return { namespace: r.namespace, tables: chosen.map(([t]) => t), private: chosen.some(([, s]) => s.export && s.export.private === true) };
      })
      .filter((e) => e.tables.length)
      .sort((a, b) => a.namespace.localeCompare(b.namespace));
  }

  /** What a plugin says of its tables, or last said while it is off; undefined for one this machine never had. */
  private declared(namespace: string): { private: boolean; byDefault?: boolean; ticked: string[]; always: string[] } | undefined {
    const known = this.hub.catalog.declared();
    if (Object.hasOwn(known, namespace)) return known[namespace];
    // Off since before its rows moved, a plugin has said nothing of where they are now.
    const moved = MOVED.find((m) => m.to === namespace);
    return moved && { private: true, byDefault: true, ticked: [moved.as], always: [] };
  }

  /** Whether a namespace travels only once a person here ticked it. */
  private needsTick(namespace: string): boolean {
    const said = this.declared(namespace);
    return !said || (said.private && !said.byDefault);
  }

  private noteDeclared(): void {
    const exportable = new Map(this.exportable().map((e) => [e.namespace, e]));
    for (const { namespace, tables } of (this.ctx.db as Db).registrations("project")) {
      if (!Object.hasOwn(this.hub.catalog.declared(), namespace)) this.tickedAsBefore(namespace);
      const { private: closed = false, tables: ticked = [] } = exportable.get(namespace) ?? {};
      const byDefault = closed && ticked.every((table) => { const spec = tables[table]!.export; return spec && (!spec.private || spec.byDefault); });
      this.hub.catalog.declare(namespace, { private: closed, ...(byDefault ? { byDefault } : {}), ticked, always: Object.keys(tables).filter((table) => tables[table]!.export && !ticked.includes(table)) });
    }
  }

  /** A namespace seen here for the first time whose rows were part of another until now: in each project it goes on as that one did, travelling or not. */
  private tickedAsBefore(namespace: string): void {
    const from = MOVED.find((m) => m.to === namespace)?.ns;
    if (!from) return;
    for (const entry of this.hub.catalog.projects()) {
      if (entry.ticks[namespace] || this.listed(entry).includes(namespace)) continue;
      const along = (list: string[]) => (list.includes(from) ? union(list, [namespace]) : list);
      const word = entry.ticks[from];
      this.hub.catalog.patchProject(entry.id, { exports: along(entry.exports), awaiting: along(entry.awaiting), keptExports: entry.keptExports && along(entry.keptExports), ...(word ? { ticks: { ...entry.ticks, [namespace]: word } } : {}) });
    }
  }

  /** Whether a plugin has worked on this project here, whatever version of Tomrade it was. */
  private ranHere(projectId: string, namespace: string): boolean {
    return this.db(projectId).prepare("SELECT 1 FROM plugin_migrations WHERE namespace = ?").get(namespace) !== undefined;
  }

  /** What was last shared; a copy cut short must not read as nothing, the folder itself still has it. */
  private lastShared(projectId: string, dir: string | null): ProjectState | null {
    return this.loadPublished(projectId) ?? (dir ? this.readFolder(dir).state : null);
  }

  /**
   * Which rows are this machine's and which the folder's, a plugin that is off cannot say. So a project that has some
   * of its data, here or in `there`, stays where it is until the plugin is on again. One never seen here has none of
   * this machine's: what others wrote with it goes along as found.
   */
  private refuseOff(projectId: string, there: ProjectState | null = null): void {
    const db = this.db(projectId);
    const list = (sql: string) => (db.prepare(sql).all() as { name: string }[]).map((r) => r.name);
    const off = union(Object.keys(this.hub.catalog.declared()), MOVED.map((m) => m.to), list("SELECT namespace AS name FROM plugin_migrations")).filter((ns) => !this.loaded(ns));
    if (!off.length) return;
    const tables = list("SELECT name FROM sqlite_master WHERE type = 'table'");
    const shared = [this.lastShared(projectId, this.mustEntry(projectId).dir), there];
    const holds = (ns: string) => {
      const declared = this.declared(ns);
      const own = tables.filter((table) => (declared ? [...declared.ticked, ...declared.always].includes(table) : table.startsWith(`plugin_${ns}_`)));
      return own.some((table) => db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get()) || shared.some((state) => Object.values(state?.plugins?.[ns] ?? {}).some((rows) => rows.length));
    };
    const what = off.find(holds);
    if (what) throw new Error(STORAGE_WORDS(localeOf(this.home))("pluginOff", { what: MOVED.find((m) => m.to === what)?.ns ?? what }));
  }

  /** What was asked about a folder says nothing of the one the project moved to meanwhile. */
  private refuseMoved(projectId: string, dir: string): void {
    if (this.mustEntry(projectId).dir !== dir) throw new Error(STORAGE_WORDS(localeOf(this.home))("folderChanged"));
  }

  private loaded(namespace: string): boolean {
    return (this.ctx.db as Db).registrations("project").some((r) => r.namespace === namespace);
  }

  /** Whether a namespace may join what travels because someone else ticked it; one that asks waits for a person here, and any one for its plugin, which has rows of its own to join. */
  private readonly freely = (namespace: string): boolean => this.loaded(namespace) && !this.needsTick(namespace);

  /**
   * Those that join `entry` by what `theirs` lists. Who reads a person's own checkout is not known, so nothing private does
   * there; nor does a brief the project has no text of: whatever is or comes to be written here would be sent on nobody's word.
   */
  private joining(entry: Pick<Travels, "git">, theirs: ProjectState | null): (namespace: string) => boolean {
    return (ns) => {
      if (!this.freely(ns) || (entry.git === "shared" && this.declared(ns)!.private)) return false;
      const moved = MOVED.find((m) => m.to === ns);
      return !moved || hasMoved(theirs, moved);
    };
  }

  /** The tables with a namespace of their own that had not travelled from here before. */
  private readonly beginning = (entry: Pick<Travels, "exports" | "keptExports">) => MOVED.filter(({ to }) => !entry.exports.includes(to) && !entry.keptExports?.includes(to));

  /**
   * The one way for what travels by itself to be noted, whatever led to it: opening, pulling, merging, claiming. What only
   * begins to takes the project's own row (`theirs`) in first, so what was written here while it waited is not sent out over
   * it; that stays on this machine as the one before.
   */
  private nowTravels(projectId: string, patch: Partial<CatalogProject> & Pick<Settled, "exports">, theirs: ProjectState["plugins"]): boolean {
    const begins = this.beginning(this.mustEntry(projectId)).filter(({ to, as }) => patch.exports.includes(to) && theirs[to]?.[as]?.length);
    if (begins.length) importPlugins(this.db(projectId), Object.fromEntries(begins.map(({ to, as }) => [to, { [as]: theirs[to]![as]! }])), (this.ctx.db as Db).registrations("project"), () => "add");
    this.hub.catalog.patchProject(projectId, patch);
    return begins.length > 0;
  }

  /** The same where nothing else came in with it: who keeps something beside those rows hears of it before they go out again. */
  private beginsToTravel(projectId: string, patch: Partial<CatalogProject> & Pick<Settled, "exports">, theirs: ProjectState["plugins"]): void {
    if (this.nowTravels(projectId, patch, theirs)) this.home.emit("storage/imported", projectId);
  }

  /** Of what waits, what may travel now by what the project had when it was last read. */
  private joinable(projectId: string, entry: CatalogProject): string[] {
    return this.allowedExports(entry.awaiting.filter(this.joining(entry, this.loadPublished(projectId))), entry.visibility);
  }

  /** What the project's folder lists: what travels from here, and what it carries for others. */
  private listed(entry: Travels): string[] {
    return this.allowedExports(union(entry.exports, entry.awaiting), entry.visibility);
  }

  private agreedWith(entry: Travels, theirs: ProjectManifest, base: () => ProjectState | null): { ticks: Ticks; lists: string[] } {
    return agreed(laterTicks(listedOnly(union(entry.exports, entry.awaiting, entry.keptExports)), entry.ticks), theirs, () => {
      const last = base();
      return last && broughtForward(last).manifest;
    });
  }

  /**
   * What an earlier Tomrade unticked, where there is nothing in common to tell it by, is told by what was here: for data no
   * plugin here reads only, as this may as well be a tick given since, which stands.
   */
  private unreadHere(projectId: string): ProjectState | null {
    const last = this.loadPublished(projectId);
    if (!last) return null;
    const { exports, ticks, ...manifest } = last.manifest;
    const unread = (ns: string) => !this.loaded(ns);
    return { ...last, plugins: {}, manifest: { ...manifest, exports: (exports ?? []).filter(unread), ...(ticks ? { ticks: Object.fromEntries(Object.entries(ticks).filter(([ns]) => unread(ns))) } : {}) } };
  }

  /** What travels once the folder the project is in was read again: what it lists, less what a person unticked since. */
  private settled(entry: Travels, theirs: ProjectState, base: () => ProjectState | null): Settled {
    const { ticks, lists } = this.agreedWith(entry, broughtForward(theirs).manifest, base);
    const on = (ns: string) => ticks[ns]!.on;
    const exports = this.allowedExports(union(entry.exports.filter(on), lists.filter(this.joining(entry, theirs))), entry.visibility);
    return { ticks: given(ticks), exports, awaiting: lists.filter((ns) => !exports.includes(ns)), keptExports: entry.keptExports?.filter(on) ?? null };
  }

  /** What travels in a folder about to be the project's that holds it already; `same` where it holds just what was published last. */
  private settledIn(before: CatalogProject, git: GitOrigin, theirs: ProjectState, same: boolean, left: ProjectState | null): Settled {
    const { ticks, lists } = this.agreedWith(before, broughtForward(theirs).manifest, () => left);
    const on = (ns: string) => ticks[ns]!.on;
    const ticked = union(before.exports, before.keptExports).filter(on);
    // One it does not list travels there only on a person's word, and that is no word on who may read what is private there.
    const joining = this.joining({ git }, theirs);
    const joins = (ns: string) => same || lists.includes(ns) || (ticks[ns]!.at > 0 && !this.needsTick(ns));
    const exports = this.allowedExports(git === "shared" ? lists.filter(joining) : union(ticked, Object.keys(ticks).filter((ns) => on(ns) && joining(ns))).filter(joins), before.visibility);
    const awaiting = union(lists, this.following(before.awaiting, git).filter(on)).filter((ns) => !exports.includes(ns));
    return { ticks: given(ticks), exports, awaiting, keptExports: this.keptFrom(git, ticked, before.awaiting.filter(on)) };
  }

  /** What travels where nothing is there to read: nothing by itself in a person's checkout, and all that was ticked anywhere else. `stays` where it is the same folder. */
  private settledAt(entry: CatalogProject, git: GitOrigin, stays: boolean): Settled {
    const ticked = union(entry.exports, entry.keptExports);
    const awaiting = stays ? entry.awaiting : this.following(entry.awaiting, git);
    const free = union(Object.keys(entry.ticks).filter((ns) => entry.ticks[ns]!.on), awaiting).filter(this.joining({ git }, stays ? this.loadPublished(entry.id) : null));
    const exports = git === "shared" ? [] : this.allowedExports(union(ticked, free), entry.visibility);
    return { ticks: entry.ticks, exports, awaiting: awaiting.filter((ns) => !exports.includes(ns)), keptExports: this.keptFrom(git, ticked, entry.awaiting) };
  }

  /** Of what waits, what goes along to another folder: that of plugins never seen here, and what waits only for its plugin, but the latter not into a person's checkout. */
  private following(awaiting: string[], git: GitOrigin): string[] {
    return awaiting.filter((ns) => !this.declared(ns) || (git !== "shared" && !this.loaded(ns) && !this.needsTick(ns)));
  }

  /** What a person's checkout holds back of what is ticked, for when the project leaves it. */
  private keptFrom(git: GitOrigin, ticked: string[], awaiting: string[]): string[] | null {
    return git === "shared" ? union(ticked, awaiting.filter((ns) => this.declared(ns)?.private === false)) : null;
  }

  /** What may travel to a remote this visible: anything but `private` namespaces when it is public. */
  private allowedExports(namespaces: string[], visibility: RemoteVisibility | null): string[] {
    if (visibility !== "public") return namespaces;
    return namespaces.filter((ns) => !this.declared(ns)?.private);
  }

  /**
   * Ask the provider who can read the project's remote, at most once per
   * `visibilityMs` — and so before a push once the last answer is that old.
   * One that doesn't answer keeps the last answer.
   */
  private async checkVisibility(projectId: string, force = false): Promise<void> {
    const entry = this.entry(projectId);
    if (!entry?.remote || entry.git !== "dedicated" || !this.has(entry.remote.provider)) return;
    if (!force && this.recent(entry.visibilityAt)) return;
    const asked = ++this.asks;
    const visibility = await this.askVisibility(projectId, entry.remote, asked);
    if (!visibility || !this.latest(projectId, asked)) return;
    // Bound to another meanwhile, of which this says nothing.
    if (JSON.stringify(this.mustEntry(projectId).remote) !== JSON.stringify(entry.remote)) return;
    this.noteVisibility(projectId, visibility, asked);
  }

  /** A clock set back makes an answer old rather than good for ever. */
  private recent(answeredAt: number | null): boolean {
    const age = answeredAt === null ? -1 : Date.now() - answeredAt;
    return age >= 0 && age < this.config.visibilityMs;
  }

  private latest(projectId: string, asked: number): boolean {
    return asked >= (this.answered.get(projectId) ?? 0);
  }

  /** The last answer was on a repository that may not be the one there now: nothing is pushed until there is another. */
  private doubtVisibility(dir: string): void {
    const entry = this.hub.catalog.projects().find((e) => e.dir === dir);
    if (!entry?.remote) return;
    this.answered.set(entry.id, ++this.asks);
    this.hub.catalog.patchProject(entry.id, { visibility: entry.visibility ?? "unknown", visibilityAt: null });
  }

  /** Without any answer so far a push goes, as it does where the host cannot say; after one that no longer holds, none does. */
  private doubted(projectId: string): boolean {
    const { visibility, visibilityAt } = this.mustEntry(projectId);
    return visibility !== null && visibilityAt === null;
  }

  private async askVisibility(projectId: string, remote: RemoteRef, asked: number): Promise<RemoteVisibility | null> {
    const provider = this.get(remote.provider);
    try {
      const url = await this.urlOf(remote);
      const said = await Promise.race<RemoteVisibility>([
        provider.visibility?.(provider.configSchema.parse(remote.config)) ?? "unknown",
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("no answer in 10 s")), 10_000).unref?.())
      ]);
      return url ? await this.recallPublic(projectId, url, said, asked) : said;
    } catch (error) {
      this.home.logger.warn(`storage: could not tell who can read the remote of ${projectId} — ${errorMessage(error)}`);
      return null;
    }
  }

  /** Keeps which repositories a host said are public, for when it is not a host that is asked. */
  private async recallPublic(projectId: string, url: string, said: RemoteVisibility, asked: number): Promise<RemoteVisibility> {
    const { dir, publicRemotes } = this.mustEntry(projectId);
    if (!dir) return said;
    const same: string[] = [];
    for (const each of publicRemotes) if (await this.reaches(this.git(dir), each, url, true)) same.push(each);
    if (said === "unknown") return same.length ? "public" : said;
    // One that comes too late may still say a repository is public, never that it no longer is.
    if (said === "public" || this.latest(projectId, asked)) {
      const others = this.mustEntry(projectId).publicRemotes.filter((each) => !same.includes(each));
      this.hub.catalog.patchProject(projectId, { publicRemotes: said === "public" ? union(others, [cleanRemote(url)]) : others });
    }
    return said;
  }

  /** An earlier version kept that the remote is public, not which one that was: told without the host, which may not answer. */
  private async keepPublic(projectId: string): Promise<void> {
    const unkept = () => {
      const entry = this.entry(projectId);
      return entry?.remote && entry.visibility === "public" && !entry.publicRemotes.length ? entry : null;
    };
    const entry = unkept();
    if (!entry) return;
    const url = (await this.urlOf(entry.remote)) ?? (entry.git === "dedicated" && entry.dir && shownRemote((await this.git(entry.dir).ownership()).origin[0] ?? ""));
    if (url && unkept()) this.hub.catalog.patchProject(projectId, { publicRemotes: [cleanRemote(url)] });
  }

  /** A public remote has its `private` namespaces unticked. `asked` is the question this answers. */
  private noteVisibility(projectId: string, visibility: RemoteVisibility, asked: number): void {
    this.answered.set(projectId, asked);
    const current = this.mustEntry(projectId);
    const waited = this.doubted(projectId);
    const exports = this.allowedExports(current.exports, visibility);
    const closed = union(current.exports, current.awaiting).filter((ns) => !this.allowedExports([ns], visibility).length);
    this.hub.catalog.patchProject(projectId, { visibility, visibilityAt: Date.now(), exports, awaiting: current.awaiting.filter((ns) => !closed.includes(ns)), ticks: decided(current.ticks, closed, false) });
    if (waited || exports.length !== current.exports.length) this.schedule(projectId);
    if (visibility !== current.visibility || exports.length !== current.exports.length) this.notify(projectId);
  }

  private async detectOrigin(dir: string, markedDedicated: boolean): Promise<GitOrigin> {
    try {
      return await this.git(dir).origin(markedDedicated);
    } catch (error) {
      if (error instanceof GitMissingError) return "none";
      throw error;
    }
  }

  /**
   * What tells that the repository in `dir` is the project's own, to be committed and pushed whole; null when nothing
   * does, and only a person can say (`claim`). Nothing under `.tomrade` tells, nor the history: both can be copied or merged
   * into a person's own. The mark does (`current`: with the remote of now; `whole`: origin is there), and in the folder the project is in already, an
   * origin that is its remote. Any address of origin that is not its remote, or cannot be told to be, speaks against both.
   */
  private async ownBy(entry: CatalogProject, dir: string): Promise<{ current: boolean; whole: boolean } | null> {
    const g = this.git(dir);
    if ((await g.origin(true)) !== "dedicated") return null;
    const { origin, whole, project, remote } = await g.ownership();
    const marked = project === entry.id;
    if (!entry.remote) return marked ? { current: true, whole } : null;
    const told = await this.urlOf(entry.remote);
    const url = told ?? (marked ? remote : null);
    const matches = url !== null && (await this.isOrigin(g, origin, url, marked));
    if (origin.length && !matches) return null;
    if (marked) return { current: told === null || remote === cleanRemote(told), whole };
    return matches && entry.git === "dedicated" && !!entry.dir && sameFolder(entry.dir, dir) ? { current: false, whole } : null;
  }

  /** Where the project's remote is; null without one, and while its provider is not here to say. */
  private async urlOf(remote: RemoteRef | null): Promise<string | null> {
    return (await this.targetOf(remote))?.url ?? null;
  }

  private async targetOf(remote: RemoteRef | null): Promise<{ url: string; branch: string } | null> {
    if (!remote || !this.has(remote.provider)) return null;
    const provider = this.get(remote.provider);
    return provider.toRemote(provider.configSchema.parse(remote.config));
  }

  /** Every address counts: what is pushed goes to each of them. */
  private async isOrigin(g: GitFolder, urls: string[], url: string, marked: boolean): Promise<boolean> {
    for (const each of urls) if (!(await this.reaches(g, each, url, marked))) return false;
    return urls.length > 0;
  }

  /** Where a person's git goes for `url` counts too, but only in a repository of the project's: anywhere else it could lead to theirs. */
  private async reaches(g: GitFolder, spelling: string, url: string, marked: boolean): Promise<boolean> {
    return (await sameRepository(spelling, url)) || (await sameRepository(await g.reached(spelling), url)) || (marked && (await sameRepository(spelling, await g.reached(url))));
  }

  /** What to do about a repository in the project's folder that is not its own, for its status and for a refusal; `url` is where it is to go. */
  private async notOwn(entry: CatalogProject, dir: string, url?: string): Promise<string> {
    const w = STORAGE_WORDS(localeOf(this.home));
    const g = this.git(dir);
    if ((await g.origin(true)) === "none") return w("noRepository");
    const { origin, project } = await g.ownership();
    if (!url && entry.remote && !this.has(entry.remote.provider)) return w("providerOff", { provider: entry.remote.provider });
    if (project !== entry.id) return w("unclaimedRepository");
    const to = url ?? (await this.urlOf(entry.remote));
    for (const each of origin) if (!to || !(await this.reaches(g, each, to, true))) return w("otherOrigin", { origin: shownRemote(each) });
    return w("unclaimedRepository");
  }

  /** Where the config cannot be written, the next publish tries again. */
  private async mark(projectId: string, dir: string, remote: RemoteRef | null): Promise<void> {
    await bestEffort(this.urlOf(remote).then((url) => this.git(dir).mark(projectId, url)), this.home.logger, `marking the repository of ${projectId}`);
  }

  /** A repository that begins in the project's folder and that nothing says is its own: a person can say so. */
  private async claimable(entry: CatalogProject): Promise<boolean> {
    if (!entry.dir || !fs.existsSync(entry.dir)) return false;
    try {
      const g = this.git(entry.dir);
      if ((await g.origin(true)) !== "dedicated") return false;
      return entry.git !== "dedicated" || ((await g.ownership()).project !== entry.id && (await this.ownBy(entry, entry.dir)) === null);
    } catch {
      return false;
    }
  }

  /** The person says the repository in the project's folder is the project's own: from now on it is committed and pushed whole. */
  async claim(projectId: string): Promise<StorageInfo> {
    const entry = this.mustEntry(projectId);
    const { dir } = entry;
    if (!dir) throw new HubUnconfiguredError();
    if ((await this.git(dir).origin(true)) !== "dedicated") throw new SharedCheckoutError(dir);
    await this.inTurn(projectId, async () => {
      this.refuseMoved(projectId, dir);
      this.refuseOff(projectId);
      await this.git(dir).mark(projectId, await this.urlOf(this.mustEntry(projectId).remote));
      this.beginsToTravel(projectId, { git: "dedicated", ...this.settledAt(this.mustEntry(projectId), "dedicated", true) }, this.publishedRows(projectId));
    });
    this.pushFailed.delete(projectId);
    this.scheduleHubWrite();
    await this.publish(projectId, "claim");
    this.notify(projectId);
    return this.info(projectId);
  }

  /** Only the project's own repository takes in what others pushed, and is committed whole. */
  private async heldBack(entry: CatalogProject): Promise<Held> {
    if (entry.git !== "dedicated" || !entry.dir || !fs.existsSync(entry.dir)) return { asked: [], kept: [] };
    try {
      return await this.git(entry.dir).heldBack();
    } catch (error) {
      // Nothing is committed then either, and the status says why.
      this.warn(entry.id, error);
      return { asked: [], kept: [] };
    }
  }

  /** The person's word on files that were ignored here until someone else changed that. */
  async settleHeld(projectId: string, paths: string[], to: "commit" | "keep" | "ask"): Promise<StorageInfo> {
    const { dir } = this.mustEntry(projectId);
    if (!dir) throw new HubUnconfiguredError();
    await this.inTurn(projectId, async () => {
      this.refuseMoved(projectId, dir);
      if (this.mustEntry(projectId).git !== "dedicated") throw new SharedCheckoutError(dir);
      await this.git(dir).settleHeld(paths, to);
    });
    if (to === "commit") await this.publish(projectId, "files");
    this.notify(projectId);
    return this.info(projectId);
  }

  async info(projectId: string): Promise<StorageInfo> {
    const entry = this.mustEntry(projectId);
    let origin: StorageInfo["origin"] = null;
    if (entry.dir && entry.git !== "none") {
      try {
        const g = this.git(entry.dir);
        origin = { url: await g.remoteUrl(), branch: await g.currentBranch() };
      } catch {
        origin = null;
      }
    }
    return {
      projectId,
      dir: entry.dir,
      git: entry.git,
      remote: entry.remote,
      origin,
      autoCommit: entry.autoCommit,
      state: this.cachedState(projectId),
      localOnly: entry.localOnly,
      exports: entry.exports,
      awaiting: this.exportable().map((e) => e.namespace).filter((ns) => entry.awaiting.includes(ns)),
      exportable: this.exportable().map((e) => ({ ...e, asks: this.needsTick(e.namespace) })),
      claimable: await this.claimable(entry),
      heldBack: await this.heldBack(entry),
      visibility: entry.git === "dedicated" && entry.remote ? entry.visibility : null,
      logWindowDays: DEFAULT_LOG_WINDOW_DAYS,
      alsoIn: entry.dir ? this.hub.othersIn(entry.dir, projectId) : []
    };
  }

  // ── write-through ────────────────────────────────────────────────────────────

  private onCommitted(projectId: string): void {
    if (this.closing) return;
    try {
      this.appendTail(projectId);
    } catch (error) {
      this.warn(projectId, error);
    }
    this.schedule(projectId);
  }

  /** A rebuild cut short before the catalog heard of it leaves a count past the new log's end, and new edits up to it would be skipped. */
  private holdLogged(entry: CatalogProject): void {
    if (!entry.lastLoggedSeq || !(this.ctx.db as Db).has(entry.id)) return;
    try {
      const last = this.lastSeq(entry.id);
      if (entry.lastLoggedSeq > last) this.hub.catalog.patchProject(entry.id, { lastLoggedSeq: last });
    } catch (error) {
      this.warn(entry.id, error);
    }
  }

  /** An earlier version noted what a manifest claimed for files that lacked a table; with the table there it would read as nothing new. */
  private holdPublished(entry: CatalogProject): void {
    if (!entry.withheld.length) return;
    const published = this.loadCommon(entry.id);
    if (!published?.missing) return;
    try {
      this.hub.catalog.patchProject(entry.id, { lastPublishedDigest: published.manifest.snapshot!.digest });
    } catch (error) {
      this.warn(entry.id, error);
    }
  }

  private lastSeq(projectId: string): number {
    return (this.db(projectId).prepare("SELECT MAX(seq) AS m FROM oplog").get() as { m: number | null }).m ?? 0;
  }

  /** Every oplog row of ours the folder's log does not have yet, appended now. */
  private appendTail(projectId: string): void {
    const entry = this.entry(projectId);
    if (!entry?.dir || !fs.existsSync(entry.dir)) return;
    // Undone, what the person is at would take the lines along. They are written once it is over.
    if (this.isTheirs(projectId)) return;
    const device = this.hub.deviceId;
    const rows = this.oplog.since(projectId, entry.lastLoggedSeq);
    if (!rows.length) return;
    const lines = rows.filter((r) => r.device === device).map(toLine).filter((l): l is LogLine => l !== null);
    this.quiet(projectId);
    appendLog(entry.dir, device, lines);
    this.hub.catalog.patchProject(projectId, { lastLoggedSeq: rows[rows.length - 1].seq });
  }

  private schedule(projectId: string): void {
    if (this.closing || !this.entry(projectId)?.dir) return;
    const fire = () => {
      clearTimeout(this.idleTimers.get(projectId));
      clearTimeout(this.maxTimers.get(projectId));
      this.idleTimers.delete(projectId);
      this.maxTimers.delete(projectId);
      void this.publish(projectId, "write").catch((e) => this.warn(projectId, e));
    };
    clearTimeout(this.idleTimers.get(projectId));
    const idle = setTimeout(fire, this.config.snapshotIdleMs);
    idle.unref?.();
    this.idleTimers.set(projectId, idle);
    if (!this.maxTimers.has(projectId)) {
      const max = setTimeout(fire, this.config.snapshotMaxMs);
      max.unref?.();
      this.maxTimers.set(projectId, max);
    }
  }

  private checkpointOf(projectId: string): Record<string, number> {
    const rows = this.db(projectId).prepare("SELECT device, MAX(device_seq) AS m FROM oplog WHERE device_seq IS NOT NULL GROUP BY device").all() as { device: string; m: number }[];
    return Object.fromEntries(rows.map((r) => [r.device, r.m]));
  }

  private exportOptions(projectId: string, entry: CatalogProject): ExportOptions {
    const registrations = (this.ctx.db as Db).registrations("project");
    return {
      registrations,
      exports: this.listed(entry),
      awaiting: entry.awaiting,
      ticks: entry.ticks,
      repo: entry.git === "dedicated" ? "dedicated" : undefined,
      withhold: this.unknown(projectId, union(entry.withheld, this.alwaysTravel())),
      carry: this.carried(projectId, entry, registrations)
    };
  }

  /** The plugin tables that travel whatever is ticked, `<namespace>/<table>`: by what the plugins here declare, never by names a snapshot brings. */
  private alwaysTravel(): string[] {
    return Object.entries(this.hub.catalog.declared()).flatMap(([ns, said]) => said.always.map((table) => `${ns}/${table}`));
  }

  /** Those of these tables that are empty here for no known reason. One with rows goes out like any other, wherever they are from. */
  private unknown(projectId: string, keys: string[]): string[] {
    const db = this.db(projectId);
    const known = knownOf(db);
    return keys.filter((key) => !["removed", "empty"].includes(known.get(key) ?? "unknown") && !hasRows(db, key));
  }

  /** From here on, what becomes of the tables that always travel is noted in this project's cache. One that cannot take notes goes without, and keeps no other project from its own. */
  private watchKnown(projectId: string): void {
    try {
      const db = this.db(projectId);
      const entry = this.rebuilding === projectId ? undefined : this.entry(projectId);
      // Read only for a table not noted yet.
      let common: ProjectState | null | undefined;
      // What a cache from before there were notes tells of them: this is what it last had in common with the others.
      watchKnown(db, this.alwaysTravel(), (key, fresh) => {
        if (!entry || entry.withheld.includes(key)) return "unknown";
        const last = (common ??= this.loadCommon(projectId)) && rowsOf(common, key);
        if (!last) return "unknown";
        if (!last.length) return "empty";
        const here = hasRows(db, key);
        // A table that a plugin only has by now was never emptied here.
        return here ? "rows" : fresh && here === false && !entry.unimported.includes(key.split("/")[0]!) ? "removed" : "unknown";
      });
    } catch (error) {
      this.warn(projectId, error);
    }
  }

  /**
   * Notes what is known of the tables that always travel now that the snapshot `theirs` is taken in, which came to
   * `result`; `was` is what was known before, for an import moves rows too.
   */
  private noteTaken(projectId: string, was: Map<string, Known>, theirs: ProjectState, result: ProjectState, only?: string[]): void {
    const db = this.db(projectId);
    for (const key of this.alwaysTravel()) {
      if (!only || only.includes(key.split("/")[0]!)) noteKnown(db, key, knownAfter(was.get(key), rowsOf(theirs, key), rowsOf(result, key), !!hasRows(db, key)));
    }
  }

  /** After this machine's own copy was read again, in which an empty table may be its own word: a removal that has yet to go out still has to. */
  private keepRemoved(projectId: string, was: Map<string, Known>, where: (key: string) => boolean): void {
    const db = this.db(projectId);
    for (const [key, state] of was) if (state === "removed" && !hasRows(db, key) && where(key)) noteKnown(db, key, state);
  }

  /** Notes what the others can have by now of the tables that always travel. */
  private noteDelivered(projectId: string, sent: ProjectState): void {
    const pool = this.ctx.db as Db;
    if (!pool.has(projectId)) return; // removed meanwhile
    // A merge on the way wrote another snapshot, and noted that one.
    if (this.entry(projectId)?.lastPublishedDigest !== sent.manifest.snapshot?.digest) return;
    const db = pool.for(projectId);
    const known = knownOf(db);
    const loaded = new Set(pool.registrations("project").map((r) => r.namespace));
    for (const key of this.alwaysTravel()) {
      const rows = rowsOf(sent, key);
      // From now on, whoever sends a snapshot without the table has seen the removal.
      if (rows?.length === 0 && known.get(key) === "removed") noteKnown(db, key, "empty");
      // With the plugin off they are what the folder had, not this cache's. None here any more: taken away while they were on their way.
      if (rows?.length && loaded.has(key.split("/")[0]!)) noteKnown(db, key, hasRows(db, key) ? "rows" : "removed");
    }
  }

  private exportFor(projectId: string, entry: CatalogProject, at = Date.now()): ProjectState {
    return this.exportWithFiles(projectId, entry, at).state;
  }

  /** The export and its state files' bytes, so a write does not serialize them again. */
  private exportWithFiles(projectId: string, entry: CatalogProject, at = Date.now()): { state: ProjectState; files: Map<string, Buffer> } {
    return this.digests.exportFiles(projectId, this.db(projectId), { ...this.exportOptions(projectId, entry), checkpoint: this.checkpointOf(projectId), at });
  }

  /** The digest of what this machine would write now; the export already carries it, so it is not hashed twice. */
  private localDigest(projectId: string, entry: CatalogProject): string {
    const state = this.exportFor(projectId, entry);
    return state.manifest.snapshot?.digest ?? digestState(state);
  }

  /**
   * The local digest for status, which is asked on every change anywhere in the project: kept, and
   * read again only for the tables a write touched.
   */
  private statusDigest(projectId: string, entry: CatalogProject): string {
    return this.digests.digest(projectId, this.db(projectId), this.exportOptions(projectId, entry));
  }

  /**
   * A plugin that is not loaded — not yet, early in a launch, or switched off —
   * cannot say what its tables hold, and its silence is not a deletion: the
   * folder keeps what it last had for it, for this machine and every other.
   * So it does for what only others ticked (`awaiting`), but not for what no
   * longer travels. Undefined for nothing; the same object until the published
   * copy or a list changes.
   */
  private carried(projectId: string, entry: CatalogProject, registrations: PluginRegistration[]): ProjectState["plugins"] | undefined {
    const registered = new Set(registrations.map((r) => r.namespace));
    const listed = this.listed(entry);
    const waiting = entry.awaiting.filter((ns) => registered.has(ns) && listed.includes(ns));
    const off = (ns: string) => entry.ticks[ns]?.on === false;
    const key = JSON.stringify([listed, waiting, [...registered].sort(), Object.keys(entry.ticks).filter(off)]);
    const kept = this.carries.get(projectId);
    if (kept?.key === key) return kept.plugins;
    const goes = (ns: string, table: string) => {
      const along = movedTo(ns, table);
      // Unticked here, and there without its new place: an earlier Tomrade's, which writes it as long as the other travels. Taken out, it would come back for ever.
      if (along) return listed.includes(ns) && (listed.includes(along) ? !registered.has(along) || waiting.includes(along) : !from?.plugins[along]);
      const declared = this.declared(ns);
      const always = !!declared?.always.includes(table);
      if (registered.has(ns)) return waiting.includes(ns) && !always;
      // Which of a stranger's tables go unticked is not known here; those a folder has that does not list it are such.
      if (!declared) return !off(ns) || !lists.includes(ns);
      return always || listed.includes(ns);
    };
    const plugins: ProjectState["plugins"] = {};
    const left = MOVED.some((m) => listed.includes(m.ns) && !listed.includes(m.to));
    const from = left || waiting.length > 0 || this.publishesUnregistered(projectId, registered) ? this.lastShared(projectId, entry.dir) : null;
    const lists = from ? listOf(from.manifest) : [];
    for (const [ns, byTable] of Object.entries(from?.plugins ?? {})) {
      const going = Object.entries(byTable).filter(([table]) => goes(ns, table));
      if (going.length) plugins[ns] = Object.fromEntries(going);
    }
    const carry = Object.keys(plugins).length ? plugins : undefined;
    this.carries.set(projectId, { key, plugins: carry });
    return carry;
  }

  /** Whether the published copy has a namespace with no plugin here, without reading it. */
  private publishesUnregistered(projectId: string, registered: Set<string>): boolean {
    const dir = this.publishedDir(projectId);
    if (!dir) return true;
    try {
      return fs.readdirSync(path.join(dir, ARTIFACT_DIR, "plugins")).some((ns) => !registered.has(ns));
    } catch {
      return false;
    }
  }

  /** The namespaces of `state` the cache could not take in, for want of their plugin here. */
  private unimportedOf(state: ProjectState): string[] {
    const registered = new Set((this.ctx.db as Db).registrations("project").map((r) => r.namespace));
    return Object.keys(broughtForward(state).plugins ?? {}).filter((ns) => !registered.has(ns)).sort();
  }

  /**
   * Into the cache, now that their plugin is here: the tables the folder had
   * when it was read without it. Its old cached rows would otherwise be
   * published over what someone else changed meanwhile.
   */
  private takeInLate(projectId: string): void {
    const entry = this.entry(projectId);
    const pool = this.ctx.db as Db;
    // A rebuild opens an empty cache, and notes by itself what travels once that is whole.
    if (this.rebuilding === projectId) return;
    if (!entry || !(entry.unimported.length || entry.awaiting.length) || !pool.has(projectId)) return;
    const registrations = pool.registrations("project");
    const ready = entry.unimported.filter((ns) => registrations.some((r) => r.namespace === ns));
    // It waited only for its plugin to say that nobody here needs to tick it.
    const joins = this.joinable(projectId, entry);
    if (!ready.length && !joins.length) return;
    const off = (ns: string) => entry.ticks[ns]?.on === false;
    try {
      const was = knownOf(this.db(projectId));
      this.takePublished(projectId, union(ready, joins), (ns, table) => {
        if (this.declared(ns)?.always.includes(table)) return "replace";
        if (off(ns) || this.laterHere(projectId, entry, ns, table)) return null;
        // The cached rows of one that waits are older copies of the folder's; of one nobody ticked they are this machine's own.
        if (entry.exports.includes(ns)) return "replace";
        const emptied = MOVED.some((m) => m.to === ns && !hasMoved(this.loadPublished(projectId), m));
        return entry.awaiting.includes(ns) && !emptied ? "add" : "fill";
      });
      const published = this.loadPublished(projectId);
      if (published) {
        this.noteTaken(projectId, was, this.loadCommon(projectId) ?? published, published, ready);
        this.keepRemoved(projectId, was, (key) => ready.includes(key.split("/")[0]!) && !rowsOf(published, key)?.length);
      }
    } catch (error) {
      this.warn(projectId, error);
      return;
    }
    this.beginsToTravel(projectId, { unimported: entry.unimported.filter((ns) => !ready.includes(ns)), exports: union(entry.exports, joins), awaiting: entry.awaiting.filter((ns) => !joins.includes(ns)) }, this.publishedRows(projectId));
  }

  private publishedRows(projectId: string): ProjectState["plugins"] {
    const published = this.loadPublished(projectId);
    return (published && broughtForward(published).plugins) ?? {};
  }

  /** Whether the rows that moved to this table here were changed in their old one after the published copy, by a Tomrade that had yet to write that out. */
  private laterHere(projectId: string, entry: CatalogProject, ns: string, table: string): boolean {
    const moved = MOVED.find((m) => m.to === ns && m.as === table && entry.exports.includes(m.ns) && entry.exports.includes(ns));
    if (!moved) return false;
    const published = new Map((this.publishedRows(projectId)[ns]?.[table] ?? []).map((row) => [row[moved.key], Number(row[moved.later])]));
    const here = this.db(projectId).prepare(`SELECT ${moved.key} AS id, ${moved.later} AS at FROM ${table}`).all() as { id: string; at: number }[];
    return here.some((row) => row.at > (published.get(row.id) ?? -1));
  }

  /** Rows of these namespaces from the published copy into the cache; none of a table `how` has no way for. */
  private takePublished(projectId: string, namespaces: string[], how: (namespace: string, table: string) => ReturnType<Taking> | null): void {
    if (!namespaces.length) return;
    const published = this.publishedRows(projectId);
    const rows = namespaces.map((ns) => [ns, Object.fromEntries(Object.entries(published[ns] ?? {}).filter(([table]) => how(ns, table)))]);
    importPlugins(this.db(projectId), Object.fromEntries(rows), (this.ctx.db as Db).registrations("project"), (ns, table) => how(ns, table)!);
  }

  /** What a plugin that goes has here and the folder lacks: from now on the published copy is asked for it, and is taken in over its tables. */
  private keepLeaving(entry: CatalogProject, namespace: string): void {
    if (this.closing || !entry.dir || !(this.ctx.db as Db).has(entry.id)) return;
    try {
      const ahead = this.keptCommon(entry.id) !== undefined;
      if (!ahead && this.statusDigest(entry.id, entry) === entry.lastPublishedDigest) return;
      const now = this.exportFor(entry.id, entry);
      const rows = now.plugins[namespace];
      if (!rows) return;
      const last = this.loadPublished(entry.id);
      const held = { ...(last ?? now), plugins: { ...(last ?? now).plugins, [namespace]: rows } };
      const digest = digestState(held);
      if (last && digest === digestState(last)) return;
      if (!ahead) this.setCommon(entry.id, last);
      this.writePublished(entry.id, { ...held, manifest: { ...held.manifest, snapshot: { ...held.manifest.snapshot!, digest } } });
      this.schedule(entry.id);
    } catch (error) {
      this.warn(entry.id, error);
    }
  }

  /** The project as this machine last wrote it or took it in. For plugins that do not run here, the only copy of what it has. */
  private publishedDir(projectId: string): string | null {
    const file = (this.ctx.db as Db).pathFor(projectId);
    return file === ":memory:" ? null : path.join(path.dirname(file), "published");
  }

  private savePublished(projectId: string, state: ProjectState, files?: Map<string, Buffer>): void {
    this.writePublished(projectId, state, files);
    this.setCommon(projectId, undefined);
  }

  private writePublished(projectId: string, state: ProjectState, files?: Map<string, Buffer>): void {
    this.carries.delete(projectId);
    const dir = this.publishedDir(projectId);
    if (!dir) {
      this.publishedMem.set(projectId, state);
      return;
    }
    // Only the files that changed are written; ones the state no longer has go.
    writeArtifact(dir, state, { files });
  }

  private besideDir(projectId: string, name: Beside): string | null {
    const published = this.publishedDir(projectId);
    return published && path.join(path.dirname(published), name);
  }

  /** Null for nothing at all, undefined to have none kept. */
  private keep(projectId: string, name: Beside, state: ProjectState | null | undefined): void {
    const dir = this.besideDir(projectId, name);
    if (!dir) {
      if (state === undefined) this.besideMem.delete(`${projectId}/${name}`);
      else this.besideMem.set(`${projectId}/${name}`, state);
      return;
    }
    if (state && name === "common") return void writeArtifact(dir, state);
    if (fs.existsSync(dir)) {
      // Away at once: half of it left would read as nothing in common.
      const gone = `${dir}.gone`;
      fs.rmSync(gone, { recursive: true, force: true });
      fs.renameSync(dir, gone);
      fs.rmSync(gone, { recursive: true, force: true });
    }
    if (state === null) fs.mkdirSync(dir, { recursive: true });
    if (!state) return;
    // There at once too: until it is, nothing has landed.
    const next = `${dir}.next`;
    writeArtifact(next, state);
    fs.renameSync(next, dir);
  }

  private kept(projectId: string, name: Beside): ProjectState | null | undefined {
    const dir = this.besideDir(projectId, name);
    if (!dir) return this.besideMem.get(`${projectId}/${name}`);
    return fs.existsSync(dir) ? this.readKept(projectId, dir) : undefined;
  }

  /** The base for a merge with the folder, where it is not the published copy; null for nothing in common, undefined for that copy again. */
  private setCommon(projectId: string, state: ProjectState | null | undefined): void {
    this.keep(projectId, "common", state);
  }

  /** What `setCommon` was last given. */
  private keptCommon(projectId: string): ProjectState | null | undefined {
    return this.kept(projectId, "common");
  }

  /**
   * What to merge a folder by (`digest` is its snapshot's) after a merge with the remote was cut off: what is in common with
   * it already, or the base that merge had. Null where none was, or the folder still holds what this machine last wrote.
   */
  private cutOff(projectId: string, digest: string | null): { base: ProjectState | null } | null {
    if (digest !== null && digest === this.mustEntry(projectId).lastPublishedDigest) return null;
    const landing = this.kept(projectId, "landing");
    if (landing === undefined) return null;
    const common = this.loadCommon(projectId);
    return { base: common && digestOf(common) === digest ? common : landing };
  }

  /** The base for a three-way merge: what the folder and this machine last had in common. */
  private loadCommon(projectId: string): ProjectState | null {
    const kept = this.keptCommon(projectId);
    return kept === undefined ? this.loadPublished(projectId) : kept;
  }

  loadPublished(projectId: string): ProjectState | null {
    const dir = this.publishedDir(projectId);
    return dir ? this.readKept(projectId, dir) : (this.publishedMem.get(projectId) ?? null);
  }

  private readKept(projectId: string, dir: string): ProjectState | null {
    try {
      // Written here, so whole; but an earlier version kept what the folder's manifest claimed for a table it lacked.
      return readArtifact(dir, this.entry(projectId)?.withheld.length ? KEPT : {});
    } catch {
      return null;
    }
  }

  private leftDir(projectId: string, dir: string): string | null {
    const published = this.publishedDir(projectId);
    return published && path.join(path.dirname(published), LEFT_DIR, createHash("sha256").update(fs.realpathSync.native(dir)).digest("hex").slice(0, 16));
  }

  /** The folder is left as it is; what it last had in common with this machine is kept, for when it is chosen again. */
  private keepLeft(projectId: string, entry: CatalogProject): void {
    const published = this.publishedDir(projectId);
    if (!published || !entry.dir || !entry.lastPublishedDigest || !hasArtifact(entry.dir)) return;
    const cut = this.cutOff(projectId, this.folderDigest(entry.dir).digest);
    // It never landed, so the next folder is not to go by it.
    if (!cut) this.keep(projectId, "landing", undefined);
    if (cut && !cut.base) return;
    try {
      const kept = this.leftDir(projectId, entry.dir)!;
      fs.rmSync(kept, { recursive: true, force: true });
      const common = this.besideDir(projectId, "common")!;
      if (cut) writeArtifact(kept, cut.base!);
      else fs.cpSync(fs.existsSync(common) ? common : published, kept, { recursive: true });
      const all = fs.readdirSync(path.dirname(kept)).map((name) => path.join(path.dirname(kept), name));
      const age = new Map(all.map((each) => [each, fs.statSync(each).mtimeMs]));
      for (const old of all.sort((a, b) => age.get(b)! - age.get(a)!).slice(LEFT_KEPT)) fs.rmSync(old, { recursive: true, force: true });
    } catch (error) {
      this.warn(projectId, error);
    }
  }

  /** What the project last wrote to or read from a folder it left, or null. */
  private leftIn(projectId: string, dir: string): ProjectState | null {
    try {
      const kept = this.leftDir(projectId, dir);
      return kept ? readArtifact(kept, KEPT) : null;
    } catch {
      return null; // cut short, or from another build
    }
  }

  /**
   * The last state a folder about to be the project's has in common with this machine, so that what is older there is
   * told from what somebody changed. `whole` where the folder is exactly as it was then. Otherwise the state speaks only
   * for what the logs cover (see `commonState`), and null for nothing at all.
   */
  private baseFor(projectId: string, before: CatalogProject, left: ProjectState | null, state: ProjectState, logs: DeviceLog[]): { base: ProjectState | null; whole: boolean } {
    const cut = this.cutOff(projectId, digestOf(state));
    const published = cut ? cut.base : this.loadCommon(projectId);
    // Told by the rows, not by the digest a manifest claims for them.
    const held = digestState(state);
    const same = [left, published].find((of) => of && digestState(of) === held);
    if (same) return { base: same, whole: true };

    // An undone op's number is given out again, so numbers tell nothing where the two sides have others under them.
    const op = this.db(projectId).prepare("SELECT entity_id, at FROM oplog WHERE device = ? AND device_seq = ?");
    const theirs = logs.flatMap((log) => log.ops).flatMap((line) => ({ ...parseOpId(line.id), line })).filter((o) => o.device !== undefined) as { device: string; seq: number; line: LogLine }[];
    const agree = theirs.every(({ device, seq, line }) => {
      const here = op.get(device, seq) as { entity_id: string; at: number } | undefined;
      return !here || (here.entity_id === line.entityId && here.at === line.at);
    });
    if (!agree || !state.manifest.snapshot) return { base: null, whole: false };

    const { at, checkpoint: holds } = state.manifest.snapshot;
    /** Whether the folder went on from there: another line of work lacks some of it, and that is no deletion. */
    const goesOn = (from: ProjectState) => at >= (from.manifest.snapshot?.at ?? 0) && Object.entries(from.manifest.snapshot?.checkpoint ?? {}).every(([device, seq]) => (holds[device] ?? 0) >= seq);
    if (left && goesOn(left)) return { base: left, whole: false };
    // The project's own folder, moved by hand and written in since.
    if (published && before.dir && !hasArtifact(before.dir) && goesOn(published)) return { base: published, whole: false };

    const taken = this.checkpointOf(projectId);
    const last = published?.manifest.snapshot?.checkpoint ?? {};
    const known = (device: string, seq: number) => seq <= Math.max(taken[device] ?? 0, last[device] ?? 0);
    const older = Object.entries(holds).every(([device, seq]) => known(device, seq)) && theirs.every(({ device, seq }) => known(device, seq));
    return { base: older ? state : null, whole: false };
  }

  /**
   * Write the snapshot (the log is already there), remember it as the base, and
   * in a dedicated repository commit and push. Skips the write when the bytes
   * would be identical.
   */
  async publish(projectId: string, reason = "write"): Promise<StorageStatus> {
    if (!this.entry(projectId)?.dir) return this.remember(projectId, LOCAL);
    return this.published(projectId, await this.inTurn(projectId, () => this.writeOut(projectId, reason)));
  }

  private async publishInTurn(projectId: string, reason: string): Promise<StorageStatus> {
    if (!this.entry(projectId)?.dir) return this.remember(projectId, LOCAL);
    return this.published(projectId, await this.writeOut(projectId, reason));
  }

  /** Where the project stands after a publish; the window hears of one that wrote. */
  private async published(projectId: string, wrote: boolean): Promise<StorageStatus> {
    const status = await this.statusFor(projectId);
    if (wrote) {
      this.home.emit("storage/synced", projectId, status);
      this.notify(projectId);
    }
    return status;
  }

  /** The folder written and committed, and pushed where it has a remote; false when it could not be written yet. */
  private async writeOut(projectId: string, reason: string, opts: { leaving?: boolean } = {}): Promise<boolean> {
    const first = this.entry(projectId);
    if (!first?.dir || !fs.existsSync(first.dir)) return false;
    const dir = first.dir;
    const linked = this.linkProblem(dir);
    if (linked) return this.gaveUp(projectId, "not written", linked);
    if (!(await this.takeStock(projectId, dir))) return false;
    if (this.lost(this.mustEntry(projectId)) && !(await this.cutShort(projectId, dir))) return false;
    this.appendTail(projectId);
    // Someone else's change may be sitting in the folder; take it (merging if
    // need be) before writing over it. A folder that does not read cleanly —
    // mid-sync, conflicted, from a newer build — is left as it is: written over,
    // another machine would take our snapshot for its own work undone.
    let unread = false;
    if (hasArtifact(dir)) {
      await this.settleFolder(dir);
      // Read again only when a file there changed since this machine last read or wrote it.
      const { digest: onDisk, problem } = this.folderDigest(dir);
      unread = !!problem;
      if (unread && !(await this.cutShort(projectId, dir))) return this.gaveUp(projectId, "not written", problem!);
      if (onDisk !== null && onDisk !== this.mustEntry(projectId).lastPublishedDigest) {
        // On the way out the folder's change alone is taken in: the remote's news waits for the next launch.
        if (opts.leaving) this.absorbFolder(projectId);
        else await this.refreshInTurn(projectId);
        // A pull during the refresh may have brought in what this build cannot read.
        const after = hasArtifact(dir) ? this.readFolder(dir).problem : undefined;
        if (after) return this.gaveUp(projectId, "not written", after);
      }
    }
    this.gaveUpWhy.delete(projectId);
    if (hasArtifact(dir)) this.heed(projectId, dir);
    // A quit never waits on the network; it goes by the last answer.
    if (!opts.leaving) await this.checkVisibility(projectId);
    const stands = first.git === "dedicated" ? await this.standing(dir) : null;
    // A person's git may have been at it since that was looked at. Up to the write nothing waits from here.
    if (this.isTheirs(projectId)) return false;
    const read = this.readUpTo(projectId, dir);
    if (stands !== null && read !== null && standsAt(dir, read) !== stands && (await this.ownBy(this.mustEntry(projectId), dir))) {
      this.schedule(projectId);
      return false;
    }
    const entry = this.mustEntry(projectId);
    const now = Date.now();
    const upTo = this.ownTop(projectId);
    const copies = this.copiesToWrite(projectId, dir);
    const { state, files } = this.exportWithFiles(projectId, entry, now);
    const digest = state.manifest.snapshot!.digest;
    // Before the folder changes, or it would be taken for what a merge that never landed had left there.
    if (this.inStep(projectId)) this.keep(projectId, "landing", undefined);
    this.publishing.add(projectId);
    this.quiet(projectId, 3_000);
    try {
      // After a merge the files are the remote's, and may not be what their manifest says.
      const writing = reason === "merge" || unread || digest !== entry.lastPublishedDigest || !hasArtifact(dir) || this.manifestChanged(dir, state);
      if (writing) {
        await this.changing(projectId, dir, stands, () => writeArtifact(dir, state, { mcpUrl: this.mcpUrl(projectId), files }));
        compactLog(dir, this.hub.deviceId, (state.manifest.logWindowDays ?? DEFAULT_LOG_WINDOW_DAYS) * DAY, now);
        this.savePublished(projectId, state, files);
        // Written out, a table is known here, and to be emptied like any other.
        this.hub.catalog.patchProject(projectId, { lastPublishedDigest: digest, lastSyncAt: now, withheld: this.stillWithheld(entry, state) });
      } else {
        refreshSupportFiles(dir, { mcpUrl: this.mcpUrl(projectId) });
        // What a plugin left in the published copy was taken back since: it must not go out the next time that is asked.
        if (this.keptCommon(projectId) !== undefined) this.savePublished(projectId, state, files);
      }
      this.putCopiesIn(projectId, dir, copies);
      this.note(projectId, "unwritten", null);
      this.keep(projectId, "landing", undefined);
      restoreLf(dir);
      // What was just written needs no reading back to tell the folder's digest.
      if (writing) this.folderSeen.set(dir, { stamp: artifactStamp(dir), digest });
      const counts = Object.entries(state.tables).filter(([, rows]) => rows.length);
      const summary = `${COMMIT_PREFIX}${reason} — ${counts.map(([t, rows]) => `${rows.length} ${t}`).join(", ") || "empty project"}`;
      // The folder is where the project is shared unless a remote is; then only a push counts.
      let delivered = true;
      try {
        if (entry.git === "dedicated") delivered = await (opts.leaving ? this.pushOnLeaving(projectId, entry, summary) : this.pushDedicated(projectId, entry, summary));
        else if (entry.git === "shared" && entry.autoCommit) await this.git(dir).commit(summary, ARTIFACT_DIR);
      } catch (error) {
        // A hook or a signing key said no: the status says why, and the next reconcile tries again.
        this.gitFailed.set(projectId, this.why(error));
        this.notify(projectId);
        throw this.inWords(error);
      }
      this.gitFailed.delete(projectId);
      if (delivered) {
        this.markSynced(projectId, upTo);
        this.noteDelivered(projectId, state);
      }
    } finally {
      this.publishing.delete(projectId);
      this.quiet(projectId);
    }
    return true;
  }

  /**
   * The folder held this project once and holds none now. Another project may
   * have it by then, so it is not refilled unasked; choosing the folder again
   * claims it back. A code checkout is the exception: a branch without
   * `.tomrade/` is ordinary there.
   */
  private lost(entry: CatalogProject): boolean {
    return !!entry.dir && entry.lastPublishedDigest !== null && entry.git !== "shared" && fs.existsSync(entry.dir) && !hasArtifact(entry.dir);
  }

  /** The word on a plugin may be later in the folder with no row there changed: it stands before this machine writes its own. */
  private heed(projectId: string, dir: string): void {
    let theirs: Ticks | null = null;
    try {
      theirs = recordedIn(JSON.parse(fs.readFileSync(path.join(dir, ARTIFACT_DIR, MANIFEST), "utf8")) as ProjectManifest);
    } catch {
      // being written, or not one
    }
    const entry = this.mustEntry(projectId);
    const ticks = laterTicks(entry.ticks, theirs ?? {});
    if (JSON.stringify(ticks) === JSON.stringify(entry.ticks)) return;
    const stays = (ns: string) => ticks[ns]?.on !== false;
    this.hub.catalog.patchProject(projectId, { ticks, exports: entry.exports.filter(stays), awaiting: entry.awaiting.filter(stays), keptExports: entry.keptExports?.filter(stays) ?? null });
  }

  /** The manifest carries more than the digest covers (repo, exports); a change there is a change worth writing. */
  private manifestChanged(dir: string, state: ProjectState): boolean {
    try {
      const current = JSON.parse(fs.readFileSync(path.join(dir, ARTIFACT_DIR, "project.json"), "utf8")) as ProjectState["manifest"];
      // The checkpoint alone is no change worth a commit: each machine counts what it has taken in, and two writing their
      // own count in turn would never stop. Nor are ticks an older Tomrade left out: it would leave them out again.
      // The same goes for a namespace it does not know, which it lists or not by what it merged last.
      const unknown = (ns: string) => !current.ticks && MOVED.some((m) => m.to === ns);
      const strip = (m: ProjectState["manifest"]) => JSON.stringify({ ...m, exports: m.exports?.filter((ns) => !unknown(ns)), ticks: current.ticks && m.ticks, snapshot: m.snapshot ? { ...m.snapshot, at: 0, checkpoint: {} } : undefined });
      return strip(current) !== strip(state.manifest);
    } catch {
      return true;
    }
  }

  /**
   * Commit the folder, then bring the remote's news in before pushing ours out. A push turned away only because the
   * remote moved since the fetch goes again once, after taking that news, rather than waiting for the next sweep.
   */
  private async pushDedicated(projectId: string, entry: CatalogProject, summary: string, again = false): Promise<boolean> {
    const own = await this.ownBy(entry, entry.dir!);
    if (!own) return false;
    const g = this.git(entry.dir!);
    const gone = own.whole ? null : await this.urlOf(entry.remote);
    if (gone) {
      await g.keepRemote(gone);
      // Only now can it be told where a push to it goes.
      if (!(await this.ownBy(entry, entry.dir!))) return false;
    }
    if (!own.current) await this.mark(projectId, entry.dir!, entry.remote);
    const recorder = this.recorders.get(projectId);
    recorder?.step("saving");
    await this.commit(projectId, g, summary);
    this.pushFailed.delete(projectId);
    const remote = await this.remoteOf(entry);
    if (!remote) return !entry.remote; // its plugin is off: the commit waits
    recorder?.locate({ remote: remote.url, branch: remote.branch });
    const probe = await this.askRemote(entry.dir!, remote.branch, "act", recorder);
    if (probe === "offline") return false; // the commit waits
    if (this.doubted(projectId)) await this.checkVisibility(projectId);
    const counts = probe === "exists" ? await g.aheadBehind(remote.branch) : null;
    if (this.doubted(projectId)) {
      if (counts?.ahead === 0 && counts.behind === 0) return true; // nothing waits for the answer
      this.pushFailed.set(projectId, { state: "error", detail: STORAGE_WORDS(localeOf(this.home))("remoteReplaced") });
      this.notify(projectId);
      return false;
    }
    if (counts && counts.behind > 0) {
      recorder?.step("merging");
      if (counts.ahead === 0) await this.goOn(projectId, g, remote.branch);
      else if (!(await this.mergeRemote(projectId, g, remote.branch))) return false;
    }
    if (await this.heldByLeftOut(projectId, g)) return false;
    // Nothing of ours the remote lacks — nothing changed, or the merge's own publish pushed it: no push to make.
    if (probe === "exists" && (await g.aheadBehind(remote.branch))?.ahead === 0) return true;
    const base = probe === "exists" ? await g.tip(remote.branch) : null;
    const clear = probe === "exists" && !base ? "stale" : await this.clearToPush(projectId, g, remote.branch, base, summary);
    if (clear === "no" || (clear === "stale" && again)) return false;
    if (clear === "unwritten") {
      // That write commits and pushes.
      await this.writeOut(projectId, "write");
      return (await g.aheadBehind(remote.branch))?.ahead === 0;
    }
    if (clear !== "stale" && base && (await this.heldByUnread(projectId, g, remote.branch, base))) return false;
    recorder?.step("pushing");
    const pushed = clear === "stale" ? null : await g.push(remote.branch, { ...clear, base }, recorder?.stderr);
    if (!pushed || (!pushed.ok && pushed.stale && !again)) {
      this.remoteAsks.delete(`${entry.dir}\0${remote.branch}`);
      return this.pushDedicated(projectId, this.mustEntry(projectId), summary, true);
    }
    if (!this.pushLanded(projectId, entry.dir!, remote.branch, pushed)) {
      recorder?.fail();
      return false;
    }
    this.pushedTo(entry.dir!, remote.branch);
    return true;
  }

  /**
   * What stands against a push of `head` to a remote whose tip is `base`: `past`, versions of what no longer travels that it never
   * had; `unsaid`, a plugin of this machine that has yet to say whether a public one may have what it lacks.
   */
  private async against(projectId: string, g: GitFolder, head: string, base: string | null): Promise<{ past: boolean; unsaid: string | null }> {
    const entry = this.mustEntry(projectId);
    const travels = this.allowedExports(entry.exports, entry.visibility);
    const waits = this.waiting(projectId, entry.awaiting);
    const partsOf = (file: string) => [path.posix.basename(path.posix.dirname(file)), path.posix.basename(file, ".jsonl")] as const;
    const unsaid = (ns: string) => entry.visibility === "public" && !this.declared(ns) && this.ranHere(projectId, ns);
    const goes = (file: string) => {
      const [ns, table] = partsOf(file);
      const along = movedTo(ns, table);
      if (along) return travels.includes(along);
      const declared = this.declared(ns);
      return declared ? declared.always.includes(table) || travels.includes(ns) : entry.ticks[ns]?.on !== false && !waits(ns, table);
    };
    const files = await g.unsent(`${ARTIFACT_DIR}/plugins`, head, base, (file) => !goes(file) || unsaid(partsOf(file)[0]));
    return { past: files.some((f) => !f.now && !goes(f.file)), unsaid: files.map((f) => partsOf(f.file)[0]).find(unsaid) ?? null };
  }

  /**
   * What waits for a person here to tick it goes only as the remote, whose tip is `base`, has it: another row of it in `head` may
   * be this machine's own, committed while it was ticked and brought back by a merge done by hand, and one others have yet to
   * send is theirs to send. Where there is such a row, the published copy is put right, for the folder to be written again.
   */
  private async keepsOwn(projectId: string, g: GitFolder, head: string, base: string): Promise<"unwritten" | "no" | null> {
    const waits = this.waiting(projectId, this.mustEntry(projectId).awaiting);
    const files = await g.unsent(`${ARTIFACT_DIR}/plugins`, head, base, (file) => waits(path.posix.basename(path.posix.dirname(file)), path.posix.basename(file, ".jsonl")));
    if (!files.some((f) => f.now)) return null;
    const [here, there] = [await this.snapshotAt(projectId, g, head), (await this.reader(projectId, g)(base))?.state];
    if (!here || !there) return null;
    const ofOthers = tablesOf(broughtForward(there).plugins, waits);
    const told = (row: Record<string, unknown>) => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
    const more = Object.entries(tablesOf(broughtForward(here).plugins, waits)).some(([ns, byTable]) =>
      Object.entries(byTable).some(([table, rows]) => {
        const known = new Set(ofOthers[ns]?.[table]?.map(told));
        return rows.some((row) => !known.has(told(row)));
      })
    );
    const last = more ? this.lastShared(projectId, g.dir) : null;
    if (!last) return null;
    const held = { ...last, plugins: laidOver(tablesOf(last.plugins, (ns, table) => !waits(ns, table)), ofOthers) };
    const digest = digestState(held);
    if (digest === digestState(last)) return "no";
    if (this.keptCommon(projectId) === undefined) this.setCommon(projectId, last);
    this.writePublished(projectId, { ...held, manifest: { ...held.manifest, snapshot: { ...held.manifest.snapshot!, digest } } });
    return "unwritten";
  }

  /** The commit that may be pushed to a remote whose tip is `base`, if any. What was committed before it was unticked, and never pushed, goes out of Tomrade's own commits here. */
  private async clearToPush(projectId: string, g: GitFolder, branch: string, base: string | null, summary: string): Promise<{ head: string } | "no" | "stale" | "unwritten"> {
    let head: string | null = await g.head();
    // Fetched since the merge: one commit on that tip would take back what it brought.
    if (base && !(await g.follows(base, head))) return "stale";
    // Somebody's own fetch may have brought `base` since Tomrade asked: asked again, it is told whose it is.
    if (!(await this.asLastSeen(projectId, g, branch, base))) return "stale";
    const held = base && (await this.keepsOwn(projectId, g, head, base));
    if (held) return held;
    const { past, unsaid } = await this.against(projectId, g, head, base);
    if (past && !unsaid) head = await g.squash(summary, COMMIT_PREFIX, head, base);
    if (head && past && !unsaid) this.noteRead(projectId, g.dir, head);
    if (unsaid || !head) {
      const words = STORAGE_WORDS(localeOf(this.home));
      const detail = unsaid ? words("pluginUnsaid", { what: unsaid }) : words("unpushedHistory");
      this.pushFailed.set(projectId, { state: "error", detail });
      this.notify(projectId);
      return "no";
    }
    // Unticked since this was committed: the publish that follows it pushes.
    const listed = this.listed(this.mustEntry(projectId));
    const manifest = JSON.parse((await g.show(head, `${ARTIFACT_DIR}/${MANIFEST}`)) ?? "{}") as ProjectManifest;
    if (!listOf(manifest).every((ns) => listed.includes(ns))) return "no";
    return (await this.sameOrigin(projectId)) ? { head } : "no";
  }

  /** Whether origin still is the remote the push was judged for: a person's git may have pointed it elsewhere meanwhile. */
  private async sameOrigin(projectId: string): Promise<boolean> {
    const entry = this.mustEntry(projectId);
    return !!entry.dir && (await this.ownBy(entry, entry.dir)) !== null;
  }

  /** A push turned away is no delivery: the commits stay for the next sync, the status and the log say why. */
  private pushLanded(projectId: string, dir: string, branch: string, result: PushResult): boolean {
    if (result.ok) return true;
    const detail = `Push to ${branch} failed${result.detail ? `: ${result.detail}` : ""}`;
    this.pushFailed.set(projectId, { state: result.reach === "offline" ? "offline" : "error", detail });
    this.home.logger.warn(`storage: ${dir} not pushed — ${detail}`);
    this.notify(projectId);
    return false;
  }

  /**
   * On the way out only our own commits travel, in one try, and only when
   * there are any: the remote's news waits for the next launch, which merges
   * it, so a quit never waits on a fetch or a merge.
   */
  private async pushOnLeaving(projectId: string, entry: CatalogProject, summary: string): Promise<boolean> {
    if (!(await this.ownBy(entry, entry.dir!))) return false;
    const g = this.git(entry.dir!);
    const committed = await this.commit(projectId, g, summary);
    const remote = await this.remoteOf(entry);
    if (!remote) return !entry.remote;
    // Against the last-known remote tip; without one, assume there is something to push.
    const counts = await g.aheadBehind(remote.branch);
    if (!committed && counts?.ahead === 0) return true;
    if (counts?.behind) return false; // the next launch merges first
    this.pushFailed.delete(projectId);
    if (await this.heldByLeftOut(projectId, g)) return false;
    const base = await g.tip(remote.branch);
    let head = await g.head();
    if (!(await this.answersFor(projectId, g, remote.branch, head, base))) return false;
    if (!base) {
      // Whether the remote has something is not known here, so its own commits are not made one either.
      const { past, unsaid } = await this.against(projectId, g, head, null);
      if (past || unsaid || !(await this.sameOrigin(projectId))) return false;
    } else {
      const clear = await this.clearToPush(projectId, g, remote.branch, base, summary);
      if (typeof clear === "string" || (await this.heldByUnread(projectId, g, remote.branch, base))) return false;
      head = clear.head;
    }
    return this.pushLanded(projectId, entry.dir!, remote.branch, await g.push(remote.branch, { head, base }));
  }

  /** Whether a remote whose tip is `base` goes on from where Tomrade last saw it, with nothing in doubt about who can read it. */
  private async asLastSeen(projectId: string, g: GitFolder, branch: string, base: string | null): Promise<boolean> {
    // Read before the doubt is looked at: a doubt is there before what was seen moves on.
    const seen = await g.seen(branch);
    if (this.doubted(projectId)) return false;
    return !seen || seen === base || (base !== null && (await g.follows(seen, base)));
  }

  /** Whether what is known of the remote will do for a push that asks nothing: that it still is the one last seen, and who can read it where something private goes. */
  private async answersFor(projectId: string, g: GitFolder, branch: string, head: string, base: string | null): Promise<boolean> {
    if (!(await this.asLastSeen(projectId, g, branch, base))) return false;
    const { remote, visibilityAt } = this.mustEntry(projectId);
    if (!this.get(remote!.provider).visibility || this.recent(visibilityAt)) return true;
    const closed = (file: string) => {
      const ns = path.posix.basename(path.posix.dirname(file));
      return this.declared(ns)?.private ?? this.ranHere(projectId, ns);
    };
    return !(await g.unsent(`${ARTIFACT_DIR}/plugins`, head, base, closed)).length;
  }

  private async remoteOf(entry: CatalogProject): Promise<{ url: string; branch: string } | null> {
    if (!entry.remote || !this.has(entry.remote.provider)) return null;
    const provider = this.get(entry.remote.provider);
    const target = await provider.toRemote(provider.configSchema.parse(entry.remote.config));
    if (entry.dir) await this.cleanOrigin(entry.dir, target.url);
    return target;
  }

  /** Every registered provider's helper, for each of Tomrade's own git commands. */
  private credentials(): GitCredential[] {
    const out = new Map<string, GitCredential>();
    for (const provider of this.registry.values()) {
      const credential = provider.credential?.();
      if (credential && !out.has(credential.url)) out.set(credential.url, credential);
    }
    return [...out.values()];
  }

  /** Remotes once carried the token in their URL; whenever a folder's remote is used, a credential left there goes. */
  private async cleanOrigin(dir: string, url: string): Promise<void> {
    if (!fs.existsSync(dir)) return;
    try {
      await this.git(dir).dropRemoteCredential(url);
    } catch (error) {
      this.home.logger.warn(`storage: could not clean the remote of ${dir} — ${errorMessage(error)}`);
    }
  }

  // ── reading the folder back ──────────────────────────────────────────────────

  /**
   * A folder whose files differ from its manifest may be still arriving, and is then left alone. One that is just what
   * was committed is not: nothing more is to come, and where the commit shows what it lacks, it is read as it is from
   * here on, with a file of that table that lies beside it and git was kept from. To be asked before a folder is read
   * wherever there is a wait anyway.
   */
  private async settleFolder(dir: string): Promise<void> {
    if (!hasArtifact(dir) || !this.folderDigest(dir).problem) return;
    const read = (of: () => ProjectState | null) => {
      try {
        return { state: of(), odd: null };
      } catch (error) {
        return { state: null, odd: error instanceof TornArtifactError ? error.odd : null };
      }
    };
    const { odd } = read(() => readArtifact(dir));
    if (!odd) return;
    // Only what is here: the folder may be one just picked, and its git is not to fetch what it lacks.
    const g = new GitFolder((args, opts) => this.runGit(args, { ...opts, env: { ...opts?.env, GIT_NO_LAZY_FETCH: "1" } }), dir);
    // In a merge the folder has the other side's snapshot until the result is written: before it is committed, and after, where that was stopped.
    for (const commit of ["HEAD", "MERGE_HEAD", "HEAD^2"]) {
      const files = await g.filesAt(commit, ARTIFACT_DIR).catch(() => null);
      if (!files) continue;
      const there = read(() => parseArtifact(files, commit));
      // The table's file here was perhaps never committed: the snapshot that does not count it, or counts an empty one, was.
      const same = there.odd ? COMMITTED.settled(there.odd) && sameOddity(odd, there.odd) : (odd.kind === "over" || odd.empty) && there.state?.manifest.snapshot?.digest === odd.claims;
      if (same) return void this.settledAs.set(dir, odd);
    }
  }

  /** Read the folder; a torn or conflicted artifact is reported as a status, not thrown. */
  private readFolder(dir: string): { state: ProjectState | null; problem?: { state: SyncState; detail: string } } {
    try {
      const state = this.readSettled(dir);
      this.torn.delete(dir);
      return { state };
    } catch (error) {
      if (error instanceof TornArtifactError) return { state: null, problem: this.tornProblem(dir) };
      this.torn.delete(dir);
      if (error instanceof ConflictMarkersError) return { state: null, problem: { state: "error", detail: error.message } };
      return { state: null, problem: { state: "error", detail: this.why(error) } };
    }
  }

  /** What a person is at with git in the project's own repository; the folder is theirs until that is over. */
  private async personAt(dir: string): Promise<{ state: SyncState; detail: string } | null> {
    return this.git(dir).refuseUnderWay().then(() => null, (error) => {
      if (error instanceof UnderWayError) return { state: "error", detail: this.why(error) };
      throw error;
    });
  }

  /** A link where this project's data should be; nothing is read or written there until it is gone. */
  private linkProblem(dir: string): { state: SyncState; detail: string } | null {
    try {
      refuseLinkedArtifact(dir);
      return null;
    } catch (error) {
      return { state: "error", detail: this.why(error) };
    }
  }

  /**
   * The folder's digest for status, which asks on every change to the project: read and verified
   * again only once a file there changed. A problem is never kept, so a torn folder is judged anew.
   */
  private folderDigest(dir: string): { digest: string | null; problem?: { state: SyncState; detail: string } } {
    let stamp: string;
    try {
      stamp = artifactStamp(dir);
    } catch (error) {
      this.folderSeen.delete(dir);
      return { digest: null, problem: { state: "error", detail: this.why(error) } };
    }
    const seen = this.folderSeen.get(dir);
    if (seen && seen.stamp === stamp) return { digest: seen.digest };
    const { state, problem } = this.readFolder(dir);
    if (problem) {
      this.folderSeen.delete(dir);
      return { digest: null, problem };
    }
    const digest = state ? (state.manifest.snapshot?.digest ?? digestState(state)) : null;
    this.folderSeen.set(dir, { stamp, digest });
    return { digest };
  }

  /**
   * Files that do not match their manifest are usually still arriving. Ones
   * that go on not matching are something else — a checkout that rewrote
   * them, a hand edit — and sync stands still on both sides until someone
   * acts, so past `tornErrorMs` it is an error and the person hears it once.
   */
  private tornProblem(dir: string): { state: SyncState; detail: string } {
    const now = Date.now();
    let seen = this.torn.get(dir);
    if (!seen) this.torn.set(dir, (seen = { since: now, told: false }));
    if (now - seen.since < this.config.tornErrorMs) return { state: "syncing", detail: "The folder is still being written or synced" };
    const minutes = Math.max(1, Math.round((now - seen.since) / 60_000));
    const w = STORAGE_WORDS(localeOf(this.home));
    const detail = w("tornDetail", { minutes, dir });
    if (!seen.told) {
      seen.told = true;
      const entry = this.hub.catalog.projects().find((e) => e.dir === dir);
      this.home.logger.warn(`storage: ${entry?.id ?? dir}: the files in ${dir} have not matched their manifest for ${minutes} min; nothing is read from or written to the folder until they do`);
      this.home.get("alerts")?.notify({ title: w("tornTitle", { name: entry?.name ?? path.basename(dir) }), body: detail });
      if (entry) this.notify(entry.id);
    }
    return { state: "error", detail };
  }

  /** A folder left alone because it does not read: said in the log once per reason, never silently. */
  private gaveUp(projectId: string, what: string, problem: { state: SyncState; detail: string }): false {
    const why = `${what}: ${problem.state} — ${problem.detail}`;
    if (this.gaveUpWhy.get(projectId) !== why) {
      this.gaveUpWhy.set(projectId, why);
      const line = `storage: ${projectId}: folder ${why}`;
      if (problem.state === "error") this.home.logger.warn(line);
      else this.home.logger.info(line);
    }
    return false;
  }

  /** The folder's logs as they stand, cheaply: whether another machine's history arrived since they were last read. */
  private logStamp(dir: string): string {
    const logs = path.join(dir, ARTIFACT_DIR, LOG_DIR);
    let names: string[] = [];
    try {
      names = fs.readdirSync(logs).filter((name) => name.endsWith(".jsonl")).sort();
    } catch {
      return "";
    }
    return names.map((name) => {
      const stat = fs.statSync(path.join(logs, name), { throwIfNoEntry: false });
      return stat ? `${name}\0${stat.size}\0${stat.mtimeMs}` : name;
    }).join("\n");
  }

  /** Another machine's history, taken in whenever its log moved, whether or not the project's state did. */
  private takeForeignLogs(projectId: string, dir: string): void {
    const stamp = this.logStamp(dir);
    if (this.logsSeen.get(dir) === stamp) return;
    this.importForeignLogs(projectId, dir);
    this.logsSeen.set(dir, stamp);
  }

  private importForeignLogs(projectId: string, dir: string): number {
    const own = this.hub.deviceId;
    let imported = 0;
    for (const log of readLogs(dir)) {
      if (log.device === own) continue;
      imported += this.oplog.importForeign(projectId, log.ops.flatMap((op) => this.foreignOp(op)));
    }
    return imported;
  }

  private foreignOp(op: LogLine) {
    const id = parseOpId(op.id);
    if (!id) return [];
    return [
      {
        device: id.device,
        deviceSeq: id.seq,
        entity: op.entity as "item" | "board" | "view",
        entityId: op.entityId,
        op: op.op as "create" | "update" | "delete" | "purge" | "rank",
        baseVersion: op.base,
        by: op.by as "human",
        at: op.at,
        runId: op.runId ?? null,
        patch: op.patch
      }
    ];
  }

  /**
   * Take in a folder that moved: replace the cache when it has nothing
   * unpublished, merge when both moved. Reads the catalog afresh — a publish
   * may have landed while the caller awaited git — and runs in one tick, so no
   * write slips in between the export it compares and the import.
   */
  private absorbFolder(projectId: string): void {
    const entry = this.mustEntry(projectId);
    if (!entry.dir || this.isTheirs(projectId)) return;
    // The folder unchanged since it was last read, and holding what was published: nothing to take, nothing to parse.
    const known = this.folderDigest(entry.dir);
    // The state as published, but another machine's log may have moved (a merge's notes, say): its history comes in all the same.
    if (!known.problem && known.digest !== null && known.digest === entry.lastPublishedDigest) {
      this.keep(projectId, "landing", undefined);
      return this.takeForeignLogs(projectId, entry.dir);
    }
    const { state, problem } = this.readFolder(entry.dir);
    if (problem) this.gaveUp(projectId, "not read", problem);
    if (!state) return;
    if (projectIdOf(state) !== projectId) throw new ForeignProjectError(projectId, projectIdOf(state));
    const onDisk = state.manifest.snapshot?.digest ?? digestState(state);
    if (onDisk === entry.lastPublishedDigest) return this.takeForeignLogs(projectId, entry.dir);
    const local = this.localDigest(projectId, entry);
    const cut = this.cutOff(projectId, onDisk);
    const base = cut ? cut.base : this.loadCommon(projectId);
    const travels = this.settled(entry, state, () => base ?? this.unreadHere(projectId));
    // Of what only others ticked, the digest does not tell whether it changed here; nor what the remote has yet to get, where a merge was cut off.
    if (!cut && local === entry.lastPublishedDigest && !(base && travels.awaiting.length)) {
      this.importInto(projectId, entry, state, state, travels);
      // What was unticked since is still there.
      if (listOf(broughtForward(state).manifest).some((ns) => travels.ticks[ns]?.on === false)) this.schedule(projectId);
    } else {
      this.mergeWith(projectId, entry, base, state, readLogs(entry.dir), travels);
      // The merge lives in the cache only; the folder catches up on the usual write schedule.
      this.schedule(projectId);
    }
  }

  /**
   * Replace the cache with `state`. `base` is what the folder holds — the state
   * itself after a plain import, the folder's older snapshot after a merge — and
   * becomes what the next refresh compares the folder against (`stands`, where the folder holds something else). `placed` is recorded with it, in the same write.
   */
  private importInto(projectId: string, entry: CatalogProject, state: ProjectState, base: ProjectState, placed: Partial<CatalogProject> & Settled, stands: Stands = { state: base, digest: digestOf(base) }, carried: ProjectState["plugins"] = {}): void {
    const registrations = (this.ctx.db as Db).registrations("project");
    // What a public remote must not get, or was unticked, is not taken from it either, whatever its manifest lists: this machine's copy stands.
    const kept = (ns: string, table: string) => (placed.ticks[ns]?.on !== false && this.allowedExports([ns], entry.visibility).length > 0) || !this.declared(ns) || this.declared(ns)!.always.includes(table);
    // A merge's sides were brought forward before it.
    const { plugins } = base === state ? lessEmptied(broughtForward(state, this.loadCommon(projectId)), placed.exports) : state;
    const taken = { ...state, plugins: Object.fromEntries(Object.entries(plugins ?? {}).map(([ns, byTable]) => [ns, Object.fromEntries(Object.entries(byTable).filter(([table]) => kept(ns, table)))])) };
    const always = (ns: string) => registrations.some((r) => r.namespace === ns && Object.values(r.tables).some((t) => t.export && t.export.always));
    // A merge has this machine's rows in it already.
    const additive = base === state ? Object.keys(taken.plugins).filter((ns) => !entry.exports.includes(ns) && !always(ns)) : [];
    // Both or neither: a log that cannot be taken in must not leave the folder's rows here.
    this.db(projectId).transaction(() => {
      const was = knownOf(this.db(projectId));
      importState(this.db(projectId), taken, { registrations, additive });
      this.noteTaken(projectId, was, base, state);
      if (entry.dir) this.importForeignLogs(projectId, entry.dir);
    });
    if (entry.dir) this.logsSeen.set(entry.dir, this.logStamp(entry.dir));
    const unheard = base === state ? this.unheard(projectId, entry, state) : {};
    this.keepUnread(projectId, stands.state, taken, base === state ? unheard : taken.plugins, placed, carried);
    const patch: Partial<CatalogProject> = { lastPublishedDigest: stands.digest, lastSyncAt: Date.now(), name: String(state.manifest.project.name ?? entry.name), keyPrefix: String(state.manifest.project.key_prefix ?? entry.keyPrefix) };
    patch.unimported = union(this.unimportedOf(state), Object.keys(unheard)).sort();
    patch.withheld = union(this.stillWithheld(entry, state), this.lackedBy(projectId, base));
    // The folder's own log now holds every row of ours up to here.
    patch.lastLoggedSeq = this.lastSeq(projectId);
    this.nowTravels(projectId, { ...patch, ...placed }, taken.plugins);
    // Last: stopped before, the merge is made once more, which comes to the same.
    this.keep(projectId, "landing", undefined);
    this.home.emit("storage/imported", projectId);
    this.home.emit("projects/changed", projectId);
    this.notify(projectId);
    this.home.get("ipc")?.send("projects.changed");
  }

  /**
   * The tables that always travel which a snapshot says nothing of, and whose last news waits in the published copy for
   * their plugin to come back: that news stands.
   */
  private unheard(projectId: string, entry: CatalogProject, state: ProjectState): ProjectState["plugins"] {
    const waiting = entry.unimported.filter((ns) => !this.loaded(ns));
    const last = waiting.length ? this.publishedRows(projectId) : {};
    const kept: ProjectState["plugins"] = {};
    for (const key of this.alwaysTravel()) {
      const [ns, table] = key.split("/") as [string, string];
      if (waiting.includes(ns) && !rowsOf(state, key) && last[ns]?.[table]) (kept[ns] ??= {})[table] = last[ns][table];
    }
    return kept;
  }

  /** The folder's state is the published copy from here on, but for what a merge made of the data no plugin here reads and of what is `carried` for others: that is nowhere else. With no folder to go by, all of it is kept, less what is only this machine's. */
  private keepUnread(projectId: string, folder: ProjectState | null, all: ProjectState, merged: ProjectState["plugins"], { ticks, awaiting }: Settled, carried: ProjectState["plugins"]): void {
    if (!folder) {
      const waits = this.waiting(projectId, awaiting);
      const held = { ...all, plugins: laidOver(tablesOf(all.plugins, (ns, table) => !waits(ns, table)), carried) };
      this.writePublished(projectId, { ...held, manifest: { ...all.manifest, snapshot: { at: Date.now(), checkpoint: {}, ...all.manifest.snapshot, digest: digestState(held) } } });
      return this.setCommon(projectId, null);
    }
    const unread = Object.fromEntries(Object.entries(merged).filter(([ns, byTable]) => !this.loaded(ns) && Object.keys(byTable).length && (this.declared(ns) || ticks[ns]?.on !== false)));
    const held = { ...folder, plugins: laidOver(folder.plugins, unread, carried) };
    const digest = digestState(held);
    if (digest === digestState(folder)) return this.savePublished(projectId, folder);
    this.writePublished(projectId, { ...held, manifest: { ...folder.manifest, snapshot: { ...folder.manifest.snapshot!, digest } } });
    this.setCommon(projectId, folder);
  }

  /** The tables a snapshot just taken in says nothing of, and that nothing is known of here either. */
  private lackedBy(projectId: string, state: ProjectState): string[] {
    return this.unknown(projectId, union(state.missing ?? [], this.alwaysTravel().filter((key) => !rowsOf(state, key))));
  }

  /** A withheld table the snapshot carries is known here once that is taken in; the others go on being withheld. */
  private stillWithheld(entry: CatalogProject, state: ProjectState): string[] {
    return entry.withheld.filter((key) => !rowsOf(state, key));
  }

  /**
   * Take what the folder has when it moved and we did not. When both moved the
   * merge (Phase C) settles it; until then the state is reported as diverged
   * and nothing is overwritten.
   */
  async refresh(projectId: string): Promise<StorageStatus> {
    if (!this.entry(projectId)?.dir) return this.remember(projectId, LOCAL);
    // Asking the remote where it stands takes no turn: a write waiting behind this one need not wait for that too.
    await this.inTurn(projectId, () => this.refreshInTurn(projectId));
    return this.statusFor(projectId);
  }

  private async refreshInTurn(projectId: string): Promise<void> {
    await this.takeNews(projectId);
    const dir = this.entry(projectId)?.dir;
    if (dir && this.copyWriters.size && !this.heldUp.has(projectId) && !this.isTheirs(projectId) && hasArtifact(dir) && !this.linkProblem(dir) && this.reads(projectId, dir)) this.eachWriter(projectId, (writer) => writer.look(projectId, this.copies(projectId, writer)));
  }

  /** One plugin that fails keeps neither the others nor the project from being read and written. */
  private eachWriter(projectId: string, run: (writer: CopyWriter) => void): void {
    for (const writer of this.copyWriters.values()) {
      try {
        run(writer);
      } catch (error) {
        this.warn(projectId, error);
      }
    }
  }

  /** What the plugins want changed among their files, asked before the export: they may write rows of it. */
  private copiesToWrite(projectId: string, dir: string): Map<string, string | null> {
    const changes = new Map<string, string | null>();
    if (!this.linkProblem(dir)) this.eachWriter(projectId, (writer) => writer.write(projectId, this.copies(projectId, writer)).forEach((text, rel) => writer.owns(rel) && changes.set(rel, text)));
    return changes;
  }

  /** A plugin's files and rows at a commit. */
  private async copiesAt(g: GitFolder, commit: string | null, writer: CopyWriter): Promise<FoundCopies> {
    if (!commit) return noCopies();
    const found = new Map<string, string>();
    const top = belowArtifact("");
    const rels = (await Promise.all(writer.under.map((rel) => g.listAt(commit, belowArtifact(rel))))).flat().filter((rel) => rel.startsWith(top) && writer.owns(rel.slice(top.length)));
    const beside = snapshotFiles(writer).map(belowArtifact);
    for (const [rel, text] of await g.showMany(commit, [...rels, ...beside].map((rel) => `./${rel}`))) if (text !== null) found.set(rel.slice(2 + top.length), text);
    // Decoded as well as it can be; what was no text is not to be taken for one.
    const torn = [...found].filter(([rel, text]) => writer.owns(rel) && text.includes("\ufffd")).map(([rel]) => rel);
    for (const rel of torn) found.delete(rel);
    try {
      const place = placeOf(writer, found);
      return { ...place, unread: [...place.unread, ...torn] };
    } catch {
      // Marks were left among the rows: what the files say is told without them.
      const place = placeOf(writer, new Map([...found].filter(([rel]) => writer.owns(rel))));
      return { ...place, unread: [...place.unread, ...torn] };
    }
  }

  private async takeNews(projectId: string): Promise<void> {
    const entry = this.entry(projectId);
    if (!entry?.dir || !fs.existsSync(entry.dir)) return;
    // Before git too: what it brings would land in place of the link, or beside it, and leave the rest missing.
    const linked = this.linkProblem(entry.dir);
    if (linked) return void this.gaveUp(projectId, "not read", linked);
    await this.settleFolder(entry.dir);
    // What does not read may be mended by what the remote has: that is still fetched, and nothing else done.
    const known = await this.takeStock(projectId, entry.dir);
    if (!known && this.heldUp.has(projectId)) return;
    // Taking the folder in counts every line of ours as logged.
    if (hasArtifact(entry.dir)) this.appendTail(projectId);
    if (await this.cutShort(projectId, entry.dir)) await this.writeOut(projectId, "restore");
    const own = entry.git === "dedicated" && entry.remote ? await this.ownBy(entry, entry.dir) : null;
    if (own) {
      const remote = await this.remoteOf(entry);
      if (remote) {
        const g = this.git(entry.dir);
        if (!own.whole) await g.keepRemote(remote.url);
        const recorder = this.recorders.get(projectId);
        recorder?.locate({ remote: remote.url, branch: remote.branch });
        if ((await this.askRemote(entry.dir, remote.branch, "act", recorder)) === "exists") {
          const counts = await g.aheadBehind(remote.branch);
          // What is private here must not be replaced from a repository anyone may write to by now.
          if (counts && counts.behind > 0 && this.doubted(projectId)) await this.checkVisibility(projectId);
          if (counts && counts.behind > 0 && !this.doubted(projectId)) {
            recorder?.step("merging");
            // Before the commit below, which would conclude a merge the person is still at.
            await this.orSay(projectId, remote.branch, () => g.refuseUnderWay());
            // Taken in and committed first: what changed in the folder, or our own snapshot written while nothing was committed here, would stand in a fast-forward's way.
            if (known) this.absorbFolder(projectId);
            if (!known || !this.inStep(projectId)) {
              // What does not read may be mended there. Git leaves what is not committed here.
              if (counts.ahead > 0) return;
              return this.goOn(projectId, g, remote.branch);
            }
            // What an early version kept from git goes into that commit too, rather than lie beside what comes in.
            if (hidesFromGit(entry.dir)) {
              const stands = await this.standing(entry.dir);
              if (this.isTheirs(projectId)) return;
              const { state: whole } = this.readFolder(entry.dir);
              if (whole?.manifest.snapshot && whole.plugins.files?.plugin_files_remotes) {
                // With a manifest that counts it, and the rows as they are written now: without that rule, nothing would show any more why the two differ.
                const digest = (whole.manifest.snapshot.digest = digestState(whole));
                await this.changing(projectId, entry.dir, stands, () => writeArtifact(entry.dir!, whole, { mcpUrl: this.mcpUrl(projectId) }));
                this.goBy(projectId, whole, digest);
              } else refreshSupportFiles(entry.dir, { mcpUrl: this.mcpUrl(projectId) });
            }
            if (counts.ahead === 0 && (await this.commit(projectId, g, `${COMMIT_PREFIX}catch-up`))) counts.ahead = 1;
            if (counts.ahead > 0) {
              await this.mergeRemote(projectId, g, remote.branch);
              return;
            }
            await this.goOn(projectId, g, remote.branch);
          }
        }
      }
    }
    if (known) this.absorbFolder(projectId);
  }

  // ── merging ──────────────────────────────────────────────────────────────────

  /** Goes on to where the remote is, which has all of ours, and takes in what that brought. */
  private async goOn(projectId: string, g: GitFolder, branch: string): Promise<void> {
    await this.orSay(projectId, branch, async () => {
      const { landing } = await this.incoming(projectId, g, branch, true);
      await this.changing(projectId, g.dir, standsAt(g.dir, landing.head), () => g.land(landing));
    });
    // They may have merged by hand too: what came is looked through as what a person brought here is.
    await this.settleFolder(g.dir);
    await this.takeStock(projectId, g.dir);
  }

  /** The folder reads, and holds what this machine last read or wrote there: changing it loses nothing. */
  private inStep(projectId: string): boolean {
    const { dir, lastPublishedDigest } = this.mustEntry(projectId);
    const { digest, problem } = this.folderDigest(dir!);
    return !problem && digest === lastPublishedDigest;
  }

  private reads(projectId: string, dir: string): boolean {
    return !this.folderDigest(dir).problem && !this.lost(this.mustEntry(projectId));
  }

  // ── a folder Tomrade was stopped while changing ──────────────────────────────

  private notes = new Map<string, string>();

  /** A line about the folder that outlives a stop, beside the cache; in memory where that is. */
  private noteFile(projectId: string, name: Note): string | null {
    const published = this.publishedDir(projectId);
    return published && path.join(path.dirname(published), name);
  }

  private note(projectId: string, name: Note, text: string | null): void {
    const file = this.noteFile(projectId, name);
    if (text === null) {
      this.notes.delete(`${projectId}/${name}`);
      if (file) fs.rmSync(file, { force: true });
    } else if (file) writeFileAtomic(file, text);
    else this.notes.set(`${projectId}/${name}`, text);
  }

  private noted(projectId: string, name: Note): string | undefined {
    const file = this.noteFile(projectId, name);
    if (!file) return this.notes.get(`${projectId}/${name}`);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  private noteChanging(projectId: string, stands: string | null): void {
    this.note(projectId, "changing", stands);
  }

  /** The folder and its last commit; null without git to ask, where the folder is written all the same. */
  private standing(dir: string): Promise<string | null> {
    return this.git(dir).headOrNone().then((head) => standsAt(dir, head), (error) => {
      if (error instanceof GitMissingError) return null;
      throw error;
    });
  }

  /**
   * Runs what changes the snapshot in the folder. A note of that lies beside the cache until the folder reads again, but
   * none is made of one that did not read before: that is not Tomrade's doing.
   */
  private async changing(projectId: string, dir: string, stands: string | null, run: () => unknown): Promise<void> {
    if (stands !== null && this.reads(projectId, dir)) this.noteChanging(projectId, stands);
    try {
      await run();
    } catch (error) {
      // These two are thrown before anything is touched.
      if (error instanceof InTheWayError || error instanceof UnderWayError || this.reads(projectId, dir)) this.noteChanging(projectId, null);
      throw error;
    }
    this.noteChanging(projectId, null);
  }

  /** Whether the folder does not read because Tomrade itself was stopped while it changed it. It was in step before that, so the cache has all it held. */
  private async cutShort(projectId: string, dir: string): Promise<boolean> {
    const noted = this.noted(projectId, "changing");
    if (noted === undefined) return false;
    if (this.reads(projectId, dir)) {
      this.noteChanging(projectId, null);
      return false;
    }
    const g = this.git(dir);
    // While a git operation of the person's is open, what lies there is theirs to settle.
    return noted === standsAt(dir, await g.headOrNone()) && g.refuseUnderWay().then(() => true, () => false);
  }

  /** A file of the snapshot that the commit just made lacks. It may be ignored to keep it here, so it is not committed all the same. */
  private async leftOut(g: GitFolder): Promise<LeftOutError | null> {
    const manifest = `${ARTIFACT_DIR}/${MANIFEST}`;
    const left = (await g.untracked(manifest, `${ARTIFACT_DIR}/${STATE_DIR}`, `${ARTIFACT_DIR}/${PLUGINS_DIR}`)).find((rel) => rel === manifest || rel.endsWith(".jsonl"));
    return left ? new LeftOutError(left) : null;
  }

  /** Whether the snapshot at a commit is whole: none there, or one that lacks something, is not. */
  private async readsAt(g: GitFolder, commit: string): Promise<boolean> {
    try {
      return parseArtifact(await g.filesAt(commit, ARTIFACT_DIR), commit, COMMITTED) !== null;
    } catch (error) {
      if (isSpoilt(error)) return false;
      throw error;
    }
  }

  /** Nobody else could read a snapshot that lacks a file its manifest counts, so it is not pushed. One that lacks an empty file reads. */
  private async heldByLeftOut(projectId: string, g: GitFolder): Promise<boolean> {
    const left = await this.leftOut(g);
    if (!left || (await this.readsAt(g, "HEAD"))) return false;
    this.pushFailed.set(projectId, { state: "error", detail: this.why(left) });
    this.notify(projectId);
    return true;
  }

  /**
   * Nothing goes on top of what others pushed and nobody can read: what came with it would be gone there without a word.
   * Whoever sent it can make it whole. Asked once all that waits may go, as a push by hand is the other way on.
   */
  private async heldByUnread(projectId: string, g: GitFolder, branch: string, tip: string): Promise<boolean> {
    const sent = await g.sentFrom(branch);
    if (!sent || (await this.toldAt(g, tip, sent))) return false;
    this.pushFailed.set(projectId, { state: "error", detail: STORAGE_WORDS(localeOf(this.home))("unreadRemote", { where: `origin/${branch}`, dir: g.dir, branch }) });
    this.notify(projectId);
    return true;
  }

  /** Whether nothing that came with a commit is unknown here: it is `known`, it reads, or it is a merge of such that somebody did by hand. */
  private async toldAt(g: GitFolder, commit: string, known: Set<string>): Promise<boolean> {
    if (known.has(commit)) return true;
    const has = (await g.listAt(commit, ARTIFACT_DIR)).includes(`${ARTIFACT_DIR}/${MANIFEST}`);
    if (has && !(await this.readsAt(g, commit))) {
      const about = await g.commitAt(commit);
      if (!about || about.parents.length < 2 || about.subject.startsWith(COMMIT_PREFIX)) return false;
      for (const parent of about.parents) if (!(await this.toldAt(g, parent, known))) return false;
    }
    known.add(commit);
    return true;
  }

  /**
   * What taking the remote's commit in comes to. The commit is named once: another fetch may move the branch while it is
   * read, and what lands must be what was looked through. `base` is the last commit both sides had.
   */
  private async incoming(projectId: string, g: GitFolder, branch: string, forward: boolean): Promise<{ landing: Landing; base: string | null }> {
    await g.refuseUnderWay();
    const tip = await g.tip(branch);
    if (!tip) throw new Error(`origin/${branch} is not there any more`);
    await this.refuseLinksAt(g, tip, `origin/${branch}`);
    // Committed, what was written here is merged with theirs rather than in its way.
    if (!forward) {
      await this.commit(projectId, g, `${COMMIT_PREFIX}catch-up`);
      // Git would leave it beside theirs, where neither reads.
      const left = await this.leftOut(g);
      if (left) throw left;
    }
    // After it: concluding a merge of our own, the data of which is in here already, moves the last common commit on.
    const base = await g.mergeBase(tip);
    // Their snapshot whole, not what git makes of the two: the folder reads at any moment, and what it holds is told by its digest.
    const has = forward || (await g.listAt(tip, ARTIFACT_DIR)).includes(`${ARTIFACT_DIR}/${MANIFEST}`);
    // In another spelling it is no part of what was read there, though some disks would put it in the same folder.
    // A plugin's copies are written anew from the merged rows; until then ours stand, not a mix of the two that nobody wrote.
    const top = belowArtifact("");
    const copy = (rel: string) => has && rel.startsWith(top) && [...this.copyWriters.values()].some((writer) => writer.owns(rel.slice(top.length)));
    const landing = await g.plan(tip, forward, { side: (rel) => (isSnapshotPath(folded(rel)) ? (has && isSnapshotPath(rel) ? "theirs" : "ours") : copy(rel) ? "ours" : null) });
    const own = landing.changes.find((c) => c.kind === "link" && isOwnPath(c.path));
    if (own) throw new Error(STORAGE_WORDS(localeOf(this.home))("linkedRemote", { at: own.path, where: `origin/${branch}` }));
    return { landing, base };
  }

  /** Runs what takes the remote in; why it could not be is kept for the status, in the person's words. */
  private async orSay<T>(projectId: string, branch: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const said = this.inWords(error, `origin/${branch}`);
      this.gitFailed.set(projectId, errorMessage(said));
      this.notify(projectId);
      throw said;
    }
  }

  /** Throws when a commit has a link where Tomrade keeps its data, which would be written through, or no folder there. */
  private async refuseLinksAt(g: GitFolder, commit: string, where: string): Promise<void> {
    const w = STORAGE_WORDS(localeOf(this.home));
    for (const entry of await g.entriesAt(commit, (name) => folded(name) === ARTIFACT_DIR)) {
      if (entry.link && isOwnPath(entry.path)) throw new Error(w("linkedRemote", { at: entry.path, where }));
      if (folded(entry.path) === ARTIFACT_DIR) throw new Error(w("overFiles", { at: entry.path, where }));
    }
  }

  /**
   * Both we and the remote committed: settled with the last commit both had as the base, and recorded as a merge.
   *
   * Cache, folder and git cannot change as one, so each step leaves what Tomrade meets every day: a folder that holds
   * something else than the published copy (`absorbFolder` merges it, by the base kept as `landing`), then a cache that is ahead of the
   * folder (the next publish writes it, and concludes the merge). Whatever stops it in between needs no undoing, and
   * nothing else has to know. False when the folder is not Tomrade's to change just now.
   */
  private async mergeRemote(projectId: string, g: GitFolder, branch: string): Promise<boolean> {
    if (!this.inStep(projectId)) return false;
    // Looked through whole before anything is changed. Histories that share nothing have no last common state: what this
    // machine last wrote was never there, and as the base it would make everything the remote lacks read as deleted there.
    const { landing, base: baseCommit } = await this.orSay(projectId, branch, () => this.incoming(projectId, g, branch, false));
    const publish = async () => {
      const wrote = await this.writeOut(projectId, "merge");
      await this.published(projectId, wrote);
      return wrote;
    };
    // All of it is here already: committing what lay in the folder concluded the merge that brought it.
    if (baseCommit === landing.theirs) return publish();
    const said = this.reader(projectId, g);
    const [common, news] = [await said(baseCommit), await this.newTo(g, landing.head, await said(landing.theirs))];
    const base = common?.state ?? null;
    // Merged by hand on the way there, say: the files that land are not what counts.
    const byHand = news?.at === null ? news : null;
    const theirs = await g.filesAt(landing.theirs, ARTIFACT_DIR).then((files) => parseArtifact(files, `origin/${branch}`, COMMITTED)).catch((error: unknown) => {
      if (!byHand || !isSpoilt(error)) throw error;
      return null;
    });
    if (theirs && projectIdOf(theirs) !== projectId) throw new ForeignProjectError(projectId, projectIdOf(theirs));
    const theirLogs = theirs ? await this.logsAt(g, landing.theirs) : [];
    const sides = new Map<string, CopySides>();
    if (theirs || byHand) {
      for (const writer of this.copyWriters.values()) {
        const [common, ours, others] = await Promise.all([baseCommit, landing.head, landing.theirs].map((commit) => this.copiesAt(g, commit, writer)));
        sides.set(writer.id, { base: common!, ours: ours!, theirs: others! });
      }
    }
    if (!this.inStep(projectId) || this.isTheirs(projectId)) return false;
    // Taken in only after the landing, which what that writes would stand in the way of; stopped in between, it is still owed.
    if (byHand) this.note(projectId, "owed", landing.theirs);
    const land = () => this.orSay(projectId, branch, () => this.changing(projectId, g.dir, standsAt(g.dir, landing.head), () => g.land(landing)));
    const landCopies = async () => {
      this.eachWriter(projectId, (writer) => sides.has(writer.id) && writer.merging(projectId, sides.get(writer.id)!));
      await land().catch((error: unknown) => {
        this.eachWriter(projectId, (writer) => sides.has(writer.id) && writer.merging(projectId, null));
        // Nothing came of it: the folder holds what this machine last wrote, as before.
        if (this.inStep(projectId)) this.keep(projectId, "landing", undefined);
        throw error;
      });
    };
    // A remote with commits but no project (a README from "initialize this repository", say) has only its history joined.
    if (byHand) {
      if (theirs) this.keep(projectId, "landing", theirs);
      await landCopies();
      if (!theirs) this.noteChanging(projectId, standsAt(g.dir, landing.head));
    } else if (!theirs) await land();
    else {
      const settled = () => [this.mustEntry(projectId), this.settled(this.mustEntry(projectId), theirs, () => base ?? this.unreadHere(projectId))] as const;
      const [entry, placed] = settled();
      // What cannot be made one is told before anything is changed.
      this.merging(projectId, entry, base, theirs, theirLogs, placed, true);
      // What this machine and the folder have in common stays as it is until the merge is made. Only where that is cut off is this one asked for.
      this.keep(projectId, "landing", base);
      await landCopies();
      this.mergeWith(projectId, settled()[0], base, theirs, theirLogs, settled()[1]);
    }
    if (byHand && !this.isTheirs(projectId)) {
      this.takeSaid(projectId, byHand, common);
      this.note(projectId, "owed", null);
    }
    return publish();
  }

  private async logsAt(g: GitFolder, commit: string): Promise<DeviceLog[]> {
    const bodies = await g.showMany(commit, (await g.listAt(commit, path.join(ARTIFACT_DIR, LOG_DIR))).filter((rel) => rel.endsWith(".jsonl")));
    return [...bodies].flatMap(([rel, body]) => (body === null ? [] : [{ device: path.basename(rel, ".jsonl"), ops: parseLog(body) }]));
  }

  // ── what a person does here with git ─────────────────────────────────────────

  /** Projects whose folder was left to a person at git since it was last looked through. */
  private heldUp = new Set<string>();

  private noteRead(projectId: string, dir: string, head: string): void {
    this.note(projectId, "read", head ? standsAt(dir, head) : null);
  }

  /** The last commit all of which the cache has; null before the first one in this folder. */
  private readUpTo(projectId: string, dir: string): string | null {
    const [head, ...at] = (this.noted(projectId, "read") ?? "").split(" ");
    return head && at.join(" ") === dir ? head : null;
  }

  /** Whether the folder is a person's to settle. Asked right before each touch, with no wait in between: they may begin while Tomrade waits for something else. */
  private isTheirs(projectId: string): boolean {
    const entry = this.entry(projectId);
    if (entry?.git !== "dedicated" || !entry.dir || !underWayIn(entry.dir)) return false;
    this.heldUp.add(projectId);
    return true;
  }

  /**
   * Called before the project's own repository is read or written, and once HEAD has moved. False while a person's merge,
   * rebase or the like is not finished there: the folder is theirs then, and what changes here waits in the cache. Once
   * it is over, git's word on what is merged says nothing about the data: whoever settled the files by hand may have
   * dropped either side's. So what counts is which commit the cache has taken in, and what others' Tomrade wrote since is
   * taken from its commits. False as well where that cannot be told yet, and then it is told again the next time.
   */
  private async takeStock(projectId: string, dir: string, news: "all" | "not in the folder" = "all"): Promise<boolean> {
    const entry = this.mustEntry(projectId);
    if (entry.git !== "dedicated") {
      this.heldUp.delete(projectId);
      return true;
    }
    const g = this.git(dir);
    let head: string;
    try {
      if (!(await this.ownBy(entry, dir))) return true;
      const held = await this.personAt(dir);
      if (held) {
        this.heldUp.add(projectId);
        // The first look at this folder: what it was before they began is all that can be said to be known here.
        if (this.readUpTo(projectId, dir) === null) this.noteRead(projectId, dir, await g.headBefore());
        return this.gaveUp(projectId, "left alone", held);
      }
      head = await g.headOrNone();
    } catch (error) {
      if (error instanceof GitMissingError) return true;
      throw error;
    }
    const read = this.readUpTo(projectId, dir);
    const moved = read !== null && read !== head;
    if (hasArtifact(dir) && (moved || this.heldUp.has(projectId))) {
      if (this.isTheirs(projectId)) return false;
      this.mend(projectId, dir, []);
      this.heldUp.delete(projectId);
    }
    const owed = this.noted(projectId, "owed");
    if (owed) {
      const since = read ?? head;
      const said = this.reader(projectId, g);
      const [news, base] = [await this.newTo(g, since, await said(owed)), await said(await g.mergeBase(owed, since))];
      if (this.isTheirs(projectId)) return false;
      if (news) this.takeSaid(projectId, news, base);
      this.note(projectId, "owed", null);
      this.schedule(projectId);
    }
    if (moved) {
      try {
        const problem = await this.takeFromCommits(projectId, g, read, head, news);
        if (problem === "in the folder") return true;
        if (problem) return this.gaveUp(projectId, "not read", problem);
      } catch (error) {
        const said = this.inWords(error);
        this.gitFailed.set(projectId, errorMessage(said));
        this.notify(projectId);
        throw said;
      }
    }
    if (read !== head) this.noteRead(projectId, dir, head);
    return true;
  }

  /** Takes in what HEAD has and `read` did not: whatever stops this, it can be done again. What keeps it from that is returned. */
  private async takeFromCommits(projectId: string, g: GitFolder, read: string, head: string, which: "all" | "not in the folder"): Promise<{ state: SyncState; detail: string } | "in the folder" | null> {
    const { dir } = g;
    const moved = { state: "error", detail: STORAGE_WORDS(localeOf(this.home))("movedMeanwhile") } as const;
    // Of a newer build, say. What the remote has may mend it.
    const first = hasArtifact(dir) ? this.folderDigest(dir).problem : undefined;
    if (first && !this.isSpoilt(dir)) return first;
    const gone = !(await g.commitAt(read));
    // Back at an older commit: that is a change like any other.
    const onto = gone || !head ? head || null : await this.movedOnto(projectId, g, head, read);
    const back = !onto || (!gone && (await g.follows(onto, read)));
    let news: Said | null = null;
    let base: Said | null = null;
    let committed: ProjectState | null = null;
    if (!gone && !back) {
      const said = this.reader(projectId, g);
      try {
        [news, base, committed] = [await this.newTo(g, read, await said(onto)), await said(await g.mergeBase(onto, read)), await this.snapshotAt(projectId, g, head)];
      } catch (error) {
        if (!(error instanceof NewerSchemaError)) throw error;
        return { state: "error", detail: this.why(error) };
      }
    }
    const onward = !news || (news.at !== null && (await g.follows(read, news.at)));
    const changed = !!news?.at && (await g.idAt(news.at, ARTIFACT_DIR)) !== (await g.idAt(read, ARTIFACT_DIR));
    const files = head ? await g.filesAt(head, ARTIFACT_DIR) : null;
    // From here on nothing waits.
    if (this.isTheirs(projectId)) return moved;
    if (!hasArtifact(dir)) {
      if (news) this.takeSaid(projectId, news, base);
      return null;
    }
    const { digest, problem } = this.folderDigest(dir);
    // HEAD can move without the files (`git reset`), and Tomrade can have written over what came with it.
    const stayed = !problem && digest === this.mustEntry(projectId).lastPublishedDigest;
    if (onward && !(stayed && changed && !sameSnapshot(files!, dir))) {
      // Nothing of ours was in the way, so the folder has what the commits have, and what a person changed after them: theirs to mend where it does not read.
      if (problem) {
        if (onto === head || !files || !sameSnapshot(files, dir)) return problem;
        this.noteChanging(projectId, standsAt(dir, head));
        this.schedule(projectId);
        return null;
      }
      if (which !== "all") return "in the folder";
      // What this machine never sent would read as deleted by a history that does not know it.
      if (gone && !stayed) this.goBy(projectId, null, null);
      this.appendTail(projectId);
      this.absorbFolder(projectId);
      return this.inStep(projectId) ? null : (this.readFolder(dir).problem ?? moved);
    }
    if (problem) {
      // Somebody may still be at them.
      if (!files || !sameSnapshot(files, dir)) return problem;
      this.takeSaid(projectId, news!, base);
      this.noteChanging(projectId, standsAt(dir, head));
    } else {
      // What was changed in the folder since the commit is a change; what the commit itself has is what `news` tells.
      if (!stayed && committed && !sameSnapshot(files!, dir)) {
        this.goBy(projectId, committed, digestOf(committed));
        this.appendTail(projectId);
        this.absorbFolder(projectId);
      }
      const here = this.readFolder(dir).state!;
      this.takeSaid(projectId, news!, base, { state: here, digest });
    }
    // The cache has all of it now, whatever the folder holds: that is written over, not read as a change.
    this.schedule(projectId);
    return null;
  }

  /** The snapshot of a commit; null where it has none of this project, or one that does not read. */
  private async snapshotAt(projectId: string, g: GitFolder, commit: string, opts: ParseOptions = COMMITTED): Promise<ProjectState | null> {
    try {
      const state = parseArtifact(await g.filesAt(commit, ARTIFACT_DIR), commit, opts);
      return state && projectIdOf(state) === projectId ? state : null;
    } catch (error) {
      if (isSpoilt(error)) return null;
      throw error;
    }
  }

  /**
   * Tells what a commit says of the project; the same on every machine. It is taken at its word, but for a merge done by
   * hand: whoever settled the files may have dropped either side's, so what its parents say is merged again. One that
   * does not read says what its parents do.
   */
  private reader(projectId: string, g: GitFolder): (commit: string | null) => Promise<Said | null> {
    const known = new Map<string, Promise<Said | null>>();
    const files = new Map<string, Promise<Pick<Said, "state" | "logs"> | null>>();
    const said = (commit: string | null): Promise<Said | null> => {
      if (!commit) return Promise.resolve(null);
      let told = known.get(commit);
      if (!told) known.set(commit, (told = tell(commit)));
      return told;
    };
    const trees = new Map<string, Promise<string | null>>();
    const treeOf = (commit: string): Promise<string | null> => {
      const at = trees.get(commit) ?? g.idAt(commit, ARTIFACT_DIR);
      trees.set(commit, at);
      return at;
    };
    // Most commits of a repository that has more than the project's data leave that as it was.
    const inFiles = async (tree: string | null, commit: string): Promise<Said | null> => {
      if (tree === null) return null;
      let read = files.get(tree);
      if (!read) files.set(tree, (read = this.snapshotAt(projectId, g, commit).then(async (state) => state && { state, logs: await this.logsAt(g, commit) })));
      const each = await read;
      return each && { ...each, at: commit };
    };
    const tell = async (commit: string): Promise<Said | null> => {
      const about = await g.commitAt(commit);
      if (!about) return null;
      const tree = await treeOf(commit);
      const own: Said | null = await inFiles(tree, commit);
      if (about.parents.length < 2) return own ?? (tree === null ? null : said(about.parents[0] ?? null));
      if (own && about.subject.startsWith(COMMIT_PREFIX)) return own;
      const sides: { id: string; side: Said }[] = [];
      let settled = 0;
      for (const id of about.parents) {
        const at = await treeOf(id);
        const side = at === null ? null : await said(id);
        if (side) sides.push({ id, side });
        if (side?.at && at === tree) settled++;
      }
      // Nobody had anything to settle.
      if (own && settled === about.parents.length) return own;
      // Tomrade's merge under other words: whoever settles the files has one side's, and only what had them all counts more than any.
      const covers = (a: Said, b: Said) => Object.entries(countedIn(b.state)).every(([device, seq]) => (countedIn(a.state)[device] ?? 0) >= seq);
      if (own && sides.every(({ side }) => covers(own, side) && !covers(side, own))) return own;
      if (!sides.length) return own;
      let all = sides[0]!.side;
      for (const [n, { id, side }] of sides.entries()) {
        if (!n) continue;
        const base = await said(await g.mergeBase(sides[n - 1]!.id, id));
        try {
          all = this.joined(projectId, commit, base, all, side);
        } catch (error) {
          // What Tomrade cannot make one, the person did.
          if (own) return own;
          throw error;
        }
      }
      return { ...all, at: null };
    };
    return said;
  }

  /** Where `head` goes on from, less the commits on top that are ones of `read` put elsewhere: what those had is here, and what they lack may be what somebody dropped in moving them. */
  private async movedOnto(projectId: string, g: GitFolder, head: string, read: string): Promise<string | null> {
    const ours = await g.writtenIn(read, head);
    if (!ours.size) return head;
    const here = this.checkpointOf(projectId);
    const heldAt = (commit: string) => this.snapshotAt(projectId, g, commit).catch((error: unknown) => {
      // Whoever reads the commit itself says so.
      if (error instanceof NewerSchemaError) return null;
      throw error;
    });
    let at: string | null = head;
    let holds = await heldAt(head);
    while (at) {
      const about = await g.commitAt(at);
      if (!about?.moved || about.parents.length > 1 || !ours.has(about.written)) break;
      const parent: string | null = about.parents[0] ?? null;
      const under: ProjectState | null = parent ? await heldAt(parent) : null;
      // Another commit was squashed into it: what that one had is news.
      if (holds && Object.entries(countedIn(holds)).some(([device, seq]) => seq > Math.max(here[device] ?? 0, (under && countedIn(under)[device]) ?? 0))) break;
      [at, holds] = [parent, under];
    }
    return at;
  }

  /** Two that went apart after `base`, as one, which `merge` made of them. */
  private joined(projectId: string, merge: string, base: Said | null, a: Said, b: Said): Said {
    const checkpoint = base ? countedIn(base.state) : {};
    const ops = (logs: DeviceLog[]) => logs.flatMap((log) => opsAfter(log, checkpoint));
    const [last, ours, theirs] = [base && broughtForward(base.state), broughtForward(a.state, base?.state), broughtForward(b.state, base?.state)];
    const { merged, conflicts } = this.threeWay(projectId, last, ours, theirs, { ours: ops(a.logs), theirs: ops(b.logs) }, this.rulesFor(projectId, () => true));
    const ticks = laterTicks(recordedIn(ours.manifest) ?? {}, recordedIn(theirs.manifest) ?? {});
    const [mine, others] = [countedIn(ours), countedIn(theirs)];
    const top = Object.fromEntries(union(Object.keys(mine), Object.keys(others)).map((device) => [device, Math.max(mine[device] ?? 0, others[device] ?? 0)]));
    merged.manifest = { ...merged.manifest, exports: union(listOf(ours.manifest), listOf(theirs.manifest)), ...(Object.keys(ticks).length ? { ticks } : {}), snapshot: { ...merged.manifest.snapshot!, checkpoint: top } };
    const missing = (a.state.missing ?? []).filter((table) => b.state.missing?.includes(table));
    if (missing.length) merged.missing = missing;
    const lines = new Map<string, Map<string, LogLine>>();
    for (const { device, ops: each } of [...a.logs, ...b.logs]) for (const op of each) lines.set(device, (lines.get(device) ?? new Map<string, LogLine>()).set(op.id, op));
    return { state: merged, logs: [...lines].map(([device, each]) => ({ device, ops: [...each.values()] })), at: null, contested: [...(a.contested ?? []), ...(b.contested ?? []), ...contestedIn(conflicts).map((row) => ({ merge, row }))] };
  }

  /** What a commit says to a machine that has all of `here`: a merge that was in there has been asked about. */
  private async newTo(g: GitFolder, here: string | null, news: Said | null): Promise<Said | null> {
    if (!here || !news?.contested?.length) return news;
    const old = new Set<string>();
    for (const merge of new Set(news.contested.map((each) => each.merge))) if (await g.follows(merge, here)) old.add(merge);
    return { ...news, contested: news.contested.filter(({ merge }) => !old.has(merge)) };
  }

  /** Merges what commits say into the cache. `stands` is what the folder holds, by which its next change is told; as before where that did not change. */
  private takeSaid(projectId: string, { state, logs, contested = [] }: Said, base: Said | null, stands?: Stands): void {
    const { dir, lastPublishedDigest } = this.mustEntry(projectId);
    const cut = stands ? null : this.cutOff(projectId, this.folderDigest(dir!).digest);
    const held = stands ?? (cut ? { state: cut.base, digest: cut.base && digestOf(cut.base) } : { state: this.loadCommon(projectId), digest: lastPublishedDigest });
    if (hasArtifact(dir!)) this.mend(projectId, dir!, logs);
    this.appendTail(projectId);
    const entry = this.mustEntry(projectId);
    const placed = this.settled(entry, state, () => base?.state ?? null);
    const rows = contested.length ? this.asNow(projectId, entry, base, contested.map(({ row }) => row)) : [];
    this.mergeWith(projectId, entry, base?.state ?? null, state, logs, placed, { stands: held });
    // Whichever machine reads the merge first tells of them: the next one is given a commit of Tomrade's on top, and looks no further.
    const moves = this.movesWith(placed.exports);
    const told = rows.filter((row) => moves(row.namespace, row.table));
    if (told.length) this.home.emit("storage/contested", projectId, told);
  }

  /** Contested rows with what this machine had in `base` as it is here now, where that was changed since: nobody is asked about words they have replaced, and what they have now is not lost with those. What did not travel from here until now stays as it was: this machine's own is not sent out with it. */
  private asNow(projectId: string, entry: CatalogProject, base: Said | null, contested: ContestedRow[]): ContestedRow[] {
    if (!base) return contested;
    const rules = this.rulesFor(projectId, () => true);
    const [was, now] = [broughtForward(base.state), this.exportFor(projectId, entry)];
    const moved = this.movesWith(this.allowedExports(entry.exports, entry.visibility));
    return contested.map((row) => {
      const rule = rules[`${row.namespace}/${row.table}`];
      const known = row.ours ?? row.theirs;
      if (!rule || !known || !moved(row.namespace, row.table)) return row;
      const at = (state: ProjectState) => state.plugins?.[row.namespace]?.[row.table]?.find((one) => rule.key.every((k) => one[k] === known[k]));
      const [before, here] = [at(was), at(now)];
      if (!before || (here && saysSame(rule, before, here))) return row;
      const current = (side: ContestedRow["ours"]) => (side && saysSame(rule, side, before) ? (here ?? null) : side);
      return { ...row, ours: current(row.ours), theirs: current(row.theirs) };
    });
  }

  /** Puts lines back into the logs in the folder, `others`' and those of ours that were counted as there. */
  private mend(projectId: string, dir: string, others: DeviceLog[]): void {
    const own = this.hub.deviceId;
    const { lastLoggedSeq } = this.mustEntry(projectId);
    const from = Date.now() - DEFAULT_LOG_WINDOW_DAYS * DAY;
    const rows = this.oplog.since(projectId, 0).filter((row) => row.seq <= lastLoggedSeq && row.device === own && row.at >= from);
    this.quiet(projectId);
    mendLogs(dir, [...others.filter((log) => log.device !== own), { device: own, ops: rows.map(toLine).filter((line): line is LogLine => line !== null) }]);
  }

  /** Whether the folder is one that a merge by hand can have left, and no newer build. */
  private isSpoilt(dir: string): boolean {
    try {
      this.readSettled(dir);
      return false;
    } catch (error) {
      return isSpoilt(error);
    }
  }

  /** Commits the whole folder, which stands on what the cache has: not on something a person began, or finished, since that was looked at. */
  private async commit(projectId: string, g: GitFolder, message: string): Promise<boolean> {
    await g.refuseUnderWay();
    const read = this.readUpTo(projectId, g.dir);
    if (read !== null && read !== (await g.headOrNone())) {
      this.schedule(projectId);
      throw new Error(STORAGE_WORDS(localeOf(this.home))("movedMeanwhile"));
    }
    const made = await g.commit(message);
    if (made) this.noteRead(projectId, g.dir, await g.headOrNone());
    return made;
  }

  /** Has the next merge with the folder go by `base`, by nothing in common (null), or by the published copy again. */
  private goBy(projectId: string, base: ProjectState | null | undefined, digest: string | null): void {
    this.setCommon(projectId, base);
    this.hub.catalog.patchProject(projectId, { lastPublishedDigest: digest });
    this.keep(projectId, "landing", undefined);
  }

  /**
   * Three-way merge of the cache (ours) with the folder or remote (theirs) over
   * the last common state, settled field by field with the logs as referee;
   * the result replaces the cache, every contested field leaves a note. `placed` says what travels from now on. Where
   * the common state is not `whole`, `base` speaks only for what the logs cover.
   */
  private mergeWith(projectId: string, entry: CatalogProject, last: ProjectState | null, asRead: ProjectState, theirLogs: DeviceLog[], placed: Partial<CatalogProject> & Settled, { whole = true, stands }: { whole?: boolean; stands?: Stands } = {}): void {
    const { merged, conflicts, renumbered, attention, carried } = this.merging(projectId, entry, last, asRead, theirLogs, placed, whole);
    // Recording the merge as the base would make the folder's older snapshot
    // read, on the next refresh, as theirs having deleted every row we added.
    this.note(projectId, "unwritten", "");
    this.importInto(projectId, entry, merged, asRead, placed, stands, carried);
    this.noteConflicts(projectId, conflicts, renumbered);
    this.noteAttention(projectId, attention);
  }

  /** What `mergeWith` comes to, with nothing changed. Throws where the two cannot be made one. */
  private merging(projectId: string, entry: CatalogProject, last: ProjectState | null, asRead: ProjectState, theirLogs: DeviceLog[], placed: Partial<CatalogProject> & Settled, whole: boolean): Omit<MergeResult, "merged"> & { merged: ProjectState; carried: ProjectState["plugins"] } {
    const theirs = lessEmptied(broughtForward(asRead, last), placed.exports);
    const base = last && broughtForward(last);
    const own = this.hub.deviceId;
    // What the folder lists is merged with ours, though ours may stay here; what it does not stays out of it — merging
    // it would read as every row of it deleted.
    const travels = this.listed({ ...entry, ...placed });
    const ours = this.exportFor(projectId, { ...entry, exports: travels, awaiting: [] });
    // A brief that joins only now meets the project's own: that one stands, and this machine's is not sent out over it. With its plugin off, what is here is the project's own.
    for (const moved of this.beginning(entry)) if (this.loaded(moved.to) && hasMoved(theirs, moved)) delete ours.plugins[moved.to];
    // Rows in the cache are merged, and stay here. Any other copy of what waits may hold what was ticked here once and never went.
    const waits = this.waiting(projectId, placed.awaiting);
    ours.plugins = tablesOf(ours.plugins, (ns, table) => !waits(ns, table) || this.loaded(ns));
    const checkpoint = base?.manifest.snapshot?.checkpoint ?? {};
    const since = (device: string) => checkpoint[device] ?? 0;
    const ourOps: LogOp[] = this.oplog
      .since(projectId, 0)
      .filter((e) => e.device === own && e.deviceSeq !== null && e.deviceSeq > since(own) && e.op !== "merge")
      .map((e) => ({ device: e.device, deviceSeq: e.deviceSeq!, at: e.at, by: e.by, entity: e.entity, entityId: e.entityId, op: e.op, patch: e.patch }));
    const theirOps = theirLogs.filter((l) => l.device !== own).flatMap((l) => opsAfter(l, checkpoint));

    const moves = this.movesWith(travels);
    const moving = (state: ProjectState): ProjectState => ({
      ...state,
      plugins: tablesOf(state.plugins ?? {}, moves)
    });
    const result = this.threeWay(projectId, base && moving(base), ours, moving(theirs), { ours: ourOps, theirs: theirOps }, this.rulesFor(projectId, moves), whole, this.unheard(projectId, entry, theirs));
    // As the others have it: what this machine has of its own in those tables is among the merged rows only, and stays here.
    const carried = tablesOf(moving(theirs).plugins, waits);
    return { ...result, carried };
  }

  /** Whether a table waits for a person here to tick it, and may hold rows of this machine's own, which are not to go out. A plugin that never ran here has none. */
  private waiting(projectId: string, awaiting: string[]): (ns: string, table: string) => boolean {
    const ran = this.hub.catalog.declared();
    // One that was off since before Tomrade noted what plugins declare is known by its tables alone.
    const own = awaiting.filter((ns) => [ns, ...MOVED.filter((m) => m.to === ns).map((m) => m.ns)].some((name) => Object.hasOwn(ran, name) || this.ranHere(projectId, name)));
    return (ns, table) => own.includes(movedTo(ns, table) ?? ns) && !this.declared(ns)?.always.includes(table);
  }

  /** Whether a plugin's table goes along where these namespaces travel. */
  private movesWith(travels: string[]): (ns: string, table: string) => boolean {
    const registrations = (this.ctx.db as Db).registrations("project");
    return (ns, table) => {
      const reg = registrations.find((r) => r.namespace === ns);
      const declared = this.declared(ns);
      if (reg && !reg.tables[table]?.export) return false;
      const along = movedTo(ns, table);
      if (along && !travels.includes(along)) return false;
      return !declared || declared.always.includes(table) || travels.includes(ns);
    };
  }

  private rulesFor(projectId: string, moves: (ns: string, table: string) => boolean): Record<string, TableRule> {
    const rules: Record<string, TableRule> = { ...CORE_RULES };
    const db = this.db(projectId);
    for (const reg of (this.ctx.db as Db).registrations("project")) {
      for (const [table, spec] of Object.entries(reg.tables)) {
        if (!spec.export || !moves(reg.namespace, table)) continue;
        let key = ["id"];
        try {
          key = primaryKeyOf(db, table);
        } catch {
          // the table is not in this file; the rows merge by id
        }
        const { appendOnly, latest } = spec.export;
        rules[`${reg.namespace}/${table}`] = { key, mode: appendOnly ? "append" : "rows", ...(latest ? { clock: latest.clock, derived: [latest.clock], together: latest.together } : {}) };
      }
    }
    return rules;
  }

  /** `waiting` stands whatever the sides say (see `unheard`): this machine's alone, so not for what every machine must tell alike. */
  private threeWay(projectId: string, base: ProjectState | null, ours: ProjectState, theirs: ProjectState, logs: { ours: LogOp[]; theirs: LogOp[] }, rules: Record<string, TableRule>, whole = true, waiting: ProjectState["plugins"] = {}): Omit<MergeResult, "merged"> & { merged: ProjectState } {
    // A plugin's table that one side does not have at all was not emptied there: it does not travel from there.
    const both = (state: ProjectState): ProjectState => ({
      ...state,
      plugins: Object.fromEntries(Object.entries(state.plugins ?? {}).map(([ns, byTable]) => [ns, Object.fromEntries(Object.entries(byTable).filter(([table]) => ours.plugins[ns]?.[table] && theirs.plugins?.[ns]?.[table]))]))
    });
    const read = (state: ProjectState): ProjectState => ({ ...state, plugins: Object.fromEntries(Object.entries(state.plugins ?? {}).filter(([ns]) => this.loaded(ns))) });
    const { base: common, ...sides } = withSameLabels({ base: base && this.toMergeState(both(read(base))), ours: this.toMergeState(read(ours)), theirs: this.toMergeState(read(theirs)) });
    const result = mergeStates({ base: whole ? common : commonState(common, sides.ours, sides.theirs, rules), ...sides, logs, rules });
    const db = this.db(projectId);
    const isHere = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    for (const ns of union(Object.keys(ours.plugins ?? {}), Object.keys(theirs.plugins ?? {})).filter((name) => !this.loaded(name))) {
      for (const table of union(Object.keys(ours.plugins[ns] ?? {}), Object.keys(theirs.plugins[ns] ?? {}))) {
        const moved = MOVED.find((m) => (m.ns === ns && m.table === table) || (m.to === ns && m.as === table));
        // A plugin that was switched off left its tables here.
        const key = moved ? [moved.key] : isHere.get(table) ? primaryKeyOf(db, table) : ["id"];
        const rows = waiting[ns]?.[table] ?? mergeUnread(base?.plugins[ns]?.[table], ours.plugins[ns]?.[table], theirs.plugins[ns]?.[table], key, whole);
        if (rows) result.merged.tables[`${ns}/${table}`] = rows;
      }
    }
    return { ...result, merged: this.fromMergeState(result.merged, ours, theirs) };
  }

  /**
   * Take in a folder that holds the project already and is to be its folder from now on (`placed`). It may be older than
   * what is here, so the two are merged. The project moves once that is done, so a folder that cannot be taken in
   * changes nothing.
   */
  private takeIn(projectId: string, dir: string, git: GitOrigin): void {
    const before = this.mustEntry(projectId);
    const { state, problem } = this.readFolder(dir);
    if (problem || !state) throw new Error(problem?.detail ?? `${dir} holds no Tomrade project`);
    const logs = readLogs(dir);
    const left = this.leftIn(projectId, dir);
    const { base, whole } = this.baseFor(projectId, before, left, state, logs);
    const same = (state.manifest.snapshot?.digest ?? digestState(state)) === before.lastPublishedDigest;
    const travels = this.settledIn(before, git, state, same, left);
    const entry = { ...before, dir, git };
    // Its log has nothing of ours from the time in between.
    const own = this.hub.deviceId;
    const ours = logs.find((log) => log.device === own)?.ops ?? [];
    const logged = ours.reduce((top, op) => Math.max(top, parseOpId(op.id)?.seq ?? 0), state.manifest.snapshot?.checkpoint[own] ?? 0);
    const upTo = this.db(projectId).prepare("SELECT MAX(seq) AS m FROM oplog WHERE device = ? AND device_seq <= ?").get(own, logged) as { m: number | null };
    this.mergeWith(projectId, entry, base, state, logs, { dir, git, ...travels, lastLoggedSeq: upTo.m ?? 0 }, { whole });
  }

  /** What the last merge left for a person to settle, minus what has been settled since. */
  attention(projectId: string): Attention[] {
    const noted = this.attentionByProject.get(projectId);
    if (!noted?.length || !this.ctx.db.has(projectId)) return [];
    const db = this.db(projectId);
    const ids = [...new Set(noted.map((n) => n.entityId))];
    const marks = ids.map(() => "?").join(",");
    const items = db.prepare(`SELECT * FROM items WHERE id IN (${marks})`).all(...ids) as Record<string, unknown>[];
    const deliveries = db.prepare(`SELECT * FROM deliveries WHERE item_id IN (${marks})`).all(...ids) as Record<string, unknown>[];
    const now = evidenceAttention(items, deliveries);
    return noted.filter((n) => now.some((c) => c.entityId === n.entityId && c.code === n.code));
  }

  attentionViews(projectId: string): AttentionView[] {
    const list = this.attention(projectId);
    if (!list.length) return [];
    const db = this.db(projectId);
    const prefix = (db.prepare("SELECT key_prefix FROM projects LIMIT 1").get() as { key_prefix: string } | undefined)?.key_prefix ?? "";
    return list.flatMap((n) => {
      const row = db.prepare("SELECT key_num, title FROM items WHERE id = ?").get(n.entityId) as { key_num: number; title: string } | undefined;
      return row ? [{ itemId: n.entityId, key: `${prefix}-${row.key_num}`, title: row.title, code: n.code }] : [];
    });
  }

  private noteAttention(projectId: string, notes: Attention[]): void {
    const before = JSON.stringify(this.attention(projectId));
    if (before === JSON.stringify(notes)) return;
    if (notes.length) this.attentionByProject.set(projectId, notes);
    else this.attentionByProject.delete(projectId);
    for (const n of notes) this.home.logger.warn(`storage: ${projectId}: merged with delivery evidence to settle for ${n.entityId} (${n.code})`);
    this.home.emit("storage/attention", projectId, notes);
    this.home.get("ipc")?.send("storage.attentionChanged", projectId);
  }

  private toMergeState(state: ProjectState): MergeState {
    const tables: MergeState["tables"] = { ...state.tables };
    for (const [ns, byTable] of Object.entries(state.plugins ?? {})) {
      for (const [table, rows] of Object.entries(byTable)) tables[`${ns}/${table}`] = rows;
    }
    return { project: state.manifest.project, tables };
  }

  private fromMergeState(merged: MergeState, ours: ProjectState, theirs: ProjectState): ProjectState {
    const tables: ProjectState["tables"] = {};
    const plugins: ProjectState["plugins"] = {};
    for (const [name, rows] of Object.entries(merged.tables)) {
      const slash = name.indexOf("/");
      const [ns, table] = [name.slice(0, slash), name.slice(slash + 1)];
      if (slash < 0) tables[name] = rows;
      // One neither side has is not empty: nothing is known of it.
      else if (ours.plugins[ns]?.[table] || theirs.plugins?.[ns]?.[table]) (plugins[ns] ??= {})[table] = rows;
    }
    const state: ProjectState = { manifest: { ...ours.manifest, project: merged.project }, tables, plugins };
    state.manifest.snapshot = { digest: digestState(state), at: Date.now(), checkpoint: { ...(theirs.manifest.snapshot?.checkpoint ?? {}), ...(ours.manifest.snapshot?.checkpoint ?? {}) } };
    return state;
  }

  /** What the merge decided against someone: one history row per contested field, by "ai:sync", stepped over by undo. */
  private noteConflicts(projectId: string, conflicts: ConflictNote[], renumbered: Renumbered[]): void {
    const now = Date.now();
    const contested = contestedIn(conflicts);
    if (contested.length) this.home.emit("storage/contested", projectId, contested);
    for (const c of conflicts) {
      if (!c.entity) continue;
      const loser = c.took === "ours" ? c.theirs : c.ours;
      const winner = c.took === "ours" ? c.ours : c.theirs;
      this.oplog.append(projectId, { entity: c.entity as "item" | "board" | "view", entityId: c.entityId, op: "merge", baseVersion: null, before: { [c.field]: loser, reason: c.reason }, after: { [c.field]: winner }, by: "ai:sync", at: now, patch: { [c.field]: winner } });
    }
    for (const r of renumbered) {
      this.oplog.append(projectId, { entity: "item", entityId: r.itemId, op: "merge", baseVersion: null, before: { keyNum: r.from, reason: "renumbered" }, after: { keyNum: r.to }, by: "ai:sync", at: now, patch: { keyNum: r.to } });
    }
  }

  /** What the "Sync now" button does: take theirs, then publish ours. */
  async sync(projectId: string): Promise<StorageStatus> {
    // Asked by hand: the remote is tried now, whatever the wait after a failure says.
    const dir = this.entry(projectId)?.dir;
    if (dir) for (const [key, ask] of this.remoteAsks) if (key.startsWith(`${dir}\0`) && ask.probe === "offline") this.remoteAsks.delete(key);
    await this.checkVisibility(projectId, true);
    await this.refresh(projectId);
    const status = await this.publish(projectId, "sync");
    if (this.isTheirs(projectId) && status.detail) throw new Error(status.detail);
    return status;
  }

  /**
   * Content decides. `ahead` / `behind` / `diverged` compare the cache and the
   * folder with the base this machine last published or read, so a change that
   * arrived by git, by rsync or by hand all read the same.
   */
  async statusFor(projectId: string): Promise<StorageStatus> {
    const entry = this.entry(projectId);
    if (!entry) return this.remember(projectId, LOCAL);
    if (!entry.dir) return this.remember(projectId, { ...LOCAL, detail: this.hub.dir ? undefined : "Choose the Hub folder to give this project a folder" });
    if (!fs.existsSync(entry.dir)) return this.remember(projectId, { state: "unavailable", location: entry.dir, detail: "Folder not found", lastSyncAt: entry.lastSyncAt });
    if (this.lost(entry)) return this.remember(projectId, { state: "unavailable", location: entry.dir, detail: "The folder no longer holds this project; choose it again to write the project there", lastSyncAt: entry.lastSyncAt });

    let location = entry.dir;
    let transport: { state: SyncState; detail?: string } = { state: "synced" };
    if (entry.git === "dedicated") {
      try {
        if (!(await this.ownBy(entry, entry.dir))) return this.remember(projectId, { state: "error", location, detail: await this.notOwn(entry, entry.dir), lastSyncAt: entry.lastSyncAt });
        const held = await this.personAt(entry.dir);
        if (held) return this.remember(projectId, { ...held, location, lastSyncAt: entry.lastSyncAt });
        const remote = await this.remoteOf(entry);
        if (!remote && entry.remote) transport = { state: "offline", detail: STORAGE_WORDS(localeOf(this.home))("remoteOff", { provider: entry.remote.provider }) };
        if (remote) {
          location = `${shownRemote(remote.url).replace(/^https?:\/\//, "").replace(/\.git$/, "")} · ${remote.branch}`;
          const g = this.git(entry.dir);
          const probe = await this.askRemote(entry.dir, remote.branch, "status");
          if (probe === "offline") transport = { state: "offline", detail: `Cannot reach ${location}` };
          else if (probe === "absent") transport = { state: "ahead", detail: "Nothing published yet" };
          else {
            const counts = await g.aheadBehind(remote.branch);
            if (counts && counts.ahead && counts.behind) transport = { state: "diverged", detail: `${counts.ahead} local, ${counts.behind} remote commits` };
            else if (counts?.behind) transport = { state: "behind", detail: `${counts.behind} commits behind` };
            else if (counts?.ahead) transport = { state: "ahead", detail: `${counts.ahead} commits to push` };
          }
        }
      } catch (error) {
        return this.remember(projectId, { state: error instanceof GitMissingError ? "unavailable" : "error", location, detail: errorMessage(error), lastSyncAt: entry.lastSyncAt });
      }
    }

    await this.settleFolder(entry.dir);
    const { digest: onDisk, problem } = this.folderDigest(entry.dir);
    if (problem) return this.remember(projectId, { ...problem, location, lastSyncAt: entry.lastSyncAt });
    const failed = this.gitFailed.get(projectId);
    if (failed) return this.remember(projectId, { state: "error", location, detail: failed, lastSyncAt: entry.lastSyncAt });
    const refused = this.pushFailed.get(projectId);
    if (refused) return this.remember(projectId, { state: refused.state, location, detail: refused.detail, lastSyncAt: entry.lastSyncAt });
    let localDirty = false;
    try {
      localDirty = this.statusDigest(projectId, entry) !== entry.lastPublishedDigest;
    } catch (error) {
      return this.remember(projectId, { state: "error", location, detail: errorMessage(error), lastSyncAt: entry.lastSyncAt });
    }
    const folderMoved = onDisk !== null && onDisk !== entry.lastPublishedDigest;
    let state: SyncState = localDirty && folderMoved ? "diverged" : localDirty ? "ahead" : folderMoved ? "behind" : transport.state;
    if (transport.state === "diverged" || (transport.state === "behind" && state === "ahead") || (transport.state === "ahead" && state === "behind")) state = "diverged";
    // The folder is in step, but nothing goes to the remote until the person says whose this repository is.
    if (state === "synced" && entry.git === "shared" && entry.remote && (await this.claimable(entry))) return this.remember(projectId, { state: "error", location, detail: STORAGE_WORDS(localeOf(this.home))("unclaimedRepository"), lastSyncAt: entry.lastSyncAt });
    const asked = (await this.heldBack(entry)).asked.map((held) => held.path);
    const held = asked.length ? STORAGE_WORDS(localeOf(this.home))("heldBack", { files: asked.length > 3 ? `${asked.slice(0, 3).join(", ")} … (${asked.length})` : asked.join(", ") }) : null;
    const detail = held && transport.detail ? `${transport.detail}. ${held}` : (held ?? transport.detail);
    return this.remember(projectId, { state, location, detail, lastSyncAt: entry.lastSyncAt });
  }

  // ── placement ────────────────────────────────────────────────────────────────

  /** Point the project at another folder. The old one is left as it is. */
  async setFolder(projectId: string, rawDir: string): Promise<StorageInfo> {
    const entry = this.mustEntry(projectId);
    const dir = path.resolve(rawDir);
    this.hub.refuseTaken(dir, projectId);
    const own = async () => {
      try {
        return (await this.ownBy(entry, dir)) !== null;
      } catch (error) {
        return error instanceof GitMissingError; // without git nothing is committed
      }
    };
    if (entry.dir && path.resolve(entry.dir) === dir && !this.lost(entry) && (entry.git !== "dedicated" || (await own()))) {
      // Chosen again: it is the person's own code, so the project's remote is no longer where it goes.
      if (entry.git === "shared" && entry.remote) await this.inTurn(projectId, async () => this.forgetRemote(projectId));
      return this.info(projectId);
    }
    await this.settleFolder(dir);
    const { state: there, problem } = hasArtifact(dir) ? this.readFolder(dir) : { state: null };
    if (problem) throw new Error(problem.detail);
    if (there && projectIdOf(there) !== projectId) throw new ForeignProjectError(projectId, projectIdOf(there));
    this.refuseOff(projectId, there);
    fs.mkdirSync(dir, { recursive: true });
    // A repository that is not known for the project's own is somebody's, and is never committed or pushed whole.
    const found = await this.detectOrigin(dir, true);
    const git = found === "dedicated" && !(await own()) ? "shared" : found;
    const again = !!entry.dir && sameFolder(entry.dir, dir);
    await this.inTurn(projectId, async () => {
      // Again, in one step with the claim below: another project may have taken it meanwhile, or a plugin gone off.
      this.hub.refuseTaken(dir, projectId);
      this.refuseOff(projectId, there);
      if (!again) this.keepLeft(projectId, this.mustEntry(projectId));
      const taking = !again && hasArtifact(dir);
      if (taking) this.takeIn(projectId, dir, git);
      // A folder without the project is claimed afresh: nothing published there yet.
      else this.beginsToTravel(projectId, { dir, git, ...this.settledAt(this.mustEntry(projectId), git, again), ...(hasArtifact(dir) ? {} : { lastPublishedDigest: null }) }, again ? this.publishedRows(projectId) : {});
      // Below the root of a repository it can never be claimed: its remote would only fall behind.
      if (git === "shared" && (again || found === "shared")) this.forgetRemote(projectId);
      if (!taking) return;
      // It is the project's folder again, and what it holds is kept in step from here on.
      const kept = this.leftDir(projectId, dir);
      if (kept) await bestEffort(fs.promises.rm(kept, { recursive: true, force: true }), this.home.logger, `clearing what ${projectId} left in ${dir}`);
    });
    this.unwatch(projectId);
    this.pushFailed.delete(projectId);
    // Left, or taken back by the person: coming here again asks them again.
    if (entry.dir && fs.existsSync(entry.dir) && (git === "shared" || !again)) await bestEffort(this.git(entry.dir).unmark(projectId), this.home.logger, `unmarking the repository of ${projectId}`);
    this.scheduleHubWrite();
    if (hasArtifact(dir)) await this.refresh(projectId);
    await this.publish(projectId, "move");
    this.watch(projectId);
    return this.info(projectId);
  }

  async setAutoCommit(projectId: string, on: boolean): Promise<StorageInfo> {
    this.mustEntry(projectId);
    this.hub.catalog.patchProject(projectId, { autoCommit: on });
    return this.info(projectId);
  }

  /** This machine's choice, never synced: another machine may well give the same project a remote. */
  async setLocalOnly(projectId: string, what: LocalOnly, on: boolean): Promise<StorageInfo> {
    const rest = this.mustEntry(projectId).localOnly.filter((kept) => kept !== what);
    this.hub.catalog.patchProject(projectId, { localOnly: on ? [...rest, what] : rest });
    return this.info(projectId);
  }

  /**
   * Which plugin data travels. Shared through the manifest, so the next publish carries it to every machine. Only what
   * differs from `shown`, the list the person changed, is their word; the rest may have moved since.
   */
  async setExports(projectId: string, namespaces: string[], shown?: string[]): Promise<StorageInfo> {
    const entry = this.mustEntry(projectId);
    const from = shown ?? entry.exports;
    const known = this.allowedExports(this.exportable().map((e) => e.namespace), entry.visibility);
    const on = known.filter((ns) => namespaces.includes(ns) && !from.includes(ns));
    const off = from.filter((ns) => !namespaces.includes(ns));
    // Rows the folder brought while it was unticked were left there.
    this.takePublished(projectId, on.filter((ns) => !entry.exports.includes(ns)), (ns, table) => (this.declared(ns)?.always.includes(table) ? null : "fill"));
    // Ticked without what was once part of it, which the list showed unticked: a word on that too, as an earlier Tomrade sends both. Not on one that is ticked: it waits, is held back here, or began to travel since the list was shown.
    const ticked = union(entry.exports, entry.awaiting, entry.keptExports);
    const left = MOVED.filter((m) => on.includes(m.ns) && known.includes(m.to) && !namespaces.includes(m.to) && !entry.ticks[m.to] && !ticked.includes(m.to)).map((m) => m.to);
    const less = (list: string[], gone: string[]) => list.filter((ns) => !gone.includes(ns));
    this.hub.catalog.patchProject(projectId, {
      ticks: decided(decided(entry.ticks, on, true), union(off, left), false),
      exports: less(union(entry.exports, on), off),
      awaiting: less(entry.awaiting, [...on, ...off]),
      keptExports: entry.keptExports && less(entry.keptExports, off)
    });
    this.dropMoved(projectId, off);
    await this.publish(projectId, "exports");
    return this.info(projectId);
  }

  /** The copy written for earlier Tomrades goes with what was unticked: one still in the published state is taken for theirs, and kept. */
  private dropMoved(projectId: string, off: string[]): void {
    const gone = MOVED.filter((m) => off.includes(m.to));
    const published = gone.length ? this.loadPublished(projectId) : null;
    if (!published?.manifest.snapshot) return;
    for (const { ns, table } of gone) delete published.plugins[ns]?.[table];
    published.manifest.snapshot.digest = digestState(published);
    this.writePublished(projectId, published);
  }

  // ── remotes (dedicated repositories) ─────────────────────────────────────────

  /** Give the project's own repository a remote and publish there. A shared checkout is refused: its git is the user's. */
  async bind(projectId: string, providerId: string, rawConfig: unknown): Promise<StorageStatus> {
    const entry = this.mustEntry(projectId);
    if (!entry.dir) throw new HubUnconfiguredError();
    const provider = this.get(providerId);
    const config = provider.configSchema.parse(rawConfig) as Record<string, unknown>;
    const target = await provider.toRemote(config);
    const { dir } = entry;
    this.refuseOff(projectId);
    const wrong = this.linkProblem(dir);
    if (wrong) throw new Error(wrong.detail);
    const g = this.git(dir);
    const found = await this.detectOrigin(dir, true);
    if (found === "none") {
      await this.inTurn(projectId, async () => {
        this.refuseMoved(projectId, dir);
        await g.init(target.branch);
        await g.mark(projectId, null);
        this.hub.catalog.patchProject(projectId, { git: "dedicated" });
      });
    } else {
      const { origin, project } = await g.ownership();
      const own = await this.ownBy(entry, dir);
      if (found === "shared" || (entry.git === "shared" && project !== projectId)) throw new SharedCheckoutError(dir);
      // An origin nobody named for the project is not written over.
      const free = !origin.length || (own !== null && entry.remote !== null) || (await this.isOrigin(g, origin, target.url, project === projectId));
      if ((!own && project !== projectId) || !free) throw new Error(await this.notOwn(entry, dir, project === projectId ? target.url : undefined));
    }
    await provider.ensureRemote?.(config);
    // The remote may already hold this project (a second machine binding to the same repository); one that holds another is told before anything here points at it.
    const tip = (await g.probe(target.branch, target.url)) === "exists" && (await g.fetchFrom(target.url, target.branch));
    if (tip) {
      const theirs = projectInManifest((await g.show(tip, `${ARTIFACT_DIR}/${MANIFEST}`)) ?? "");
      if (theirs !== null && theirs !== projectId) throw new ForeignProjectError(projectId, theirs);
      await this.refuseLinksAt(g, tip, target.branch);
    }
    const remote = { provider: providerId, config };
    // In its turn: a push under way goes where it was judged for, and the next one asks who can read this remote.
    await this.inTurn(projectId, async () => {
      this.refuseMoved(projectId, dir);
      this.refuseOff(projectId);
      const was = await this.targetOf(this.mustEntry(projectId).remote);
      await g.setRemote(target.url);
      await this.forgetAsks(dir, g);
      // Of two branches, one named within the other, git cannot keep both.
      if (was?.url === target.url && was.branch !== target.branch) await g.forgetTips();
      await this.mark(projectId, dir, remote);
      // Nothing asked before this counts. Once a host has answered, nothing is pushed until the publish below, or a later one, has a new answer.
      this.answered.set(projectId, ++this.asks);
      const { visibility, localOnly } = this.mustEntry(projectId);
      this.hub.catalog.patchProject(projectId, { git: "dedicated", remote, visibility: visibility && "unknown", visibilityAt: null, localOnly: localOnly.filter((kept) => kept !== "data") });
      this.scheduleHubWrite();
    });
    const status = await this.publish(projectId, "bind");
    this.watch(projectId);
    return status;
  }

  /** What the remote answered at its last address, a question still under way included. */
  private async forgetAsks(dir: string, g: GitFolder): Promise<void> {
    for (const [key, ask] of this.remoteAsks) {
      if (!key.startsWith(`${dir}\0`)) continue;
      this.remoteAsks.delete(key);
      if (!ask.pending) continue;
      await ask.pending.catch(() => null);
      await g.forgetTips();
    }
  }

  /** Forget the remote. The repository and its history stay; nothing remote is deleted. */
  async unbind(projectId: string): Promise<StorageInfo> {
    this.mustEntry(projectId);
    // In its turn: a publish under way would put origin back.
    await this.inTurn(projectId, async () => {
      const entry = this.mustEntry(projectId);
      const { dir, remote } = entry;
      if (dir && entry.git === "dedicated") {
        const forget = async () => {
          const own = await this.ownBy(entry, dir).catch(() => null);
          // Left as it is, and asked about again: without a remote to compare with, the mark alone would do.
          if (!own) return this.git(dir).unmark(projectId);
          // Marked first: without its origin, an older repository would have nothing left that tells.
          if (!own.current) await this.git(dir).mark(projectId, null);
          if (remote) await this.git(dir).removeRemote();
        };
        await bestEffort(forget(), this.home.logger, `removing the remote of ${projectId}`);
      }
      this.forgetRemote(projectId);
    });
    this.notify(projectId);
    return this.info(projectId);
  }

  /** That a host has answered is kept: connected again, it is asked first. */
  private forgetRemote(projectId: string): void {
    this.answered.set(projectId, ++this.asks);
    this.hub.catalog.patchProject(projectId, { remote: null, visibility: this.mustEntry(projectId).visibility && "unknown", visibilityAt: null });
    this.lastState.delete(projectId);
    this.pushFailed.delete(projectId);
    this.scheduleHubWrite();
  }

  // ── bringing projects in ─────────────────────────────────────────────────────

  /** Whether the project, or one whose cache would lie in the same folder on a disk that ignores case, is here. */
  private onThisMachine(projectId: string): boolean {
    return this.hub.catalog.projects().some((p) => p.id.toLowerCase() === projectId.toLowerCase());
  }

  private readSettled(dir: string): ProjectState | null {
    return readArtifact(dir, { settled: (odd) => sameOddity(odd, this.settledAs.get(dir)) });
  }

  private readHere(dir: string): ProjectState | null {
    try {
      return this.readSettled(dir);
    } catch (error) {
      throw error instanceof LinkedPathError ? new Error(this.why(error)) : error;
    }
  }

  /** Open a folder holding a project this machine does not know; `read` is the folder's state when the caller already has it. */
  async attach(rawDir: string, read?: ProjectState): Promise<string> {
    const dir = path.resolve(rawDir);
    if (!read) await this.settleFolder(dir);
    const state = read ?? this.readHere(dir);
    if (!state) throw new Error(`${dir} holds no Tomrade project`);
    const projectId = projectIdOf(state);
    if (this.onThisMachine(projectId)) throw new Error(`Project ${projectId} is already on this machine`);
    // A repository somebody else put there is theirs until they say otherwise, whatever the folder says of itself.
    const git = await this.detectOrigin(dir, (await this.git(dir).ownership().catch(() => null))?.project === projectId);
    // In one step with the entry below, and before there is anything to undo. Another call may have opened it meanwhile.
    if (this.entry(projectId)) throw new Error(`Project ${projectId} is already on this machine`);
    this.hub.refuseTaken(dir, projectId);
    const pool = this.ctx.db as Db;
    const db = pool.open(projectId);
    try {
      importState(db, broughtForward(state), { registrations: pool.registrations("project") });
      this.noteTaken(projectId, new Map(), state, state);
    } catch (error) {
      pool.remove(projectId);
      throw error;
    }
    const digest = state.manifest.snapshot?.digest ?? digestState(state);
    this.hub.catalog.upsertProject({
      id: projectId,
      name: String(state.manifest.project.name ?? ""),
      keyPrefix: String(state.manifest.project.key_prefix ?? "TOM"),
      createdAt: Number(state.manifest.project.created_at ?? Date.now()),
      dir,
      git,
      ...this.settled({ exports: [], awaiting: [], keptExports: null, ticks: {}, visibility: null, git }, state, () => null),
      lastPublishedDigest: digest,
      lastSyncAt: Date.now(),
      unimported: this.unimportedOf(state),
      withheld: this.lackedBy(projectId, state)
    });
    this.importForeignLogs(projectId, dir);
    this.savePublished(projectId, state);
    const last = db.prepare("SELECT MAX(seq) AS m FROM oplog").get() as { m: number | null };
    this.hub.catalog.patchProject(projectId, { lastLoggedSeq: last.m ?? 0 });
    this.watch(projectId);
    this.home.emit("storage/imported", projectId);
    this.home.get("ipc")?.send("projects.changed");
    this.notify(projectId);
    return projectId;
  }

  /** Clone a published project into the Hub and open it. */
  async attachRemote(providerId: string, rawConfig: unknown): Promise<string> {
    const provider = this.get(providerId);
    const config = provider.configSchema.parse(rawConfig) as Record<string, unknown>;
    const target = await provider.toRemote(config);
    const hubDir = this.hub.dir;
    if (!hubDir) throw new HubUnconfiguredError();
    const staging = path.join(hubDir, "projects", `.attaching-${Date.now().toString(36)}`);
    try {
      const state = await fetchProject(this.runGit, target, staging);
      const projectId = projectIdOf(state);
      if (this.onThisMachine(projectId)) throw new Error(`Project ${projectId} is already on this machine`);
      const name = cleanRemote(target.url).replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? "project";
      const dir = this.folderFor(name);
      fs.renameSync(staging, dir);
      await this.adopt(projectId, dir, { provider: providerId, config }, { found: false, state });
      this.restorer.adopted(projectId);
      return projectId;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  /**
   * Drop the cache and read the folder again. The folder is the truth once it
   * holds this machine's writes — the snapshot trails them by up to
   * `snapshotMaxMs` — so writes it lacks are published first, and a folder that
   * cannot take them refuses the rebuild rather than lose them. A cache that
   * lost rows without an op for it is what the rebuild is for: nothing is
   * published then, and only the window's undo goes. What plugins write is in no
   * log: what they added or changed since is put back (`staying`), and written
   * out after. One that cannot be opened, or read where its edits or tickets
   * are, has nothing to publish from either; it is kept, and said to be.
   */
  async rebuild(projectId: string): Promise<RebuildResult> {
    const entry = this.mustEntry(projectId);
    if (!entry.dir || !hasArtifact(entry.dir)) throw new Error("The project's folder holds no snapshot to rebuild from");
    const dir = entry.dir;
    return this.inTurn(projectId, async () => {
      this.refuseMoved(projectId, dir);
      const pool = this.ctx.db as Db;
      let readable = this.opens(projectId);
      this.refuseOffReadable(projectId);
      // Read now, the folder would be taken at the word of a merge done by hand. What else is new there is read below, where a plugin tells it from what it has.
      const git = this.mustEntry(projectId).git === "dedicated" && (await this.personAt(dir));
      if (git) throw new Error(git.detail);
      await this.settleFolder(dir);
      try {
        if (readable && hasArtifact(dir) && !this.readFolder(dir).problem && !(await this.takeStock(projectId, dir, "not in the folder"))) throw new UnpublishedEditsError(projectId, "the folder is being changed by something else");
      } catch (error) {
        if (!isBroken(error)) throw error;
        this.warn(projectId, error);
        readable = false;
      }
      const folder = this.readFolder(dir);
      // Our rows past the snapshot's checkpoint for this device are what it does not reflect yet; nor does it what a merge left to be written. Asked in this order, as a damaged record of edits is told by the first.
      try {
        if (readable && (this.ownTop(projectId) > (folder.state?.manifest.snapshot?.checkpoint?.[this.hub.deviceId] ?? 0) || this.keptCommon(projectId) !== undefined || this.kept(projectId, "landing") !== undefined || this.noted(projectId, "unwritten") !== undefined)) {
          let why: string | null = null;
          try {
            if (!(await this.writeOut(projectId, "rebuild"))) why = folder.problem?.detail ?? "the folder could not be written";
          } catch (error) {
            // Git may have refused the commit after the snapshot was written; the digest below tells.
            why = errorMessage(error);
          }
          const current = this.mustEntry(projectId);
          if (this.localDigest(projectId, current) !== current.lastPublishedDigest || this.kept(projectId, "landing") !== undefined) throw new UnpublishedEditsError(projectId, why ?? "the folder could not be written");
        }
      } catch (error) {
        if (!isBroken(error)) throw error;
        this.warn(projectId, error);
        readable = false;
      }
      const state = this.readHere(dir);
      if (!state) throw new Error("The project's folder holds no snapshot to rebuild from");
      if (projectIdOf(state) !== projectId) throw new ForeignProjectError(projectId, projectIdOf(state));
      // It may have gone off while the above was written; from here to the end nothing waits.
      this.refuseOffReadable(projectId);
      const cut = this.cutOff(projectId, digestOf(state));
      const last = cut ? cut.base : this.loadCommon(projectId);
      const before = last && broughtForward(last);
      const travels = this.settled(this.mustEntry(projectId), state, () => last);
      const all = this.lessRefused(lessEmptied(broughtForward(state, last), travels.exports), travels, this.mustEntry(projectId).visibility);
      const theirs = readable ? this.lessRemoved(projectId, all, before) : all;
      const staying = this.staying(projectId, theirs);
      const was = this.mustEntry(projectId).unimported;
      const unloaded = this.unimportedOf(state);
      const missing = unloaded.filter((ns) => !was.includes(ns));
      if (unloaded.length && this.hub.catalog.corrupt) throw new Error(`Tomrade's list of projects could not be read whole and is not being written, so it cannot note that the data of ${unloaded.join(", ")} is still to be read; settle that first, or switch those plugins on`);
      let known = new Map<string, Known>();
      try {
        if (readable) known = knownOf(this.db(projectId));
      } catch (error) {
        if (!isBroken(error)) throw error;
        this.warn(projectId, error); // the notes alone are lost
      }
      const toRead = (["read", "owed"] as const).map((name) => [name, this.noted(projectId, name) ?? null] as const);
      const old = pool.setAside(projectId);
      this.unwatch(projectId);
      const unkept = new Set(staying.lost);
      this.rebuilding = projectId;
      try {
        const db = pool.open(projectId);
        const registrations = pool.registrations("project");
        const given = theirs.plugins ?? {};
        importState(db, theirs, { registrations: registrations.filter((r) => !staying.plugins[r.namespace]) });
        for (const [namespace, tables] of Object.entries(staying.plugins)) {
          const folder = given[namespace] ?? {};
          try {
            const kept = Object.entries(tables).map(([table, rows]) => [table, keptRows(db, table, rows, folder[table], before?.plugins?.[namespace]?.[table])] as const);
            const replaced = kept.filter(([, k]) => k.replaced.length).map(([table, k]) => [table, k.replaced]);
            // On their own they may lack a row they hang on; what a plugin makes of them is worth no more than a try.
            try {
              if (replaced.length) importPlugins(db, { [namespace]: Object.fromEntries(replaced) }, registrations, () => "replace");
            } catch (error) {
              this.warn(projectId, error);
            }
            // Out again, all of them: one left in would go with the row it hangs on when that is replaced.
            importPlugins(db, { [namespace]: Object.fromEntries(replaced.map(([table]) => [table, []])) }, registrations, () => "replace");
            importPlugins(db, { [namespace]: { ...folder, ...Object.fromEntries(kept.map(([table, k]) => [table, k.rows])) } }, registrations, () => "replace");
            // A column the new tables lack is left out by the import.
            if (Object.entries(tables).some(([table, rows]) => rows[0] && Object.keys(rows[0]).some((c) => !columnsOf(db, table).includes(c)))) unkept.add(namespace);
          } catch (error) {
            unkept.add(namespace);
            this.warn(projectId, error);
            importPlugins(db, { [namespace]: folder }, registrations, () => "replace");
          }
        }
        this.noteTaken(projectId, known, state, state);
        // It was kept like any other change here.
        this.keepRemoved(projectId, known, (key) => !!staying.plugins[key.split("/")[0]!] || !rowsOf(state, key)?.length);
        // Every machine's log, this one's included: history comes back without snapshots, as evidence.
        for (const log of readLogs(dir)) this.oplog.importForeign(projectId, log.ops.flatMap((op) => this.foreignOp(op)), { includeOwn: true });
        this.savePublished(projectId, state);
        // The folder is still to be told by the commits the old cache had not read.
        for (const [name, stands] of toRead) this.note(projectId, name, stands);
        // What the folders it left last held in common with it, for when one is chosen again.
        const left = old.dir && path.join(old.dir, LEFT_DIR);
        try {
          if (left && fs.existsSync(left)) fs.cpSync(left, path.join(path.dirname(this.publishedDir(projectId)!), LEFT_DIR), { recursive: true });
        } catch (error) {
          this.warn(projectId, error); // without it such a folder is merged by the logs alone
        }
        // Before the new cache counts: were it said only after, a stop in between would publish an unloaded plugin's empty tables over the folder's.
        if (missing.length) this.hub.catalog.patchProject(projectId, { unimported: [...was, ...missing].sort() });
        old.commit();
        // It may have been of the old cache; the next look at the folder tells anew.
        this.gitFailed.delete(projectId);
      } catch (error) {
        try {
          if (missing.length) this.hub.catalog.patchProject(projectId, { unimported: was });
        } catch (failed) {
          this.warn(projectId, failed); // taken in once more than needed, then
        }
        try {
          old.restore();
          this.watch(projectId);
        } catch (failed) {
          // It comes back on the next start; what went wrong first is what to say.
          this.warn(projectId, failed);
        }
        throw error;
      } finally {
        this.rebuilding = null;
      }
      try {
        this.nowTravels(projectId, { lastPublishedDigest: state.manifest.snapshot?.digest ?? digestState(state), lastSyncAt: Date.now(), lastLoggedSeq: this.lastSeq(projectId), unimported: this.unimportedOf(state), withheld: union(this.stillWithheld(this.mustEntry(projectId), state), this.lackedBy(projectId, state)), ...travels }, theirs.plugins);
      } catch (error) {
        // The new cache is in use whatever the catalog could write; `holdLogged` puts its count right on the next start.
        this.warn(projectId, error);
      }
      const partly = unkept.size > 0 || !readable;
      const at = old.finish(partly);
      this.watch(projectId);
      this.home.emit("storage/imported", projectId);
      this.home.emit("projects/changed", projectId);
      this.notify(projectId);
      // What only the old cache had is still to be written.
      const now = this.mustEntry(projectId);
      if (this.localDigest(projectId, now) !== now.lastPublishedDigest) this.schedule(projectId);
      const status = await this.statusFor(projectId);
      return partly ? { ...status, unkept: { plugins: [...unkept].sort(), at, ...(readable ? {} : { unread: true as const }) } } : status;
    });
  }

  /**
   * A folder's state for a rebuild, less the rows of a table whose last one was taken away here, which has yet to be
   * written out: that was noted as it happened, so they are not lost ones. What is new in the folder since `last` stays, and
   * so do all of them where rows that come back hang on them.
   */
  private lessRemoved(projectId: string, state: ProjectState, last: ProjectState | null): ProjectState {
    const plugins = { ...state.plugins };
    const put = (key: string, rows: Record<string, unknown>[]) => {
      const [ns, table] = key.split("/") as [string, string];
      plugins[ns] = { ...plugins[ns], [table]: rows };
    };
    try {
      const db = this.db(projectId);
      const less = new Set<string>();
      for (const [key, known] of knownOf(db)) {
        const rows = rowsOf(state, key);
        const before = last && rowsOf(last, key);
        if (known !== "removed" || !rows?.length || !before || hasRows(db, key) !== false) continue;
        // Another version may write the same row with its columns in another order.
        const whole = (row: Record<string, unknown>) => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
        const had = new Set(before.map(whole));
        put(key, rows.filter((row) => !had.has(whole(row))));
        less.add(key);
      }
      const refers = db.prepare(`SELECT 1 FROM pragma_foreign_key_list(?) WHERE "table" = ? COLLATE NOCASE`);
      const hungOn = (key: string) => Object.values(plugins).some((byTable) => Object.entries(byTable).some(([table, rows]) => rows.length && refers.get(table, key.split("/")[1]!)));
      // One put back may hang on another.
      for (let key: string | undefined; (key = [...less].find(hungOn)); less.delete(key)) put(key, rowsOf(state, key)!);
    } catch (error) {
      if (!isBroken(error)) throw error;
      this.warn(projectId, error);
      return state;
    }
    return { ...state, plugins };
  }

  /** A folder's state for a rebuild, less a brief that was unticked or must not travel to its remote: as on any read, this machine's stands. */
  private lessRefused(state: ProjectState, travels: Settled, visibility: RemoteVisibility | null): ProjectState {
    const refused = MOVED.filter(({ to }) => travels.ticks[to]?.on === false || !this.allowedExports([to], visibility).length).map((m) => m.to as string);
    return { ...state, plugins: Object.fromEntries(Object.entries(state.plugins ?? {}).filter(([ns]) => !refused.includes(ns))) };
  }

  /**
   * Whether the project's cache is open; one that could not be before is tried once more. False when the file itself is
   * broken. Anything else in the way (no access, no room) may pass, so it is thrown rather than the cache given up.
   */
  private opens(projectId: string): boolean {
    const pool = this.ctx.db as Db;
    if (pool.has(projectId)) return true;
    try {
      pool.open(projectId);
      return true;
    } catch (error) {
      if (!isBroken(error)) throw error;
      this.warn(projectId, error);
      return false;
    }
  }

  /** As `refuseOff`; a cache that is broken cannot say what a plugin that is off has in it, and a rebuild keeps that one. */
  private refuseOffReadable(projectId: string): void {
    if (!(this.ctx.db as Db).has(projectId)) return;
    try {
      this.refuseOff(projectId);
    } catch (error) {
      if (!isBroken(error)) throw error;
      this.warn(projectId, error);
    }
  }

  /**
   * The plugin data in this cache that can be written out, ticked or not, for a rebuild to put back what of it the folder
   * lacks (`keptRows`). A row gone from here is not told from one lost, so the folder's comes back (but see `lessRemoved`). Each table is read on
   * its own, since the cache may be damaged; `lost` names the plugins with rows that cannot be read, or that are switched
   * off, so nothing here knows their tables. When the cache is not open, all of them the folder does not have.
   */
  private staying(projectId: string, state: ProjectState): { plugins: Record<string, Record<string, Record<string, unknown>[]>>; lost: string[] } {
    const pool = this.ctx.db as Db;
    const registrations = pool.registrations("project");
    const plugins: Record<string, Record<string, Record<string, unknown>[]>> = {};
    const listed = listOf(state.manifest);
    const ticked = this.mustEntry(projectId).exports;
    if (!pool.has(projectId)) return { plugins, lost: this.exportable().map((e) => e.namespace).filter((ns) => !ticked.includes(ns) || !listed.includes(ns)) };
    const db = this.db(projectId);
    const lost = new Set<string>();
    // Tables that always travel are among them, though nobody ticks those.
    for (const part of stateParts(db, projectId, { registrations, exports: registrations.map((r) => r.namespace) })) {
      // The copy for earlier Tomrades has nothing of its own.
      if (!part.namespace || part.from) continue;
      try {
        const rows = readPart(db, projectId, part).map((r) => r.row);
        (plugins[part.namespace] ??= {})[part.table] = rows;
      } catch {
        lost.add(part.namespace);
      }
    }
    try {
      const known = new Set(registrations.map((r) => r.namespace));
      const namespaces = (db.prepare("SELECT namespace FROM plugin_migrations").all() as { namespace: string }[]).map((r) => r.namespace).sort((x, y) => y.length - x.length);
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'plugin\\_%' ESCAPE '\\'").all() as { name: string }[]) {
        const owner = namespaces.find((n) => name.startsWith(`plugin_${n}_`));
        if (!owner || known.has(owner) || lost.has(owner) || (state.plugins?.[owner]?.[name] && ticked.includes(owner) && listed.includes(owner))) continue;
        try {
          if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) lost.add(owner);
        } catch {
          lost.add(owner);
        }
      }
    } catch (error) {
      this.warn(projectId, error);
    }
    return { plugins, lost: [...lost] };
  }

  // ── restoring ────────────────────────────────────────────────────────────────

  /** Projects the Hub names that are not on this machine yet, and where each stands. */
  restores(): RestoreSummary {
    this.restorer.scan();
    return this.restorer.summary();
  }

  /** The automatic path: line up with the Hub's catalog and work through whatever is due. */
  restoreMissing(): Promise<string[]> {
    if (this.closing) return Promise.resolve([]);
    this.restorer.scan();
    return this.config.autoRestore ? this.restorer.run() : Promise.resolve([]);
  }

  /** "Retry": this project, now, whatever it was waiting for. Progress arrives as `storage.restoresChanged`. */
  restore(projectId: string): RestoreSummary {
    this.restorer.scan();
    this.restorer.retry((e) => e.projectId === projectId);
    void this.restorer.run();
    return this.restorer.summary();
  }

  /** The person points at the folder holding a project that has no remote to come back from. */
  async locate(projectId: string, rawDir: string): Promise<string> {
    this.restorer.scan();
    const record = this.restorer.record(projectId);
    if (!record) throw new Error(`Project ${projectId} is already on this machine, or no longer in the Hub`);
    if (record.remote) throw new Error(`${record.name} comes back from its remote; retry instead of choosing a folder`);
    const dir = path.resolve(rawDir);
    await this.settleFolder(dir);
    const state = this.readHere(dir);
    if (!state) throw new Error(`${dir} holds no Tomrade project`);
    if (projectIdOf(state) !== projectId) throw new ForeignProjectError(projectId, projectIdOf(state), { expected: record.name, found: String(state.manifest.project.name ?? projectIdOf(state)) });
    await this.adopt(projectId, dir, null, { found: true });
    this.restorer.adopted(projectId);
    return projectId;
  }

  /**
   * Take a project this machine does not have out of the Hub's catalog, for
   * every machine — an old project nobody can find the folder of. Nothing is
   * deleted: a folder that still exists somewhere stays as it is, and a machine
   * that still has the project lists it again once it changes there.
   */
  removeFromHub(projectId: string): RestoreSummary {
    this.restorer.scan();
    const entry = this.restorer.entry(projectId);
    if (!entry) throw new Error(`Project ${projectId} is on this machine or no longer in the Hub; remove it from its own settings`);
    if (entry.state === "restoring") throw new Error(`${entry.name} is being restored right now`);
    this.tombstones.set(projectId, Date.now());
    this.hubBackend?.removeProject(projectId);
    this.scheduleHubWrite();
    this.restorer.scan();
    return this.restorer.summary();
  }

  private requeue(match: (entry: RestoreEntry) => boolean): void {
    this.restorer.retry(match);
    if (this.config.autoRestore && !this.closing) void this.restorer.run();
  }

  /**
   * Open a folder holding a project the Hub names, bound to the remote it came
   * back from. Nothing is written to the remote, nor to the clone.
   */
  private async adopt(projectId: string, dir: string, remote: RemoteRef | null, how: Adoption): Promise<void> {
    const pool = this.ctx.db as Db;
    // A cache left by an attempt that died halfway; the folder is the truth.
    if (pool.has(projectId) && !this.entry(projectId)) pool.remove(projectId);
    try {
      await this.attach(dir, how.state);
    } catch (error) {
      if (!how.found || !(error instanceof FolderTakenError) || !error.owner) throw error;
      // The project is in this folder and no other, so "choose another one" would not help.
      throw new FolderTakenError(STORAGE_WORDS(localeOf(this.home))("restoreOverlaps", { dir, name: error.owner }), error.owner);
    }
    // A copy found on disk may be a person's own clone: it is the project's only with the mark, else they are asked.
    const own = !!remote && (!how.found || this.entry(projectId)?.git === "dedicated");
    if (own) await this.mark(projectId, dir, remote);
    const patch: Partial<CatalogProject> = remote ? { remote, ...(own ? { git: "dedicated" } : {}) } : {};
    if (Object.keys(patch).length) this.hub.catalog.patchProject(projectId, patch);
    if (own) {
      // Taken for a person's own checkout until the mark, it held back what may join in the project's. A quit asks nobody, so who can read it is asked first.
      if (this.joinable(projectId, this.mustEntry(projectId)).length) await this.checkVisibility(projectId, true);
      const entry = this.entry(projectId);
      // Removed again while its host was asked.
      if (!entry) return;
      const joins = this.joinable(projectId, entry);
      this.beginsToTravel(projectId, { exports: union(entry.exports, joins), awaiting: entry.awaiting.filter((ns) => !joins.includes(ns)) }, this.publishedRows(projectId));
    }
    if (remote) this.scheduleHubWrite();
    // A copy that was already on disk may be behind its remote, or ahead of it.
    if (how.found && own) await this.sync(projectId).catch((e) => this.warn(projectId, e));
  }

  private restored(projectId: string): void {
    this.home.emit("storage/restored", projectId);
    // The first-run placeholder makes way for the account's own projects.
    for (const entry of this.hub.catalog.projects()) {
      if (entry.id !== projectId && this.isPristineSeed(entry)) this.dropSeed(entry);
    }
    this.scheduleHubWrite();
  }

  /**
   * The project a first run made and nobody has touched: this machine's
   * placeholder, not one of the account's projects. Any row of history, an
   * issue or plugin data ends that for good — except the sample's own issues,
   * which it was seeded with; its seed leaves no history behind.
   */
  private isPristineSeed(entry: CatalogProject): boolean {
    if (!entry.seed) return false;
    const pool = this.ctx.db as Db;
    if (!pool.has(entry.id)) return false;
    const db = pool.for(entry.id);
    const holds = (table: string, untouched?: string): boolean => {
      try {
        return db.prepare(`SELECT 1 FROM ${table}${untouched ? ` WHERE NOT (${untouched})` : ""} LIMIT 1`).get() !== undefined;
      } catch {
        return false;
      }
    };
    // A plugin's rows that are no one's doing — the sample's feedback still waiting in its inbox — leave it untouched.
    const touched = holds("oplog") || (!entry.sample && holds("items")) || pool.registrations("project").some((r) => Object.entries(r.tables).some(([table, spec]) => holds(table, spec.untouched)));
    if (touched) this.hub.catalog.patchProject(entry.id, { seed: false });
    return !touched;
  }

  private dropSeed(entry: CatalogProject): void {
    const projects = this.ctx.get("projects");
    if (!projects) return;
    projects.remove(entry.id);
    if (!entry.dir || this.hub.othersIn(entry.dir, entry.id).length) return;
    fs.rmSync(path.join(entry.dir, ARTIFACT_DIR), { recursive: true, force: true });
    try {
      fs.rmdirSync(entry.dir);
    } catch {
      // something else lives there; leave it
    }
  }

  // ── watching and sweeping ────────────────────────────────────────────────────

  private watch(projectId: string): void {
    if (!this.config.watch) return;
    this.unwatch(projectId);
    const dir = this.entry(projectId)?.dir;
    if (!dir) return;
    const target = path.join(dir, ARTIFACT_DIR);
    if (!fs.existsSync(target)) return;
    try {
      const watcher = fs.watch(target, { recursive: true }, () => {
        if (this.closing || this.publishing.has(projectId) || Date.now() < (this.quietUntil.get(projectId) ?? 0)) return;
        clearTimeout(this.watchTimers.get(projectId));
        const t = setTimeout(() => {
          this.watchTimers.delete(projectId);
          void this.refresh(projectId).catch((e) => this.warn(projectId, e));
        }, 500);
        t.unref?.();
        this.watchTimers.set(projectId, t);
      });
      watcher.on("error", () => this.unwatch(projectId));
      this.watchers.set(projectId, watcher);
    } catch {
      // a platform without recursive watch: the periodic reconcile still catches up
    }
  }

  private unwatch(projectId: string): void {
    this.watchers.get(projectId)?.close();
    this.watchers.delete(projectId);
    clearTimeout(this.watchTimers.get(projectId));
    this.watchTimers.delete(projectId);
  }

  private forget(projectId: string): void {
    this.unwatch(projectId);
    clearTimeout(this.idleTimers.get(projectId));
    clearTimeout(this.maxTimers.get(projectId));
    this.idleTimers.delete(projectId);
    this.maxTimers.delete(projectId);
    this.lastState.delete(projectId);
    this.publishedMem.delete(projectId);
    for (const name of ["common", "landing"] as const) this.besideMem.delete(`${projectId}/${name}`);
    this.carries.delete(projectId);
    this.gitFailed.delete(projectId);
    this.pushFailed.delete(projectId);
    this.digests.forget(projectId);
  }

  /** Bring one project's folder and cache in step, whichever moved. */
  async reconcile(projectId: string): Promise<void> {
    const entry = this.entry(projectId);
    if (!entry) return;
    if (!entry.dir) {
      await this.materialize(projectId);
      return;
    }
    if (!fs.existsSync(entry.dir)) return;
    if (!hasArtifact(entry.dir)) {
      await this.publish(projectId, "create");
    } else {
      await this.refresh(projectId);
      const status = await this.statusFor(projectId);
      const waiting = entry.git === "dedicated" && status.state === "synced" && (this.pending(projectId)?.count ?? 0) > 0;
      if (status.state === "ahead" || waiting || this.gitFailed.has(projectId) || this.pushFailed.has(projectId)) await this.publish(projectId, "catch-up");
      // A machine that never counted starts from a moment nothing is waiting.
      else if (status.state === "synced" && this.entry(projectId)?.syncedDeviceSeq === null) this.markSynced(projectId, this.ownTop(projectId));
    }
    this.watch(projectId);
  }

  async reconcileAll(reason: string): Promise<void> {
    for (const entry of this.hub.catalog.projects()) {
      if (this.closing) return;
      if (!(this.ctx.db as Db).has(entry.id)) continue;
      try {
        if (reason === "boot") await this.clearStaleLock(entry.id);
        await this.reconcile(entry.id);
      } catch (error) {
        this.home.logger.warn(`storage: ${entry.id} not reconciled (${reason}) — ${errorMessage(error)}`);
      }
    }
    if (!this.closing) await this.writeHub().catch((e) => this.home.logger.warn(`storage: hub manifest not written — ${errorMessage(e)}`));
  }

  /**
   * At launch, before any git of ours runs there: an `index.lock` a killed git
   * left would fail every commit. Only in a repository that is Tomrade's alone;
   * a code checkout's git is its owner's to sort out.
   */
  private clearStaleLock(projectId: string): Promise<void> {
    const entry = this.entry(projectId);
    if (!entry?.dir || entry.git !== "dedicated") return Promise.resolve();
    const dir = entry.dir;
    return this.inTurn(projectId, async () => {
      if ((await this.ownBy(entry, dir).catch(() => null)) && (await clearStaleIndexLock(dir))) this.home.logger.warn(`storage: ${projectId}: removed a stale git index.lock`);
    });
  }

  // ── the Hub ──────────────────────────────────────────────────────────────────

  private scheduleHubWrite(): void {
    if (this.closing || !this.hub.dir) return;
    if (this.hubWriteTimer) clearTimeout(this.hubWriteTimer);
    this.hubWriteTimer = setTimeout(() => {
      this.hubWriteTimer = null;
      void this.writeHub().catch((e) => this.home.logger.warn(`storage: hub manifest not written — ${errorMessage(e)}`));
    }, 1_000);
    this.hubWriteTimer.unref?.();
  }

  /** The Hub folder's manifest, or why it cannot be read now; the Hub's status says so until it reads again. */
  private readHub(dir: string): { manifest: HubManifest | null; problem?: string } {
    let problem: string | null = null;
    let manifest: HubManifest | null = null;
    try {
      manifest = readHubManifest(dir);
    } catch (error) {
      problem = errorMessage(error);
    }
    if (problem !== this.hubUnreadable) {
      this.hubUnreadable = problem;
      this.home.get("ipc")?.send("hub.changed");
    }
    return problem ? { manifest: null, problem } : { manifest };
  }

  /**
   * What this machine knows, folded into the Hub's portable catalog, plus the
   * ignore list a Hub repository needs. A manifest that cannot be read is left
   * as it is: written over with this machine's projects alone, every other
   * machine's would be gone from the catalog.
   */
  writeHub(): Promise<HubManifest | null> {
    // One at a time: two that overlapped would each fold in the catalog as it was when it began.
    const run = this.hubWriting.then(() => this.writeHubNow());
    this.hubWriting = run.catch(() => undefined);
    return run;
  }

  private async writeHubNow(): Promise<HubManifest | null> {
    const dir = this.hub.dir;
    if (!dir && !this.hubBackend) return null;
    const now = Date.now();
    let current = emptyHub();
    if (this.hubBackend) current = this.hubBackend.read();
    else if (dir) {
      const { manifest, problem } = this.readHub(dir);
      if (problem) return null;
      current = manifest ?? emptyHub();
    }
    const mine: HubManifest = { v: 1, projects: [], repos: [], removed: [] };
    for (const entry of this.hub.catalog.projects()) {
      if (entry.sample || this.isPristineSeed(entry)) continue;
      let origin: { url: string | null; branch: string | null } | null = null;
      if (entry.dir && entry.git !== "none") {
        try {
          const g = this.git(entry.dir);
          origin = { url: await g.remoteUrl(), branch: await g.currentBranch() };
        } catch {
          origin = null;
        }
      }
      const was = current.projects.find((p) => p.id === entry.id);
      mine.projects.push(hubProjectOf(entry, origin, was?.updatedAt ?? now, was?.remote));
    }
    for (const [remote, repo] of Object.entries(this.hub.catalog.repos())) {
      if (repo.checkout) mine.repos.push({ remote, name: path.basename(repo.checkout) });
    }
    // Read after the awaits above: a project removed meanwhile is not listed again, and one added back is no longer removed.
    const live = new Set(this.hub.catalog.projects().map((entry) => entry.id));
    mine.projects = mine.projects.filter((p) => live.has(p.id));
    mine.removed = [...this.tombstones].filter(([id]) => !live.has(id)).map(([id, at]) => ({ id, at }));
    // Projects the manifest knows but this machine does not are kept: they are what "attach all" offers.
    const merged = mergeHubManifests(current, mine);
    // Replaced, never changed in place: the records may be the Hub backend's own.
    merged.projects = merged.projects.map((p) => {
      const fresh = mine.projects.find((m) => m.id === p.id);
      return fresh && !sameHubProject(fresh, p) ? { ...fresh, updatedAt: now } : p;
    });
    if (this.hubBackend) this.hubBackend.observe(mine);
    else if (dir) writeHubManifest(dir, merged);
    if (this.hubBackend || !dir) return merged;
    const body = ["# Written by Tomrade: projects with a repository of their own, the sample project, agent worktrees, cloned code.", ...[...this.hubLeavesOut(dir).map((each) => each.rel), "*.tmp", ".DS_Store"].sort(), ""].join("\n");
    writeOwn(path.join(dir, ".gitignore"), body);
    return merged;
  }

  /** The folders in the Hub that are not its repository's: cloned code, projects with a repository of their own, and the sample, which is this machine's. */
  private hubLeavesOut(dir: string): { rel: string; project: string | null }[] {
    const projects = this.hub.catalog.projects().flatMap((entry) => {
      const rel = entry.dir && (entry.sample || (entry.git === "dedicated" && !this.isPristineSeed(entry))) ? path.relative(dir, entry.dir) : "";
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? [{ rel: rel.split(path.sep).join("/") + "/", project: entry.name }] : [];
    });
    return [{ rel: "repos/", project: null }, { rel: "worktrees/", project: null }, ...projects];
  }

  /** The repository that `at` lies in within the Hub, whoever made it, and the project that is kept there. Not one begun in a folder that the Hub has the files of, nor one at `at` itself. */
  private async repositoryIn(dir: string, at: string, tracked: (rel: string) => Promise<boolean>): Promise<{ rel: string; project: string | null } | null> {
    const parts = at.split("/");
    for (let n = 1; n < parts.length; n++) {
      const rel = parts.slice(0, n).join("/");
      const root = path.join(dir, rel);
      if (!fs.existsSync(path.join(root, ".git")) || (await tracked(rel))) continue;
      const kept = this.hub.catalog.projects().find((entry) => entry.dir && !path.relative(root, entry.dir).startsWith("..") && !path.isAbsolute(path.relative(root, entry.dir)));
      return { rel: `${rel}/`, project: kept?.name ?? null };
    }
    return null;
  }

  /** What the Hub names, as far as this machine can act on it. */
  hubManifest(): HubManifest | null {
    const manifest = this.hubBackend ? this.hubBackend.read() : this.hub.dir ? this.readHub(this.hub.dir).manifest : null;
    return manifest && { ...manifest, projects: usableProjects(manifest.projects) };
  }

  async hubInfo(): Promise<{ dir: string | null; remote: RemoteRef | null; status: StorageStatus; manifest: HubManifest | null; attachable: string[] }> {
    const dir = this.hub.dir;
    const manifest = this.hubManifest();
    const attachable = (manifest?.projects ?? []).filter((p) => p.remote && !this.entry(p.id)).map((p) => p.id);
    return { dir, remote: this.hubBackend ? null : this.hub.remote, status: await this.hubStatus(), manifest, attachable };
  }

  private async hubRemote(): Promise<{ url: string; branch: string } | null> {
    const ref = this.hub.remote;
    if (!ref || !this.has(ref.provider)) return null;
    const provider = this.get(ref.provider);
    const target = await provider.toRemote(provider.configSchema.parse(ref.config));
    if (this.hub.dir) await this.cleanOrigin(this.hub.dir, target.url);
    return target;
  }

  async hubStatus(): Promise<StorageStatus> {
    if (this.hubBackend) return this.hubBackend.status();
    const dir = this.hub.dir;
    if (!dir) return LOCAL;
    if (!fs.existsSync(dir)) return { state: "unavailable", location: dir, detail: "Folder not found", lastSyncAt: null };
    if (this.hubUnreadable) return { state: "error", location: dir, detail: this.hubUnreadable, lastSyncAt: null };
    const remote = await this.hubRemote();
    if (!remote) return { state: "local", location: dir, lastSyncAt: null };
    const location = `${shownRemote(remote.url).replace(/^https?:\/\//, "").replace(/\.git$/, "")} · ${remote.branch}`;
    try {
      const g = this.git(dir);
      const probe = await g.probe(remote.branch);
      if (probe === "offline") return { state: "offline", location, detail: `Cannot reach ${location}`, lastSyncAt: null };
      if (this.hubPushFailed) return { ...this.hubPushFailed, location, lastSyncAt: null };
      if (probe === "absent") return { state: "ahead", location, detail: "Nothing published yet", lastSyncAt: null };
      await g.fetch(remote.branch);
      const counts = await g.aheadBehind(remote.branch);
      const dirty = (await this.runGit(["status", "--porcelain"], { cwd: dir, ok: true })).stdout.trim().length > 0;
      if (counts && counts.ahead && counts.behind) return { state: "diverged", location, detail: `${counts.ahead} local, ${counts.behind} remote commits`, lastSyncAt: null };
      if (counts?.behind) return { state: dirty ? "diverged" : "behind", location, detail: `${counts.behind} commits behind`, lastSyncAt: null };
      if (counts?.ahead || dirty) return { state: "ahead", location, lastSyncAt: null };
      return { state: "synced", location, lastSyncAt: null };
    } catch (error) {
      return { state: error instanceof GitMissingError ? "unavailable" : "error", location, detail: errorMessage(error), lastSyncAt: null };
    }
  }

  /** Make the Hub folder a repository of Tomrade's own and give it a remote. */
  async bindHub(providerId: string, rawConfig: unknown): Promise<StorageStatus> {
    if (this.hubBackend) throw new Error("This Hub syncs through your account; its legacy Git binding is inactive.");
    const dir = this.hub.dir;
    if (!dir) throw new HubUnconfiguredError();
    const provider = this.get(providerId);
    const config = provider.configSchema.parse(rawConfig) as Record<string, unknown>;
    const target = await provider.toRemote(config);
    const g = this.git(dir);
    const top = await g.toplevel();
    if (top && !sameFolder(top, dir)) throw new SharedCheckoutError(dir);
    if (!top) await g.init(target.branch);
    await provider.ensureRemote?.(config);
    await g.setRemote(target.url);
    this.hub.patchState({ remote: { provider: providerId, config } });
    return this.syncHub();
  }

  async unbindHub(): Promise<void> {
    if (this.hubBackend) throw new Error("This Hub syncs through your account.");
    const dir = this.hub.dir;
    if (dir) await bestEffort(this.git(dir).removeRemote(), this.home.logger, "removing the Hub's remote");
    this.hub.patchState({ remote: null });
    this.home.get("ipc")?.send("hub.changed");
  }

  /** Bring the remote's Hub in (merging the catalog and settings by their own rules), then push ours. */
  async syncHub(): Promise<StorageStatus> {
    if (this.hubBackend) { await this.writeHub(); return this.hubBackend.sync(); }
    const dir = this.hub.dir;
    if (!dir) return LOCAL;
    await this.writeHub();
    // A manifest that cannot be read is not committed or pushed either; the status says why.
    if (this.hubUnreadable) return this.hubStatus();
    const remote = await this.hubRemote();
    if (!remote) return this.hubStatus();
    const g = this.git(dir);
    const where = `origin/${remote.branch}`;
    const inWords = (error: unknown): never => {
      throw this.inWords(error, where);
    };
    await g.refuseUnderWay().catch(inWords);
    await g.commit(HUB_COMMIT);
    const probe = await g.probe(remote.branch);
    if (probe === "exists" && (await g.fetch(remote.branch))) {
      const counts = await g.aheadBehind(remote.branch);
      if (counts && counts.behind > 0) {
        // In turn with what else writes the catalog.
        const landed = this.hubWriting.then(() => this.landHub(g, remote.branch, counts.ahead === 0));
        this.hubWriting = landed.catch(() => undefined);
        await landed.catch(inWords);
        this.afterHubPull(dir);
        await this.writeHub();
        await g.commit(HUB_COMMIT);
      }
    }
    this.hubPushFailed = null;
    if (probe !== "offline") {
      const pushed = await g.push(remote.branch);
      if (!pushed.ok) {
        const detail = `Push to ${remote.branch} failed${pushed.detail ? `: ${pushed.detail}` : ""}`;
        this.hubPushFailed = { state: pushed.reach === "offline" ? "offline" : "error", detail };
        this.home.logger.warn(`storage: the Hub ${dir} not pushed — ${detail}`);
      }
    }
    this.home.get("ipc")?.send("hub.changed");
    void this.restoreMissing();
    return this.hubStatus();
  }

  /**
   * Takes the remote's Hub in the way a project's folder takes its own in: worked out first, held against the disk, then
   * put there. Where both moved git settles the files, but for those Tomrade writes, which have a rule each.
   */
  private async landHub(g: GitFolder, branch: string, forward: boolean): Promise<void> {
    const { dir } = g;
    const where = `origin/${branch}`;
    const w = STORAGE_WORDS(localeOf(this.home));
    const tip = await g.tip(branch);
    if (!tip) throw new Error(`${where} is not there any more`);
    const base = await g.mergeBase(tip);
    const link = (await g.newLinks(tip, base))[0];
    if (link !== undefined) throw new Error(w("linkedRemote", { at: link, where }));
    const leftOut = this.hubLeavesOut(dir);
    const known = new Map<string, Promise<boolean>>();
    const tracked = (rel: string) => {
      const told = known.get(rel) ?? g.tracksIn(rel);
      known.set(rel, told);
      return told;
    };
    const refuseIn = async (at: string) => {
      const left = leftOut.find((each) => `${folded(at)}/`.startsWith(folded(each.rel)));
      // One that the Hub had the files of goes on having them: refused, it would never be in step again.
      const out = left && !(await tracked(left.rel.slice(0, -1))) ? left : await this.repositoryIn(dir, at, tracked);
      if (out) throw out.project === null ? new InTheWayError(at) : new Error(w("hubTaken", { at: out.rel, where, project: out.project }));
    };
    const plan = async () => {
      // Where ours stands, theirs lands beside it for the person to look at.
      const landing = await g.plan(tip, forward, { beside: (rel) => (HUB_OWN.has(folded(rel)) ? null : `${rel}.conflict-${tip.slice(0, 8)}`) }).catch(async (error: unknown) => {
        if (error instanceof InTheWayError) await refuseIn(error.at);
        throw error;
      });
      // A pointer to a repository puts nothing there.
      for (const change of landing.changes) if (change.kind !== "repository") await refuseIn(change.path);
      return landing;
    };
    // Looked through whole before anything of it is taken.
    let landing = await plan();
    const manifest = forward ? null : await g.show(tip, HUB_MANIFEST);
    let catalog: HubManifest | null = null;
    if (manifest !== null) {
      try {
        catalog = mergeHubManifests(readHubManifest(dir) ?? emptyHub(), parseHubManifest(manifest));
      } catch (error) {
        throw error instanceof HubManifestUnreadableError ? error : new HubManifestUnreadableError(`${where}:${HUB_MANIFEST}`, errorMessage(error));
      }
      // Ours has all of theirs before it meets it: whatever stops this in between, nothing of the two is lost.
      writeHubManifest(dir, catalog);
    }
    const settings = forward ? null : await g.show(tip, "settings.json");
    if (settings) this.mergeUserSettings(settings);
    if (!forward && (await g.commit(HUB_COMMIT))) landing = await plan();
    await g.land(landing);
    if (catalog) writeHubManifest(dir, catalog);
  }

  /** After the remote's files landed: the settings that arrived are folded in by their stamps, the catalog re-read. */
  private afterHubPull(dir: string): void {
    const file = path.join(dir, "settings.json");
    if (fs.existsSync(file)) this.mergeUserSettings(fs.readFileSync(file, "utf8"));
    this.home.emit("hub/configured", dir);
  }

  private mergeUserSettings(text: string): void {
    const settings = this.home.get("settings");
    if (!settings) return;
    try {
      settings.mergeUser(JSON.parse(text));
    } catch {
      // not ours to parse
    }
  }

  /** Bring back, now, every project the Hub's catalog names and this machine lacks; resolves with their ids. */
  attachAll(): Promise<string[]> {
    this.restorer.scan();
    this.restorer.retry(() => true);
    return this.restorer.run();
  }

  /**
   * Write out every project at once; what the quit path calls. Nothing asks a
   * remote for its status or news, so a quit with nothing to push stays local.
   * A publish already under way finishes first: the two never meet in git.
   */
  async flushAll(reason = "quit"): Promise<void> {
    const ids = this.hub.catalog
      .projects()
      .filter((entry) => entry.dir && (this.ctx.db as Db).has(entry.id))
      .map((entry) => entry.id);
    await Promise.all(
      ids.map((id) => this.inTurn(id, () => this.writeOut(id, reason, { leaving: true })).catch((error) => this.home.logger.warn(`storage: ${id} not published — ${errorMessage(error)}`)))
    );
  }
}
