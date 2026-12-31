import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLink } from "@tomradex/contracts";
import { loadJson } from "./git-sync.js";

/** Stores from before ids were kept are the one store their project ever had. */
const LEGACY_STORE_ID = "base";
const TARGET = "files-target.json";
const ID = "files-store-id";

/** The remote directory a store was last bound to: "" for a repository root, null when it never shared. */
export function boundDirectory(dir: string): string | null {
  const target = loadJson<{ directory?: unknown } | null>(path.join(dir, ".git", TARGET), null);
  if (target && typeof target.directory === "string") return target.directory;
  // Before directories existed the store itself held the remote, and only ever at its root.
  try {
    return /^\[remote "origin"\]/m.test(fs.readFileSync(path.join(dir, ".git", "config"), "utf8")) ? "" : null;
  } catch {
    return null;
  }
}

/** A repository root and a folder in it are different enough that a store must not serve both; folders are alike. */
export const separateWorlds = (from: string | null, to: string): boolean => from !== null && from !== to && (from === "" || to === "");

/** The id a store's operations are filed under, so undo knows which store they belong to. */
export function storeId(dir: string): string {
  try {
    return fs.readFileSync(path.join(dir, ".git", ID), "utf8").trim() || LEGACY_STORE_ID;
  } catch {
    return LEGACY_STORE_ID;
  }
}

export function ensureStoreId(dir: string, created: boolean): void {
  const file = path.join(dir, ".git", ID);
  if (!fs.existsSync(file)) fs.writeFileSync(file, created ? randomUUID() : LEGACY_STORE_ID);
}

/** A folder as a remote may carry it: under the home folder as `~/…`, forward-slashed, so it names the same place on a machine laid out alike. */
export function homeForm(abs: string): string {
  const home = os.homedir();
  const rel = abs === home || abs.startsWith(home + path.sep) ? `~${abs.slice(home.length)}` : abs;
  return rel.split(path.sep).join("/");
}

const fromHomeForm = (folder: string): string => (folder === "~" || folder.startsWith("~/") ? path.join(os.homedir(), ...folder.slice(2).split("/")) : folder);

const realpath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** Whether that folder, on this machine, is the store with that id and not the one at `own`. */
export function otherStoreHere(folder: string, id: string, own: string): boolean {
  const abs = fromHomeForm(folder);
  return fs.existsSync(path.join(abs, ".git", ID)) && storeId(abs) === id && realpath(abs) !== realpath(own);
}

/** One name per store and folder: two old stores both read the legacy id, and must not write over each other's line. */
export const presenceKey = (dir: string): string => createHash("sha256").update(`${storeId(dir)}\0${realpath(dir)}`).digest("hex").slice(0, 16);

/**
 * Where a project's earlier Files stores go when the remote scope moves
 * between a repository root and a folder: whole, beside the live one, never
 * copied into it. A root scope shows the repository as it is — code and all —
 * so its content is not what a folder scope should publish, and a folder's
 * content is not what a root scope should receive twice.
 */
export class FilesArchive {
  constructor(readonly root: string) {}

  /** Whether moving a store from one remote directory to another calls for a separate store. */
  static rotates(from: string | null, to: string): boolean {
    return separateWorlds(from, to);
  }

  /** Stores kept here. */
  dirs(): string[] {
    try {
      return fs.readdirSync(this.root).map((name) => path.join(this.root, name)).filter((dir) => !isLink(dir) && fs.existsSync(path.join(dir, ".git"))).sort();
    } catch {
      return [];
    }
  }

  /**
   * Park the live store and bring back the one bound to `directory` if it is
   * here, so switching back and forth restores each view as it was. Returns
   * how to put things back, for a bind that then fails.
   */
  async rotate(live: string, directory: string): Promise<() => Promise<void>> {
    fs.mkdirSync(this.root, { recursive: true });
    const returning = this.dirs().find((dir) => boundDirectory(dir) === directory) ?? null;
    let parked = path.join(this.root, storeId(live));
    while (fs.existsSync(parked)) parked = path.join(this.root, `${storeId(live)}-${randomUUID().slice(0, 8)}`);
    await renameWhenFree(live, parked);
    if (returning) await renameWhenFree(returning, live);
    return async () => {
      if (returning) await renameWhenFree(live, returning);
      else fs.rmSync(live, { recursive: true, force: true });
      await renameWhenFree(parked, live);
    };
  }
}

/** How long a rename waits for a folder Windows calls busy before it fails as it would have at once. */
export const RENAME_PATIENCE_MS = 10_000;

/**
 * Renames a folder, waiting while Windows calls it busy. Windows will not rename a folder a process works in or holds
 * a file of, and a store closed for a rebind may still run its last git command there (it stops only between steps),
 * as a virus scanner may hold a file a moment; elsewhere the rename goes through underneath them, so it never waits.
 */
export async function renameWhenFree(from: string, to: string, patienceMs = RENAME_PATIENCE_MS): Promise<void> {
  const until = Date.now() + patienceMs;
  for (;;) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const busy = process.platform === "win32" && ["EBUSY", "EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "");
      if (!busy || Date.now() >= until) throw err;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
