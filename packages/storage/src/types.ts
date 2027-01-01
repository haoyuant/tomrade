import type { z } from "zod";
import type { GitCredential, Held, SyncProgress, SyncTrace } from "@tomradex/git";

/**
 * Where a project's folder stands relative to what this machine has published.
 * `local` means there is nothing beyond this machine to be in step with.
 */
export type SyncState = "local" | "synced" | "ahead" | "behind" | "diverged" | "syncing" | "offline" | "error" | "unavailable";

export interface StorageStatus {
  state: SyncState;
  /** Human-readable, non-secret: the folder, or "github.com/acme/app · main". */
  location: string | null;
  /** One line for the state — "3 commits behind origin", "git not found", "folder not found". */
  detail?: string;
  lastSyncAt: number | null;
  /** Where a running sync is; `storage.progress` tells of it as it moves. */
  progress?: SyncProgress;
  /** What the last sync that reached the remote did, for the person to read. */
  trace?: SyncTrace;
}

/** A project's sync as far as this machine knows without asking the network. */
export interface SyncSummary extends StorageStatus {
  /** This device's writes not yet where the project is shared; null when it cannot tell or the project does not sync. */
  pending: { count: number; since: number | null } | null;
}

export type GitOrigin = "dedicated" | "shared" | "none";

/** A project's own data, or its files: each has its own remote, or none by choice. */
export type LocalOnly = "data" | "files";

export interface RebuildResult extends StorageStatus {
  /** Plugins whose data was only in the old cache and could not be put into the new one, and where that cache stays. `unread`: it could not be read, so edits the folder lacked are only in there too. */
  unkept?: { plugins: string[]; at: string | null; unread?: true };
}

/** What a person should know before a remote is set up for them. */
export interface SetupCheck {
  /** What a push of the project's folder would send, from the folder or from its git history, beside what Tomrade can answer for: other names, and the data of plugins that are not loaded. */
  others: string[];
  /** The folder's git history holds data meant for the project's people only, ticked now or not (what travels by itself only once unticked): a push sends history too. */
  heldPrivate: boolean;
  /** What does not travel from the person's own repository, as they ticked it, and would again once that is claimed for the project. */
  back: string[];
  /** The branch asked about, in the repository the project's data is in: `free` only when that is private just now and has no such branch. Null when none was asked about. */
  branch: "free" | "taken" | "public" | "unknown" | null;
  /** Why the project's data cannot get a remote as things are, in the person's language; null when it can. */
  refused: string | null;
}

/** Who can read a remote: anyone, only those given access, or the host can't say. */
export type RemoteVisibility = "public" | "private" | "unknown";

/** Everything the project's storage block draws. */
export interface StorageInfo {
  projectId: string;
  /** The folder holding `.tomrade/`, or null until the Hub is configured. */
  dir: string | null;
  git: GitOrigin;
  /** For a dedicated repository: the provider and non-secret config Tomrade pushes with. */
  remote: { provider: string; config: Record<string, unknown> } | null;
  /** What the folder's own git says about its origin, for a shared checkout: where teammates will find it. */
  origin: { url: string | null; branch: string | null } | null;
  /** In a shared checkout: commit the `.tomrade` subtree after publishing. */
  autoCommit: boolean;
  /** Where the last sync or status left the project, as `StorageStatus.state`: read without asking the remote again. */
  state: SyncState;
  /** What the person chose to keep on this machine only. */
  localOnly: LocalOnly[];
  /** Plugin namespaces whose tables travel in the folder, and every namespace that could. */
  exports: string[];
  /** Those the folder carries because someone else ticked them, and nothing of this machine's goes with: a person here has not. */
  awaiting: string[];
  /** `private`: declared for the people the project is shared with only, so it never travels to a public remote. */
  exportable: { namespace: string; tables: string[]; private: boolean; /** Travels only once a person ticked it. */ asks: boolean }[];
  /** The folder is a repository that nothing says is the project's own: the person can say so, and it is then committed and pushed whole. */
  claimable: boolean;
  /** What was ignored here until someone else's change to a `.gitignore`: none of it is committed unless the person says so. */
  heldBack: Held;
  /** Who can read the dedicated repository's remote, as its provider last said; null without a remote or before it was asked. */
  visibility: RemoteVisibility | null;
  logWindowDays: number;
  /** Other projects in this folder, by name: it cannot be deleted with this one. */
  alsoIn: string[];
}

/**
 * A destination that needs an account behind it. Generic on purpose: the
 * renderer draws "connect", "connected as", and "disconnect" without knowing
 * which host it is talking to.
 *
 * The secret is the provider's to keep — per machine, in its own settings
 * section — because one account serves every project. It must never reach a
 * project's config, which is committed alongside the code.
 */
export interface ProviderConnection {
  /**
   * What the panel asks for. With `signIn` it offers that first — signing in
   * to `name` in the browser — and the secret becomes the fallback.
   */
  prompt: { label: string; help?: string; url?: string; signIn?: { name: string } };
  status(): Promise<ConnectionState>;
  connect(secret: string): Promise<ConnectionState>;
  /** Start a sign-in the person finishes elsewhere; the state carries `pending` until it lands. */
  signIn?(): Promise<ConnectionState>;
  /** While a sign-in is under way, only calls that off: an account connected before it stays. */
  disconnect(): Promise<void>;
}

