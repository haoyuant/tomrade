import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitFolder, InTheWayError, gitRunner, type Git } from "../src/index.js";
import { spawnBudget } from "@tomradex/testkit";

let root: string;
let n = 0;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-held-"))); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = {
  ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull,
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@localhost"
};
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

type Files = Record<string, string | null>;
function put(dir: string, files: Files): void {
  for (const [rel, body] of Object.entries(files)) {
    const at = path.join(dir, rel);
    if (body === null) fs.rmSync(at, { recursive: true, force: true });
    else {
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, body);
    }
  }
}
/** A working copy with `base` committed and `local` lying about, and a commit beside it that changes `theirs`. */
function repo(base: Files, theirs: Files, local: Files, ours: Files | null = null) {
  const dir = path.join(root, `repo-${n++}`);
  git(["init", "-q", "-b", "main", dir], root);
  git(["config", "user.email", "t@localhost"], dir);
  git(["config", "user.name", "T"], dir);
  const commit = (files: Files, m: string) => {
    put(dir, files);
    git(["add", "-A"], dir);
    git(["commit", "-q", "-m", m], dir);
    return git(["rev-parse", "HEAD"], dir);
  };
  const b = commit({ keep: "k", ...base }, "base");
  const t = commit(theirs, "theirs");
  git(["reset", "-q", "--hard", b], dir);
  if (ours) commit(ours, "ours");
  put(dir, local);
  const g = new GitFolder(gitRunner("git"), dir);
  return { dir, g, theirs: t, take: async (forward = !ours) => g.land(await g.plan(t, forward)) };
}
const tracked = (dir: string) => git(["ls-tree", "-r", "--name-only", "-z", "HEAD"], dir).split("\0").filter(Boolean);
const none = { asked: [], kept: [] };
const names = async (g: GitFolder) => {
  const { asked, kept } = await g.heldBack();
  return { asked: asked.map((h) => h.path).sort(), kept: kept.map((h) => h.path).sort() };
};
/** One more commit from the remote, on top of where it is here. */
async function push(r: { dir: string; g: GitFolder }, change: Files, more: (work: string) => void = () => {}): Promise<void> {
  const work = path.join(root, `work-${n++}`);
  git(["worktree", "add", "-q", "--detach", work, "HEAD"], r.dir);
  put(work, change);
  git(["add", "-A"], work);
  more(work);
  git(["commit", "-q", "-m", "push"], work);
  await r.g.land(await r.g.plan(git(["rev-parse", "HEAD"], work), true));
}

