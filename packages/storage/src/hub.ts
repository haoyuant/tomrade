import fs from "node:fs";
import path from "node:path";
import { RemoteRef, type CatalogProject } from "@tomradex/hub";
import type { StorageStatus } from "./types.js";
import { errorMessage, writeFileAtomic } from "@tomradex/contracts";

/** A Hub catalog backend. Project folder storage is independent of this port. */
export interface HubBackend {
  read(): HubManifest;
  observe(local: HubManifest): void;
  removeProject(projectId: string): void;
  sync(): Promise<StorageStatus>;
  status(): StorageStatus;
}

export const HUB_MANIFEST = "hub.json";

/** One project as the portable catalog carries it: identity and, when it has one, the remote to clone it from. */
export interface HubProject {
  id: string;
  name: string;
  keyPrefix: string;
  /** Present for a dedicated repository with a remote: another machine can attach from it alone. */
  remote: RemoteRef | null;
  /** For a project living in someone's checkout: where to look, since only a person can point at their own clone. */
  hint: string | null;
  updatedAt: number;
}

export interface HubManifest {
  v: 1;
  projects: HubProject[];
  repos: { remote: string; name: string }[];
  /** Ids removed on purpose; a union must not bring them back. */
  removed: { id: string; at: number }[];
  /** Records with nothing to go by here, from another build perhaps: they stay in the file as they are. */
  unread?: { [list in (typeof LISTS)[number]]?: unknown[] };
}

const LISTS = ["projects", "repos", "removed"] as const;

export const emptyHub = (): HubManifest => ({ v: 1, projects: [], repos: [], removed: [] });

/** Whether a record says so much as what it is of. */
const says = { projects: (r: unknown) => typeof (r as HubProject | null)?.id === "string", repos: (r: unknown) => typeof (r as { remote?: unknown } | null)?.remote === "string", removed: (r: unknown) => typeof (r as { id?: unknown } | null)?.id === "string" };
const named = <T extends { id: string }>(records: T[]): T[] => records.filter(says.projects);

const sortManifest = (m: HubManifest): HubManifest => ({
  v: 1,
  projects: named(m.projects).sort((a, b) => a.id.localeCompare(b.id)),
  repos: [...m.repos].sort((a, b) => a.remote.localeCompare(b.remote)),
  removed: named(m.removed).sort((a, b) => a.id.localeCompare(b.id)),
  ...(m.unread ? { unread: m.unread } : {})
});

/** The Hub folder holds a manifest that cannot be read; nothing is written over it until it can. */
export class HubManifestUnreadableError extends Error {
  constructor(
    public readonly file: string,
    detail: string
  ) {
    super(`${file} could not be read (${detail}); repair or remove it before Tomrade writes the Hub's catalog again`);
    this.name = "HubManifestUnreadableError";
  }
}

/** A record without a name to go by is put aside, so that one does not keep the others from being read. */
export function parseHubManifest(text: string): HubManifest {
  const raw = JSON.parse(text) as Partial<HubManifest> | null;
  if (!raw || typeof raw !== "object" || [raw.projects, raw.repos, raw.removed].some((list) => list !== undefined && !Array.isArray(list))) throw new Error("not a Hub manifest");
  const aside = LISTS.flatMap((list) => {
    const odd = ((raw[list] ?? []) as unknown[]).filter((r) => !says[list](r));
    return odd.length ? [[list, odd] as const] : [];
  });
  return sortManifest({ v: 1, projects: raw.projects ?? [], repos: (raw.repos ?? []).filter(says.repos), removed: raw.removed ?? [], ...(aside.length ? { unread: Object.fromEntries(aside) } : {}) });
}

/** The manifest as the file has it, what was put aside back in its list. */
function textOf(manifest: HubManifest): string {
  const { unread = {}, ...sorted } = sortManifest(manifest);
  return JSON.stringify({ ...sorted, ...Object.fromEntries(LISTS.map((list) => [list, [...sorted[list], ...(unread[list] ?? [])]])) }, null, 2) + "\n";
}

