/** What a machine knows of a table that always travels: an empty one goes out only where it was taken away, and that then stands. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { afterAll, describe, expect, it } from "vitest";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, Storage, readArtifact, writeHubManifest } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-known-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, autoRestore: false };
const BINDING = `${ARTIFACT_DIR}/plugins/files/plugin_files_remotes.jsonl`;
const KEY = "files/plugin_files_remotes";
/** A table like the Files plugin's. */
const files = {
  name: "files",
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate("files", [{ version: 1, up: "CREATE TABLE plugin_files_remotes (project_id TEXT PRIMARY KEY, backend TEXT NOT NULL)" }], {
      tables: { plugin_files_remotes: { project: "project_id", export: { order: "project_id", always: true } } }
    });
  }
};

let n = 0;
async function machine(name: string, loaded = true) {
  const hubDir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, cacheDir: path.join(root, `cache-${n++}`), device: name, plugins: [[Storage, QUIET], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  let plugin: { dispose(): unknown } | null = null;
  const on = async () => {
    plugin = (await bag.ctx.plugin(files)) as unknown as { dispose(): unknown };
    await settle();
  };
  const off = async () => {
    await plugin!.dispose();
    await settle();
  };
  if (loaded) await on();
  return { ...bag, storage: bag.ctx.storage, hubDir, on, off };
}
type Machine = Awaited<ReturnType<typeof machine>>;

async function project(backend: string | null) {
  const a = await machine("known-a");
  const id = a.project.id;
  const item = a.items.create({ title: "Shared", projectId: id, boardId: a.board.id, by: "human" });
  if (backend) set(a, backend);
  const remote = path.join(root, `remote-${n++}.git`);
  git(["init", "-q", "--bare", "-b", "main", remote], root);
  await a.storage.bind(id, "git", { remote, branch: "main" });
  const join = async (name: string, loaded = true) => {
    const bag = await machine(name, loaded);
    writeHubManifest(bag.hubDir, { v: 1, projects: [{ id, name: "P", keyPrefix: "PRJ", remote: { provider: "git", config: { remote, branch: "main" } }, hint: null, updatedAt: 1 }], repos: [], removed: [] });
    expect(await bag.storage.attachAll()).toEqual([id]);
    return bag;
  };
  function set(bag: Machine, value: string) {
    bag.dbFor(id).prepare("INSERT OR REPLACE INTO plugin_files_remotes (project_id, backend) VALUES (?, ?)").run(id, value);
  }
  const clear = (bag: Machine) => bag.dbFor(id).exec("DELETE FROM plugin_files_remotes");
  const rows = (bag: Machine) => (bag.dbFor(id).prepare("SELECT backend FROM plugin_files_remotes").all() as { backend: string }[]).map((r) => r.backend);
  const edit = (bag: Machine, title: string) => bag.items.update(id, item.id, { title }, "human");
  /** A commit of an early version's: git lacks the table its manifest counts. */
  const early = () => {
    const work = path.join(root, `early-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    fs.writeFileSync(path.join(work, ARTIFACT_DIR, ".gitignore"), "*.tmp\nfiles/\n");
    git(["rm", "-q", "--cached", "--ignore-unmatch", BINDING], work);
    git(["-c", "user.name=O", "-c", "user.email=o@localhost", "commit", "-q", "--allow-empty", "-am", "as an early version pushed it"], work);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
  };
  const agreed = async (expected: string[], ...bags: Machine[]) => {
    for (let round = 0; round < 2; round++) for (const bag of bags) await bag.storage.sync(id);
    for (const bag of bags) {
      expect(rows(bag)).toEqual(expected);
      expect((await bag.storage.statusFor(id)).state).toBe("synced");
    }
  };
  /** The remote takes nothing while this runs. */
  const refused = async (run: () => Promise<unknown>) => {
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await run().catch(() => undefined);
    fs.rmSync(hook);
  };
  const pushed = () => git(["ls-tree", "-r", "--name-only", "main"], remote).split("\n").includes(BINDING);
  return { a, id, remote, join, set, clear, rows, edit, early, refused, agreed, pushed };
}

describe("a table that always travels", { timeout: spawnBudget(60_000) }, () => {
  it("is not written out while nobody ever had rows in it", async () => {
    const { a, id, set, clear, edit, pushed } = await project(null);
    expect(pushed()).toBe(false);
    // Set and taken back before anybody could see it.
    set(a, "github");
    clear(a);
    edit(a, "Edited");
    await a.storage.publish(id);
    expect(pushed()).toBe(false);
  });

  it("is not taken for emptied by a machine whose plugin was off when its rows came", async () => {
    const { a, id, join, set, clear, edit, early, agreed } = await project("first");
    const b = await join("known-b");
    clear(a);
    await a.storage.publish(id);
    await agreed([], a, b);
    await b.off();
    set(a, "github");
    await a.storage.publish(id);
    await b.storage.sync(id);
    early();
    edit(b, "Edited with the plugin off");
    await b.storage.sync(id);
    await b.on();
    edit(b, "Edited with it on");
    await b.storage.publish(id);
    await agreed(["github"], a, b);
  });

  it("is not sent out as empty by a machine whose plugin came after the project", async () => {
    const { a, id, join, edit, early, agreed } = await project("github");
    early();
    const without = await join("known-w");
    edit(without, "Edited without it");
    await without.storage.publish(id);
    const late = await join("known-late", false);
    await late.on();
    edit(late, "Edited on the late one");
    await late.storage.publish(id);
    await agreed(["github"], a, without, late);
  });

  it("stays removed over two commits without it, the merge with the first of which was refused", async () => {
    const { a, id, join, clear, edit, early, refused, agreed } = await project("github");
    const b = await join("known-b");
    early();
    const without = await join("known-w");
    edit(without, "One");
    await without.storage.publish(id);
    clear(a);
    edit(a, "Edited");
    await refused(() => a.storage.sync(id));
    edit(without, "Two");
    await without.storage.publish(id);
    await agreed([], a, b, without);
  });

  it("stays removed where the commit without it was taken in before the removal", async () => {
    const { a, id, join, clear, edit, early, agreed } = await project("github");
    const b = await join("known-b");
    early();
    const without = await join("known-w");
    await a.storage.refresh(id);
    clear(a);
    edit(without, "Edited without it");
    await without.storage.publish(id);
    await agreed([], a, b, without);
  });

  it("stays removed over a rebuild before the removal was sent, and a commit without it after", async () => {
    const { a, id, join, clear, edit, early, refused, agreed } = await project("github");
    const b = await join("known-b");
    early();
    const without = await join("known-w");
    await a.storage.sync(id);
    await without.storage.sync(id);
    clear(a);
    edit(a, "Edited");
    await refused(() => a.storage.publish(id));
    await refused(() => a.storage.rebuild(id));
    early();
    await agreed([], a, b, without);
  });

  it.each([
    ["an edit is written out meanwhile", false],
    ["a commit without it is taken in meanwhile", true]
  ])("stays removed where its plugin is switched off right after, and %s", async (_, foreign) => {
    const { a, id, join, clear, edit, early, agreed } = await project("github");
    const b = await join("known-b");
    if (foreign) early();
    clear(a);
    await a.off();
    edit(a, "Edited with the plugin off");
    await a.storage.sync(id);
    await a.on();
    await agreed([], a, b);
  });

  it("goes back to unknown where it was set and taken back before the others had it", async () => {
    const { a, id, join, set, clear, edit, early, refused, agreed } = await project("github");
    early();
    const without = await join("known-w");
    set(without, "own");
    await refused(() => without.storage.publish(id));
    clear(without);
    edit(without, "Edited");
    await without.storage.publish(id);
    await agreed(["github"], a, without);
  });

  it("is noted as removed by an earlier Tomrade that opened the same cache", async () => {
    const { a, id, clear } = await project("github");
    const triggers = a.dbFor(id).prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'tomrade_%'").get();
    expect(triggers).toEqual({ n: 2 });
    // In the file, so whoever deletes it sets them off; and they follow the table, not one that was renamed away.
    a.dbFor(id).exec("ALTER TABLE plugin_files_remotes RENAME TO plugin_files_old; CREATE TABLE plugin_files_remotes AS SELECT * FROM plugin_files_old");
    (a.storage as unknown as { watchKnown(projectId: string): void }).watchKnown(id);
    a.dbFor(id).exec("DELETE FROM plugin_files_old");
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "rows" });
    clear(a);
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "removed" });
  });

  /** Overwrites the page of the cache that holds the notes, and nothing else. */
  function damage(a: Machine, id: string) {
    const file = a.ctx.db.pathFor(id);
    a.dbFor(id).exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const page = (a.dbFor(id).prepare("SELECT rootpage AS n FROM sqlite_master WHERE name = 'tomrade_known'").get() as { n: number }).n;
    const size = (a.dbFor(id).prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    a.ctx.db.close(id);
    const at = fs.openSync(file, "r+");
    fs.writeSync(at, Buffer.alloc(size, 0xff), 0, size, (page - 1) * size);
    fs.closeSync(at);
  }

  it("stops nothing but its own project where the notes do not read, and a rebuild mends them", async () => {
    const { a, id, agreed } = await project("github");
    damage(a, id);
    expect(() => a.ctx.db.open(id)).not.toThrow();
    // Another plugin's tables are still set up with that project open.
    await a.off();
    await a.on();
    await a.storage.rebuild(id);
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "rows" });
    await agreed(["github"], a);
  });

  it("does without notes where the cache cannot be written to, and keeps them once it can", async () => {
    const { a, id, clear, agreed, join } = await project("github");
    const b = await join("known-b");
    for (const kind of ["emptied", "filled"]) a.dbFor(id).exec(`DROP TRIGGER "tomrade_${kind}_${KEY}"`);
    a.dbFor(id).exec("DROP TABLE tomrade_known; PRAGMA query_only = ON");
    const watch = () => (a.storage as unknown as { watchKnown(projectId: string): void }).watchKnown(id);
    expect(watch).not.toThrow();
    expect((await a.storage.statusFor(id)).state).toBe("synced");
    a.dbFor(id).exec("PRAGMA query_only = OFF");
    clear(a);
    watch();
    await a.storage.publish(id);
    await agreed([], a, b);
  });

  it("does not fail a publish whose project is removed meanwhile", async () => {
    const { a, id, edit } = await project("github");
    const noted = a.storage as unknown as { pushDedicated(...args: unknown[]): Promise<boolean> };
    noted.pushDedicated = async () => {
      a.ctx.db.close(id);
      return true;
    };
    edit(a, "Edited");
    await expect(a.storage.publish(id)).resolves.toBeDefined();
  });

  it("may be set again elsewhere once its removal has arrived there", async () => {
    const { a, id, join, set, clear, early, agreed } = await project("github");
    const b = await join("known-b");
    clear(a);
    await a.storage.publish(id);
    await agreed([], a, b);
    set(b, "gitlab");
    await b.storage.publish(id);
    early();
    await agreed(["gitlab"], a, b);
  });

  it.each([
    ["removed by an earlier Tomrade and not written out yet", true],
    ["still there, and removed after the update", false]
  ])("is told apart in a cache from before there were notes: %s", async (_, before) => {
    const { a, id, join, clear, agreed } = await project("github");
    const b = await join("known-b");
    if (before) clear(a);
    a.dbFor(id).exec("DROP TABLE tomrade_known");
    (a.storage as unknown as { watchKnown(projectId: string): void }).watchKnown(id);
    if (!before) clear(a);
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "removed" });
    await a.storage.publish(id);
    expect(readArtifact(a.hub.catalog.project(id)!.dir!)!.plugins.files).toEqual({ plugin_files_remotes: [] });
    // It has reached the remote: from here on it is only what a snapshot says.
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "empty" });
    await agreed([], a, b);
  });

  it("is told apart on the first start after an update, where its plugin registers after the project was opened", async () => {
    const { a, id, join, clear, agreed } = await project("github");
    const b = await join("known-b");
    clear(a);
    await a.off();
    for (const kind of ["emptied", "filled"]) a.dbFor(id).exec(`DROP TRIGGER "tomrade_${kind}_${KEY}"`);
    a.dbFor(id).exec("DROP TABLE tomrade_known");
    // An earlier Tomrade did not write down what its plugins declare.
    (a.hub.catalog as unknown as { data: { declared: object } }).data.declared = {};
    a.ctx.db.close(id);
    a.ctx.db.open(id);
    expect(a.dbFor(id).prepare("SELECT count(*) AS n FROM tomrade_known").get()).toEqual({ n: 0 });
    await a.on();
    expect(a.dbFor(id).prepare("SELECT state FROM tomrade_known WHERE key = ?").get(KEY)).toEqual({ state: "removed" });
    await a.storage.publish(id);
    await agreed([], a, b);
  });

  it("is no removal where the cache lost its table", async () => {
    const { a, id, join, edit, agreed } = await project("github");
    const b = await join("known-b");
    a.dbFor(id).exec("DROP TABLE plugin_files_remotes; CREATE TABLE plugin_files_remotes (project_id TEXT PRIMARY KEY, backend TEXT NOT NULL)");
    edit(a, "Edited");
    await a.storage.publish(id);
    await agreed(["github"], b);
  });
});
