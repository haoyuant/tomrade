import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

/**
 * On macOS /usr/bin/git is a shim that runs git again through xcrun: two or
 * three execs per command, and each exec can wait on the system's policy
 * check. Tests (and the code they drive) find the real binary first; it sits
 * just before /usr/bin, so nothing else on PATH changes.
 */
function directGit(): void {
  if (process.platform !== "darwin") return;
  try {
    const real = execFileSync("xcrun", ["--find", "git"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
    const dir = path.dirname(real);
    const parts = (process.env.PATH ?? "").split(":");
    const at = parts.indexOf("/usr/bin");
    if (!real || dir === "/usr/bin" || at === -1 || parts.includes(dir)) return;
    process.env.PATH = [...parts.slice(0, at), dir, ...parts.slice(at)].join(":");
  } catch {
    // No developer tools: git is whatever PATH finds.
  }
}
directGit();

/**
 * Git packs a repository in the background after a push to it, and a clone by path that copies its loose files just then
 * fails. It is said in the system's file, which the receiving side reads too: what `-c` or GIT_CONFIG_COUNT say does not reach it.
 */
function quietRemotes(): void {
  const git = (args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 }).trim();
  try {
    const own = git(["var", "GIT_CONFIG_SYSTEM"]);
    if (path.basename(own).startsWith(".tomrade-test-gitconfig")) return;
    const file = path.join(root, "node_modules", `.tomrade-test-gitconfig-${createHash("sha256").update(own).digest("hex").slice(0, 8)}`);
    const text = `[include]\n\tpath = ${JSON.stringify(own)}\n[receive]\n\tautogc = false\n`;
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text) fs.writeFileSync(file, text);
    process.env.GIT_CONFIG_SYSTEM = file;
  } catch {
    // GIT_CONFIG_NOSYSTEM is set, and nothing is quieted, or a git older than 2.42, which cannot name it and packs only after thousands of loose objects.
  }
}
quietRemotes();

export default defineConfig({
  resolve: {
    // Tests run against sources, so no package needs building first.
    alias: [
      { find: /^@tomradex\/([^/]+)$/, replacement: `${root}packages/$1/src/index.ts` }
    ]
  },
  test: {
    include: ["packages/*/tests/**/*.test.ts", "apps/*/tests/**/*.test.ts"],
    // The usual output, then every failure sorted into timeout-under-load, network or real (docs/testing.md).
    reporters: ["default", "./packages/testkit/src/failure-kinds.ts"],
    // Every worker spawns processes the system checks one at a time, and other sessions run tests too: more workers only lengthen that queue.
    maxWorkers: Number(process.env.TOMRADE_TEST_WORKERS) || 4,
    // Windows starts a process an order slower (git: 30-36 ms a call against a few on macOS), so a test that drives git a
    // few hundred times takes 10-30 s there under a full run's load and outgrows the 5 s that fits elsewhere. It gets
    // the time; a hang still fails. A test that sets its own limit scales it with testkit's spawnBudget.
    // CI's machines vary too: the same suite takes 5 to 13 minutes there, and tests of 1-4 s ran out on the slow ones.
    ...(process.platform === "win32" || process.env.CI ? { testTimeout: 60_000, hookTimeout: 60_000 } : {}),
    // A poll waits on work the test started; 1 s is too tight on a loaded machine, and the test's own timeout stays the ceiling.
    expect: { poll: { timeout: 30_000 } }
  }
});