function unreadOf(...manifests: HubManifest[]): Pick<HubManifest, "unread"> {
  const lists = LISTS.flatMap((list) => {
    const texts = new Set(manifests.flatMap((m) => (m.unread?.[list] ?? []).map((r) => JSON.stringify(r))));
    return texts.size ? [[list, [...texts].sort().map((text) => JSON.parse(text) as unknown)] as const] : [];
  });
  return lists.length ? { unread: Object.fromEntries(lists) } : {};
}

/** The projects as this machine can act on them: what of a record does not read counts as not said. The manifest itself keeps it as it is. */
export const usableProjects = (projects: HubProject[]): HubProject[] =>
  named(projects).map((p) => {
    const text = (value: unknown, or: string) => (typeof value === "string" ? value : or);
    return { ...p, name: text(p.name, p.id), keyPrefix: text(p.keyPrefix, ""), remote: RemoteRef.safeParse(p.remote).data ?? null, hint: typeof p.hint === "string" ? p.hint : null };
  });

/** Null when there is no manifest yet. One that is there but does not read throws: written over as empty, it would lose every other machine's projects. */
export function readHubManifest(dir: string): HubManifest | null {
  const file = path.join(dir, HUB_MANIFEST);
  const there = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!there) return null;
  try {
    if (there.isSymbolicLink()) throw new Error("it is a link");
    return parseHubManifest(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new HubManifestUnreadableError(file, errorMessage(error));
  }
}

export function writeHubManifest(dir: string, manifest: HubManifest): boolean {
  const file = path.join(dir, HUB_MANIFEST);
  return writeOwn(file, textOf(manifest));
}

/** Writes a file of Tomrade's own where it does not say just that already; a link in its place is replaced, not followed. */
export function writeOwn(file: string, body: string): boolean {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(file, "utf8") === body) return false;
  writeFileAtomic(file, body);
  return true;
}

/**
 * What this machine contributes: every catalogued project, with its remote when it has a portable one. In a person's
 * repository nothing goes to the remote from here, so what the Hub says of it (`was`) is neither added to nor taken back.
 */
export function hubProjectOf(entry: CatalogProject, origin: { url: string | null; branch: string | null } | null, at: number, was: HubProject["remote"] = null): HubProject {
  const portable = !entry.remote || entry.git === "none" ? null : entry.git === "dedicated" ? entry.remote : was;
  // Where it was last seen, without the branch: a checkout changes branch all day, and each change would be a write every machine sees.
  const hint = !portable && origin?.url ? origin.url : null;
  return { id: entry.id, name: entry.name, keyPrefix: entry.keyPrefix, remote: portable, hint, updatedAt: at };
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])])) : value;

/** The same project record but for its stamp, whatever order its keys came in (a database hands them back in its own). */
export const sameHubProject = (a: HubProject, b: HubProject): boolean => JSON.stringify(canonical({ ...a, updatedAt: 0 })) === JSON.stringify(canonical({ ...b, updatedAt: 0 }));

/**
 * Union by id with tombstones. Low-frequency, low-conflict data, so no log is
 * consulted: a project both sides carry takes the later record.
 */
export function mergeHubManifests(ours: HubManifest, theirs: HubManifest): HubManifest {
  const removed = new Map<string, number>();
  for (const r of [...ours.removed, ...theirs.removed]) removed.set(r.id, Math.max(removed.get(r.id) ?? 0, r.at));
  const projects = new Map<string, HubProject>();
  for (const p of [...ours.projects, ...theirs.projects]) {
    const gone = removed.get(p.id);
    if (gone !== undefined && gone >= p.updatedAt) continue;
    const existing = projects.get(p.id);
    if (!existing || p.updatedAt > existing.updatedAt) projects.set(p.id, p);
  }
  // A project re-added after its removal outlives the tombstone.
  for (const p of projects.values()) removed.delete(p.id);
  const repos = new Map<string, { remote: string; name: string }>();
  for (const r of [...ours.repos, ...theirs.repos]) repos.set(r.remote, r);
  return sortManifest({ v: 1, projects: [...projects.values()], repos: [...repos.values()], removed: [...removed].map(([id, at]) => ({ id, at })), ...unreadOf(ours, theirs) });
}
