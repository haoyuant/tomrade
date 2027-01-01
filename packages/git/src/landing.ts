import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeLanding, noted } from "./held.js";
import { GitError, type Git } from "./index.js";

/** Something here that no commit has stands where `at` would land. */
export class InTheWayError extends Error {
  constructor(readonly at: string) {
    super(`${at} would take the place of something only this computer has`);
    this.name = "InTheWayError";
  }
}

/** Something somebody began here with git is not finished: a merge, a rebase, a series of commits or patches, or just a conflict (`git stash pop` leaves one). */
export class UnderWayError extends Error {
  constructor(readonly what: "merge" | "rebase" | "am" | "cherry-pick" | "revert" | "conflict") {
    super(`A git ${what} is not finished here`);
    this.name = "UnderWayError";
  }
}

/** Git gives this name in bytes that are no text, so it cannot be looked for on the disk. */
export class UnreadableNameError extends Error {
  constructor(readonly at: string) {
    super(`${at} has a name that cannot be read`);
    this.name = "UnreadableNameError";
  }
}

/** This git cannot work out a merge without touching the files. */
export class GitTooOldError extends Error {
  constructor() {
    super("Merging needs git 2.38 or newer");
    this.name = "GitTooOldError";
  }
}

export interface Change {
  path: string;
  /** What will be there: a folder's file, a link, a repository's entry, or nothing any more. */
  kind: "file" | "link" | "repository" | "gone";
  was: string;
  oid: string;
}

/** What taking a commit in comes to, worked out with nothing here touched. */
export interface Landing {
  theirs: string;
  /** Null where nothing is committed yet. */
  head: string | null;
  tree: string;
  forward: boolean;
  changes: Change[];
  /** What `side` alone takes away, as the index has it: git goes on tracking it, so that one written again is committed though a rule ignores it by then. */
  tracked: string[];
}

/** Where theirs is kept when both sides have a path and git cannot settle it, so that ours stands there; null keeps it nowhere. */
export type Beside = (rel: string) => string | null;

/** Listings of a whole repository. */
export const WHOLE = { maxBuffer: 512 * 1024 * 1024 };
/** What a system leaves in any folder; nobody misses it. */
export const LITTER = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const list = (stdout: string): string[] => stdout.split("\0").filter(Boolean);
/** What bytes that are not UTF-8 are read as. */
const UNREADABLE = "\uFFFD";

/** Whose version of a path a merge has, or lacks, whatever git would make of the two. Null leaves it to git. */
export type Sided = (rel: string) => "ours" | "theirs" | null;

/** How a merge is made where git's own way is not the one. */
export interface Settling {
  side?: Sided;
  beside?: Beside;
}

