import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { GitFolder, gitRunner } from "../src/index.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-unsent-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo() {
  const dir = path.join(root, `repo-${n++}`);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=a", "-c", "user.email=a@localhost", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const put = (file: string, body: string | null, message: string) => {
    const at = path.join(dir, "data", file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    if (body === null) fs.rmSync(at);
    else fs.writeFileSync(at, body);
    git("add", "-A");
    git("commit", "-q", "--allow-empty-message", "-m", message);
  };
  return { git, put, folder: new GitFolder(gitRunner("git", dir), dir) };
}
const all = () => true;

it("tells every version of a file the remote never had, on a side a merge discarded too", async () => {
  const { git, put, folder } = repo();
  put("a.jsonl", "1\n", "t: a");
  git("switch", "-q", "-c", "side");
  put("b.jsonl", "secret\n", "t: b");
  git("switch", "-q", "main");
  put("a.jsonl", "2\n", "t: a again");
  git("merge", "-q", "-s", "ours", "-m", "t: merge", "side");
  const base = git("rev-parse", "HEAD~1");
  expect((await folder.unsent("data", "HEAD", null, all)).sort((x, y) => Number(x.now) - Number(y.now) || x.file.localeCompare(y.file))).toEqual([
    { file: "data/a.jsonl", now: false },
    { file: "data/b.jsonl", now: false },
    { file: "data/a.jsonl", now: true }
  ]);
  expect(await folder.unsent("data", "HEAD", base, all)).toEqual([{ file: "data/b.jsonl", now: false }]);
  expect(await folder.unsent("data", "HEAD", base, (file) => !file.includes("b"))).toEqual([]);
});

it("does not take a version for new that the remote had once", async () => {
  const { git, put, folder } = repo();
  put("a.jsonl", "1\n", "t: a");
  put("a.jsonl", "2\n", "t: a again");
  const base = git("rev-parse", "HEAD");
  put("a.jsonl", "1\n", "t: back");
  put("a.jsonl", "3\n", "t: on");
  expect(await folder.unsent("data", "HEAD", base, all)).toEqual([{ file: "data/a.jsonl", now: true }]);
});

it("squashes only its own commits, one without words not being such", async () => {
  const { git, put, folder } = repo();
  put("a.jsonl", "1\n", "t: a");
  put("a.jsonl", "2\n", "");
  const head = git("rev-parse", "HEAD");
  expect(await folder.squash("t: one", "t: ", head, null)).toBeNull();
  expect(git("rev-parse", "HEAD")).toBe(head);
  git("commit", "-q", "--amend", "-m", "t: named");
  expect(await folder.squash("t: one", "t: ", await folder.head(), null)).toBe(await folder.head());
  expect(git("log", "--format=%s")).toBe("t: one");
});

it("pushes only what was judged, only onto what it was told is there, and never over what that does not follow", async () => {
  const { git, put, folder } = repo();
  const remote = path.join(root, "bare");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  git("remote", "add", "origin", remote);
  const there = () => execFileSync("git", ["for-each-ref", "--format=%(objectname)"], { cwd: remote, encoding: "utf8" }).trim();
  const refused = { ok: false, stale: true };
  put("a.jsonl", "1\n", "t: a");
  const first = git("rev-parse", "HEAD");
  expect(await folder.push("main", { head: first, base: first })).toMatchObject(refused);
  put("a.jsonl", "2\n", "t: a again");
  const second = git("rev-parse", "HEAD");
  expect(await folder.push("main", { head: first, base: null })).toEqual({ ok: true });
  expect(there()).toBe(first);
  expect(await folder.push("main", { head: second, base: null })).toMatchObject(refused);
  expect(there()).toBe(first);
  expect(await folder.push("main", { head: second, base: first })).toEqual({ ok: true });
  git("reset", "-q", "--hard", first);
  put("b.jsonl", "1\n", "t: b");
  expect(await folder.push("main", { head: git("rev-parse", "HEAD"), base: second })).toMatchObject(refused);
  expect(there()).toBe(second);
});

it("keeps the tip of a branch the clone was not made for", async () => {
  const { git, put } = repo();
  put("a.jsonl", "1\n", "t: a");
  const from = git("rev-parse", "--show-toplevel");
  const dir = path.join(root, "narrow");
  execFileSync("git", ["clone", "-q", "--single-branch", "--branch", "main", from, dir]);
  const folder = new GitFolder(gitRunner("git", dir), dir);
  git("switch", "-q", "-c", "trunk");
  put("a.jsonl", "2\n", "t: on trunk");
  expect(await folder.fetch("trunk")).toBe(true);
  expect(await folder.tip("trunk")).toBe(git("rev-parse", "trunk"));
  expect([await folder.fetchFrom(from, "trunk"), await folder.fetchFrom(from, "nowhere")]).toEqual([git("rev-parse", "trunk"), null]);
  expect(execFileSync("git", ["for-each-ref", "refs/tomrade"], { cwd: dir, encoding: "utf8" })).toBe("");
});
