import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { COMMITTED, KEPT, TABLES, TornArtifactError, hidesFromGit, parseArtifact } from "../src/state.js";

it.skipIf(process.platform === "win32")("does not read a .gitignore that is a link when it looks for an early version's rule", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-hides-"));
  try {
    const at = path.join(dir, ".tomrade");
    fs.mkdirSync(path.join(at, "plugins", "files"), { recursive: true });
    fs.writeFileSync(path.join(at, "plugins", "files", "plugin_files_remotes.jsonl"), "");
    fs.writeFileSync(path.join(at, ".gitignore"), "*.tmp\nfiles/\n");
    expect(hidesFromGit(dir)).toBe(true);
    fs.renameSync(path.join(at, ".gitignore"), path.join(dir, "elsewhere"));
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(at, ".gitignore"));
    expect(hidesFromGit(dir)).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("takes files for short of the one table only where all that was written beside it is there, and a commit's only with the rule", () => {
  const at = (...names: string[]) => path.join(".tomrade", ...names);
  const files = (ignores: string, less?: string) =>
    new Map([
      [at("project.json"), JSON.stringify({ v: 2, schemaVersion: 1, project: { id: "00000000-0000-4000-8000-000000000001" }, snapshot: { digest: "of more", at: 0 } })],
      [at(".gitignore"), ignores],
      ...TABLES.filter((t) => t.name !== less).map((t) => [at("state", `${t.name}.jsonl`), ""] as [string, string])
    ]);
  const early = "*.tmp\r\nfiles/\r\n";
  expect(parseArtifact(files(early), "x", COMMITTED)?.missing).toEqual(["files/plugin_files_remotes"]);
  expect(() => parseArtifact(files("/files/\n"), "x", COMMITTED)).toThrow(TornArtifactError);
  expect(parseArtifact(files(""), "x", KEPT)?.missing).toEqual(["files/plugin_files_remotes"]);
  for (const { name } of TABLES) {
    expect(() => parseArtifact(files(early, name), "x", COMMITTED), name).toThrow(TornArtifactError);
    expect(() => parseArtifact(files(early, name), "x", KEPT), name).toThrow(TornArtifactError);
  }
});
