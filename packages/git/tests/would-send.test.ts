/** What a first push would send must be named whole, whatever the repository or the person's git settings make `git log` leave out. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { GitFolder, gitRunner } from "../src/index.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-would-send-"));
afterAll(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

let n = 0;
function repo() {
  const dir = path.join(root, String(n++));
  fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  const commit = (message: string, files: Record<string, string | null>) => {
    for (const [name, body] of Object.entries(files)) {
      if (body === null) fs.rmSync(path.join(dir, name));
      else fs.writeFileSync(path.join(dir, name), body);
    }
    git("add", "-A");
    git("commit", "-qm", message);
  };
  return { dir, git, commit, folder: new GitFolder(gitRunner("git", dir), dir) };
}

it("names what every side of a merge under way holds, not only the first", async () => {
  const { git, commit, folder } = repo();
  commit("base", { base: "" });
  for (const side of ["x", "y"]) {
    git("checkout", "-qb", side, "main");
    commit("in", { [`secret-${side}`]: "" });
    commit("out", { [`secret-${side}`]: null });
  }
  git("checkout", "-q", "main");
  git("commit", "-q", "--allow-empty", "-m", "meanwhile");
  git("merge", "-q", "--no-ff", "--no-commit", "x", "y");
  expect(await folder.wouldSend(["base"])).toEqual(["secret-x", "secret-y"]);
  expect(await folder.everHeld(["secret-y"])).toBe(true);
});

it("names files of the first commit, of a merge itself and of a replaced commit, whatever the settings", async () => {
  const { git, commit, folder, dir } = repo();
  git("config", "log.showRoot", "false");
  git("config", "log.diffMerges", "off");
  commit("first", { rooted: "", base: "" });
  commit("gone", { rooted: null });
  git("checkout", "-qb", "side");
  commit("side", { base: "1" });
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "--no-commit", "side");
  fs.writeFileSync(path.join(dir, "merged"), "");
  git("add", "-A");
  git("commit", "-qm", "merge");
  commit("gone too", { merged: null });
  expect(await folder.wouldSend(["base"])).toEqual(["merged", "rooted"]);

  commit("leak", { ".env": "SECRET=1" });
  const leak = git("rev-parse", "HEAD");
  commit("removed", { ".env": null });
  git("replace", leak, `${leak}~1`);
  expect(await folder.wouldSend(["base"])).toContain(".env");
  expect(await folder.everHeld([".env"])).toBe(true);
});

it("commits the rest while a repository without a commit lies in the folder, at any depth", async () => {
  const { dir, git, folder } = repo();
  fs.writeFileSync(path.join(dir, "mine"), "");
  for (const inner of ["code", "deep/er code"]) {
    execFileSync("git", ["init", "-q", path.join(dir, inner)]);
    fs.writeFileSync(path.join(dir, inner, "main.c"), "");
  }
  expect(await folder.commit("all")).toBe(true);
  expect(git("ls-tree", "-r", "--name-only", "HEAD")).toBe("mine");
  // What git refuses for another reason is still said.
  fs.writeFileSync(path.join(dir, "more"), "");
  fs.writeFileSync(path.join(dir, ".git", "index.lock"), "");
  await expect(folder.commit("again")).rejects.toThrow(/index\.lock/);
});
