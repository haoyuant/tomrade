import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { GitFolder, gitRunner, sameFolder } from "../src/index.js";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-same-folder-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const onDisk = path.join(root, "hub", "app");
const respelled = path.join(root, "Hub", "App");
fs.mkdirSync(path.join(onDisk, "inner"), { recursive: true });
const foldsCase = fs.existsSync(respelled);
execFileSync("git", ["init", "-q", onDisk]);
const originOf = (dir: string) => new GitFolder(gitRunner("git", root), dir).origin(true);

it.runIf(foldsCase)("knows a repository's own folder under other capitals, and still what lies inside it", async () => {
  expect(sameFolder(onDisk, respelled)).toBe(true);
  expect(await originOf(respelled)).toBe("dedicated");
  expect(await originOf(path.join(respelled, "Inner"))).toBe("shared");
});

it.skipIf(foldsCase)("keeps two folders apart where the disk tells capitals apart", () => {
  fs.mkdirSync(respelled, { recursive: true });
  expect(sameFolder(onDisk, respelled)).toBe(false);
});

it("follows links, and compares a folder that is gone by its path", () => {
  const link = path.join(root, "link");
  fs.symlinkSync(onDisk, link, "junction");
  expect(sameFolder(link, onDisk)).toBe(true);
  expect(sameFolder(onDisk, path.dirname(onDisk))).toBe(false);
  expect(sameFolder(path.join(root, "gone"), path.join(root, "x", "..", "gone"))).toBe(true);
  expect(sameFolder(path.join(root, "gone"), onDisk)).toBe(false);
});
