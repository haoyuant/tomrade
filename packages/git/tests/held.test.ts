import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GitFolder, gitRunner, type Git } from "../src/index.js";
import { spawnBudget } from "@tomradex/testkit";

let root: string;
let n = 0;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-held-"))); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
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
      expect((await r.g.heldBack()).asked.sort()).toEqual(held);
      put(r.dir, { mine: "m", keep: "changed" });
      expect(await r.g.commit("next")).toBe(true);
      const secret = Object.entries(local).flatMap(([rel, body]) => (body === "s" ? [rel] : []));
      expect(tracked(r.dir).filter((p) => secret.includes(p))).toEqual([]);
      expect(tracked(r.dir)).toEqual(expect.arrayContaining(["mine", ...Object.keys(local).filter((p) => local[p] === "seen")]));
      expect(git(["show", "HEAD:keep"], r.dir)).toBe("changed");
      expect(await r.g.commit("nothing left")).toBe(false);
      await r.g.settleHeld(held, "commit");
      expect(await r.g.heldBack()).toEqual(none);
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
    expect((await r.g.heldBack()).asked.sort()).toEqual(["a.key", "b.key", "d/other"]);
    put(r.dir, { "d/new": "changed" });
    await r.g.settleHeld(["a.key", "not/there", "keep"], "keep");
    await r.g.settleHeld(["b.key"], "commit");
    await r.g.commit("next");
    expect(await r.g.heldBack()).toEqual({ asked: ["d/other"], kept: ["a.key"] });
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "b.key", "d/.keep", "d/new", "keep"]);
    expect(git(["show", "HEAD:d/new"], r.dir)).toBe("changed");
    await r.g.settleHeld(["a.key"], "ask");
    expect(await r.g.heldBack()).toEqual({ asked: ["d/other", "a.key"], kept: [] });
  });

  it("is still held after its file was away for a moment, or a new one lies in its folder", async () => {
    const r = repo({ ".gitignore": ".env\nsecrets/\n" }, { ".gitignore": "x\n" }, { ".env": "s", "secrets/a": "s" });
    await r.take();
    put(r.dir, { ".env": null, secrets: null, one: "1" });
    await r.g.commit("away");
    expect(await r.g.heldBack()).toEqual(none);
    put(r.dir, { ".env": "s2", "secrets/b": "s", two: "2" });
    await r.g.commit("back");
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "keep", "one", "two"]);
    expect((await r.g.heldBack()).asked.sort()).toEqual([".env", "secrets/"]);
  });

  it("is let go of once it is ignored again, and what the person takes out of the rules here is theirs to commit", async () => {
    const r = repo({ ".gitignore": ".env\ndist/\n" }, { ".gitignore": "dist/\n" }, { ".env": "s", "dist/a": "a" });
    await r.take();
    expect((await r.g.heldBack()).asked).toEqual([".env"]);
    put(r.dir, { ".gitignore": ".env\n" });
    await r.g.commit("mine");
    expect(await r.g.heldBack()).toEqual(none);
    expect(tracked(r.dir).sort()).toEqual([".gitignore", "dist/a", "keep"]);
    put(r.dir, { ".gitignore": "x\n" });
    await r.g.commit("mine too");
    expect(tracked(r.dir)).toContain(".env");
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
      expect((await r.g.heldBack()).asked).toEqual([".env"]);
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
    expect((await r.g.heldBack()).asked.sort()).toEqual([...odd.map((p) => (p === "键/值" ? "键/" : p)), "[x]1"].sort());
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
