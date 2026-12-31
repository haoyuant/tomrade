import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileReference } from "@tomradex/domain";
import { GitFolder, SyncRecorder, execGit, type Git, type SyncProgress, type SyncTrace } from "@tomradex/git";
import { isTextMime, looksBinary, mimeOf } from "./mime.js";
import { DEFAULT_AGENT_POLICY, DEFAULT_SYNC_POLICY, GitProjection, STORE_CONFIG, blobId, exclusiveTransport, isolated, contains, emptyStoredPolicy, emptySyncState, listingAt, loadJson, policyAt, readStoredPolicy, remoteDirectory, saveJson, collidesWithProject, type StoredPolicy, type SyncState, type VersionRecord } from "./git-sync.js";
import { boundDirectory, ensureStoreId, homeForm, otherStoreHere, presenceKey, separateWorlds, storeId } from "./scopes.js";
import type { ExchangeFailure } from "./sync-failure.js";
import {
  FileChangedError,
  FileMovedOnError,
  InvalidPathError,
  ProjectRepositoryError,
  type ConflictChoice,
  type FileChange,
  type FileConflict,
  type FileContent,
  type FileEntry,
  type FileStore,
  type FileVersion,
  type FileSearchInput,
  type FileSearchHit,
  type FileSearchResult,
  type FilesAgentPolicy,
  type FilesStatus,
  type FilesSyncFailure,
  type FilesSyncPolicy,
  type ListMode,
  type PathPolicy,
  type ProjectRepository,
  type SyncMode,
  type WriteEntry,
  type WriteOptions
} from "./types.js";
import { errorMessage, refuseLinks, writeFileAtomic } from "@tomradex/contracts";

export const IDS_DIR = ".tomrade-files";
export const IDS_FILE = `${IDS_DIR}/ids.jsonl`;
/** One line per store that ever synced here, so two folders on one machine serving the same project are found out. */
const STORES_DIR = `${IDS_DIR}/stores`;
const KEEP = ".keep";
const TEXT_LIMIT = 2 * 1024 * 1024;
/** The most of a binary file a read hands back; anything a ticket body links must fit. */
export const BINARY_LIMIT = 8 * 1024 * 1024;
export const TREE_LIMIT = 20_000;
export const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
const UNMERGED = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
const DIRECTORY_CHANGED = "Remote directory changed: open a new local store and retain this store for version references";
/** Pushes in a row that put back what the remote had just undone, before sharing stops to wait. */
const FLIP_ROUNDS = 3;
const UNREACHABLE = /fetch failed|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|socket hang up|network/i;

export interface GitRemoteTarget {
  url: string;
  branch: string;
  directory?: string;
}

export interface GitStoreOptions {
  git: Git;
  gitBinary: string;
  dir: string;
  /** Throws, in the person's words, when the way to a path in `dir` leads through a link. Without it, links in `dir` itself are refused. */
  guard?(abs: string): void;
  /** Resolved on every use, so a changed credential is picked up. Null: this machine only. */
  remote: (() => Promise<GitRemoteTarget> | GitRemoteTarget) | null;
  /** Bring the remote into being before the first push. */
  ensureRemote?: () => Promise<void>;
  /** The repository holding the project itself; neither its root nor the store's own folder in it is shared. */
  projectRepository?: () => Promise<ProjectRepository | null>;
  /** Non-secret, for status lines; the folder when null. */
  location: string | null;
  warn(message: string): void;
  onChange(paths?: string[]): void;
  /** A sync with the remote moved on a step, or its transfer did; null once it ended. Paced, never a flood. */
  onProgress?(progress: SyncProgress | null): void;
  watch?: boolean;
  /** Outside edits are saved this long after the last one. */
  settleMs?: number;
  /** A save is pushed this long after it, when there is a remote. */
  pushMs?: number;
}

/** Relative, forward-slashed, inside the store, nothing hidden. "" is the root. */
export function normalizeRel(input: string): string {
  const cleaned = input.trim().replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "").replace(/\/{2,}/g, "/");
  if (!cleaned) return "";
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || part.startsWith(".")) throw new InvalidPathError(input);
  }
  return parts.join("/");
}

const hidden = (rel: string): boolean => rel.split("/").some((part) => part.startsWith("."));

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text);

interface LedgerLine {
  id: string;
  path: string | null;
  at: number;
}

export interface Ledger {
  byId: Map<string, { path: string | null; at: number }>;
  byPath: Map<string, string>;
}

/**
 * The id ledger is append-only and merges by union, so both machines' lines
 * survive a clash; the latest `at` per id wins, and a path names the id that
 * last claimed it.
 */
