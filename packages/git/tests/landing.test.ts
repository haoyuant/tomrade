import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitError, GitFolder, GitTooOldError, InTheWayError, UnderWayError, UnreadableNameError, gitRunner, underWayIn, type Git } from "../src/index.js";
import { spawnBudget } from "@tomradex/testkit";

let root: string;
let n = 0;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-landing-"))); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@localhost" };
const git = (args: string[], cwd: string, input?: string) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], input }).trim();

type Files = Record<string, string>;
/** A commit of just these files on `parents`, with no working copy asked. A value starting with `->` is a link, `@` a repository's entry. */
function commit(dir: string, files: Files, parents: string[]): string {
  const index = path.join(root, `index-${n++}`);
  const at = (args: string[], input?: string) => execFileSync("git", args, { cwd: dir, env: { ...ENV, GIT_INDEX_FILE: index }, encoding: "utf8", input }).trim();
  const lines = Object.entries(files).map(([rel, body]) =>
    body === "@" ? `160000 ${"1".repeat(40)}\t${rel}` : `${body.startsWith("->") ? "120000" : "100644"} ${git(["hash-object", "-w", "--stdin"], dir, body.replace(/^->/, ""))}\t${rel}`);
  at(["read-tree", "--empty"]);
  at(["update-index", "--index-info"], `${lines.join("\n")}\n`);
  return at(["commit-tree", at(["write-tree"]), ...parents.flatMap((p) => ["-p", p]), "-m", "c"]);
}
function put(dir: string, files: Files): void {
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    if (body.startsWith("->")) fs.symlinkSync(body.slice(2), path.join(dir, rel));
    else fs.writeFileSync(path.join(dir, rel), body);
  }
}
/** Everything on disk, the repository's own `.git` aside. */
function disk(dir: string, rel = ""): Files {
  const out: Files = {};
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const at = rel ? `${rel}/${entry.name}` : entry.name;
    if (at === ".git") continue;
    if (entry.isDirectory()) Object.assign(out, disk(dir, at));
    else out[at] = entry.isSymbolicLink() ? `->${fs.readlinkSync(path.join(dir, at))}` : fs.readFileSync(path.join(dir, at), "utf8");
  }
  return out;
}
/** A working copy at `ours`, `theirs` beside it, and `local` lying about. */
function repo(base: Files, ours: Files | null, theirs: Files, local: Files = {}, exclude = ""): { dir: string; g: GitFolder; theirs: string } {
  const dir = path.join(root, `repo-${n++}`);
  git(["init", "-q", "-b", "main", dir], root);
  fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), exclude);
  const b = commit(dir, base, []);
  git(["reset", "-q", "--hard", ours ? commit(dir, ours, [b]) : b], dir);
  const t = commit(dir, theirs, [b]);
  put(dir, local);
  return { dir, g: new GitFolder(gitRunner("git"), dir), theirs: t };
}
const nested = (dir: string, rel: string) => { git(["init", "-q", path.join(dir, rel)], root); };

