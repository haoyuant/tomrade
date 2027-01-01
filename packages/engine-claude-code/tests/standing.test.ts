import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { claudeStanding } from "@tomradex/engine-claude-code";

it("reads each account's instructions and the notes of the person, not those of a project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-standing-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
  put("CLAUDE.md", "- Answer in Chinese\n");
  put("projects/-shop/memory/MEMORY.md", "- index");
  put("projects/-shop/memory/steps.md", "---\nname: steps\ndescription: \"Small steps only\"\nmetadata:\n  type: feedback\n---\nWhy.\n".replaceAll("\n", "\r\n"));
  put("projects/-shop/memory/state.md", "---\nname: state\ndescription: The epic is half done\nmetadata:\n  type: project\n---\n");
  // A pipe would never end.
  if (process.platform !== "win32") {
    fs.mkdirSync(path.join(dir, "other"));
    execFileSync("mkfifo", [path.join(dir, "other/CLAUDE.md")]);
    expect(claudeStanding([path.join(dir, "other")])).toEqual([]);
  }
  expect(claudeStanding([dir, path.join(dir, "none")])).toEqual([
    { from: path.join(dir, "CLAUDE.md"), text: "- Answer in Chinese\n" },
    { from: path.join(dir, "projects/-shop/memory/steps.md"), text: "Small steps only" }
  ]);
});