describe("what a remote's commit made no longer ignored", { timeout: spawnBudget(30_000) }, () => {
  const rules: [string, Files, Files, Files, string[]][] = [
    ["a line taken out", { ".gitignore": ".env\nsecrets/\n*.key\n" }, { ".gitignore": "other\n" }, { ".env": "s", "secrets/a/b": "s", "deep/x.key": "s" }, [".env", "deep/x.key", "secrets/"]],
    ["a line that takes it back", { ".gitignore": ".env*\n" }, { ".gitignore": ".env*\n!.env.local\n" }, { ".env": "s", ".env.local": "s" }, [".env.local"]],
    ["a file in a folder", { "app/.gitignore": ".env\n", "app/a": "a" }, { "app/.gitignore": null }, { "app/.env": "s", ".env": "seen" }, ["app/.env"]],
    ["a new file in a folder", { ".gitignore": ".env\n", "app/a": "a" }, { "app/.gitignore": "!.env\n" }, { "app/.env": "s", ".env": "s" }, ["app/.env"]],
    ["part of a folder", { ".gitignore": "out/\n" }, { ".gitignore": "out/*.log\n" }, { "out/x.log": "s", "out/x.txt": "s" }, ["out/"]]
  ];
  for (const [what, base, theirs, local, held] of rules) for (const ours of [null, { ours: "o" }]) {
    it(`is in no commit until the person says so: ${what}, ${ours ? "merging" : "going on"}`, async () => {
      const r = repo(base, theirs, local, ours);
      await r.take();
      expect((await names(r.g)).asked).toEqual(held);
      put(r.dir, { mine: "m", keep: "changed" });
      expect(await r.g.commit("next")).toBe(true);
      const secret = Object.entries(local).flatMap(([rel, body]) => (body === "s" ? [rel] : []));
      expect(tracked(r.dir).filter((p) => secret.includes(p))).toEqual([]);
      expect(tracked(r.dir)).toEqual(expect.arrayContaining(["mine", ...Object.keys(local).filter((p) => local[p] === "seen")]));
      expect(git(["show", "HEAD:keep"], r.dir)).toBe("changed");
      expect(await r.g.commit("nothing left")).toBe(false);
      await r.g.settleHeld(held, "commit");
      expect(await names(r.g)).toEqual(none);
      expect(await r.g.commit("said so")).toBe(true);
      // Still ignored by what is left of the rules.
      expect(tracked(r.dir).filter((p) => secret.includes(p))).toEqual(secret.filter((p) => ![".env", "out/x.log"].includes(p) || held.includes(p)).sort());
    });
  }

  it("is told once what the person decided, and a file it has already goes on", async () => {
    const r = repo({ ".gitignore": "a.key\nb.key\nd/\n", "d/.keep": "" }, { ".gitignore": "x\n" }, { "a.key": "s", "b.key": "s", "d/new": "s" });
    git(["add", "-f", "d/new"], r.dir);
    git(["commit", "-q", "-m", "by hand"], r.dir);
    put(r.dir, { "d/other": "s" });
    await r.take(false);
    await r.g.commit("next");
    expect((await names(r.g)).asked).toEqual(["a.key", "b.key", "d/other"]);
    put(r.dir, { "d/new": "changed" });
    await r.g.settleHeld(["a.key", "not/there", "keep"], "keep");
    await r.g.settleHeld(["b.key"], "commit");
    await r.g.commit("next");
    expect(await names(r.g)).toEqual({ asked: ["d/other"], kept: ["a.key"] });
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "b.key", "d/.keep", "d/new", "keep"]);
    expect(git(["show", "HEAD:d/new"], r.dir)).toBe("changed");
    await r.g.settleHeld(["a.key"], "ask");
    expect(await names(r.g)).toEqual({ asked: ["a.key", "d/other"], kept: [] });
  });

  it("is still held after its file was away for a moment, or a new one lies in its folder", async () => {
    const r = repo({ ".gitignore": ".env\nsecrets/\n" }, { ".gitignore": "x\n" }, { ".env": "s", "secrets/a": "s" });
    await r.take();
    put(r.dir, { ".env": null, secrets: null, one: "1" });
    await r.g.commit("away");
    expect(await names(r.g)).toEqual(none);
    put(r.dir, { ".env": "s2", "secrets/b": "s", two: "2" });
    await r.g.commit("back");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "one", "two"]);
    expect((await names(r.g)).asked).toEqual([".env", "secrets/"]);
  });

  it("is asked about no more while it is ignored again, and what else the person takes out of the rules here is theirs to commit", async () => {
    const r = repo({ ".gitignore": ".env\ndist/\n" }, { ".gitignore": "dist/\n" }, { ".env": "s", "dist/a": "a" });
    await r.take();
    expect((await names(r.g)).asked).toEqual([".env"]);
    put(r.dir, { ".gitignore": ".env\n" });
    await r.g.commit("mine");
    expect(await names(r.g)).toEqual(none);
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "dist/a", "keep"]);
  });

  it("keeps the person's word where the rules come and go, on another branch or in what the remote brings", async () => {
    const r = repo({ ".gitignore": ".env\nsecrets/\n" }, { ".gitignore": "x\n" }, { ".env": "s", "secrets/token": "s" });
    const before = git(["rev-parse", "HEAD"], r.dir);
    await r.take();
    await r.g.settleHeld([".env", "secrets/"], "keep");
    git(["checkout", "-q", "-b", "older", before], r.dir);
    put(r.dir, { mine: "m" });
    await r.g.commit("there");
    git(["checkout", "-q", "main"], r.dir);
    put(r.dir, { other: "m" });
    await r.g.commit("back");
    await push(r, { ".gitignore": "*.bak\nsecrets/*\n!secrets/token\n" });
    put(r.dir, { last: "m" });
    await r.g.commit("last");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "last", "other"]);
    expect(await names(r.g)).toEqual({ asked: [], kept: [".env", "secrets/"] });
  });

  it("does not hold what the rules, put another way, leave to the person", async () => {
    const r = repo({ ".gitignore": "logs/\n" }, { ".gitignore": "logs/*\n!logs/.gitkeep\n" }, { "logs/a.log": "l" });
    await r.take();
    put(r.dir, { ".gitignore": "logs/*\n!logs/.gitkeep\n!logs/README.md\n", "logs/README.md": "r" });
    await r.g.commit("mine");
    expect(tracked(r.dir)).toContain("logs/README.md");
    expect(await names(r.g)).toEqual(none);
  });

  const between: [string, Files, Files, Files, (work: string) => void][] = [
    ["a file put into an ignored folder", { ".gitignore": "dist/\n" }, { "dist/out.js": "s" }, {}, (w) => { put(w, { "dist/readme": "r" }); git(["add", "-f", "dist/readme"], w); }],
    ["a repository's entry in place of a folder", { ".gitignore": ".DS_Store\nnode_modules/\n", "lib/a": "a" }, { "lib/.DS_Store": "s", "node_modules/m": "s" }, { lib: null }, (w) => git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`], w)],
    ["a link in place of a folder", { ".gitignore": ".DS_Store\n", "app/a": "a" }, { "app/.DS_Store": "s" }, { app: null }, (w) => { fs.symlinkSync("elsewhere", path.join(w, "app")); git(["add", "app"], w); }]
  ];
  for (const [what, base, local, change, more] of between) {
    it.skipIf(process.platform === "win32")(`does not stop commits for ${what}`, async () => {
      const r = repo(base, { never: "n" }, local);
      await push(r, change, more);
      put(r.dir, { mine: "m", keep: "changed" });
      expect(await r.g.commit("next")).toBe(true);
      expect(tracked(r.dir)).toContain("mine");
      expect(tracked(r.dir).filter((p) => p in local)).toEqual([]);
      await push(r, { undone: "u" });
      expect(await r.g.commit("nothing")).toBe(false);
    });
  }

  it.skipIf(process.platform === "win32")("does not stop commits where its folder is moved away for a link", async () => {
    const r = repo({ ".gitignore": "*.bin\n", "data/a": "a" }, { ".gitignore": "x\n" }, { "data/k.bin": "s" });
    await r.take();
    const aside = path.join(root, `aside-${n++}`);
    fs.renameSync(path.join(r.dir, "data"), aside);
    fs.symlinkSync(aside, path.join(r.dir, "data"));
    put(r.dir, { mine: "m" });
    expect(await r.g.commit("next")).toBe(true);
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "data", "keep", "mine"]);
    fs.rmSync(path.join(r.dir, "data"));
    fs.renameSync(aside, path.join(r.dir, "data"));
    await r.g.commit("back");
    expect(tracked(r.dir)).not.toContain("data/k.bin");
    expect((await names(r.g)).asked).toEqual(["data/k.bin"]);
  });

  it("is seen where a repository's entry hid its folder, and once that is gone", async () => {
    const modules = '[submodule "s"]\n\tpath = secrets\n\turl = ./s\n';
    for (const only of [false, true]) {
      const r = repo({ ".gitignore": "secrets/\n" }, { never: "n" }, {});
      await push(r, { ".gitmodules": modules }, (w) => git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},secrets`], w));
      put(r.dir, { "secrets/token": "s" });
      await push(r, { ".gitignore": "x\n", ".gitmodules": null }, (w) => (only ? git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},secrets`], w) : git(["rm", "-q", "--cached", "--ignore-unmatch", "secrets"], w)));
      for (const mine of ["one", "two", "three"]) {
        put(r.dir, { [mine]: "m" });
        await r.g.commit(mine);
      }
      expect(tracked(r.dir).sort(), `${only}`).toEqual([".gitignore", "keep", "one", "three", "two"]);
      expect((await names(r.g)).asked).toEqual(["secrets/"]);
    }
  });

  it("is the same thing when a file becomes a folder, or a folder a file", async () => {
    const r = repo({ ".gitignore": "data\nsecrets/\n" }, { ".gitignore": "x\n" }, { data: "s", "secrets/a": "s" });
    await r.take();
    put(r.dir, { data: null, secrets: null });
    put(r.dir, { "data/report.md": "s", secrets: "s", mine: "m" });
    await r.g.commit("next");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "mine"]);
    expect((await names(r.g)).asked).toEqual(["data", "secrets/"]);
  });

  it("is not made tracked by a commit that brings the very same, ignored or held, however it is spelled", async () => {
    for (const ours of [null, { ours: "o" }])
      for (const name of fs.existsSync(root.toUpperCase()) ? [".env", ".ENV"] : [".env"])
        for (const rules of [".env\n", "x\n"]) {
          const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": `${rules}#\n` }, { ".env": "KEY=" }, ours);
          await r.take();
          await r.g.commit("merge");
          await r.g.settleHeld([".env"], "keep");
          const work = path.join(root, `work-${n++}`);
          git(["worktree", "add", "-q", "--detach", work, r.theirs], r.dir);
          put(work, { [name]: "KEY=" });
          git(["add", "-f", name], work);
          git(["commit", "-q", "-m", "guess"], work);
          await expect(r.g.plan(git(["rev-parse", "HEAD"], work), !ours)).rejects.toBeInstanceOf(InTheWayError);
          put(r.dir, { ".env": "KEY=real", mine: "m" });
          await r.g.commit("next");
          expect(tracked(r.dir).map((p) => p.toLowerCase())).not.toContain(".env");
        }
  });

  it("is only what git left out: a file made while something lands, or before the next commit after a crash, goes as ever", async () => {
    for (const crash of [false, true]) {
      const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": "x\n" }, { ".env": "s" });
      const real = gitRunner("git");
      let dead = false;
      const making: Git = async (args, opts) => {
        if (dead) throw new Error("cut short");
        const done = await real(args, opts);
        if (args[0] === "merge") {
          put(r.dir, { "src/new.ts": "n" });
          dead = crash;
        }
        return done;
      };
      const g = new GitFolder(making, r.dir);
      const landed = g.land(await g.plan(r.theirs, true));
      await (crash ? expect(landed).rejects.toThrow("cut short") : landed);
      await r.g.commit("next");
      expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "src/new.ts"]);
      expect((await names(r.g)).asked).toEqual([".env"]);
    }
  });

  it("is not a folder that was empty when a repository's entry for it left", async () => {
    const r = repo({ ".gitignore": "x\n" }, { never: "n" }, {});
    await push(r, {}, (w) => git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},lib`], w));
    await r.g.commit("drops it");
    put(r.dir, { "lib/code.ts": "c" });
    await r.g.commit("mine");
    expect(tracked(r.dir)).toContain("lib/code.ts");
    expect(await names(r.g)).toEqual(none);
  });

  it("takes in a repository that was ignored, for when it is one no more", async () => {
    const r = repo({ ".gitignore": "inner/\n" }, { ".gitignore": "x\n" }, { "inner/.env": "s" });
    git(["init", "-q"], path.join(r.dir, "inner"));
    await r.take();
    put(r.dir, { mine: "m" });
    await r.g.commit("one");
    expect(await names(r.g)).toEqual(none);
    fs.rmSync(path.join(r.dir, "inner/.git"), { recursive: true });
    await r.g.commit("two");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "mine"]);
    expect((await names(r.g)).asked).toEqual(["inner/"]);
  });

  it("is what lies in a repository of the person's own, once the remote brings a file of that folder", async () => {
    for (const committed of [false, true])
      for (const local of [{}, { ".env": "s" }] as Files[]) {
        const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": "x\n" }, { ...local, "inner/private.txt": "s" });
        const inner = path.join(r.dir, "inner");
        git(["init", "-q"], inner);
        if (committed) {
          git(["add", "-A"], inner);
          git(["commit", "-q", "-m", "own"], inner);
        }
        await r.take();
        await push(r, { "inner/readme": "r" });
        put(r.dir, { mine: "m" });
        await r.g.commit("next");
        expect(tracked(r.dir).sort()).toEqual([".gitignore", "inner/readme", "keep", "mine"]);
        expect((await r.g.heldBack()).asked).toContainEqual({ path: "inner/", count: 1, some: ["inner/private.txt"] });
      }
  });

  it("is no submodule for the remote to declare", async () => {
    const r = repo({ ".gitignore": "inner/\n" }, { ".gitignore": "x\n", ".gitmodules": '[submodule "i"]\n\tpath = inner\n\turl = ./i\n' }, { "inner/a": "s" });
    const inner = path.join(r.dir, "inner");
    git(["init", "-q"], inner);
    git(["add", "-A"], inner);
    git(["commit", "-q", "-m", "own"], inner);
    await r.take();
    put(r.dir, { mine: "m" });
    await r.g.commit("next");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", ".gitmodules", "keep", "mine"]);
    expect((await r.g.heldBack()).asked).toEqual([{ path: "inner/", count: 1, some: ["inner/"] }]);
    await r.g.settleHeld(["inner/"], "commit");
    await r.g.commit("on their word");
    expect(tracked(r.dir)).toContain("inner");
  });

  it("says so of a submodule of the person's own, taken out by the remote and declared here again", async () => {
    const modules = '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n';
    const r = repo({ ".gitignore": "x\n" }, { never: "n" }, { "lib/a": "a" });
    const lib = path.join(r.dir, "lib");
    git(["init", "-q"], lib);
    git(["add", "-A"], lib);
    git(["commit", "-q", "-m", "own"], lib);
    put(r.dir, { ".gitmodules": modules });
    await r.g.commit("submodule");
    expect(tracked(r.dir)).toContain("lib");
    await push(r, { ".gitmodules": null }, (w) => git(["rm", "-q", "--cached", "--ignore-unmatch", "lib"], w));
    expect(tracked(r.dir)).not.toContain("lib");
    put(r.dir, { ".gitmodules": modules });
    await r.g.commit("again");
    expect((await names(r.g)).asked).toEqual(["lib/"]);
    await r.g.settleHeld(["lib/"], "commit");
    await r.g.commit("on their word");
    expect(tracked(r.dir)).toContain("lib");
  });

  it("drops no file where the disk is only said to ignore case", async () => {
    const r = repo({ ".gitignore": ".env\n", "Src/a": "a" }, { ".gitignore": "x\n" }, { ".env": "s" });
    if (fs.existsSync(path.join(r.dir, "src"))) return;
    git(["config", "core.ignorecase", "true"], r.dir);
    await r.take();
    put(r.dir, { "src/new": "n" });
    await r.g.commit("next");
    expect(tracked(r.dir)).toContain("src/new");
  });

  it("is asked about once where a folder comes to be left out around a part of it", async () => {
    const r = repo({ ".gitignore": "a/sub/\n" }, { ".gitignore": "x\n" }, { "a/sub/s": "s" });
    await r.take();
    await push(r, { ".gitignore": "a/\n" });
    put(r.dir, { "a/other": "o" });
    await push(r, { ".gitignore": "y\n" });
    expect((await names(r.g)).asked).toEqual(["a/"]);
  });

  it("leaves a folder one folder where only its case was changed", async () => {
    const r = repo({ ".gitignore": ".env\n", "App/x": "x" }, { ".gitignore": "x\n" }, { ".env": "s" });
    await r.take();
    if (git(["config", "--type=bool", "--default", "false", "--get", "core.ignorecase"], r.dir) !== "true") return;
    fs.renameSync(path.join(r.dir, "App"), path.join(r.dir, "app"));
    put(r.dir, { "app/y": "y", "app/deep/z": "z" });
    await r.g.commit("next");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "App/deep/z", "App/x", "App/y", "keep"]);
  });

  it("names what is in a folder, the hidden first, and takes only words it knows", async () => {
    const r = repo({ ".gitignore": "out/\n.env\n" }, { ".gitignore": "x\n" }, { ".env": "s", "out/.env": "s", ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`out/${i}`, "o"])) });
    await r.take();
    const out = (await r.g.heldBack()).asked.find((h) => h.path === "out/");
    expect(out).toMatchObject({ count: 9, some: expect.arrayContaining(["out/.env"]) });
    expect(out!.some[0]).toBe("out/.env");
    await expect(r.g.settleHeld([".env"], "whatever" as "keep")).rejects.toThrow("whatever");
    expect((await names(r.g)).asked).toEqual([".env", "out/"]);
  });

  it("is not forgotten by a question asked while it lands", async () => {
    const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": "x\n" }, { ".env": "s" });
    const real = gitRunner("git");
    const asking: Git = async (args, opts) => {
      if (args[0] === "merge") for (const ask of [() => r.g.wouldSend([".git"]), () => r.g.heldBack()]) await ask();
      return real(args, opts);
    };
    const g = new GitFolder(asking, r.dir);
    await g.land(await g.plan(r.theirs, true));
    put(r.dir, { mine: "m" });
    await r.g.commit("next");
    expect(tracked(r.dir)).not.toContain(".env");
  });

  it("is known to the next commit even where Tomrade stopped just as it landed", async () => {
    for (const ours of [null, { ours: "o" }]) {
      const r = repo({ ".gitignore": ".env\ndist/\n" }, { ".gitignore": "dist/\n" }, { ".env": "s", "dist/a": "a" }, ours);
      const real = gitRunner("git");
      let landed = false;
      const cut: Git = async (args, opts) => {
        if (landed) throw new Error("gone");
        const answer = await real(args, opts);
        if (args[0] === "merge" || args.includes("read-tree")) landed = true;
        return answer;
      };
      const dying = new GitFolder(cut, r.dir);
      const landing = await dying.plan(r.theirs, !ours);
      await expect(dying.land(landing)).rejects.toThrow("gone");
      expect((await names(r.g)).asked).toEqual([".env"]);
      put(r.dir, { mine: "m" });
      await r.g.commit("next");
      expect(tracked(r.dir)).not.toContain(".env");
      // Only what the remote changed: the rest of the rules is the person's again.
      put(r.dir, { ".gitignore": "x\n" });
      await r.g.commit("mine");
      expect(tracked(r.dir)).toContain("dist/a");
      expect(tracked(r.dir)).not.toContain(".env");
    }
  });

  it("stops every commit where the note of it cannot be read", async () => {
    const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": "x\n" }, { ".env": "s" });
    await r.take();
    fs.writeFileSync(path.join(r.dir, ".git", "tomrade-held.json"), "{");
    put(r.dir, { mine: "m" });
    await expect(r.g.commit("next")).rejects.toThrow("tomrade-held.json");
    expect(tracked(r.dir)).not.toContain(".env");
  });

  it.skipIf(process.platform === "win32")("goes by names as they are, whatever git could take them for", async () => {
    const odd = [":(top)a", "-c", "[x]*?", "! b", " c ", "q\"uo\\te", "l\nine", "键/值", "!! d"];
    const r = repo({ ".gitignore": "*\n!.gitignore\n!keep\n" }, { ".gitignore": "x\n" }, { ...Object.fromEntries(odd.map((p) => [p, "s"])), "[x]1": "s" });
    await r.take();
    put(r.dir, { "xyz": "m" });
    await r.g.commit("next");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "xyz"]);
    expect((await names(r.g)).asked).toEqual([...odd.map((p) => (p === "键/值" ? "键/" : p)), "[x]1"].sort());
    await r.g.settleHeld(["[x]*?"], "commit");
    await r.g.commit("one");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "[x]*?", "keep", "xyz"]);
  });

  it("leaves out an empty repository beside it, and does not name either among what a push would send", async () => {
    const r = repo({ ".gitignore": ".env\n" }, { ".gitignore": "x\n" }, { ".env": "s" });
    await r.take();
    git(["init", "-q", "inner"], r.dir);
    put(r.dir, { mine: "m" });
    expect(await r.g.wouldSend([".git", ".gitignore"])).toEqual(["keep", "mine"]);
    await r.g.commit("next");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "mine"]);
  });

  it("commits one folder of a repository as before", async () => {
    const r = repo({ ".gitignore": "sub/.env\n", "sub/a": "a" }, { ".gitignore": "x\n" }, { "sub/.env": "s" });
    await r.take();
    put(r.dir, { "sub/a": "changed", "sub/b": "b", outside: "o" });
    expect(await r.g.commit("sub", "sub")).toBe(true);
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "sub/a", "sub/b"]);
    expect(git(["show", "HEAD:sub/a"], r.dir)).toBe("changed");
  });
});
