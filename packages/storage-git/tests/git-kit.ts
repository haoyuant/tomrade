/**
 * Machines, remotes and teammates for the tests that drive a real repository.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { fresh, settle } from "@tomradex/testkit";
import { Storage } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

export const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-git-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Whether this disk takes two spellings in capitals for one folder. */
export const foldsCase = fs.existsSync(path.join(path.dirname(root), path.basename(root).toUpperCase()));

export const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" } }).trim();

let n = 0;
/** A number for a folder name, used once in each test file. */
export const next = () => n++;

export function bareRemote(): string {
  const dir = path.join(root, `remote-${next()}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], dir);
  // Git packs what was pushed in the background, and a clone by path that copies the loose files just then fails.
  git(["config", "receive.autogc", "false"], dir);
  return dir;
}

// The snapshot timers must never fire mid-test: a timed publish fetches, merges and pushes, and a loaded machine can run a test past a minute.
export const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

export async function machine(label: string, storage: Record<string, unknown> = {}, device?: string, cacheDir?: string) {
  const hubDir = path.join(root, `${label}-${next()}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, cacheDir, device, plugins: [[Storage, { ...QUIET, ...storage }], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  return { ...bag, storage: bag.ctx.storage, hubDir, dir: bag.hub.catalog.project(bag.project.id)!.dir! };
}

/** A teammate without Tomrade: clone the remote, edit the text, push. */
export function teammateEdits(remote: string, edit: (dir: string) => void): void {
  const work = path.join(root, `mate-${next()}`);
  git(["clone", "-q", "--branch", "main", remote, work], root);
  git(["config", "user.email", "mate@localhost"], work);
  git(["config", "user.name", "Mate"], work);
  edit(work);
  git(["add", "-A"], work);
  git(["commit", "-q", "-m", "teammate"], work);
  git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
}
