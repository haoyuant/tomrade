/** Files that were ignored on this computer until someone else's push changed a `.gitignore`: against a real remote, for only what reaches it counts. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fresh, settle, spawnBudget } from "@tomradex/testkit";
import { Storage, type StorageInfo } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-held-back-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
function bareRemote(): string {
  const dir = path.join(root, `remote-${n++}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], dir);
  return dir;
}
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };
async function machine(label: string) {
  const hubDir = path.join(root, `${label}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, plugins: [[Storage, QUIET], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  return { ...bag, storage: bag.ctx.storage, dir: bag.hub.catalog.project(bag.project.id)!.dir! };
}
function teammateEdits(remote: string, edit: (dir: string) => void): void {
  const work = path.join(root, `mate-${n++}`);
  git(["clone", "-q", "--branch", "main", remote, work], root);
  edit(work);
  git(["add", "-A"], work);
  git(["-c", "user.email=mate@localhost", "-c", "user.name=Mate", "commit", "-q", "-m", "teammate"], work);
  git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
}
const write = (dir: string, rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
};
/** Every name any commit of the remote ever had. */
const everSent = (remote: string) => new Set(git(["log", "--all", "--format=", "--name-only", "--full-history", "-m"], remote).split("\n").filter(Boolean));
const names = (info: StorageInfo) => ({ asked: info.heldBack.asked.map((h) => h.path), kept: info.heldBack.kept.map((h) => h.path) });
const RULES = ".env\nsecrets/\n";
const secrets = (dir: string) => { write(dir, ".env", "KEY=1"); write(dir, "secrets/token", "t"); };