describe("taking a commit in", { timeout: spawnBudget(30_000) }, () => {
  const refused = async (r: ReturnType<typeof repo>, at: string, forward: boolean) => {
    const before = disk(r.dir);
    const head = git(["rev-parse", "HEAD"], r.dir);
    const said = await r.g.plan(r.theirs, forward).then(() => null, (e) => e);
    expect(said).toBeInstanceOf(InTheWayError);
    expect(said).toMatchObject({ at });
    expect(disk(r.dir)).toEqual(before);
    expect(git(["rev-parse", "HEAD"], r.dir)).toBe(head);
    expect(await r.g.merging()).toBe(false);
  };
  const cases: [string, { base: Files; ours?: Files; theirs: Files; local: Files; exclude?: string; nested?: string; at: string }][] = [
    ["a repository in here that is not ignored", { base: { a: "a" }, theirs: { a: "a", "files/mine.md": "theirs" }, local: { "files/mine.md": "mine" }, nested: "files", at: "files/mine.md" }],
    ["a repository in here whose own rules say nothing of the file", { base: { a: "a" }, theirs: { a: "a", "files/mine.log": "theirs" }, local: { "files/mine.log": "mine" }, exclude: "*.log\n", nested: "files", at: "files/mine.log" }],
    ["a repository in here that a commit has an entry for", { base: { a: "a", files: "@" }, theirs: { a: "a", "files/mine.md": "theirs" }, local: { "files/mine.md": "mine" }, exclude: "/files/\n", nested: "files", at: "files/mine.md" }],
    ["a repository in here where a file is to be", { base: { a: "a" }, theirs: { a: "a", files: "theirs" }, local: {}, nested: "files", at: "files" }],
    ["a repository's entry in place of a file", { base: { a: "a" }, theirs: { a: "a", "files/mine.md": "@" }, local: { "files/mine.md": "mine" }, exclude: "files/\n", at: "files/mine.md" }],
    ["a new file in a folder that becomes a file", { base: { a: "a" }, theirs: { a: "a", files: "theirs" }, local: { "files/own.md": "mine" }, at: "files" }],
    ["a new file where a folder is to be", { base: { a: "a" }, theirs: { a: "a", "other/x/y": "theirs" }, local: { "other/x": "mine" }, at: "other/x/y" }],
    ["something under a folder that is ignored whole", { base: { a: "a" }, theirs: { a: "a", ".tomrade/files/mine.md": "theirs" }, local: { ".tomrade/files/mine.md": "mine" }, exclude: ".tomrade/\n", at: ".tomrade/files/mine.md" }],
    ["an ignored file in a folder that becomes a file", { base: { "d/a": "a" }, theirs: { d: "theirs" }, local: { "d/x.log": "mine" }, exclude: "*.log\n", at: "d" }],
    ["an ignored link", { base: { a: "a" }, theirs: { a: "a", "x.log": "theirs" }, local: { "x.log": "->nowhere" }, exclude: "*.log\n", at: "x.log" }]
  ];
  for (const [what, c] of cases) {
    for (const forward of [true, false]) {
      it.skipIf(process.platform === "win32" && JSON.stringify(c).includes("->"))(`leaves everything as it is for ${what}, ${forward ? "going on" : "merging"}`, async () => {
        const r = repo(c.base, forward ? null : { ...c.base, ours: "o" }, c.theirs, c.local, c.exclude);
        if (c.nested) nested(r.dir, c.nested);
        await refused(r, c.at, forward);
      });
    }
  }

  it("sees an edit git was told not to look at, and no edit where there is none", async () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const r = repo({ a: "a", b: "b" }, null, { a: "theirs", b: "b" });
      git(["update-index", flag, "a"], r.dir);
      await r.g.plan(r.theirs, true);
      fs.writeFileSync(path.join(r.dir, "a"), "mine");
      await refused(r, "a", true);
    }
  });

  it("sees a repository's entry that a pushed .gitmodules, or a setting, would hide", async () => {
    const modules = '[submodule "x"]\n\tpath = mine.log\n\turl = ./x\n\tignore = all\n';
    for (const forward of [true, false]) {
      const pushed = repo({ ".gitmodules": modules }, forward ? null : { ".gitmodules": modules, ours: "o" }, { ".gitmodules": modules, "mine.log": "@" }, { "mine.log": "mine" }, "*.log\n");
      await refused(pushed, "mine.log", forward);
      const set = repo({ a: "a" }, forward ? null : { a: "a", ours: "o" }, { a: "a", "mine.log": "@" }, { "mine.log": "mine" }, "*.log\n");
      git(["config", "diff.ignoreSubmodules", "all"], set.dir);
      await refused(set, "mine.log", forward);
    }
  });

  it("takes two names for one file only where the disk does", async () => {
    // Upper case makes one of these two; no disk does.
    const r = repo({ "kapi.md": "k" }, null, { "kapi.md": "k", "kap\u0131.md": "theirs" }, { "kap\u0131.md": "mine" }, "kap\u0131.md\n");
    git(["config", "core.ignorecase", "true"], r.dir);
    await refused(r, "kap\u0131.md", true);
    const inside = repo({ "d/i.log": "k" }, null, { d: "theirs" }, { "d/\u0131.log": "mine" }, "d/\u0131.log\n");
    git(["config", "core.ignorecase", "true"], inside.dir);
    await refused(inside, "d", true);
  });

  it("touches nothing where a name is no text", async () => {
    const r = repo({ a: "a", b: "b" }, null, { a: "a" });
    const blob = git(["hash-object", "-w", "--stdin"], r.dir, "odd");
    const tree = execFileSync("git", ["mktree", "-z"], { cwd: r.dir, env: ENV, input: Buffer.concat([Buffer.from(`100644 blob ${blob}\tz`), Buffer.from([0xff, 0])]) }).toString().trim();
    const odd = git(["commit-tree", tree, "-p", "HEAD", "-m", "odd"], r.dir);
    await expect(r.g.plan(odd, true)).rejects.toBeInstanceOf(UnreadableNameError);
    expect(disk(r.dir)).toEqual({ a: "a", b: "b" });
  });

  it("compares an ignored file as it is, not as a filter would commit it", async () => {
    const attrs = "* text ident\n";
    const r = repo({ ".gitattributes": attrs }, null, { ".gitattributes": attrs, "n.log": "$Id$\n" }, { "n.log": "$Id: my own words $\r\n" }, "*.log\n");
    await refused(r, "n.log", true);
  });

  it("tells what somebody else began from a merge of its own", async () => {
    const as = ["-c", "user.name=T", "-c", "user.email=t@localhost"];
    const begin: [string, (dir: string, theirs: string) => string[][], string[]][] = [
      ["merge", (_, theirs) => [["merge", theirs]], ["merge", "--abort"]],
      ["merge", (_, theirs) => [["merge", "--no-commit", "-X", "ours", theirs]], ["merge", "--abort"]],
      ["cherry-pick", (_, theirs) => [["cherry-pick", theirs]], ["cherry-pick", "--abort"]],
      ["conflict", (dir, theirs) => { fs.writeFileSync(path.join(dir, "a"), "stashed\n"); return [["stash"], ["reset", "-q", "--hard", theirs], ["stash", "pop"]]; }, ["checkout", "-f", "HEAD", "--", "."]]
    ];
    for (const [what, steps, undo] of begin) {
      const r = repo({ a: "base\n" }, { a: "ours\n" }, { a: "theirs\n" });
      await r.g.refuseUnderWay();
      for (const step of steps(r.dir, r.theirs)) try { git([...as, ...step], r.dir); } catch { /* it stops at the conflict */ }
      await expect(r.g.refuseUnderWay(), what).rejects.toMatchObject({ name: "UnderWayError", what });
      git([...as, ...undo], r.dir);
      await r.g.refuseUnderWay();
    }
    const own = repo({ a: "base\n" }, { a: "ours\n" }, { a: "theirs\n", b: "b" });
    await own.g.land(await own.g.plan(own.theirs, false));
    expect(await own.g.merging()).toBe(true);
    await own.g.refuseUnderWay();
    // Begun by hand after ours was dropped, the very same merge is not ours.
    git(["merge", "--abort"], own.dir);
    git([...as, "merge", "-q", "--no-commit", "-X", "ours", own.theirs], own.dir);
    await expect(own.g.refuseUnderWay()).rejects.toMatchObject({ what: "merge" });
  });

  it("sees a series between two of its commits, and patches being applied", async () => {
    const as = ["-c", "user.name=T", "-c", "user.email=t@localhost"];
    const stops = (args: string[], dir: string) => { try { git([...as, ...args], dir); } catch { /* it stops at the conflict */ } };
    const r = repo({ a: "base\n" }, { a: "ours\n" }, { a: "theirs\n" });
    const next = commit(r.dir, { a: "theirs\n", b: "b" }, [r.theirs]);
    const last = commit(r.dir, { a: "theirs\n", b: "b", c: "c" }, [next]);
    stops(["cherry-pick", r.theirs, next, last], r.dir);
    fs.writeFileSync(path.join(r.dir, "a"), "settled\n");
    git(["add", "a"], r.dir);
    git([...as, "commit", "-q", "-m", "settled"], r.dir);
    await expect(r.g.refuseUnderWay()).rejects.toMatchObject({ what: "cherry-pick" });
    git([...as, "cherry-pick", "--continue"], r.dir);
    await r.g.refuseUnderWay();

    const p = repo({ a: "base\n" }, { a: "ours\n" }, { a: "theirs\n" });
    const patch = path.join(p.dir, ".git", "one.patch");
    fs.writeFileSync(patch, `${git(["format-patch", "-1", "--stdout", p.theirs], p.dir)}\n`);
    stops(["am", patch], p.dir);
    await expect(p.g.refuseUnderWay()).rejects.toMatchObject({ what: "am" });
    git(["am", "--abort"], p.dir);
    await p.g.refuseUnderWay();

    const b = repo({ a: "base\n", z: "z" }, { a: "ours\n", z: "z" }, { a: "theirs\n", z: "z" });
    stops(["rebase", b.theirs], b.dir);
    await expect(b.g.refuseUnderWay()).rejects.toMatchObject({ what: "rebase" });
    git(["checkout", "--ours", "--", "a"], b.dir);
    git(["add", "a"], b.dir);
    await expect(b.g.refuseUnderWay()).rejects.toMatchObject({ what: "rebase" });
    expect(underWayIn(b.dir)).toBe("rebase");
    git(["rebase", "--abort"], b.dir);
    await b.g.refuseUnderWay();
    expect(underWayIn(b.dir)).toBeNull();
    // In a worktree `.git` is a file.
    const tree = path.join(root, `worktree-${n++}`);
    git(["worktree", "add", "-q", "-b", "side", tree], b.dir);
    expect(underWayIn(tree)).toBeNull();
    stops(["rebase", b.theirs], tree);
    expect([underWayIn(tree), underWayIn(b.dir), underWayIn(root)]).toEqual(["rebase", null, null]);
  });

  it("does not land on what somebody began after it was planned", async () => {
    const r = repo({ a: "base\n" }, { a: "ours\n" }, { a: "base\n", b: "b" });
    const landing = await r.g.plan(r.theirs, false);
    git(["-c", "user.name=T", "-c", "user.email=t@localhost", "merge", "-q", "--no-commit", r.theirs], r.dir);
    await expect(r.g.land(landing)).rejects.toBeInstanceOf(UnderWayError);
  });

  it("does not bring back a file one of several last common commits still had", async () => {
    // Each side merged the other's first commit: two bases, and only one of them has the file.
    const r = repo({ a: "a", "own.md": "old" }, null, { a: "a" });
    const base = git(["rev-parse", "HEAD"], r.dir);
    const dropped = commit(r.dir, { a: "a" }, [base]);
    const kept = commit(r.dir, { a: "a", b: "b", "own.md": "old" }, [base]);
    const ours = commit(r.dir, { a: "a", b: "b" }, [dropped, kept]);
    const theirs = commit(r.dir, { a: "a", b: "b", c: "c", "own.md": "old" }, [kept, dropped]);
    git(["reset", "-q", "--hard", ours], r.dir);
    fs.writeFileSync(path.join(r.dir, ".git", "info", "exclude"), "own.md\n");
    put(r.dir, { "own.md": "newer" });
    const landing = await r.g.plan(theirs, false).catch((e) => e);
    if (!(landing instanceof InTheWayError)) await r.g.land(landing);
    expect(disk(r.dir)["own.md"]).toBe("newer");
  });

  it("does not move files of ours after a folder they renamed, onto what lies there", async () => {
    const r = repo({ "notes/a": "a", "notes/b": "b" }, { "notes/a": "a", "notes/b": "b", "notes/new.md": "ours" }, { "files/a": "a", "files/b": "b" }, { "files/new.md": "mine" }, "/files/\n");
    await r.g.land(await r.g.plan(r.theirs, false));
    expect(disk(r.dir)).toEqual({ "files/a": "a", "files/b": "b", "files/new.md": "mine", "notes/new.md": "ours" });
  });

  it("looks again when it lands, and leaves no merge begun where it does not", async () => {
    for (const forward of [true, false]) {
      const r = repo({ a: "a" }, forward ? null : { a: "a", ours: "o" }, { a: "a", new: "theirs" }, {}, "new\n");
      const landing = await r.g.plan(r.theirs, forward);
      put(r.dir, { new: "mine" });
      await expect(r.g.land(landing)).rejects.toBeInstanceOf(InTheWayError);
      expect(disk(r.dir).new).toBe("mine");
      expect(await r.g.merging()).toBe(false);
      expect(git(["status", "--porcelain"], r.dir)).toBe("");
    }
  });

  it("merges as git does; what cannot be settled stays ours, or theirs where we have none", async () => {
    const lines = (...changed: [number, string][]) => Array.from({ length: 12 }, (_, i) => changed.find(([at]) => at === i)?.[1] ?? `line ${i}`).join("\n") + "\n";
    const r = repo(
      { both: lines(), clash: "base\n", gone: "base\n", "old-name": lines(), dropped: "d" },
      { both: lines([1, "ours"]), clash: "ours\n", "new-name": lines(), dropped: "d", swap: "ours\n" },
      { both: lines([10, "theirs"]), clash: "theirs\n", gone: "theirs\n", "old-name": lines([5, "theirs"]), added: "t", "swap/x": "theirs\n" }
    );
    await r.g.land(await r.g.plan(r.theirs, false));
    const now = disk(r.dir);
    expect(now).toMatchObject({ both: lines([1, "ours"], [10, "theirs"]), clash: "ours\n", gone: "theirs\n", "new-name": lines([5, "theirs"]), added: "t", "swap/x": "theirs\n" });
    expect(now).not.toHaveProperty("dropped");
    // One name cannot be a file and a folder: ours goes on beside it.
    expect(Object.entries(now).filter(([rel, body]) => rel.startsWith("swap") && body === "ours\n")).toHaveLength(1);
    expect(await r.g.merging()).toBe(true);
    git(["config", "user.name", "T"], r.dir);
    git(["config", "user.email", "t@localhost"], r.dir);
    expect(await r.g.commit("merge")).toBe(true);
    expect(git(["show", "-s", "--format=%P", "HEAD"], r.dir).split(" ")[1]).toBe(r.theirs);
    expect(git(["status", "--porcelain"], r.dir)).toBe("");
  });

  it("passes over what a system leaves about, and a change of case", async () => {
    const r = repo({ "d/a": "a", "Readme.md": "r" }, null, { d: "file", "README.md": "r", ".DS_Store": "theirs" }, { "d/.DS_Store": "x", ".DS_Store": "y" }, ".DS_Store\n");
    await r.g.land(await r.g.plan(r.theirs, true));
    expect(git(["status", "--porcelain"], r.dir)).toBe("");
    expect(git(["rev-parse", "HEAD"], r.dir)).toBe(r.theirs);
  });

  it("says that git is too old for a merge, and still goes on without one", async () => {
    const real = gitRunner("git");
    const old: Git = async (args, opts) => {
      if (args.includes("merge-tree")) throw new GitError(args, "usage: git merge-tree <base-tree> <branch1> <branch2>", { code: 129 });
      return real(args, opts);
    };
    const r = repo({ a: "a" }, { a: "a", b: "b" }, { a: "t" });
    await expect(new GitFolder(old, r.dir).plan(r.theirs, false)).rejects.toBeInstanceOf(GitTooOldError);
    const f = repo({ a: "a" }, null, { a: "t" });
    const g = new GitFolder(old, f.dir);
    await g.land(await g.plan(f.theirs, true));
    expect(disk(f.dir)).toEqual({ a: "t" });
  });

  it("never costs a byte that no commit has, however the names fall", async () => {
    // Seeded, so that a failure comes again.
    let seed = 1267;
    const pick = <T>(of: T[]): T => of[(seed = (seed * 1103515245 + 12345) % 2147483648) % of.length]!;
    const names = ["files", "files/a", "files/a/b", "files/A", "x", "x/y", "x.log", "x/y.log", "d/e", "d"];
    const some = (count: number, body: () => string): Files => {
      const out: Files = {};
      for (let i = 0; i < count; i++) {
        const rel = pick(names);
        const lower = rel.toLowerCase();
        if (!Object.keys(out).some((k) => k.toLowerCase() === lower || k.toLowerCase().startsWith(`${lower}/`) || lower.startsWith(`${k.toLowerCase()}/`))) out[rel] = body();
      }
      return out;
    };
    let landed = 0, refusals = 0;
    for (let round = 0; round < 24; round++) {
      const forward = pick([true, false]);
      const base = { keep: "k", ...some(3, () => "base") };
      const theirs = { keep: "k", ...some(3, () => pick(["base", "theirs", "theirs", "@"])) };
      const r = repo(base, forward ? null : { ...base, ours: "o", ...(pick([true, false]) ? {} : { keep: "k2" }) }, theirs, {}, pick(["", "*.log\n", "/files/\n", "x\n", "*\n"]));
      const held = disk(r.dir);
      const taken = new Set(Object.keys(held).map((k) => k.toLowerCase()));
      const local = Object.fromEntries(Object.entries(some(3, () => `mine ${round}`)).filter(([rel]) => {
        const at = rel.toLowerCase();
        return ![...taken].some((k) => k === at || k.startsWith(`${at}/`) || at.startsWith(`${k}/`));
      }));
      put(r.dir, local);
      if (pick([true, false]) && fs.existsSync(path.join(r.dir, "files")) && fs.statSync(path.join(r.dir, "files")).isDirectory()) nested(r.dir, "files");
      const before = disk(r.dir);
      const marks = Object.keys(before).filter((rel) => !(rel in held));
      try {
        await r.g.land(await r.g.plan(r.theirs, forward));
        landed++;
      } catch (error) {
        expect(error, `round ${round}`).toBeInstanceOf(InTheWayError);
        expect(disk(r.dir), `round ${round}`).toEqual(before);
        refusals++;
      }
      const after = disk(r.dir);
      for (const rel of marks) expect(after[rel], `round ${round}: ${rel}`).toBe(before[rel]);
    }
    expect(landed).toBeGreaterThan(4);
    expect(refusals).toBeGreaterThan(4);
  });
});