/** Leaves what is there already, a link too, wherever it leads. */
function writeOnce(file: string, body: string): void {
  try {
    fs.writeFileSync(file, body, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** The ledger is anyone's to write: a path in it may not climb out of the folder. */
const staysInside = (rel: string): boolean => !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes("..");

export function parseLedger(text: string): Ledger {
  const lines: LedgerLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const line = JSON.parse(raw) as Partial<LedgerLine>;
      if (typeof line.id === "string" && (line.path === null || (typeof line.path === "string" && staysInside(line.path))) && typeof line.at === "number") lines.push(line as LedgerLine);
    } catch {
      // a torn line from a sync tool; the next save rewrites nothing, later lines still count
    }
  }
  lines.sort((a, b) => a.at - b.at);
  const byId = new Map<string, { path: string | null; at: number }>();
  for (const line of lines) byId.set(line.id, { path: line.path, at: line.at });
  const byPath = new Map<string, string>();
  for (const [id, { path: p }] of [...byId].sort((a, b) => a[1].at - b[1].at)) if (p !== null) byPath.set(p, id);
  return { byId, byPath };
}

/** Whether a ledger publishes exactly the ids, paths and stamps `lines` would. */
function sameLedger(lines: LedgerLine[], ledger: Ledger): boolean {
  const live = [...ledger.byId].filter(([, v]) => v.path !== null);
  return live.length === lines.length && lines.every((line) => {
    const theirs = ledger.byId.get(line.id);
    return theirs?.path === line.path && theirs.at === line.at;
  });
}

export function contentOf(rel: string, bytes: Buffer, fileId: string | null, versionId: string | null): FileContent {
  const mime = mimeOf(rel);
  const base = { path: rel, name: rel.split("/").pop() ?? rel, fileId, versionId, size: bytes.length, hash: sha256(bytes) };
  if (isTextMime(mime) && !looksBinary(bytes)) {
    const truncated = bytes.length > TEXT_LIMIT;
    return { ...base, mime, encoding: "utf8", body: (truncated ? bytes.subarray(0, TEXT_LIMIT) : bytes).toString("utf8"), truncated };
  }
  const truncated = bytes.length > BINARY_LIMIT;
  return { ...base, mime: isTextMime(mime) ? "application/octet-stream" : mime, encoding: "base64", body: truncated ? "" : bytes.toString("base64"), truncated };
}

const execBuffer = (binary: string, args: string[], cwd: string): Promise<Buffer | null> =>
  execGit(binary, [...STORE_CONFIG, ...args], { cwd, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 }).then(
    (r) => r.stdout,
    () => null
  );

interface StagedChange {
  status: "A" | "M" | "D" | "R" | "T";
  from?: string;
  path: string;
}

const changeOf = (xy: string): FileChange | undefined => {
  if (UNMERGED.has(xy)) return "conflicted";
  if (xy === "??" || xy[0] === "A" || xy[1] === "A") return "added";
  if (xy[0] === "R" || xy[1] === "R") return "renamed";
  if (xy[0] === "D" || xy[1] === "D") return "deleted";
  if (xy[0] === "M" || xy[1] === "M" || xy[0] === "T" || xy[1] === "T") return "modified";
  return undefined;
};

/**
 * A folder of files kept as a git repository: every save is a version, ids
 * follow files across renames, and a remote — when the backend supplies one —
 * is fetched, merged and pushed. Conflicts are left in the working copy for a
 * person to settle; nothing here ever forces.
 */
export class GitFileStore implements FileStore {
  readonly dir: string;
  private readonly g: GitFolder;
  private readonly runner: Git;
  private readonly transport: Git;
  private branch = "main";
  private watcher: fs.FSWatcher | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private pushTimer: ReturnType<typeof setTimeout> | null = null;
  private quietUntil = 0;
  private syncing = false;
  private syncQueue: Promise<FilesStatus> | null = null;
  /** A change asked for a push while a sync ran; one more follows it. */
  private changedMidSync = false;
  private lastSyncAt: number | null = null;
  private problem: { state: "offline" | "error"; detail?: string; failure?: FilesSyncFailure } | null = null;
  private recorder: SyncRecorder | null = null;
  /** The last exchange with the remote, kept until the next one. */
  private trace: SyncTrace | null = null;
  /** The trees the last push replaced and published, and how many syncs in a row found the remote back at the replaced one. */
  private flip = { replaced: null as string | null, published: "", rounds: 0 };
  private ensured = false;
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private policy: FilesSyncPolicy = { ...DEFAULT_SYNC_POLICY };
  private agents: FilesAgentPolicy = { ...DEFAULT_AGENT_POLICY };
  private syncState: SyncState = emptySyncState();
  /** The version each path last changed in, so publishing never has to ask git per file. */
  private latest: Record<string, string> = {};
  private stateKey = "";
  private syncedHead: string | null = null;
  private policyDirty = false;
  private agentsDirty = false;
  /** Other folders on this machine that sync the same shared files. */
  private elsewhere: string[] = [];
  /** What each store line the remote holds says, by blob id: read once. */
  private presence = new Map<string, { store: string; folder: string } | null>();

  constructor(private readonly opts: GitStoreOptions) {
    this.dir = opts.dir;
    // Asked at each step: a store stays open for days, and its folder may be swapped for a link meanwhile.
    const here = (git: Git): Git => async (args, o) => {
      this.abs("");
      return git(args, o);
    };
    this.runner = here(isolated(opts.git, true));
    this.transport = here(isolated(opts.git));
    this.g = new GitFolder(this.runner, opts.dir);
  }

  private git(args: string[], o: { ok?: boolean } = {}) {
    return this.runner(args, { cwd: this.dir, ...o });
  }

  /** Index-changing git calls run one at a time; an agent's write must not interleave with the watcher's save. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Never through a link, which could lead out of the project's folder. */
  private abs(rel: string): string {
    const abs = path.join(this.dir, ...rel.split("/"));
    if (this.opts.guard) this.opts.guard(abs);
    else refuseLinks(this.dir, abs);
    return abs;
  }

  private quiet(ms = 1_500): void {
    this.quietUntil = Date.now() + ms;
  }

  // ── lifecycle ───────────────────────────────────────────────────────────────

  async open(): Promise<this> {
    this.abs(IDS_FILE);
    fs.mkdirSync(this.dir, { recursive: true });
    const remote = this.opts.remote ? await this.opts.remote() : null;
    const directory = remote ? remoteDirectory(remote.directory) : null;
    const previous = boundDirectory(this.dir);
    if (directory !== null && separateWorlds(previous, directory)) throw new Error(DIRECTORY_CHANGED);
    if (remote) this.branch = remote.branch || "main";
    const created = !fs.existsSync(path.join(this.dir, ".git"));
    if (created) await this.git(["init", "-q", "-b", this.branch]);
    await this.g.ensureIdentity();
    ensureStoreId(this.dir, created);
    // Where the store has been bound is remembered even while it is not: a root's content is not a folder's.
    const bound = directory ?? previous;
    if (bound !== null) saveJson(path.join(this.dir, ".git", "files-target.json"), { directory: bound });
    // The remote lives with the projection; an origin left here would push the whole history.
    await this.g.removeRemote();
    const stored = readStoredPolicy(loadJson<unknown>(this.meta("policy.json"), null)) ?? emptyStoredPolicy();
    this.policy = stored.sync;
    this.agents = stored.agents;
    this.latest = loadJson(this.meta("latest.json"), {});
    if (remote) this.loadSyncState(new GitProjection(this.transport, this.opts.gitBinary, this.dir, remote).key);
    this.scaffold();
    const fresh = !(await this.head());
    if (fresh) await this.commitAll("Files store created");
    // A first copy waits for the remote's files; an existing one shows what it has and catches up behind.
    if (remote && fresh) await this.doSync(false);
    else if (remote) void this.sync().catch((error) => this.opts.warn(`sync failed: ${errorMessage(error)}`));
    this.watch();
    return this;
  }

  private meta(name: string): string { return path.join(this.dir, ".git", "files-sync", name); }

  /** Both dimensions live in one file; writing one always writes the pair. */
  private savePolicy(): void {
    saveJson(this.meta("policy.json"), { v: 2, sync: this.policy, agents: this.agents } satisfies StoredPolicy);
  }

  async syncPolicy(): Promise<FilesSyncPolicy> { return structuredClone(this.policy); }

  async agentPolicy(): Promise<FilesAgentPolicy> { return structuredClone(this.agents); }

  setAgentRules(paths: string[], mode: ListMode | "inherit"): Promise<FilesAgentPolicy> {
    return this.locked(async () => {
      if (!["listed", "unlisted", "inherit"].includes(mode)) throw new Error("Invalid listing mode");
      for (const rel of [...new Set(paths.map(normalizeRel))]) {
        if (!rel) this.agents.default = mode === "inherit" ? "listed" : mode;
        else {
          this.agents.rules = this.agents.rules.filter((r) => r.path !== rel);
          if (mode !== "inherit") this.agents.rules.push({ path: rel, mode });
        }
      }
      this.savePolicy();
      this.agentsDirty = true;
      this.afterChange();
      return this.agentPolicy();
    });
  }

  setSyncRules(paths: string[], mode: SyncMode | "inherit"): Promise<FilesSyncPolicy> {
    return this.locked(async () => {
      if (!["shared", "local", "inherit"].includes(mode)) throw new Error("Invalid sync mode");
      const rels = [...new Set(paths.map(normalizeRel))];
      // Save under the old policy so a newly shared path cannot publish private drafts.
      await this.commitAll("Saved before sync policy change");
      for (const rel of rels) {
        if (!rel) this.policy.default = mode === "inherit" ? "shared" : mode;
        else {
          this.policy.rules = this.policy.rules.filter((r) => r.path !== rel);
          if (mode !== "inherit") this.policy.rules.push({ path: rel, mode });
        }
      }
      this.savePolicy();
      this.policyDirty = true;
      this.afterChange();
      return this.syncPolicy();
    });
  }

  private loadSyncState(key: string): void {
    if (this.stateKey === key) return;
    this.stateKey = key;
    const loaded = loadJson<Partial<SyncState> | null>(this.meta(`targets/${key}.json`), null);
    // An earlier draft kept other digests; starting over only means the first exchange compares both sides afresh.
    this.syncState = loaded?.v === 2 ? (loaded as SyncState) : emptySyncState();
    this.syncedHead = this.syncState.head ?? null;
    this.policyDirty = !!this.syncState.policy && JSON.stringify(this.policy) !== JSON.stringify(this.syncState.policy);
    this.agentsDirty = !!this.syncState.agents && JSON.stringify(this.agents) !== JSON.stringify(this.syncState.agents);
  }

  private saveSyncState(): void {
    if (this.stateKey) saveJson(this.meta(`targets/${this.stateKey}.json`), this.syncState);
  }

  /** "versions/<fileId>/<versionId>", or null for a pair that could never have been one of ours. */
  private recordPath(ref: FileReference): string | null {
    return /^[a-zA-Z0-9-]+$/.test(ref.fileId) && /^[0-9a-f]{40}$/.test(ref.versionId) ? `versions/${ref.fileId}/${ref.versionId}` : null;
  }

  /** The portable record of a version, when this store has one. */
  private record(ref: FileReference): VersionRecord | null {
    const rel = this.recordPath(ref);
    if (!rel) return null;
    const loaded = loadJson<{ path?: unknown; body?: unknown } | null>(this.meta(`${rel}.json`), null);
    if (!loaded || typeof loaded.path !== "string") return null;
    const record = { fileId: ref.fileId, versionId: ref.versionId, path: loaded.path };
    if (typeof loaded.body === "string") {
      // An early draft kept the bytes inside the record; move them beside it once.
      if (!fs.existsSync(this.meta(rel))) fs.writeFileSync(this.meta(rel), Buffer.from(loaded.body, "base64"));
      saveJson(this.meta(`${rel}.json`), record);
    }
    return record;
  }

  private records(): VersionRecord[] {
    const root = this.meta("versions");
    const out: VersionRecord[] = [];
    if (!fs.existsSync(root)) return out;
    for (const fileId of fs.readdirSync(root)) {
      for (const name of fs.readdirSync(path.join(root, fileId))) {
        if (!name.endsWith(".json")) continue;
        const record = this.record({ fileId, versionId: name.slice(0, -5) });
        if (record) out.push(record);
      }
    }
    return out;
  }

  /** Remember a version portably. Bytes are kept only for versions that are not commits of this store. */
  private async archive(record: VersionRecord, bytes: Buffer | null): Promise<void> {
    const rel = this.recordPath(record);
    if (!rel || !record.path || normalizeRel(record.path) !== record.path) throw new Error("Invalid version record");
    const existing = this.record(record);
    if (existing && existing.path !== record.path) throw new Error(`Version ${record.versionId} of ${record.fileId} is recorded at two paths`);
    if (bytes && !fs.existsSync(this.meta(rel)) && !(await this.commitOf(record.versionId))) {
      fs.mkdirSync(path.dirname(this.meta(rel)), { recursive: true });
      fs.writeFileSync(this.meta(rel), bytes);
    }
    if (!existing) saveJson(this.meta(`${rel}.json`), { fileId: record.fileId, versionId: record.versionId, path: record.path });
  }

  /** A recorded version's bytes: from beside the record, else from this store's own history. */
  private async versionBytes(record: VersionRecord): Promise<Buffer | null> {
    const rel = this.recordPath(record)!;
    if (fs.existsSync(this.meta(rel))) return fs.readFileSync(this.meta(rel));
    return this.showBuffer(`${record.versionId}:${record.path}`);
  }

  /** Take the remote's version records; each is immutable and kept whatever the selection says now. */
  private async importRecords(projection: GitProjection): Promise<void> {
    const base = `${IDS_DIR}/versions/`;
    for (const p of projection.paths()) {
      if (!p.startsWith(base) || !p.endsWith(".json")) continue;
      const [fileId = "", name = ""] = p.slice(base.length).split("/");
      const ref = { fileId, versionId: name.slice(0, -5) };
      const rel = this.recordPath(ref);
      if (!rel || `${IDS_DIR}/${rel}.json` !== p) throw new Error(`Invalid remote version record: ${p}`);
      const known = this.record(ref);
      if (known && projection.oid(p) === blobId(Buffer.from(JSON.stringify(known)))) continue;
      const incoming = JSON.parse((await projection.read(p))!.toString("utf8")) as { fileId?: unknown; versionId?: unknown; path?: unknown; body?: unknown };
      if (incoming.fileId !== fileId || incoming.versionId !== ref.versionId || typeof incoming.path !== "string") throw new Error(`Invalid remote version record: ${p}`);
      if (typeof incoming.body === "string") {
        // An early draft published the bytes inside the record; take them, and let the export publish it properly.
        await this.archive({ ...ref, path: incoming.path }, Buffer.from(incoming.body, "base64"));
        await projection.write(p, null);
        continue;
      }
      const bytes = await projection.read(`${IDS_DIR}/${rel}`);
      if (!bytes) throw new Error(`Remote version record without its bytes: ${p}`);
      await this.archive({ ...ref, path: incoming.path }, bytes);
    }
  }

  /** Publish records of shared versions the remote lacks. Private paths, and versions from before a path was shared, stay here. */
  private async exportRecords(projection: GitProjection, selected: (p: string) => boolean): Promise<void> {
    for (const record of this.records()) {
      if (!selected(record.path)) continue;
      const rel = `${IDS_DIR}/${this.recordPath(record)!}`;
      if (projection.has(`${rel}.json`)) continue;
      const bytes = await this.versionBytes(record);
      if (!bytes) {
        this.opts.warn(`version ${record.versionId} of ${record.path} could not be read to publish`);
        continue;
      }
      await projection.write(rel, bytes);
      await projection.write(`${rel}.json`, Buffer.from(JSON.stringify(record)));
    }
  }

  private scaffold(): void {
    const write = (rel: string, body: string) => writeOnce(path.join(this.dir, rel), body);
    write(".gitattributes", ["# One line per file id; git keeps both sides of a clash and Tomrade takes the latest.", `${IDS_FILE} merge=union`, ""].join("\n"));
    write(".gitignore", [".DS_Store", "Thumbs.db", "*.tmp", ""].join("\n"));
    fs.mkdirSync(path.join(this.dir, IDS_DIR), { recursive: true });
    write(IDS_FILE, "");
  }

  close(): void {
    this.closed = true;
    this.unwatch();
    if (this.settleTimer) clearTimeout(this.settleTimer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
  }

  private watch(): void {
    if (this.opts.watch === false || this.watcher) return;
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, (_event, name) => {
        const rel = String(name ?? "").replace(/\\/g, "/");
        if (rel === ".git" || rel.startsWith(".git/") || rel.endsWith(".tmp")) return;
        if (Date.now() < this.quietUntil) return;
        this.scheduleSettle();
      });
      this.watcher.on("error", () => this.unwatch());
    } catch {
      // no recursive watch here; the periodic sync still saves outside edits
    }
  }

  private unwatch(): void {
    this.watcher?.close();
    this.watcher = null;
  }

  private scheduleSettle(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.settle("Edited outside Tomrade")
        .then((saved) => saved && this.afterChange())
        .catch((error) => this.opts.warn(`save failed: ${errorMessage(error)}`));
    }, this.opts.settleMs ?? 1_500);
    this.settleTimer.unref?.();
  }

  /** `paths` when this store's own write knows what it touched. */
  private afterChange(paths?: string[]): void {
    this.opts.onChange(paths);
    if (this.opts.remote) this.schedulePush();
  }

  private schedulePush(): void {
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      // The sync under way may have taken its snapshot before this change: another follows it.
      if (this.syncQueue) this.changedMidSync = true;
      void this.sync().catch((error) => this.opts.warn(`sync failed: ${errorMessage(error)}`));
    }, this.opts.pushMs ?? 3_000);
    this.pushTimer.unref?.();
  }

  // ── git plumbing ────────────────────────────────────────────────────────────

  async head(): Promise<string | null> {
    const r = await this.git(["rev-parse", "--verify", "-q", "HEAD"], { ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /** The blob or tree a path names at a version, or null when it is not there. Same id, same content. */
  private async objectAt(rev: string, rel: string): Promise<string | null> {
    const r = await this.git(["rev-parse", "--verify", "-q", `${rev}:${rel}`], { ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  private merging(): boolean {
    return fs.existsSync(path.join(this.dir, ".git", "MERGE_HEAD"));
  }

  private readLedger(): Ledger {
    try {
      return parseLedger(fs.readFileSync(path.join(this.dir, IDS_FILE), "utf8"));
    } catch {
      return { byId: new Map(), byPath: new Map() };
    }
  }

  /** Every path with a pending change, keyed by path; renames are keyed by their new name. */
  private async statusMap(): Promise<Map<string, FileChange>> {
    const r = await this.git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { ok: true });
    const out = new Map<string, FileChange>();
    if (r.code !== 0) return out;
    const tokens = r.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.length < 4) continue;
      const xy = token.slice(0, 2);
      const p = token.slice(3);
      if (xy[0] === "R" || xy[0] === "C") i++;
      const change = changeOf(xy);
      if (change) out.set(p, change);
    }
    for (const p of Object.keys(this.syncState.conflicts)) out.set(p, "conflicted");
    return out;
  }

  private async unmergedPaths(): Promise<string[]> {
    return [...(await this.statusMap())].filter(([, change]) => change === "conflicted").map(([p]) => p);
  }

  private async stagedChanges(): Promise<StagedChange[]> {
    const r = await this.git(["diff", "--cached", "--name-status", "-M", "-z"], { ok: true });
    const changes: StagedChange[] = [];
    if (r.code !== 0) {
      // No HEAD to diff against: everything in the index is new.
      const all = await this.git(["ls-files", "-z", "--cached"], { ok: true });
      for (const p of all.stdout.split("\0").filter(Boolean)) changes.push({ status: "A", path: p });
      return changes;
    }
    const tokens = r.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i]!;
      if (!status) continue;
      const kind = status[0] as StagedChange["status"];
      if (kind === "R" || (kind as string) === "C") {
        changes.push({ status: "R", from: tokens[i + 1]!, path: tokens[i + 2]! });
        i += 2;
      } else {
        changes.push({ status: kind, path: tokens[i + 1]! });
        i += 1;
      }
    }
    return changes;
  }

  /**
   * Give every saved file an id, carry ids across renames, and close the ids of
   * deleted files. `carry` names the id a path had at the version being
   * restored, so a file that comes back is the same file, not a new one.
   */
  private async recordIds(changes: StagedChange[], carry: Map<string, string> = new Map()): Promise<void> {
    const ledger = this.readLedger();
    const at = Math.max(Date.now(), ...[...ledger.byId.values()].map((v) => v.at + 1));
    const lines: LedgerLine[] = [];
    const claimed = new Set<string>();
    const carriedIds = new Set(carry.values());
    for (const change of changes) {
      if (hidden(change.path) || change.path.endsWith(`/${KEEP}`) || change.path === KEEP) continue;
      if (change.status === "D") {
        const id = ledger.byPath.get(change.path);
        // An id about to be claimed again elsewhere — a move being put back — is not closed.
        if (id && !carriedIds.has(id)) lines.push({ id, path: null, at });
        continue;
      }
      const wanted = carry.get(change.path);
      if (wanted && ledger.byPath.get(change.path) === wanted) continue;
      if ((ledger.byPath.get(change.path) && !wanted) || claimed.has(change.path)) continue;
      const carried = change.status === "R" && change.from ? ledger.byPath.get(change.from) : undefined;
      lines.push({ id: wanted ?? carried ?? randomUUID(), path: change.path, at });
      claimed.add(change.path);
    }
    if (!lines.length) return;
    fs.appendFileSync(this.abs(IDS_FILE), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
    await this.git(["add", "--", IDS_FILE]);
  }

  /** Stage everything but files still in conflict, and commit when there is anything to commit. */
  private async commitAll(msg: string, carry?: Map<string, string>): Promise<boolean> {
    const pending = await this.statusMap();
    const conflicted = [...pending].filter(([p, change]) => change === "conflicted" && !this.syncState.conflicts[p]).map(([p]) => p);
    if (conflicted.length) {
      // `add -A .` would mark the clashes resolved, markers and all, and an
      // exclude pathspec does not stop it: name the other paths one by one.
      const others = [...pending.keys()].filter((p) => !conflicted.includes(p));
      for (let i = 0; i < others.length; i += 200) await this.git(["add", "-A", "--", ...others.slice(i, i + 200)]);
      return false;
    }
    // Every sweep saves two or three times: with nothing pending, staging would only rewrite the index.
    if (!pending.size && !carry?.size && !this.merging()) return false;
    await this.git(["add", "-A"]);
    const changes = await this.stagedChanges();
    const identityChanges: StagedChange[] = [...(carry ?? [])].filter(([p, id]) => this.readLedger().byPath.get(p) !== id && !changes.some((c) => c.path === p)).map(([p]) => ({ status: "M", path: p }));
    if (!changes.length && !identityChanges.length && !this.merging()) return false;
    for (const change of changes) if (change.status === "R" && change.from) {
      for (const rules of [this.policy.rules, this.agents.rules]) {
        for (const rule of rules) if (contains(change.from, rule.path)) rule.path = change.path + rule.path.slice(change.from.length);
      }
    }
    this.savePolicy();
    await this.recordIds([...changes, ...identityChanges], carry);
    await this.g.ensureIdentity();
    this.quiet();
    try {
      await this.git(["commit", "-q", "--no-edit", "-m", msg]);
    } catch (error) {
      // Another git committed what we staged in between (the store this one replaced, finishing its last step): nothing
      // was left to record here, which is no failure, as GitFolder.commit has it.
      const staged = (await this.git(["diff", "--cached", "--quiet"], { ok: true })).code !== 0;
      if (!staged && !this.merging()) return false;
      throw error;
    }
    const versionId = (await this.head())!;
    const ledger = this.readLedger();
    for (const change of changes) {
      if (change.status === "R" && change.from) delete this.latest[change.from];
      if (change.status === "D") delete this.latest[change.path];
      else this.latest[change.path] = versionId;
      const fileId = ledger.byPath.get(change.path);
      if (!fileId || change.status === "D" || policyAt(this.policy, change.path).mode !== "shared") continue;
      await this.archive({ fileId, versionId, path: change.path }, null);
    }
    saveJson(this.meta("latest.json"), this.latest);
    return true;
  }

  /** The version a path last changed in; asked of git once for files from before this was kept. */
  private async versionOf(rel: string): Promise<string | null> {
    if (!this.latest[rel]) {
      const r = await this.git(["log", "-1", "--format=%H", "--", rel], { ok: true });
      const sha = r.stdout.trim();
      if (r.code !== 0 || !sha) return null;
      this.latest[rel] = sha;
      saveJson(this.meta("latest.json"), this.latest);
    }
    return this.latest[rel]!;
  }

  private showBuffer(spec: string): Promise<Buffer | null> {
    return execBuffer(this.opts.gitBinary, ["show", spec], this.dir);
  }

  // ── reads ───────────────────────────────────────────────────────────────────

  private entryOf(rel: string, isDir: boolean, stat: fs.Stats, ledger: Ledger, changes: Map<string, FileChange>): FileEntry {
    const prefix = `${rel}/`;
    const change = isDir ? ([...changes].some(([p, c]) => c === "conflicted" && p.startsWith(prefix)) ? "conflicted" : undefined) : changes.get(rel);
    return {
      path: rel,
      name: rel.split("/").pop() ?? rel,
      kind: isDir ? "dir" : "file",
      size: isDir ? 0 : stat.size,
      modifiedAt: Math.round(stat.mtimeMs),
      fileId: isDir ? null : (ledger.byPath.get(rel) ?? null),
      sync: policyAt(this.policy, rel, isDir),
      listing: listingAt(this.agents, rel, isDir),
      ...(change ? { change } : {})
    };
  }

  private async readDir(rel: string, ledger: Ledger, changes: Map<string, FileChange>): Promise<FileEntry[]> {
    const abs = rel ? this.abs(rel) : this.dir;
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(abs, { withFileTypes: true });
    } catch {
      return [];
    }
    const entries: FileEntry[] = [];
    for (const d of dirents) {
      if (d.name.startsWith(".") || !(d.isFile() || d.isDirectory())) continue;
      const p = rel ? `${rel}/${d.name}` : d.name;
      try {
        entries.push(this.entryOf(p, d.isDirectory(), fs.statSync(path.join(abs, d.name)), ledger, changes));
      } catch {
        // gone between readdir and stat
      }
    }
    return entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) : a.kind === "dir" ? -1 : 1));
  }

  async list(dir = ""): Promise<FileEntry[]> {
    const rel = normalizeRel(dir);
    return this.readDir(rel, this.readLedger(), await this.statusMap());
  }

  async tree(): Promise<FileEntry[]> {
    const ledger = this.readLedger();
    const changes = await this.statusMap();
    const out: FileEntry[] = [];
    const walk = async (rel: string): Promise<void> => {
      for (const entry of await this.readDir(rel, ledger, changes)) {
        if (out.length >= TREE_LIMIT) return;
        out.push(entry);
        if (entry.kind === "dir") await walk(entry.path);
      }
    };
    await walk("");
    return out;
  }

  /**
   * `git grep` over the working copy: the tracked files plus anything saved but
   * not yet committed, which is exactly the set the store shows. Literal by
   * default, because the queries are written by a model and a pathological
   * expression must not be able to hold the store open.
   */
  async search(input: FileSearchInput): Promise<FileSearchResult> {
    const scope = input.path ? normalizeRel(input.path) : "";
    const pathspec = [
      ...(scope ? [`:(literal)${scope}`, `:(literal)${scope}/`] : []),
      ...(input.glob ? [scope ? `:(glob)${scope}/**/${input.glob}` : `:(glob)**/${input.glob}`] : [])
    ];
    const hits: FileSearchHit[] = [];
    const truncated: string[] = [];
    for (const query of input.queries) {
      if (!query.trim()) continue;
      const args = [
        "grep", "--no-color", "-I", "-n", "-z", "--untracked",
        input.regex ? "-E" : "-F",
        ...(input.caseSensitive ? [] : ["-i"]),
        "-e", query,
        ...(pathspec.length ? ["--", ...pathspec] : [])
      ];
      const out = await this.grep(args);
      let found = 0;
      for (const line of out.split("\n")) {
        if (!line) continue;
        const parts = line.split("\0");
        if (parts.length < 3) continue;
        const [rel, lineNo] = parts as [string, string, string];
        const text = parts.slice(2).join("\0");
        // The store's own bookkeeping is not somebody's document.
        if (hidden(rel)) continue;
        if (found >= input.max) { if (!truncated.includes(query)) truncated.push(query); break; }
        found++;
        hits.push({ query, path: rel, line: Number(lineNo) || 0, text: clip(text.trim(), 200) });
      }
    }
    return { hits, truncated };
  }

  /** Exit 1 is "no match", not a failure; anything slower than this is a query not worth waiting for. */
  private grep(args: string[]): Promise<string> {
    return execGit(this.opts.gitBinary, [...STORE_CONFIG, ...args], { cwd: this.dir, maxBuffer: 8 * 1024 * 1024, timeout: 10_000 }).then(
      (r) => r.stdout,
      (error: { stdout?: string }) => error.stdout ?? ""
    );
  }

  async read(p: string): Promise<FileContent | null> {
    const rel = normalizeRel(p);
    if (!rel) return null;
    let bytes: Buffer;
    try {
      if (!fs.statSync(this.abs(rel)).isFile()) return null;
      bytes = await fs.promises.readFile(this.abs(rel));
    } catch {
      return null;
    }
    const pending = (await this.statusMap()).get(rel);
    return contentOf(rel, bytes, this.readLedger().byPath.get(rel) ?? null, pending ? null : await this.versionOf(rel));
  }

  private async commitOf(versionId: string): Promise<string | null> {
    if (!/^[0-9a-f]{40}$/i.test(versionId)) return null;
    const r = await this.git(["rev-parse", "--verify", "-q", `${versionId}^{commit}`], { ok: true });
    return r.code === 0 && r.stdout.trim() === versionId ? versionId : null;
  }

  private async pathAt(ref: FileReference): Promise<string | null> {
    const sha = await this.commitOf(ref.versionId);
    if (!sha) return null;
    const ledger = await this.g.show(sha, IDS_FILE);
    if (ledger === null) return null;
    const p = parseLedger(ledger).byId.get(ref.fileId)?.path;
    if (!p) return null;
    const exists = await this.git(["cat-file", "-e", `${sha}:${p}`], { ok: true });
    return exists.code === 0 ? p : null;
  }

  async readVersion(ref: FileReference): Promise<FileContent | null> {
    const record = this.record(ref);
    if (record) {
      const bytes = await this.versionBytes(record);
      return bytes ? contentOf(record.path, bytes, ref.fileId, ref.versionId) : null;
    }
    const p = await this.pathAt(ref);
    if (!p) return null;
    const bytes = await this.showBuffer(`${ref.versionId}:${p}`);
    return bytes ? contentOf(p, bytes, ref.fileId, ref.versionId) : null;
  }

  async resolveVersion(ref: FileReference): Promise<FileReference | null> {
    return (this.record(ref) || await this.pathAt(ref)) ? { fileId: ref.fileId, versionId: ref.versionId } : null;
  }

  async locate(fileId: string): Promise<string | null> {
    const p = this.readLedger().byId.get(fileId)?.path ?? null;
    try {
      return p && fs.existsSync(this.abs(p)) ? p : null;
    } catch {
      return null; // behind a link now: not a file of this store
    }
  }

  async history(p: string, limit = 50): Promise<FileVersion[]> {
    const rel = normalizeRel(p);
    if (!rel) return [];
    const r = await this.git(["log", "--follow", `-n${limit}`, "--format=%x1e%H%x1f%at%x1f%an%x1f%s", "--name-only", "--", rel], { ok: true });
    if (r.code !== 0) return [];
    return r.stdout
      .split("\x1e")
      .filter((chunk) => chunk.trim())
      .map((chunk) => {
        const [head = "", ...rest] = chunk.split("\n");
        const [versionId = "", at = "0", author = "", msg = ""] = head.split("\x1f");
        const file = rest.map((line) => line.trim()).find(Boolean) ?? rel;
        return { versionId, at: Number(at) * 1000, author, message: msg, path: file };
      })
      .filter((v) => v.versionId);
  }

  // ── writes ──────────────────────────────────────────────────────────────────

  write(p: string, body: Buffer, opts: WriteOptions = {}): Promise<FileContent> {
    return this.locked(async () => {
      const [rel] = this.guard([{ path: p, body, expect: opts.expect }]);
      this.put(rel!, body);
      await this.commitAll(opts.message ?? `Saved ${rel}`);
      this.afterChange([rel!]);
      const content = await this.read(rel!);
      if (!content) throw new Error(`${rel} vanished while saving`);
      return content;
    });
  }

  writeMany(entries: WriteEntry[], opts: { message?: string } = {}): Promise<void> {
    return this.locked(async () => {
      if (!entries.length) return;
      const rels = this.guard(entries);
      entries.forEach((entry, i) => this.put(rels[i]!, entry.body));
      if (await this.commitAll(opts.message ?? (rels.length === 1 ? `Saved ${rels[0]}` : `Saved ${rels.length} files`))) this.afterChange(rels);
    });
  }

  /** Every path checked, and every `expect` held, before any byte lands. */
  private guard(entries: WriteEntry[]): string[] {
    return entries.map((entry) => {
      const rel = normalizeRel(entry.path);
      if (!rel) throw new InvalidPathError(entry.path);
      const abs = this.abs(rel);
      const stat = fs.statSync(abs, { throwIfNoEntry: false });
      if (stat?.isDirectory()) throw new Error(`${rel} is a folder`);
      if (entry.expect !== undefined) {
        const current = stat?.isFile() ? sha256(fs.readFileSync(abs)) : null;
        if (current !== entry.expect) throw new FileChangedError(rel);
      }
      return rel;
    });
  }

  private put(rel: string, body: Buffer): void {
    const abs = this.abs(rel);
    this.quiet();
    writeFileAtomic(abs, body, { perProcess: true });
  }

  mkdir(p: string): Promise<void> {
    return this.locked(async () => {
      const rel = normalizeRel(p);
      if (!rel) throw new InvalidPathError(p);
      const abs = this.abs(rel);
      if (fs.existsSync(abs) && !fs.statSync(abs).isDirectory()) throw new Error(`${rel} is a file`);
      this.quiet();
      fs.mkdirSync(abs, { recursive: true });
      // git keeps no empty folders; a hidden marker makes this one travel.
      writeOnce(path.join(abs, KEEP), "");
      if (await this.commitAll(`Created folder ${rel}`)) this.afterChange([rel]);
    });
  }

  move(from: string, to: string, opts: WriteOptions = {}): Promise<void> {
    return this.locked(async () => {
      const src = normalizeRel(from);
      const dst = normalizeRel(to);
      if (!src || !dst) throw new InvalidPathError(src ? to : from);
      if (dst === src || dst.startsWith(`${src}/`)) throw new Error(`Cannot move ${src} into itself`);
      if (!fs.existsSync(this.abs(src))) throw new Error(`${src} does not exist`);
      if (fs.existsSync(this.abs(dst))) throw new Error(`${dst} already exists`);
      this.quiet();
      fs.mkdirSync(path.dirname(this.abs(dst)), { recursive: true });
      fs.renameSync(this.abs(src), this.abs(dst));
      for (const rules of [this.policy.rules, this.agents.rules]) {
        for (const rule of rules) if (contains(src, rule.path)) rule.path = dst + rule.path.slice(src.length);
      }
      this.savePolicy();
      if (await this.commitAll(opts.message ?? `Moved ${src} to ${dst}`)) this.afterChange([src, dst]);
    });
  }

  copy(from: string, to: string, opts: WriteOptions = {}): Promise<void> {
    return this.locked(async () => {
      const src = normalizeRel(from);
      const dst = normalizeRel(to);
      if (!src || !dst) throw new InvalidPathError(src ? to : from);
      if (dst === src || dst.startsWith(`${src}/`)) throw new Error(`Cannot copy ${src} into itself`);
      if (!fs.existsSync(this.abs(src))) throw new Error(`${src} does not exist`);
      if (fs.existsSync(this.abs(dst))) throw new Error(`${dst} already exists`);
      this.quiet();
      fs.mkdirSync(path.dirname(this.abs(dst)), { recursive: true });
      fs.cpSync(this.abs(src), this.abs(dst), { recursive: true });
      if (await this.commitAll(opts.message ?? `Copied ${src} to ${dst}`)) this.afterChange([dst]);
    });
  }

  remove(p: string, opts: WriteOptions = {}): Promise<void> {
    return this.locked(async () => {
      const rel = normalizeRel(p);
      if (!rel) throw new InvalidPathError(p);
      // A link itself can go; nothing behind one does.
      const at = path.join(this.abs(path.posix.dirname(rel)), path.posix.basename(rel));
      if (!fs.lstatSync(at, { throwIfNoEntry: false })) return;
      this.quiet();
      fs.rmSync(at, { recursive: true, force: true });
      if (await this.commitAll(opts.message ?? `Deleted ${rel}`)) this.afterChange([rel]);
    });
  }

  /** git keeps no folders, so one that a removed path leaves empty would linger on disk as a phantom entry. */
  private pruneEmptyParents(rel: string): void {
    for (let dir = path.posix.dirname(rel); dir && dir !== "."; dir = path.posix.dirname(dir)) {
      const abs = this.abs(dir);
      try {
        if (fs.readdirSync(abs).length) return;
        fs.rmdirSync(abs);
      } catch {
        return;
      }
    }
  }

  settle(msg = "Saved"): Promise<boolean> {
    return this.locked(() => this.commitAll(msg));
  }

  /**
   * Undo and redo, one operation's paths at a time. Outside edits are saved
   * first so the comparison sees the working copy; a path that is not as
   * version `from` left it has moved on and refuses the whole restore. Ids
   * come back with their files: a path gets the id it had at `to`.
   */
  restore(paths: string[], from: string, to: string, message: string): Promise<string | null> {
    return this.locked(async () => {
      const rels = [...new Set(paths.map(normalizeRel).filter(Boolean))];
      if (!rels.length) return null;
      await this.commitAll("Edited outside Tomrade");
      if ((await this.unmergedPaths()).length) throw new Error("Settle the files in conflict first");
      for (const rel of rels) {
        if ((await this.objectAt("HEAD", rel)) !== (await this.objectAt(from, rel))) throw new FileMovedOnError(rel);
      }
      const ledgerAtTo = await this.g.show(to, IDS_FILE);
      const wanted = ledgerAtTo === null ? new Map<string, string>() : parseLedger(ledgerAtTo).byPath;
      const carry = new Map<string, string>();
      this.quiet(5_000);
      for (const rel of rels) {
        // The path becomes exactly what it was at `to`: a folder is emptied first so nothing added since lingers.
        fs.rmSync(this.abs(rel), { recursive: true, force: true });
        if ((await this.objectAt(to, rel)) === null) {
          this.pruneEmptyParents(rel);
          continue;
        }
        await this.git(["checkout", to, "--", rel]);
        for (const [p, id] of wanted) if (p === rel || p.startsWith(`${rel}/`)) carry.set(p, id);
      }
      if (!(await this.commitAll(message, carry))) return null;
      this.afterChange();
      return this.head();
    });
  }

  // ── sync ────────────────────────────────────────────────────────────────────

  async status(): Promise<FilesStatus> {
    const conflicts = this.closed ? 0 : (await this.unmergedPaths()).length;
    const head = this.closed ? null : await this.head();
    const base: Omit<FilesStatus, "state"> = { location: this.opts.location ?? this.dir, lastSyncAt: this.lastSyncAt, conflicts, ahead: 0, behind: 0, head, ...(this.trace ? { trace: this.trace } : {}), ...(this.elsewhere.length ? { elsewhere: [...this.elsewhere] } : {}) };
    if (this.closed) return { ...base, state: "unavailable" };
    const progress = this.recorder?.progress();
    if (this.syncing) return { ...base, state: "syncing", ...(progress ? { progress } : {}) };
    if (conflicts) return { ...base, state: "conflicted", detail: conflicts === 1 ? "1 file needs a decision" : `${conflicts} files need a decision` };
    if (!this.opts.remote) return { ...base, state: "local" };
    if (this.problem) return { ...base, ...this.problem };
    const ahead = this.policyDirty || this.agentsDirty || head !== this.syncedHead;
    return { ...base, ahead: ahead ? 1 : 0, state: ahead ? "ahead" : "synced" };
  }

  watching(): boolean {
    return !!this.watcher;
  }

  sync(opts: { quiet?: boolean } = {}): Promise<FilesStatus> {
    if (this.syncQueue) return this.syncQueue;
    this.syncQueue = (async () => {
      if (!this.closed) await this.doSync(!!opts.quiet);
      return this.status();
    })().finally(() => {
      this.syncQueue = null;
      if (this.changedMidSync && !this.closed) this.schedulePush();
      this.changedMidSync = false;
    });
    return this.syncQueue;
  }

  /**
   * Save, then — with a remote — probe, fetch, merge, push. Leaves `problem`
   * for `status()` to report. Only the steps that touch the index and working
   * copy hold the store's lock: the network calls may take minutes before they are cut off, and a save,
   * a delete or an undo waiting behind an unreachable remote would read as the
   * app not responding. Fetch writes refs and objects only, and push reads
   * them, so a local commit landing beside either is safe.
   */
  private async doSync(quiet: boolean): Promise<void> {
    // Without a remote a sync only saves, at once: worth telling only when it saved or failed.
    // The sweep is quiet too: it tells only when it saved, took or sent something, or how it stands changed.
    let told = !!this.opts.remote && !quiet;
    const headBefore = this.syncedHead;
    const problemBefore = JSON.stringify(this.problem);
    const elsewhereBefore = this.elsewhere.join("\n");
    // Only an exchange with a remote has steps worth following; a local save is over at once.
    const recorder = this.opts.remote ? new SyncRecorder((progress) => this.opts.onProgress?.(progress)) : null;
    this.recorder = recorder;
    this.syncing = true;
    if (told) this.opts.onChange();
    try {
      recorder?.step("saving");
      if (await this.locked(() => this.commitAll("Saved"))) told = true;
      if (!this.opts.remote || !recorder) return;
      const remote = await this.opts.remote();
      this.branch = remote.branch || "main";
      recorder.locate({ remote: remote.url, branch: this.branch, directory: remote.directory });
      if (separateWorlds(boundDirectory(this.dir), remoteDirectory(remote.directory))) throw new Error(DIRECTORY_CHANGED);
      const project = (await this.opts.projectRepository?.()) ?? null;
      if (collidesWithProject(remote, project)) throw new ProjectRepositoryError(project!.folder);
      if (this.opts.ensureRemote && !this.ensured) {
        await this.opts.ensureRemote();
        this.ensured = true;
      }
      const projection = new GitProjection(this.transport, this.opts.gitBinary, this.dir, remote);
      await exclusiveTransport(projection.dir, async () => {
        // Closed meanwhile (rebound, or reopened after the project took another machine's changes): the folder is its
        // successor's now, and this store touches it no more.
        if (this.closed) return;
        const unfetched = await projection.fetch(recorder);
        if (unfetched) return this.failed(unfetched);
        if (this.closed) return;
        recorder.step("merging");
        const snapshot = await this.locked(() => this.reconcile(projection));
        if (!snapshot) return;
        const trees = await projection.trees();
        if (this.undoing(trees)) {
          this.problem = { state: "error", detail: "Another machine keeps undoing what this one shares, and this one undoes it back; sharing waits until either side changes something" };
          return;
        }
        if (this.closed) return;
        const unpushed = await projection.push(recorder);
        if (unpushed) return this.failed(unpushed);
        this.published(trees);
        await this.locked(async () => {
          this.syncState.baseline = snapshot.baseline;
          this.syncState.published = snapshot.published;
          this.syncState.policy = snapshot.policy;
          this.syncState.agents = snapshot.agents;
          this.syncState.head = snapshot.head;
          this.saveSyncState();
          this.syncedHead = snapshot.head;
          this.policyDirty = JSON.stringify(this.policy) !== JSON.stringify(snapshot.policy);
          this.agentsDirty = JSON.stringify(this.agents) !== JSON.stringify(snapshot.agents);
        });
        this.problem = null;
        this.lastSyncAt = Date.now();
      });
    } catch (error) {
      recorder?.fail();
      const detail = errorMessage(error);
      // Making sure the remote exists asks its host over the network, which can be out of reach too.
      this.problem = { state: UNREACHABLE.test(detail) ? "offline" : "error", detail };
      told = true;
    } finally {
      if (recorder) this.trace = recorder.finish();
      this.recorder = null;
      this.syncing = false;
      if (quiet && (this.syncedHead !== headBefore || JSON.stringify(this.problem) !== problemBefore || this.elsewhere.join("\n") !== elsewhereBefore)) told = true;
      if (told) this.opts.onChange();
    }
  }

  /** Only a remote out of reach is offline; every refusal goes to the log with what git said. */
  private failed({ step, failure, said }: ExchangeFailure): void {
    this.problem = { state: failure === "network" ? "offline" : "error", failure, ...(said ? { detail: said } : {}) };
    this.opts.warn(`sync: ${step} failed (${failure})${said ? `: ${said}` : ""}`);
  }

  /**
   * Publishing the same tree over the same tree again and again means another
   * machine keeps putting back what this one replaced: neither will settle, and
   * each round is a commit on a branch people share.
   */
  private undoing({ theirs, ours }: { theirs: string | null; ours: string }): boolean {
    return theirs !== ours && theirs === this.flip.replaced && ours === this.flip.published && this.flip.rounds >= FLIP_ROUNDS;
  }

  /** Counted only once a push landed: one the remote turned away replaced nothing, however often it is tried. */
  private published({ theirs, ours }: { theirs: string | null; ours: string }): void {
    if (theirs === ours) return;
    if (theirs === this.flip.replaced && ours === this.flip.published) this.flip.rounds++;
    else this.flip = { replaced: theirs, published: ours, rounds: 1 };
  }

  /**
   * Merge both policy dimensions before looking at bytes. Sharing fails closed
   * on a concurrent edit to the same rule — bytes are at stake. Listing is only
   * about what Tomrade volunteers, so a clash settles on the quieter side
   * instead of stopping the exchange.
   */
  private mergePolicy(incoming: StoredPolicy | null): void {
    if (!incoming) return;
    this.policy = this.mergeDimension(this.syncState.policy ?? DEFAULT_SYNC_POLICY, this.policy, incoming.sync, (path) => {
      throw new Error(`Sync policy conflict at ${path || "root"}; restore the last synchronized rule before retrying`);
    });
    this.agents = this.mergeDimension(this.syncState.agents ?? DEFAULT_AGENT_POLICY, this.agents, incoming.agents, () => "unlisted");
    this.savePolicy();
  }

  private mergeDimension<M extends string>(base: PathPolicy<M>, ours: PathPolicy<M>, theirs: PathPolicy<M>, settle: (path: string) => M): PathPolicy<M> {
    const map = (p: PathPolicy<M>) => new Map<string, M>([["", p.default], ...p.rules.map((r): [string, M] => {
      if (!r.path || normalizeRel(r.path) !== r.path) throw new Error("Invalid remote policy rule");
      return [r.path, r.mode];
    })]);
    const b = map(base), o = map(ours), t = map(theirs);
    const result = new Map<string, M>();
    for (const path of new Set([...b.keys(), ...o.keys(), ...t.keys()])) {
      const was = b.get(path), mine = o.get(path), yours = t.get(path);
      const chosen = mine !== was && yours !== was && mine !== yours ? settle(path) : mine !== was ? mine : yours;
      if (chosen) result.set(path, chosen);
    }
    // In path order: in the order each machine met them, two machines would publish the same rules as different bytes, every round.
    const rules = [...result].filter(([path]) => path).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, mode]) => ({ path, mode }));
    return { default: result.get("") ?? ours.default, rules };
  }

  private async reconcile(projection: GitProjection): Promise<{ baseline: Record<string, string>; published: Record<string, string>; policy: FilesSyncPolicy; agents: FilesAgentPolicy; head: string } | null> {
    this.loadSyncState(projection.key);
    await this.commitAll("Saved");
    const policyBytes = await projection.read(`${IDS_DIR}/policy.json`);
    let incomingPolicy: StoredPolicy | null = null;
    if (policyBytes) {
      incomingPolicy = readStoredPolicy(JSON.parse(policyBytes.toString("utf8")) as unknown);
      if (!incomingPolicy) throw new Error("Invalid remote sync policy");
    }
    this.mergePolicy(incomingPolicy);
    await this.importRecords(projection);
    await this.notePresence(projection);
    // A clash waiting on a person is not synced over.
    if (Object.keys(this.syncState.conflicts).length) {
      this.problem = null;
      return null;
    }
    const visible = (p: string) => !hidden(p) || (p.endsWith(`/${KEEP}`) && !hidden(p.slice(0, -KEEP.length - 1)));
    const userPath = (p: string) => (p.endsWith(`/${KEEP}`) ? p.slice(0, -KEEP.length - 1) : p);
    const remoteOids = new Map<string, string>();
    for (const [p, entry] of projection.listing()) {
      if (!visible(p)) continue;
      if (normalizeRel(userPath(p)) !== userPath(p)) throw new Error(`Invalid remote file path: ${p}`);
      remoteOids.set(p, entry.oid);
    }
    // Everything was just committed, so the index names what every local file is without reading it.
    const localOids = new Map<string, string>();
    const listing = await this.git(["ls-files", "--stage", "-z"]);
    for (const item of listing.stdout.split("\0").filter(Boolean)) {
      const tab = item.indexOf("\t");
      const [mode, oid, stage] = item.slice(0, tab).split(" ");
      const p = item.slice(tab + 1);
      if (stage !== "0" || !visible(p)) continue;
      if (mode === "120000") throw new Error(`Cannot synchronize symbolic link: ${p}`);
      localOids.set(p, oid!);
    }
    const idsBytes = await projection.read(IDS_FILE);
    const remoteIds = parseLedger(idsBytes?.toString("utf8") ?? "");
    const carry = new Map<string, string>();
    const outgoing = new Map<string, string>();
    const incomingBaseline: Record<string, string> = {};
    const selected = (p: string) => policyAt(this.policy, userPath(p)).mode === "shared";
    const known = this.readLedger();
    const rewound: string[] = [];
    for (const p of new Set([...Object.keys(this.syncState.baseline), ...remoteOids.keys(), ...localOids.keys()])) {
      const o = localOids.get(p);
      const t = remoteOids.get(p);
      const b = this.syncState.baseline[p];
      if (!selected(p)) {
        // Deselecting removes the current shared copy, never the versions already published.
        if (t) await projection.write(p, null);
        continue;
      }
      if (t) incomingBaseline[p] = t;
      if (o !== b && t !== b && o !== t) {
        const ours = o ? fs.readFileSync(this.abs(p)) : null;
        const theirs = t ? await projection.read(p) : null;
        this.syncState.conflicts[p] = { ours: ours?.toString("base64") ?? null, theirs: theirs?.toString("base64") ?? null, base: b ?? null };
        continue;
      }
      let useRemote = o === b;
      if (useRemote && o !== t && o && (await this.lostOnRemote(p, known.byPath.get(p), projection))) {
        // Not a change anyone made to this file: the remote went back to a copy from before ours was published.
        useRemote = false;
        rewound.push(p);
      }
      if (useRemote && o !== t) {
        this.quiet(5_000);
        if (t) {
          // Refuse a file where a folder should be, or a symlink ancestor, before writing.
          for (let parent = path.dirname(this.abs(p)); parent !== this.dir; parent = path.dirname(parent)) {
            if (fs.existsSync(parent) && (!fs.lstatSync(parent).isDirectory() || fs.lstatSync(parent).isSymbolicLink())) throw new Error(`Local path obstructs remote file: ${p}`);
          }
          fs.mkdirSync(path.dirname(this.abs(p)), { recursive: true });
          fs.writeFileSync(this.abs(p), (await projection.read(p))!);
        } else {
          fs.rmSync(this.abs(p), { force: true });
          this.pruneEmptyParents(p);
        }
      }
      const chosen = useRemote ? t : o;
      if (chosen) {
        outgoing.set(p, chosen);
        if ((useRemote || o === t) && remoteIds.byPath.has(p)) carry.set(p, remoteIds.byPath.get(p)!);
      }
    }
    if (rewound.length) this.opts.warn(`sync: the remote went back to an older copy of ${rewound.length} shared file(s), ${rewound.slice(0, 3).join(", ")}; publishing ours again rather than undoing them here`);
    // The baseline is the fetched remote until the push succeeds; a refused push is retried from here.
    this.syncState.baseline = incomingBaseline;
    if (incomingPolicy) {
      this.syncState.policy = incomingPolicy.sync;
      this.syncState.agents = incomingPolicy.agents;
    }
    this.saveSyncState();
    await this.commitAll("Received shared files", carry);
    if (Object.keys(this.syncState.conflicts).length) {
      this.problem = null;
      return null;
    }
    const ledger = this.readLedger();
    const lines: LedgerLine[] = [];
    const baseline: Record<string, string> = {};
    const records = new Map<string, string>();
    for (const [p, oid] of outgoing) {
      // Only what the remote lacks is read; an outside edit since the commit is simply what gets published.
      if (projection.oid(p) !== oid) await projection.write(p, fs.readFileSync(this.abs(p)));
      baseline[p] = projection.oid(p)!;
      const fileId = ledger.byPath.get(p);
      if (!fileId) continue;
      // Each machine stamps an id when it first records it, so the same id carries a different `at` on each;
      // publishing our own would undo the other machine's line on every sync, and its sync would undo ours.
      const at = remoteIds.byPath.get(p) === fileId ? remoteIds.byId.get(fileId)!.at : ledger.byId.get(fileId)!.at;
      lines.push({ id: fileId, path: p, at });
      const versionId = await this.versionOf(p);
      if (versionId && !this.record({ fileId, versionId })) await this.archive({ fileId, versionId, path: p }, null);
      const rel = versionId ? this.recordPath({ fileId, versionId }) : null;
      if (rel) records.set(p, rel);
    }
    for (const p of remoteOids.keys()) if (!outgoing.has(p)) await projection.write(p, null);
    // Lines in another order say the same; rewriting them would only start another round.
    if (!sameLedger(lines, remoteIds)) await projection.write(IDS_FILE, Buffer.from(lines.map((line) => JSON.stringify(line)).join("\n") + "\n"));
    await projection.write(`${IDS_DIR}/policy.json`, Buffer.from(JSON.stringify({ v: 2, sync: this.policy, agents: this.agents } satisfies StoredPolicy)));
    await this.exportRecords(projection, selected);
    const published = Object.fromEntries([...records].filter(([, rel]) => projection.has(`${IDS_DIR}/${rel}.json`)));
    return { baseline, published, policy: structuredClone(this.policy), agents: structuredClone(this.agents), head: (await this.head())! };
  }

  /** Say on the remote which folder this store is, once; and find the other stores of these files that live on this machine too. */
  private async notePresence(projection: GitProjection): Promise<void> {
    const own = `${STORES_DIR}/${presenceKey(this.dir)}.json`;
    await projection.write(own, Buffer.from(JSON.stringify({ store: storeId(this.dir), folder: homeForm(this.dir) })));
    const found: string[] = [];
    for (const [p, entry] of projection.listing()) {
      if (p === own || !p.startsWith(`${STORES_DIR}/`) || !p.endsWith(".json")) continue;
      if (!this.presence.has(entry.oid)) {
        let line: { store: string; folder: string } | null = null;
        try {
          const raw = JSON.parse((await projection.read(p))?.toString("utf8") ?? "null") as { store?: unknown; folder?: unknown } | null;
          if (typeof raw?.store === "string" && typeof raw.folder === "string") line = { store: raw.store, folder: raw.folder };
        } catch {
          // another build's line, or a broken one: it names no folder
        }
        this.presence.set(entry.oid, line);
      }
      const line = this.presence.get(entry.oid);
      if (line && otherStoreHere(line.folder, line.store, this.dir)) found.push(line.folder);
    }
    found.sort();
    if (found.join("\n") !== this.elsewhere.join("\n")) {
      this.elsewhere = found;
      if (found.length) this.opts.warn(`sync: another folder on this machine also syncs these files: ${found.join(", ")}`);
    }
  }

  /**
   * Whether the remote lacks the record of the version of this file it last
   * had from us. No sync ever takes a version record off the remote, a
   * deletion included, so a missing one means the remote was put back to an
   * older copy by something else, such as a merge that kept its own tree.
   */
  private async lostOnRemote(p: string, fileId: string | undefined, projection: GitProjection): Promise<boolean> {
    if (!fileId) return false;
    const versionId = await this.versionOf(p);
    const rel = versionId ? this.recordPath({ fileId, versionId }) : null;
    // A copy received here and never sent on — the sync stopped at a clash, or its push did not land — was never the remote's to lose.
    const published = this.syncState.published;
    if (published && rel && published[p] !== rel) return false;
    return !!rel && !!this.record({ fileId, versionId: versionId! }) && !projection.has(`${IDS_DIR}/${rel}.json`);
  }

  // ── conflicts ───────────────────────────────────────────────────────────────

  private async stage(n: 2 | 3, rel: string): Promise<Buffer | null> {
    const exists = await this.git(["cat-file", "-e", `:${n}:${rel}`], { ok: true });
    return exists.code === 0 ? this.showBuffer(`:${n}:${rel}`) : null;
  }

  async conflicts(): Promise<FileConflict[]> {
    const r = await this.git(["status", "--porcelain=v1", "-z"], { ok: true });
    if (r.code !== 0) return [];
    const ledger = this.readLedger();
    const out: FileConflict[] = Object.entries(this.syncState.conflicts).map(([rel, conflict]) => {
      const ours = conflict.ours === null ? null : Buffer.from(conflict.ours, "base64");
      const theirs = conflict.theirs === null ? null : Buffer.from(conflict.theirs, "base64");
      const binary = !!((ours && looksBinary(ours)) || (theirs && looksBinary(theirs)) || !isTextMime(mimeOf(rel)));
      return { path: rel, fileId: ledger.byPath.get(rel) ?? null, kind: !ours ? "delete-modify" : !theirs ? "modify-delete" : conflict.base === null ? "add-add" : "content", binary, ours: binary ? null : ours?.toString("utf8") ?? null, theirs: binary ? null : theirs?.toString("utf8") ?? null };
    });
    const tokens = r.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.length < 4) continue;
      const xy = token.slice(0, 2);
      if (xy[0] === "R" || xy[0] === "C") i++;
      if (!UNMERGED.has(xy) || xy === "DD") continue;
      const rel = token.slice(3);
      const ours = await this.stage(2, rel);
      const theirs = await this.stage(3, rel);
      const binary = (ours ? looksBinary(ours) : false) || (theirs ? looksBinary(theirs) : false) || !isTextMime(mimeOf(rel));
      const kind: FileConflict["kind"] = xy === "AA" ? "add-add" : xy === "UD" || xy === "AU" ? "modify-delete" : xy === "DU" || xy === "UA" ? "delete-modify" : "content";
      out.push({ path: rel, fileId: ledger.byPath.get(rel) ?? null, kind, binary, ours: ours && !binary ? ours.toString("utf8") : null, theirs: theirs && !binary ? theirs.toString("utf8") : null });
    }
    return out;
  }

  resolve(p: string, choice: ConflictChoice): Promise<void> {
    return this.locked(async () => {
      const rel = normalizeRel(p);
      if (!rel) throw new InvalidPathError(p);
      const conflict = this.syncState.conflicts[rel];
      if (conflict) {
        const ours = fs.existsSync(this.abs(rel)) ? fs.readFileSync(this.abs(rel)) : null;
        const theirs = conflict.theirs === null ? null : Buffer.from(conflict.theirs, "base64");
        const keep = (bytes: Buffer | null, at: string) => {
          if (bytes) { fs.mkdirSync(path.dirname(this.abs(at)), { recursive: true }); fs.writeFileSync(this.abs(at), bytes); }
          else { fs.rmSync(this.abs(at), { force: true }); this.pruneEmptyParents(at); }
        };
        this.quiet(5_000);
        if (choice === "ours") keep(ours, rel);
        else if (choice === "theirs") keep(theirs, rel);
        else if (ours && theirs) { keep(ours, rel); keep(theirs, this.sibling(rel, "theirs")); }
        else keep(ours ?? theirs, rel);
        delete this.syncState.conflicts[rel];
        this.saveSyncState();
        await this.commitAll("Resolved shared file conflict");
        this.afterChange();
        return;
      }
      if (!(await this.unmergedPaths()).includes(rel)) throw new Error(`${rel} is not in conflict`);
      const ours = await this.stage(2, rel);
      const theirs = await this.stage(3, rel);
      this.quiet(5_000);
      const keep = async (bytes: Buffer | null, at: string) => {
        if (bytes) {
          fs.mkdirSync(path.dirname(this.abs(at)), { recursive: true });
          fs.writeFileSync(this.abs(at), bytes);
          await this.git(["add", "--", at]);
        } else {
          fs.rmSync(this.abs(at), { force: true });
          await this.git(["rm", "-q", "--cached", "--ignore-unmatch", "--", at], { ok: true });
        }
      };
      if (choice === "ours") await keep(ours, rel);
      else if (choice === "theirs") await keep(theirs, rel);
      else if (ours && theirs) {
        await keep(ours, rel);
        await keep(theirs, this.sibling(rel, "theirs"));
      } else await keep(ours ?? theirs, rel);
      if (!(await this.unmergedPaths()).length && this.merging()) await this.commitAll("Merged remote changes");
      this.afterChange();
    });
  }

  /** "notes (theirs).md", or "notes (theirs 2).md" when that is taken too. */
  private sibling(rel: string, tag: string): string {
    const ext = path.posix.extname(rel);
    const stem = rel.slice(0, rel.length - ext.length);
    for (let n = 1; ; n++) {
      const candidate = `${stem} (${tag}${n > 1 ? ` ${n}` : ""})${ext}`;
      if (!fs.existsSync(this.abs(candidate))) return candidate;
    }
  }
}