export async function planLanding(git: Git, dir: string, commit: string, forward: boolean, how: Settling = {}): Promise<Landing> {
  const oid = async (rev: string) => {
    const r = await git(["rev-parse", "-q", "--verify", rev], { cwd: dir, ok: true });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const [theirs, head] = await Promise.all([oid(`${commit}^{commit}`), oid("HEAD^{commit}")]);
  if (!theirs) throw new Error(`${commit} is not there`);
  const tree = forward || !head ? (await oid(`${theirs}^{tree}`))! : await mergedTree(git, dir, head, theirs, how);
  const from = head ?? (await git(["hash-object", "-t", "tree", "--stdin"], { cwd: dir, stdin: "" })).stdout.trim();
  // A pushed `.gitmodules`, or the person's settings, could keep a repository's entry out of the list.
  const raw = list((await git(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--ignore-submodules=none", from, tree], { cwd: dir, ...WHOLE })).stdout);
  const changes: Change[] = [];
  const tracked: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const [before, mode, was, now] = raw[i]!.split(" ") as [string, string, string, string];
    if (mode === "000000" && how.side?.(raw[i + 1]!) === "theirs") tracked.push(`${before.slice(1)} ${was}\t${raw[i + 1]}\0`);
    changes.push({ path: raw[i + 1]!, kind: mode === "000000" ? "gone" : mode === "120000" ? "link" : mode === "160000" ? "repository" : "file", was, oid: now });
  }
  const odd = changes.find((c) => c.path.includes(UNREADABLE));
  if (odd) throw new UnreadableNameError(odd.path);
  const landing = { theirs, head, tree, forward, changes, tracked };
  await refuseInTheWay(git, dir, landing);
  return landing;
}

/** The merge of two commits as git makes it; where it cannot settle a path, ours stands, or theirs where we have none. */
async function mergedTree(git: Git, dir: string, head: string, theirs: string, { side, beside = () => null }: Settling): Promise<string> {
  // Files of ours are not moved after a folder they renamed: that would be a path neither side has.
  const answer = git(["-c", "merge.directoryRenames=false", "merge-tree", "--write-tree", "-z", "--no-messages", "--allow-unrelated-histories", head, theirs], { cwd: dir, ...WHOLE });
  const { stdout, clean } = await answer.then((r) => ({ stdout: r.stdout, clean: true }), (error) => {
    if (error instanceof GitError && error.code === 129) throw new GitTooOldError();
    // 1 says that there are conflicts; cut short, it has another code, or none.
    if (error instanceof GitError && error.code === 1) return { stdout: error.stdout, clean: false };
    throw error;
  });
  const [tree, ...stages] = list(stdout);
  if (!tree || !/^[0-9a-f]+$/.test(tree) || (!clean && !stages.length)) throw new Error("git merge-tree gave no tree");
  if (clean && !side) return tree;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-"));
  const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
  try {
    await git(["read-tree", tree], { cwd: dir, env });
    if (stages.length) await settle(git, dir, stages, env, beside);
    if (side) {
      const paths = async (args: string[], from?: "ours" | "theirs") => list((await git(args, { cwd: dir, env, ...WHOLE })).stdout).filter((line) => {
        const whose = side(line.slice(line.indexOf("\t") + 1));
        return from ? whose === from : whose !== null;
      });
      const [merged, ours, others] = await Promise.all([paths(["ls-files", "-s", "-z"]), paths(["ls-tree", "-r", "-z", head], "ours"), paths(["ls-tree", "-r", "-z", theirs], "theirs")]);
      const none = "0".repeat(tree.length);
      // Of theirs, files alone: a link or a repository there is not what reads as one.
      const stdin = [...merged.map((line) => `0 ${none}${line.slice(line.indexOf("\t"))}\0`), ...[...ours, ...others.filter((line) => line.startsWith("100"))].map((line) => `${line}\0`)].join("");
      if (stdin) await git(["update-index", "-z", "--index-info"], { cwd: dir, env, stdin });
    }
    return (await git(["write-tree"], { cwd: dir, env })).stdout.trim();
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Puts one side of each conflict (`mode oid stage<tab>path`) in an index: ours, or theirs where we have none. Theirs of a path both have goes `beside`. */
async function settle(git: Git, dir: string, stages: string[], env: Record<string, string>, beside: Beside): Promise<void> {
  const kept = new Map<string, string | null>();
  const sides = { ours: new Set<string>(), theirs: new Map<string, string>() };
  for (const line of stages) {
    const tab = line.indexOf("\t");
    const [mode, oid, stage] = line.slice(0, tab).split(" ");
    const rel = line.slice(tab + 1);
    if (stage === "2") sides.ours.add(rel);
    if (stage === "3" && mode !== "160000") sides.theirs.set(rel, `${mode === "120000" ? "100644" : mode} ${oid}`);
    if (stage === "2" || (stage === "3" && !kept.get(rel))) kept.set(rel, `${mode} ${oid}`);
    else if (!kept.has(rel)) kept.set(rel, null);
  }
  const none = "0".repeat(stages[0]!.split(" ")[1]!.length);
  // Taken out first: a file may stand where a folder was to be.
  const lines = [...[...kept.keys()].map((p) => `0 ${none}\t${p}\0`), ...[...kept].flatMap(([p, side]) => (side ? [`${side}\t${p}\0`] : []))];
  for (const [rel, side] of sides.theirs) {
    const at = sides.ours.has(rel) ? beside(rel) : null;
    if (at) lines.push(`${side}\t${at}\0`);
  }
  await git(["update-index", "-z", "--index-info"], { cwd: dir, env, stdin: lines.join("") });
}

/** What somebody else began in the repository whose own folder is `at`, and has not finished; a mere conflict only the index knows. */
function underWayAt(at: string): UnderWayError["what"] | null {
  const there = (...name: string[]) => fs.existsSync(path.join(at, ...name));
  if (there("rebase-apply", "applying")) return "am";
  if (there("rebase-merge") || there("rebase-apply")) return "rebase";
  // `git merge` always leaves a mode beside it, and a merge of ours never.
  if (there("MERGE_HEAD") && there("MERGE_MODE")) return "merge";
  if (there("CHERRY_PICK_HEAD")) return "cherry-pick";
  if (there("REVERT_HEAD")) return "revert";
  // Between two commits of one, only what is left to do is there.
  if (!there("sequencer", "todo")) return null;
  return fs.readFileSync(path.join(at, "sequencer", "todo"), "utf8").startsWith("revert") ? "revert" : "cherry-pick";
}

/** The same of a repository's folder, told at once and from the disk alone: for what cannot wait for git. */
export function underWayIn(dir: string): UnderWayError["what"] | null {
  const at = path.join(dir, ".git");
  const stat = fs.statSync(at, { throwIfNoEntry: false });
  // A worktree, or a repository whose own folder is elsewhere, has a file there that names it.
  const own = stat?.isFile() ? /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(at, "utf8"))?.[1] : stat && at;
  return own ? underWayAt(path.resolve(dir, own)) : null;
}

/** Throws while a git operation somebody else began here is not finished: what lies in the folder is neither side's yet, and theirs to settle. */
export async function refuseUnderWay(git: Git, dir: string): Promise<void> {
  const [at, conflicts] = await Promise.all([gitDir(git, dir), git(["ls-files", "-u", "-z"], { cwd: dir, ...WHOLE })]);
  const what = underWayAt(at) ?? (conflicts.stdout ? "conflict" : null);
  if (what) throw new UnderWayError(what);
}

/** Where git keeps what is under way in this checkout, a worktree's own folder for one. */
const gitDir = async (git: Git, dir: string): Promise<string> => (await git(["rev-parse", "--absolute-git-dir"], { cwd: dir })).stdout.replace(/\r?\n$/, "");

/**
 * Throws where a change would land on, or take away, something that is not just what HEAD has there. Asked of the disk
 * and not of git, which writes over what it ignores and does not look into a repository within this one.
 */
async function refuseInTheWay(git: Git, dir: string, { head, changes }: Landing): Promise<void> {
  if (!changes.length) return;
  const ask = async (args: string[], ok = false) => (await git(args, { cwd: dir, ok, ...WHOLE })).stdout;
  const [ignoresCase, tree, status, flags] = await Promise.all([
    ask(["config", "--type=bool", "--get", "core.ignorecase"], true),
    head ? ask(["ls-tree", "-r", "-z", head]) : "",
    ask(["status", "--porcelain=v1", "-z", "--untracked-files=no", "--no-renames", "--ignore-submodules=all"]),
    ask(["ls-files", "-v", "-z"])
  ]);
  // A repository's entry says nothing of what lies in its folder.
  const names = new Set(list(tree).flatMap((line) => (line.startsWith("160000 ") ? [] : [line.slice(line.indexOf("\t") + 1)])));
  for (const line of list(status)) names.delete(line.slice(3));
  // Told not to look at a file, git does not see an edit to it either.
  for (const line of list(flags)) if (/^[a-zS] /.test(line)) names.delete(line.slice(2));
  const folded = (rel: string) => rel.normalize("NFC").toUpperCase().toLowerCase();
  const alike = new Map<string, string[]>();
  if (ignoresCase.trim() === "true") for (const name of names) alike.set(folded(name), [...(alike.get(folded(name)) ?? []), name]);
  const place = (rel: string) => fs.lstatSync(path.join(dir, rel), { throwIfNoEntry: false, bigint: true });
  /** Whether what is on disk at `rel` is just what HEAD has, under this name or another that the disk, not we, takes for the same. */
  const held = (rel: string): boolean => {
    if (rel.includes(UNREADABLE)) return false;
    if (names.has(rel)) return true;
    const here = alike.size ? place(rel) : undefined;
    return !!here && (alike.get(folded(rel)) ?? []).some((name) => {
      const there = place(name);
      // Two names of one file, and not two files that share their content on disk.
      return !!there && there.ino === here.ino && there.dev === here.dev && here.nlink === 1n;
    });
  };

  const same = async (rel: string, stat: fs.Stats, { was }: Change): Promise<boolean> => {
    const link = stat.isSymbolicLink();
    if (!link && !stat.isFile()) return false;
    const here = (await git(link ? ["hash-object", "--stdin"] : ["hash-object", "--no-filters", "--", rel], { cwd: dir, ok: true, ...(link ? { stdin: fs.readlinkSync(path.join(dir, rel)) } : {}) })).stdout.trim();
    // The very bytes the remote brings are no reason: tracked from then on, all that is later written into the file would be sent.
    return here === was;
  };
  const holdsLoose = (rel: string): boolean =>
    fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).some((entry) => {
      const at = `${rel}/${entry.name}`;
      if (entry.isDirectory()) return entry.name.toLowerCase() === ".git" || holdsLoose(at);
      return !held(at) && !LITTER.has(entry.name.toLowerCase());
    });

  for (const change of changes) {
    const parts = change.path.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const at = parts.slice(0, n).join("/");
      const last = n === parts.length;
      const stat = fs.lstatSync(path.join(dir, at), { throwIfNoEntry: false });
      if (!stat) break;
      if (stat.isDirectory()) {
        // A repository's entry comes and goes and leaves its folder alone.
        const stays = !last || change.kind === "repository" || (change.kind === "gone" && !held(at));
        if (!stays && holdsLoose(at)) throw new InTheWayError(change.path);
        continue;
      }
      if (!held(at) && !LITTER.has(parts[n - 1]!.toLowerCase()) && !(last && (await same(at, stat, change)))) throw new InTheWayError(change.path);
      break;
    }
  }
}

/** Puts a landing here, a merge without its commit: the caller has more to write before it is one. */
export async function land(git: Git, dir: string, landing: Landing): Promise<void> {
  await refuseUnderWay(git, dir);
  await beforeLanding(git, dir);
  try {
    // Looked at again: working on what was planned may have taken a while.
    await refuseInTheWay(git, dir, landing);
    if (landing.forward || !landing.head) return void (await git(["merge", "-q", "--ff-only", landing.theirs], { cwd: dir }));
    const at = await gitDir(git, dir);
    await git(["-c", "submodule.recurse=false", "read-tree", "-m", "-u", landing.head, landing.tree], { cwd: dir });
    if (landing.tracked.length) await git(["update-index", "-z", "--index-info"], { cwd: dir, stdin: landing.tracked.join("") });
    // Last: with only this done, the next commit would take back all of theirs.
    fs.writeFileSync(path.join(at, "MERGE_HEAD"), `${landing.theirs}\n`);
  } finally {
    await noted(git, dir);
  }
}
