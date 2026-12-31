import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { hidesFromGit } from "../src/state.js";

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