describe("files a teammate's push made no longer ignored here", { timeout: spawnBudget(60_000) }, () => {
  const owner = async () => {
    const a = await machine("held");
    const remote = bareRemote();
    write(a.dir, ".gitignore", RULES);
    secrets(a.dir);
    const mine = (title: string) => a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
    mine("Mine");
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    return { ...a, id: a.project.id, remote, mine };
  };
  const unsent = (remote: string) => expect([...everSent(remote)].filter((p) => /env|secrets/.test(p))).toEqual([]);

  for (const moved of [false, true]) {
    it(`stay here and are named, while the rest goes on syncing, ${moved ? "with" : "without"} changes of ours to merge`, async () => {
      const a = await owner();
      unsent(a.remote);
      teammateEdits(a.remote, (work) => write(work, ".gitignore", "x\n"));
      if (moved) a.mine("Later");
      await a.storage.sync(a.id);
      a.mine("After");
      write(a.dir, "notes.txt", "n");
      expect((await a.storage.sync(a.id)).state).toBe("synced");
      await a.storage.reconcile(a.id);
      unsent(a.remote);
      expect(everSent(a.remote)).toContain("notes.txt");
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "synced", detail: expect.stringMatching(/\.env.*secrets\//) });
      expect(names(await a.storage.info(a.id))).toEqual({ asked: [".env", "secrets/"], kept: [] });

      expect(names(await a.storage.settleHeld(a.id, ["secrets/"], "keep"))).toEqual({ asked: [".env"], kept: ["secrets/"] });
      unsent(a.remote);
      expect(names(await a.storage.settleHeld(a.id, [".env"], "commit"))).toEqual({ asked: [], kept: ["secrets/"] });
      expect(everSent(a.remote)).toContain(".env");
      a.mine("Last");
      const last = await a.storage.sync(a.id);
      expect(last).toMatchObject({ state: "synced" });
      expect(last.detail ?? "").not.toContain("secrets/");
      expect([...everSent(a.remote)].filter((p) => p.startsWith("secrets"))).toEqual([]);
      expect(fs.readFileSync(path.join(a.dir, "secrets", "token"), "utf8")).toBe("t");
    });
  }

  it("stay here on a computer that cloned the project, from its first sync on", async () => {
    const a = await owner();
    const b = await machine("held-clone");
    await b.storage.attachRemote("git", { remote: a.remote, branch: "main" });
    const dir = b.hub.catalog.project(a.id)!.dir!;
    secrets(dir);
    teammateEdits(a.remote, (work) => write(work, ".gitignore", "x\n"));
    await b.storage.sync(a.id);
    write(dir, "notes.txt", "n");
    await b.storage.sync(a.id);
    unsent(a.remote);
    expect(everSent(a.remote)).toContain("notes.txt");
    expect(names(await b.storage.info(a.id)).asked).toEqual([".env", "secrets/"]);
  });

  it("stay here when the project is bound to a remote that has other rules", async () => {
    const a = await owner();
    const other = bareRemote();
    git(["push", "-q", other, "main"], a.remote);
    teammateEdits(other, (work) => write(work, ".gitignore", "x\n"));
    a.mine("Later");
    await a.storage.unbind(a.id);
    await a.storage.bind(a.id, "git", { remote: other, branch: "main" });
    a.mine("After");
    await a.storage.sync(a.id);
    unsent(other);
    expect(names(await a.storage.info(a.id)).asked).toEqual([".env", "secrets/"]);

    // One with nothing in common, that adds a rule where there was none.
    const b = await machine("held-bind");
    write(b.dir, ".gitignore", ".env\n");
    write(b.dir, "app/.env", "KEY=1");
    const strange = bareRemote();
    const work = path.join(root, `strange-${n++}`);
    git(["init", "-q", "-b", "main", work], root);
    write(work, "app/.gitignore", "!.env\n");
    git(["add", "-A"], work);
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "seed"], work);
    git(["push", "-q", strange, "HEAD:refs/heads/main"], work);
    await b.storage.bind(b.project.id, "git", { remote: strange, branch: "main" });
    await b.storage.sync(b.project.id);
    unsent(strange);
    expect(names(await b.storage.info(b.project.id)).asked).toEqual(["app/.env"]);
  });

  it("stay here, chosen to or not, when the rules let go of one file in a folder, and nothing stops for a file put into it", async () => {
    const a = await owner();
    teammateEdits(a.remote, (work) => { write(work, "secrets/readme", "r"); git(["add", "-f", "secrets/readme"], work); });
    write(a.dir, "notes.txt", "n");
    expect((await a.storage.sync(a.id)).state).toBe("synced");
    expect(everSent(a.remote)).toContain("notes.txt");
    teammateEdits(a.remote, (work) => write(work, ".gitignore", ".env\nsecrets/*\n!secrets/token\n"));
    await a.storage.sync(a.id);
    a.mine("After");
    await a.storage.sync(a.id);
    expect(everSent(a.remote)).not.toContain("secrets/token");
    expect(names(await a.storage.info(a.id)).asked).toEqual(["secrets/token"]);
    await a.storage.settleHeld(a.id, ["secrets/token"], "keep");
    teammateEdits(a.remote, (work) => write(work, ".gitignore", ".env\n*.bak\n"));
    a.mine("Last");
    await a.storage.sync(a.id);
    expect(everSent(a.remote)).not.toContain("secrets/token");
    expect(names(await a.storage.info(a.id))).toEqual({ asked: [], kept: ["secrets/token"] });
  });

  it("go when it is this computer's own rules that changed", async () => {
    const a = await owner();
    write(a.dir, ".gitignore", "secrets/\n");
    a.mine("Later");
    await a.storage.sync(a.id);
    expect(everSent(a.remote)).toContain(".env");
    expect(names(await a.storage.info(a.id))).toEqual({ asked: [], kept: [] });
  });

  it("are asked about no more once they are ignored again", async () => {
    const a = await owner();
    teammateEdits(a.remote, (work) => write(work, ".gitignore", "x\n"));
    await a.storage.sync(a.id);
    write(a.dir, ".gitignore", RULES);
    await a.storage.sync(a.id);
    unsent(a.remote);
    expect(names(await a.storage.info(a.id))).toEqual({ asked: [], kept: [] });
    expect((await a.storage.statusFor(a.id)).detail).toBeUndefined();
  });
});