export interface ConnectionState {
  connected: boolean;
  label?: string;
  /** How the connected account got in: the browser sign-in, or the secret. */
  via?: "signIn" | "secret";
  detail?: string;
  /** A sign-in waiting on the person: the code to enter at `url`, until `expiresAt`. It can come with `connected`: the account being replaced works until it lands. */
  pending?: { code: string; url: string; expiresAt: number };
  /** A step the account needs outside Tomrade, such as choosing which repositories it may use. */
  action?: { label: string; url: string; needed: boolean };
}

/** A git remote, as a provider resolves it from its config. The URL may carry a credential; it is scrubbed before display. */
export interface RemoteTarget {
  url: string;
  branch: string;
}

/**
 * A provider is a remote transport for a dedicated repository: it turns its
 * non-secret config into a git remote, and may know how to find or create one.
 * It never sees SQLite and never touches a folder itself.
 */
export interface StorageProvider<C = unknown> {
  /** Stable across releases: the catalog stores this id, not a package name. */
  id: string;
  title: string;
  description?: string;
  /** Per-project, non-secret. `.meta({ format: "password" })` is refused at registration. */
  configSchema: z.ZodType<C>;
  defaults: C;
  /** The settings section holding this provider's credentials, if it needs any. */
  settingsSection?: string;
  toRemote(config: C): Promise<RemoteTarget> | RemoteTarget;
  /** Bring the destination into existence — create the repository, say. */
  ensureRemote?(config: C): Promise<void>;
  /** Whether the destination is already there, so one made anew is not somebody's. Without it, or when it cannot tell, false. */
  exists?(config: C): Promise<boolean>;
  /** Make the destination, private; false, with nothing changed, when one is there already. Unlike `ensureRemote`, never takes that one. */
  create?(config: C): Promise<boolean>;
  /** Who can read the destination. Without it, every remote of this provider is "unknown". */
  visibility?(config: C): Promise<RemoteVisibility>;
  /** Candidates the user picks from, so nothing has to be typed by hand. */
  browse?(): Promise<{ label: string; config: C }[]>;
  /** A config for a destination that does not exist yet, from a name alone. */
  draft?(name: string): Promise<C> | C;
  connection?: ProviderConnection;
  /**
   * How git authenticates to this provider's remotes, asked before each of
   * Tomrade's git commands; null leaves the user's own git credentials in
   * charge. The secret stays with the helper, never in the remote URL.
   */
  credential?(): GitCredential | null;
}

/** What the renderer gets: the schema as JSON Schema, so a form is drawn without the provider's code. */
export interface StorageProviderView {
  id: string;
  title: string;
  description?: string;
  schema: Record<string, unknown>;
  defaults: unknown;
  settingsSection?: string;
  browsable: boolean;
  creatable: boolean;
  connection?: ProviderConnection["prompt"];
}

export class UnknownProviderError extends Error {
  constructor(public readonly providerId: string) {
    super(`Unknown storage provider: ${providerId}`);
    this.name = "UnknownProviderError";
  }
}

/** The folder holds a project, but not this one. */
export class ForeignProjectError extends Error {
  constructor(
    public readonly expected: string,
    public readonly found: string,
    names?: { expected: string; found: string }
  ) {
    super(names ? `That folder holds “${names.found}”, not “${names.expected}”` : `That folder holds project ${found}, not ${expected}`);
    this.name = "ForeignProjectError";
  }
}

/** Local and the folder both moved and the merge could not settle it. */
export class DivergedError extends Error {
  constructor(public readonly projectId: string) {
    super(`Project ${projectId} has local changes and its folder has moved on — resolve before syncing`);
    this.name = "DivergedError";
  }
}

/** The artifact was written by a build with a newer core schema. */
export class NewerSchemaError extends Error {
  constructor(
    public readonly found: number,
    public readonly supported: number
  ) {
    super(`That project was written with core schema ${found}; this build understands ${supported}. Update Tomrade first.`);
    this.name = "NewerSchemaError";
  }
}

/** Tomrade drives git only in a folder it made for the project alone. */
export class SharedCheckoutError extends Error {
  constructor(public readonly dir: string) {
    super(`${dir} is inside your own repository; Tomrade writes .tomrade there but never pushes it. Use a folder of its own to publish to a remote.`);
    this.name = "SharedCheckoutError";
  }
}

/** The cache holds writes the folder has not taken; dropping it now would lose them. */
export class UnpublishedEditsError extends Error {
  constructor(
    public readonly projectId: string,
    why: string
  ) {
    super(`This machine has edits the folder does not hold yet — ${why}. The cache was kept so they are not lost; sync first, then rebuild.`);
    this.name = "UnpublishedEditsError";
  }
}

export class HubUnconfiguredError extends Error {
  constructor() {
    super("Choose where Tomrade keeps its files first (the Hub folder)");
    this.name = "HubUnconfiguredError";
  }
}

/** A ticket whose delivery evidence a merge left disagreeing with itself, as the dialog and status bar draw it. */
export interface AttentionView {
  itemId: string;
  key: string;
  title: string;
  code: "orphan-artifact" | "orphan-review" | "duplicate-review" | "delivery-state" | "done-unaccepted";
}
