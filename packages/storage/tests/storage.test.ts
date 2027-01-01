/**
 * The folder is the truth and the cache follows it. A project must round-trip
 * through text without losing a row, an unchanged project must produce no
 * diff, every write must reach the folder's log at once, and a folder changed
 * by someone else must be read back in — or, when both moved, left alone.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { Service, type Context } from "cordis";
import { z } from "zod";
import { LinkedPathError } from "@tomradex/contracts";
import { ProjectDb } from "@tomradex/db";
import { FolderTakenError } from "@tomradex/hub";
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import {
  ARTIFACT_DIR,
  Storage,
  TornArtifactError,
  appendLog,
  compactLog,
  digestFiles,
  digestState,
  exportState,
  hubProjectOf,
  importState,
  parseLog,
  readArtifact,
  readLogs,
  sameHubProject,
  serializeState,
  stateFiles,
  writeArtifact
} from "@tomradex/storage";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-storage-"));
// The contexts first: Windows will not delete the database files they still hold.
afterAll(async () => {
  await disposeFresh();
  // Retried a moment, without holding up the loop: git from storage's last step may still be in the folder.
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

let n = 0;
const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const QUIET = { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 };

/** A machine: a Hub folder of its own, storage loaded, the boot reconcile finished. */
async function machine(opts: { cacheDir?: string; device?: string; storage?: Record<string, unknown> } = {}) {
  const hubDir = tmp("hub");
  const bag = await fresh({ hubDir, cacheDir: opts.cacheDir, device: opts.device, plugins: [[Storage, { ...QUIET, ...opts.storage }]] });
  await settle();
  await bag.ctx.storage.ready;
  const dir = bag.hub.catalog.project(bag.project.id)!.dir!;
  return { ...bag, storage: bag.ctx.storage, hubDir, dir };
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, ARTIFACT_DIR, rel), "utf8");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a link among a project's data", () => {
  const FILES = ["a.txt", "deep/b.txt", "items.jsonl", "project.json"];
  const linked = async (at: string) => {
    const a = await machine();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    const other = tmp("other");
    fs.mkdirSync(path.join(other, "deep"));
    for (const name of FILES) fs.writeFileSync(path.join(other, name), "theirs");
    const link = path.join(a.dir, ARTIFACT_DIR, at.replace("OWN", a.hub.deviceId)).replace(/[\\/]$/, "");
    const isFile = /\.(jsonl?|tmp|md)$/.test(at);
    const real = path.join(tmp("aside"), "real");
    const had = fs.existsSync(link);
    if (had) fs.renameSync(link, real);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(isFile ? path.join(other, "items.jsonl") : other, link, isFile ? "file" : "junction");
    const untouched = () => {
      expect((fs.readdirSync(other, { recursive: true }) as string[]).map((name) => name.split(path.sep).join("/")).sort()).toEqual(["a.txt", "deep", "deep/b.txt", "items.jsonl", "project.json"]);
      for (const name of FILES) expect(fs.readFileSync(path.join(other, name), "utf8")).toBe("theirs");
    };
    const all = async () => {
      a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
      for (const step of ["publish", "refresh", "sync", "rebuild"] as const) await a.storage[step](a.project.id).catch(() => {});
      untouched();
      expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["Later", "Mine"]);
    };
    const mend = () => {
      fs.rmSync(link);
      if (had) fs.renameSync(real, link);
    };
    return { ...a, link, all, untouched, mend };
  };
  const places = ["", "state", "plugins", "plugins/talk", "log", "project.json", "state/items.jsonl", "log/OWN.jsonl", "log/other.jsonl", "log/OWN.jsonl.tmp"];
  for (const at of places) {
    it.skipIf(process.platform === "win32" && at.includes(".json"))(`at .tomrade/${at} is refused by name, and what it leads to stays as it is`, async () => {
      const a = await linked(at);
      await a.all();
      const status = await a.storage.statusFor(a.project.id);
      expect(status.state).toBe("error");
      expect(status.detail).toContain(a.link);
      expect(() => writeArtifact(a.dir, exportState(a.ctx.db.for(a.project.id), a.project.id))).toThrow(LinkedPathError);
      a.untouched();
      // Gone, everything goes on by itself.
      a.mend();
      await a.storage.sync(a.project.id);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
      expect(readArtifact(a.dir)!.tables.items.map((row) => row.title).sort()).toEqual(["Later", "Mine"]);
    });
  }
  for (const at of ["project.json.tmp", "README.md.tmp", ".gitignore.tmp", "README.md"]) {
    it.skipIf(process.platform === "win32")(`at .tomrade/${at} is replaced rather than written through`, async () => {
      const a = await linked(at);
      // Out of date, so that it is written again.
      if (at.endsWith(".tmp")) fs.writeFileSync(a.link.slice(0, -".tmp".length), at.startsWith("project") ? read(a.dir, "project.json").replace("{", "{ ") : "old");
      await a.all();
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    });
  }
  for (const at of ["", "project.json"]) {
    it.skipIf(process.platform === "win32")(`at .tomrade/${at} is named when it leads nowhere, and nothing is made where it leads`, async () => {
      const a = await linked(at);
      const nowhere = path.join(root, `nowhere-${n++}`);
      fs.rmSync(a.link);
      fs.symlinkSync(nowhere, a.link);
      await a.all();
      expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining(a.link) });
      await expect(a.storage.rebuild(a.project.id)).rejects.toThrow(/is a link/);
      expect(fs.existsSync(nowhere)).toBe(false);
      a.mend();
      await a.storage.sync(a.project.id);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    });
  }
  it("does not stop at a folder named like a temporary file", async () => {
    const a = await machine();
    fs.mkdirSync(path.join(a.dir, ARTIFACT_DIR, "project.json.tmp", "x"), { recursive: true });
    a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.sync(a.project.id);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });
  it("at .tomrade/docs is the person's own, and nothing stops for it", async () => {
    const a = await linked("docs");
    await a.all();
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });
  it("stops that project alone", async () => {
    const a = await linked("state");
    const other = a.ctx.projects.create({ name: "Other" });
    await a.storage.reconcileAll("test");
    expect((await a.storage.statusFor(other.id)).state).toBe("synced");
    a.untouched();
  });
});

describe("the artifact", () => {
  it("round-trips a project through text without losing anything", async () => {
    const { ctx, db, items, boards, views, board, project } = await machine();
    const epic = items.create({ title: "Reporting", kind: "epic", projectId: project.id, boardId: board.id, by: "human" });
    const a = items.create({ title: "Export PDF", projectId: project.id, boardId: board.id, parentId: epic.id, labels: ["ui", "bug"], priority: 1, by: "human" });
    const b = items.create({ title: "Dark mode", projectId: project.id, boardId: board.id, by: "ai:mcp" });
    items.addRelation(project.id, a.id, b.id);
    const other = boards.create({ projectId: project.id, name: "Other" });
    const view = views.create({ projectId: project.id, name: "Bugs", layout: "table" });
    views.setRank(project.id, view.id, a.id, 2.5);
    const field = ctx.fields.create({ projectId: project.id, name: "Points", type: "number" });
    items.update(project.id, a.id, { fields: { [field.id]: 5 } }, "human");

    const state = exportState(db, project.id);
    expect(state.manifest.v).toBe(2);
    expect(state.manifest.project).toEqual({ id: project.id, name: "Default Project", description: null, key_prefix: "TOM", created_at: project.createdAt });
    expect(state.manifest.snapshot?.digest).toBe(digestState(state));
    expect(Object.keys(state.manifest.project)).not.toContain("next_key_num");

    const dir = tmp("artifact");
    writeArtifact(dir, state);
    const back = readArtifact(dir)!;
    expect(digestState(back)).toBe(digestState(state));

    const second = await machine();
    second.ctx.db.open(project.id);
    importState(second.ctx.db.for(project.id), back);
    expect(second.items.list({ projectId: project.id }).map((i) => [i.key, i.title, i.labels.sort(), i.blocks, i.fields]).sort()).toEqual(
      items.list({ projectId: project.id }).map((i) => [i.key, i.title, i.labels.sort(), i.blocks, i.fields]).sort()
    );
    expect(second.boards.list(project.id).map((b) => b.name)).toEqual(boards.list(project.id).map((b) => b.name));
    expect(second.views.ranks(project.id, view.id)).toEqual({ [a.id]: 2.5 });
    expect(second.boards.get(project.id, other.id)?.name).toBe("Other");
    // The counter is derived past every key the folder holds.
    expect(second.items.create({ title: "Next", projectId: project.id, boardId: board.id, by: "human" }).key).toBe("TOM-4");
  });

  it("is deterministic: the same data writes the same bytes, and nothing is touched twice", async () => {
    const { db, items, board, project } = await machine();
    items.create({ title: "A", projectId: project.id, boardId: board.id, by: "human" });
    const state = exportState(db, project.id, { at: 1 });
    const dir = tmp("det");
    expect(writeArtifact(dir, state)).toBe(true);
    expect(writeArtifact(dir, exportState(db, project.id, { at: 1 }))).toBe(false);
    const files = serializeState(state);
    expect(files.has(path.join(ARTIFACT_DIR, ".gitattributes"))).toBe(true);
    expect(files.get(path.join(ARTIFACT_DIR, ".gitattributes"))).toMatch(/merge=union/);
    expect(files.has(path.join(ARTIFACT_DIR, "README.md"))).toBe(true);
  });

  it("refuses a torn snapshot and a manifest with conflict markers", async () => {
    const { db, project } = await machine();
    const dir = tmp("torn");
    writeArtifact(dir, exportState(db, project.id));
    fs.appendFileSync(path.join(dir, ARTIFACT_DIR, "state", "items.jsonl"), '{"id":"x"}\n');
    expect(() => readArtifact(dir)).toThrow(TornArtifactError);
    const manifest = path.join(dir, ARTIFACT_DIR, "project.json");
    fs.writeFileSync(manifest, "<<<<<<< HEAD\n" + fs.readFileSync(manifest, "utf8"));
    expect(() => readArtifact(dir)).toThrow(/conflict markers/);
  });

  it("carries declared plugin tables, and leaves undeclared and machine-local ones alone", async () => {
    const { ctx, db, project, hub } = await machine();
    ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_demo_notes: { project: "project_id", export: { order: "id" } } }
    });
    ctx.db.migrate("local", [{ version: 1, up: "CREATE TABLE plugin_local_sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_local_sessions: { project: "project_id", export: false } }
    });
    // A binding is identity, not data: it travels without being chosen.
    ctx.db.migrate("pin", [{ version: 1, up: "CREATE TABLE plugin_pin_binding (project_id TEXT PRIMARY KEY, url TEXT NOT NULL)" }], {
      tables: { plugin_pin_binding: { project: "project_id", export: { order: "project_id", always: true } } }
    });
    db.prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, 'hi')").run(project.id);
    db.prepare("INSERT INTO plugin_local_sessions (id, project_id, body) VALUES ('s1', ?, 'running here')").run(project.id);
    db.prepare("INSERT INTO plugin_pin_binding (project_id, url) VALUES (?, 'git@example.com:docs.git')").run(project.id);
    const state = exportState(db, project.id, { registrations: ctx.db.registrations("project"), exports: ["demo"] });
    expect(state.plugins.demo.plugin_demo_notes).toEqual([{ id: "n1", project_id: project.id, body: "hi" }]);
    expect(state.manifest.exports).toEqual(["demo"]);
    expect(state.plugins.local).toBeUndefined();
    expect(state.plugins.pin.plugin_pin_binding).toEqual([{ project_id: project.id, url: "git@example.com:docs.git" }]);
    const dir = tmp("plug");
    writeArtifact(dir, state);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "plugins", "demo", "plugin_demo_notes.jsonl"))).toBe(true);
    // Not exported: nothing written, and the digest changes with the choice — but the binding still travels.
    const without = exportState(db, project.id, { registrations: ctx.db.registrations("project"), exports: [] });
    expect(Object.keys(without.plugins)).toEqual(["pin"]);
    expect(without.manifest.exports).toEqual([]);
    expect(digestState(without)).not.toBe(digestState(state));
    expect(hub.catalog.project(project.id)?.exports).toEqual([]);

    // An older artifact may still contain this table. Once its registration
    // becomes machine-local, importing that artifact must not clear local rows.
    state.plugins.local = { plugin_local_sessions: [] };
    importState(db, state, { registrations: ctx.db.registrations("project") });
    expect(db.prepare("SELECT body FROM plugin_local_sessions WHERE id = 's1'").get()).toEqual({ body: "running here" });
  });

  it("imports by rewriting only the rows that changed, through swaps a unique index allows only at the end", async () => {
    const { db, items, board, project } = await machine();
    const [a, b, c, d] = ["Alpha", "Bravo", "Charlie", "Delta"].map((title) => items.create({ title, projectId: project.id, boardId: board.id, labels: ["ui"], by: "human" }));
    items.create({ title: "Echo", projectId: project.id, boardId: board.id, labels: ["api"], by: "human" });
    const rowid = (id: string) => (db.prepare("SELECT rowid AS r FROM items WHERE id = ?").get(id) as { r: number }).r;
    const before = rowid(d.id);
    const next = exportState(db, project.id);
    const row = (id: string) => next.tables.items.find((r) => r.id === id)!;
    row(b.id).title = "Bravo beacon";
    [row(a.id).key_num, row(c.id).key_num] = [row(c.id).key_num, row(a.id).key_num];
    const [ui, api] = next.tables.labels;
    [ui.name, api.name] = [api.name, ui.name];
    next.tables.items = next.tables.items.filter((r) => r.title !== "Echo");
    next.tables.item_labels = next.tables.item_labels.filter((r) => next.tables.items.some((i) => i.id === r.item_id));

    importState(db, next);
    expect(exportState(db, project.id).tables).toEqual(next.tables);
    expect(rowid(d.id)).toBe(before);
    const found = db.prepare("SELECT i.id FROM items_fts f JOIN items i ON i.rowid = f.rowid WHERE items_fts MATCH 'beacon'").all();
    expect(found).toEqual([{ id: b.id }]);
  });

  it("imports a plugin table row by row, keeps rows an additive namespace lacks, and replaces whole a table missing a column", async () => {
    const { ctx, db, project } = await machine();
    ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT, tag TEXT NOT NULL DEFAULT 'none')" }], {
      tables: { plugin_demo_notes: { project: "project_id", export: { order: "id" } } }
    });
    const registrations = ctx.db.registrations("project");
    for (const id of ["n1", "n2", "n3"]) db.prepare("INSERT INTO plugin_demo_notes (id, project_id, body, tag) VALUES (?, ?, ?, 'kept')").run(id, project.id, `note ${id}`);
    const rowid = (id: string) => (db.prepare("SELECT rowid AS r FROM plugin_demo_notes WHERE id = ?").get(id) as { r: number }).r;
    const before = rowid("n3");
    const notes = () => db.prepare("SELECT id, body, tag FROM plugin_demo_notes ORDER BY id").all();
    const state = exportState(db, project.id, { registrations, exports: ["demo"] });
    const note = (id: string, body: string) => ({ id, project_id: project.id, body, tag: "kept" });

    state.plugins.demo.plugin_demo_notes = [note("n1", "edited"), note("n3", "note n3"), note("n4", "new")];
    importState(db, state, { registrations });
    expect(notes()).toEqual([{ id: "n1", body: "edited", tag: "kept" }, { id: "n3", body: "note n3", tag: "kept" }, { id: "n4", body: "new", tag: "kept" }]);
    expect(rowid("n3")).toBe(before);

    state.plugins.demo.plugin_demo_notes = [note("n5", "theirs")];
    importState(db, state, { registrations, additive: ["demo"] });
    expect(notes()).toHaveLength(4);

    state.plugins.demo.plugin_demo_notes = [{ id: "n1", project_id: project.id, body: "edited" }];
    importState(db, state, { registrations });
    expect(notes()).toEqual([{ id: "n1", body: "edited", tag: "none" }]);
  });
});

describe("the boot reconcile", () => {
  it("waits for the app's first window, at most bootWaitMs, before reading the folders", async () => {
    const hubDir = tmp("hub");
    const bag = await fresh({ hubDir, plugins: [[Storage, { ...QUIET, bootWaitMs: 60_000 }]] });
    await settle();
    let ready = false;
    void bag.ctx.storage.ready.then(() => (ready = true));
    await sleep(50);
    expect(ready).toBe(false);
    bag.ctx.emit("app/started");
    await bag.ctx.storage.ready;
    expect(ready).toBe(true);
    await bag.ctx.fiber.dispose();

    const late = await fresh({ hubDir: tmp("hub"), plugins: [[Storage, { ...QUIET, bootWaitMs: 50 }]] });
    await settle();
    // Nobody says so (a window that never loads): it goes anyway.
    await late.ctx.storage.ready;
    await late.ctx.fiber.dispose();
  });
});

describe("the log", () => {
  it("appends lines with a header, reads them back, and drops a torn tail", () => {
    const dir = tmp("log");
    appendLog(dir, "m1", [{ id: "m1:1", at: 1, by: "human", entity: "item", entityId: "a", op: "create", base: null, patch: { title: "A" } }]);
    appendLog(dir, "m1", [{ id: "m1:2", at: 2, by: "human", entity: "item", entityId: "a", op: "update", base: 1, patch: { status: "doing" } }]);
    fs.appendFileSync(path.join(dir, ARTIFACT_DIR, "log", "m1.jsonl"), '{"id":"m1:3","at":3,"by":"hu');
    const logs = readLogs(dir);
    expect(logs).toHaveLength(1);
    expect(logs[0].device).toBe("m1");
    expect(logs[0].ops.map((o) => o.id)).toEqual(["m1:1", "m1:2"]);
    expect(fs.readFileSync(path.join(dir, ARTIFACT_DIR, "log", "m1.jsonl"), "utf8").startsWith('{"log":1,"device":"m1"}')).toBe(true);
  });

  it("compacts only what is older than the window", () => {
    const dir = tmp("compact");
    const now = 10_000;
    appendLog(dir, "m1", [
      { id: "m1:1", at: 1, by: "human", entity: "item", entityId: "a", op: "create", base: null, patch: null },
      { id: "m1:2", at: 9_000, by: "human", entity: "item", entityId: "a", op: "update", base: 1, patch: null }
    ]);
    compactLog(dir, "m1", 5_000, now);
    expect(parseLog(fs.readFileSync(path.join(dir, ARTIFACT_DIR, "log", "m1.jsonl"), "utf8")).map((o) => o.id)).toEqual(["m1:2"]);
  });
});

describe("ctx.storage", () => {
  it("gives every project a folder under the Hub and writes it", async () => {
    const { dir, hubDir, project } = await machine();
    expect(dir.startsWith(path.join(hubDir, "projects"))).toBe(true);
    expect(path.basename(dir)).toBe("default-project");
    const state = readArtifact(dir)!;
    expect(String(state.manifest.project.id)).toBe(project.id);
    expect(read(dir, "state/boards.jsonl")).toMatch(/Main/);
  });

  it("writes every commit to the log at once and the snapshot after the quiet period", async () => {
    const { storage, items, board, project, dir } = await machine({ storage: { snapshotIdleMs: 20, snapshotMaxMs: 200 } });
    const a = items.create({ title: "Logged", projectId: project.id, boardId: board.id, by: "human" });
    const log = read(dir, "log/test-device.jsonl");
    expect(log).toMatch(/"op":"create"/);
    expect(log).toMatch(new RegExp(`"entityId":"${a.id}"`));
    expect((await storage.statusFor(project.id)).state).toBe("ahead");
    await sleep(120);
    expect(read(dir, "state/items.jsonl")).toMatch(/Logged/);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    const manifest = JSON.parse(read(dir, "project.json"));
    expect(manifest.snapshot.checkpoint["test-device"]).toBeGreaterThan(0);
  });

  it("exports the cache for status only when the file moved, whoever moved it", async () => {
    const { ctx, db, storage, project } = await machine({ cacheDir: tmp("cache") });
    ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_demo_notes: { project: "project_id", export: { order: "id", always: true } } }
    });
    await storage.publish(project.id);
    const exports = vi.spyOn(Storage.prototype as unknown as { localDigest: (...args: unknown[]) => string }, "localDigest");
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    exports.mockClear();
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    expect(exports).not.toHaveBeenCalled();
    exports.mockRestore();

    // A plugin writing its own table goes past the write pipeline.
    db.prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, 'hi')").run(project.id);
    expect((await storage.statusFor(project.id)).state).toBe("ahead");
    await storage.publish(project.id);
    expect((await storage.statusFor(project.id)).state).toBe("synced");

    // So does another connection to the same file.
    const other = new ProjectDb(project.id, ctx.db.pathFor(project.id));
    other.prepare("UPDATE plugin_demo_notes SET body = 'changed'").run();
    other.close();
    expect((await storage.statusFor(project.id)).state).toBe("ahead");
  });

  it("reads the cache once for a publish and the status after it", async () => {
    const { db, storage, items, board, project } = await machine();
    await storage.publish(project.id);
    items.create({ title: "New", projectId: project.id, boardId: board.id, by: "human" });
    const sql = vi.spyOn(db, "prepare");
    await storage.publish(project.id);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    expect(sql.mock.calls.filter(([q]) => /FROM items WHERE project_id = @projectId ORDER BY/.test(q))).toHaveLength(1);
    sql.mockRestore();
  });

  it("takes the folder's copy on refresh when local is clean, and imports the other machine's log as history", async () => {
    const a = await machine();
    const item = a.items.create({ title: "From A", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    // Status keeps the folder's digest while its files stay as they were; the copy below must still be seen.
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");

    const b = await machine();
    const bDir = path.join(b.hubDir, "projects", "copy");
    fs.cpSync(a.dir, bDir, { recursive: true });
    const id = await b.storage.attach(bDir);
    expect(id).toBe(a.project.id);
    expect(b.items.list({ projectId: id }).map((i) => i.title)).toEqual(["From A"]);
    expect(b.projects.get(id)?.name).toBe("Default Project");

    // B edits and publishes; A takes it in — B's device stamps the row A already had a log line for.
    b.items.update(id, item.id, { status: "doing" }, "human");
    await b.storage.publish(id);
    fs.cpSync(bDir, a.dir, { recursive: true, force: true });
    expect((await a.storage.statusFor(a.project.id)).state).toBe("behind");
    await a.storage.refresh(a.project.id);
    expect(a.items.get(a.project.id, item.id)?.status).toBe("doing");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    // B's history arrived, but B's machine is the same id in tests, so it is skipped as our own; the snapshot still landed.
    expect(a.oplog.recent(a.project.id).some((e) => e.entityId === item.id)).toBe(true);
  });

  it("merges when both moved: different fields both survive, the same field is settled and noted", async () => {
    const a = await machine();
    const item = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const other = a.items.create({ title: "Contested", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    // Someone else changes the folder: a title here, a status there…
    const state = readArtifact(a.dir)!;
    state.tables.items.find((r) => r.id === item.id)!.title = "Renamed elsewhere";
    state.tables.items.find((r) => r.id === other.id)!.status = "doing";
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(a.dir, state);
    // …and we change the cache: the other item's status too, and the first item's own status.
    a.items.update(a.project.id, item.id, { status: "done" }, "human");
    a.items.update(a.project.id, other.id, { status: "verifying" }, "human");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("diverged");
    await a.storage.refresh(a.project.id);
    const merged = a.items.get(a.project.id, item.id)!;
    expect(merged.title).toBe("Renamed elsewhere");
    expect(merged.status).toBe("done");
    // Only our side has a log entry for the contested field, so our value stands, and history says why.
    expect(a.items.get(a.project.id, other.id)?.status).toBe("verifying");
    const notes = a.oplog.historyFor(a.project.id, "item", other.id).filter((e) => e.op === "merge");
    expect(notes).toHaveLength(1);
    expect(notes[0].by).toBe("ai:sync");
    expect(notes[0].before).toMatchObject({ status: "doing" });
    expect(notes[0].after).toMatchObject({ status: "verifying" });
    // Undo steps over the note and the folder now holds the merged state.
    expect(a.oplog.undoLast(a.project.id)?.entry.op).not.toBe("merge");
    await a.storage.publish(a.project.id);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    expect(fs.readFileSync(path.join(a.dir, ARTIFACT_DIR, "state", "items.jsonl"), "utf8")).toMatch(/Renamed elsewhere/);
  });

  it("syncs past a done ticket whose delivery was never accepted, and lists it until it is settled", async () => {
    const a = await machine();
    const item = a.items.create({ title: "Build it", workType: "coding", projectId: a.project.id, boardId: a.board.id, by: "human" });
    let updated = a.items.submitDelivery(a.project.id, item.id, { report: "Ready" }, "human");
    updated = a.items.reviewDelivery(a.project.id, item.id, { submissionId: updated.evidence.submissions[0].id, decision: "changes-requested" }, updated.version);
    await a.storage.publish(a.project.id);
    const state = readArtifact(a.dir)!;
    state.tables.items.find((r) => r.id === item.id)!.title = "Renamed elsewhere";
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(a.dir, state);
    // What an older build left behind: done over a delivery whose last verdict was "changes requested".
    a.ctx.db.for(a.project.id).prepare("UPDATE items SET status = 'done', version = version + 1 WHERE id = ?").run(item.id);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("diverged");
    await a.storage.refresh(a.project.id);
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Renamed elsewhere");
    expect(a.storage.attentionViews(a.project.id)).toEqual([{ itemId: item.id, key: expect.stringMatching(/-\d+$/), title: "Renamed elsewhere", code: "done-unaccepted" }]);
    a.items.settleEvidence(a.project.id, item.id, "accept", a.items.get(a.project.id, item.id)!.version);
    expect(a.storage.attentionViews(a.project.id)).toEqual([]);
  });

  it("never loses rows that travel nowhere: an unticked namespace sits out a merge, and one ticked elsewhere joins ours", async () => {
    const a = await machine();
    a.ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_demo_notes: { project: "project_id", export: { order: "id" } } }
    });
    const notes = () => a.ctx.db.for(a.project.id).prepare("SELECT id, body FROM plugin_demo_notes ORDER BY id").all();
    await a.storage.setExports(a.project.id, []);
    a.ctx.db.for(a.project.id).prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, 'only here')").run(a.project.id);
    const item = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    const edit = (change: (state: ReturnType<typeof readArtifact> & object) => void) => {
      const state = readArtifact(a.dir)!;
      change(state);
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(a.dir, state);
    };
    // Both sides moved, and the namespace travels on neither: merging it would read as every row deleted.
    edit((state) => (state.tables.items.find((r) => r.id === item.id)!.title = "Renamed elsewhere"));
    a.items.update(a.project.id, item.id, { status: "done" }, "human");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("diverged");
    await a.storage.refresh(a.project.id);
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Renamed elsewhere");
    expect(notes()).toEqual([{ id: "n1", body: "only here" }]);
    await a.storage.publish(a.project.id);
    // Another machine ticks it and brings its own rows: they join ours rather than replace them.
    edit((state) => {
      state.manifest.exports = ["demo"];
      state.plugins.demo = { plugin_demo_notes: [{ id: "n2", project_id: a.project.id, body: "from there" }] };
    });
    await a.storage.refresh(a.project.id);
    expect(notes()).toEqual([{ id: "n1", body: "only here" }, { id: "n2", body: "from there" }]);
    expect(a.hub.catalog.project(a.project.id)?.exports).toEqual(["demo"]);
  });

  it("keeps a merge it has not published yet: the folder still holding the older snapshot is not a deletion", async () => {
    const a = await machine();
    const shared = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    // Someone else renames the shared issue in the folder while we create one of our own.
    const state = readArtifact(a.dir)!;
    state.tables.items.find((r) => r.id === shared.id)!.title = "Renamed elsewhere";
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(a.dir, state);
    const ours = a.items.create({ title: "Ours, unpublished", projectId: a.project.id, boardId: a.board.id, by: "ai:mcp" });
    await a.storage.refresh(a.project.id);
    expect(a.items.get(a.project.id, ours.id)?.title).toBe("Ours, unpublished");
    // Nothing moved since: another refresh (the watcher, the periodic reconcile) must leave the merge alone.
    const later = a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "ai:mcp" });
    await a.storage.refresh(a.project.id);
    expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["Later", "Ours, unpublished", "Renamed elsewhere"]);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("ahead");
    await a.storage.publish(a.project.id);
    expect(readArtifact(a.dir)!.tables.items.map((r) => r.id).sort()).toEqual([shared.id, ours.id, later.id].sort());
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });

  it("renumbers our unpublished issues when the folder already used the key", async () => {
    const a = await machine();
    a.items.create({ title: "First", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    const state = readArtifact(a.dir)!;
    const theirs = { ...state.tables.items[0], id: "their-item", key_num: 2, title: "Theirs #2" };
    state.tables.items.push(theirs);
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(a.dir, state);
    const mine = a.items.create({ title: "Mine #2", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect(mine.key).toBe("TOM-2");
    await a.storage.refresh(a.project.id);
    expect(a.items.get(a.project.id, mine.id)?.key).toBe("TOM-3");
    expect(a.items.get(a.project.id, "their-item")?.key).toBe("TOM-2");
    expect(a.items.create({ title: "Next", projectId: a.project.id, boardId: a.board.id, by: "human" }).key).toBe("TOM-4");
  });

  it("reads a folder written before a core table existed, and keeps publishing to it", async () => {
    const { storage, items, board, project, dir } = await machine();
    items.create({ title: "Before deliveries", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    // What a build from before the deliveries table wrote: no file, and a digest that never named one.
    const older = path.join(ARTIFACT_DIR, "state", "deliveries.jsonl");
    const files = stateFiles(readArtifact(dir)!);
    files.delete(older);
    fs.rmSync(path.join(dir, older));
    const manifest = JSON.parse(read(dir, "project.json"));
    manifest.snapshot.digest = digestFiles(files);
    fs.writeFileSync(path.join(dir, ARTIFACT_DIR, "project.json"), JSON.stringify(manifest, null, 2) + "\n");

    expect(readArtifact(dir)?.tables.items.map((r) => r.title)).toEqual(["Before deliveries"]);
    expect((await storage.statusFor(project.id)).state).not.toBe("syncing");
    items.create({ title: "After", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    expect(read(dir, "state/items.jsonl")).toMatch(/After/);
    expect(fs.existsSync(path.join(dir, older))).toBe(true);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
  });

  it("never writes over a folder it cannot read: from a newer build, with conflict markers, or with a line cut short", async () => {
    const { storage, items, board, project, dir } = await machine();
    items.create({ title: "Published", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    const manifestFile = path.join(dir, ARTIFACT_DIR, "project.json");
    const itemsFile = path.join(dir, ARTIFACT_DIR, "state", "items.jsonl");
    const filesOf = () => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).filter((rel) => fs.statSync(path.join(dir, rel)).isFile()).map((rel) => [rel, fs.readFileSync(path.join(dir, rel), "utf8")]));
    const newer = (manifest: string) => fs.writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(manifest), schemaVersion: JSON.parse(manifest).schemaVersion + 1 }, null, 2) + "\n");
    const cases: [(manifest: string, rows: string) => void, object][] = [
      [newer, { state: "error", detail: expect.stringContaining("Update Tomrade") }],
      [(_, rows) => fs.writeFileSync(itemsFile, `<<<<<<< HEAD\n${rows}=======\n${rows}>>>>>>> origin/main\n`), { state: "error", detail: expect.stringContaining("conflict markers") }],
      [(_, rows) => fs.writeFileSync(itemsFile, rows.slice(0, -12)), { state: "syncing" }]
    ];
    for (const [damage, status] of cases) {
      const manifest = fs.readFileSync(manifestFile, "utf8");
      const rows = fs.readFileSync(itemsFile, "utf8");
      items.create({ title: "Ours", projectId: project.id, boardId: board.id, by: "human" });
      damage(manifest, rows);
      const damaged = filesOf();
      expect(await storage.publish(project.id)).toMatchObject(status);
      expect(filesOf()).toEqual(damaged);
      // Once it reads cleanly again, the write goes through.
      fs.writeFileSync(manifestFile, manifest);
      fs.writeFileSync(itemsFile, rows);
      expect((await storage.publish(project.id)).state).toBe("synced");
    }
    // A line cut short is a file still arriving, even where the digest is not checked.
    const rows = fs.readFileSync(itemsFile, "utf8");
    fs.writeFileSync(itemsFile, rows.slice(0, -12));
    expect(() => readArtifact(dir, { verify: false })).toThrow(TornArtifactError);
    fs.writeFileSync(itemsFile, rows);
    // The folder moved, and taking it in pulls what this build cannot read: that is not written over either.
    const moved = readArtifact(dir)!;
    moved.tables.items[0].title = "Renamed elsewhere";
    moved.manifest.snapshot!.digest = digestState(moved);
    writeArtifact(dir, moved);
    items.create({ title: "Ours", projectId: project.id, boardId: board.id, by: "human" });
    let pulled = {};
    // The refresh a publish makes inside its own turn.
    vi.spyOn(storage as unknown as { refreshInTurn: Storage["refresh"] }, "refreshInTurn").mockImplementationOnce(async () => {
      newer(fs.readFileSync(manifestFile, "utf8"));
      pulled = filesOf();
      return storage.statusFor(project.id);
    });
    expect(await storage.publish(project.id)).toMatchObject({ state: "error" });
    expect(filesOf()).toEqual(pulled);
  });

  it("reads a folder a checkout turned into CRLF, and the next write puts LF back", async () => {
    const { storage, items, board, project, dir } = await machine();
    const item = items.create({ title: "Published", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    const artifact = path.join(dir, ARTIFACT_DIR);
    const texts = () => (fs.readdirSync(artifact, { recursive: true }) as string[]).filter((rel) => /\.jsonl?$/.test(rel)).map((rel) => path.join(artifact, rel));
    // What git does with core.autocrlf=true and no eol rule.
    for (const file of texts()) fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"));
    expect(fs.readFileSync(path.join(artifact, "state", "items.jsonl"), "utf8")).toContain("\r\n");

    const back = readArtifact(dir)!;
    expect(back.tables.items.map((r) => r.title)).toEqual(["Published"]);
    expect(digestState(back)).toBe(back.manifest.snapshot!.digest);
    expect((await storage.statusFor(project.id)).state).toBe("synced");

    // Nothing changed, and still the write leaves every file LF, with the rule that keeps it so.
    expect((await storage.publish(project.id)).state).toBe("synced");
    for (const file of texts()) expect(fs.readFileSync(file, "utf8")).not.toContain("\r");
    expect(read(dir, ".gitattributes")).toMatch(/^\*\.jsonl text eol=lf$/m);
    items.update(project.id, item.id, { title: "Edited" }, "human");
    expect((await storage.publish(project.id)).state).toBe("synced");
    expect(readArtifact(dir)!.tables.items.map((r) => r.title)).toEqual(["Edited"]);
  });

  it("reads a folder that goes on not matching its manifest as syncing at first, then as an error it logs and tells the person once", async () => {
    const notices: { title: string; body?: string }[] = [];
    class Alerts extends Service {
      static provide = "alerts";
      constructor(ctx: Context) {
        super(ctx, "alerts");
      }
      sounds() {
        return [];
      }
      async play() {}
      notify(notice: { title: string; body?: string }) {
        notices.push(notice);
      }
    }
    const { ctx, storage, items, board, project, dir } = await machine({ storage: { tornErrorMs: 1_000 } });
    await ctx.plugin(Alerts);
    await settle();
    const said: string[] = [];
    ctx.logger.exporter({ export: (m: { type: string; args: unknown[] }) => void said.push(`${m.type} ${String(m.args[0])}`) } as never);
    items.create({ title: "Published", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    const itemsFile = path.join(dir, ARTIFACT_DIR, "state", "items.jsonl");
    const rows = fs.readFileSync(itemsFile, "utf8");
    fs.appendFileSync(itemsFile, '{"id":"x"}\n');

    // A moment's mismatch is a sync still arriving: nothing is written, the log says why, nobody is alarmed.
    items.create({ title: "Ours", projectId: project.id, boardId: board.id, by: "human" });
    expect(await storage.publish(project.id)).toMatchObject({ state: "syncing" });
    expect(said.some((l) => l.startsWith("info") && l.includes("folder not written: syncing"))).toBe(true);
    expect(notices).toEqual([]);

    await sleep(1_100);
    expect(await storage.statusFor(project.id)).toMatchObject({ state: "error", detail: expect.stringContaining("project.json") });
    expect(storage.cachedState(project.id)).toBe("error");
    expect(notices).toEqual([{ title: "Default Project has stopped syncing", body: expect.stringContaining("git checkout -- .tomrade") }]);
    expect(said.filter((l) => l.startsWith("warn") && l.includes("have not matched their manifest"))).toHaveLength(1);
    // Told once, however often it is asked; the writes it skips are logged as warnings now.
    expect(await storage.publish(project.id)).toMatchObject({ state: "error" });
    await storage.refresh(project.id);
    expect(notices).toHaveLength(1);
    expect(said.some((l) => l.startsWith("warn") && l.includes("folder not written: error"))).toBe(true);

    // Matching again, the write goes through; a later mismatch starts over as a sync arriving.
    fs.writeFileSync(itemsFile, rows);
    expect((await storage.publish(project.id)).state).toBe("synced");
    expect(readArtifact(dir)!.tables.items.map((r) => r.title).sort()).toEqual(["Ours", "Published"]);
    fs.appendFileSync(itemsFile, '{"id":"y"}\n');
    expect((await storage.statusFor(project.id)).state).toBe("syncing");
  });

  it("never opens one project over another's folder", async () => {
    const a = await machine();
    const b = await machine();
    await expect(b.storage.setFolder(b.project.id, a.dir)).rejects.toThrow(FolderTakenError);
    const other = await a.storage.attach(b.dir).catch((e: Error) => e);
    expect(other).toBe(b.project.id);
  });

  it("reads no project whose id could name a folder elsewhere, and touches nothing there", async () => {
    const top = tmp("ids");
    const { storage, hub, project, db, dir } = await machine({ cacheDir: path.join(top, "cache") });
    const victim = path.join(top, "victim", "file");
    fs.mkdirSync(path.dirname(victim));
    fs.writeFileSync(victim, "theirs");
    const state = exportState(db, project.id);
    const write = (id: string, name: unknown) => {
      const folder = tmp("hostile");
      writeArtifact(folder, { ...state, manifest: { ...state.manifest, project: { ...state.manifest.project, id, name: name as string } } });
      return folder;
    };
    for (const id of ["../../victim", "..\\..\\victim", "..", "", "a/b", "/victim", path.join(top, "victim"), "C:\\victim", "a\u0000b", project.id.toUpperCase(), "a".repeat(129), "hub", "constructor", "nul", "com1"]) {
      // With a name that does not import either: what a failed import takes back must not be somebody's folder.
      for (const name of ["Hostile", { not: "text" }]) await expect(storage.attach(write(id, name)), id).rejects.toThrow(/is not an id Tomrade gives a project/);
    }
    expect(fs.readdirSync(path.dirname(victim))).toEqual(["file"]);
    expect(fs.readdirSync(path.join(top, "cache", "projects"))).toEqual([project.id]);
    expect(hub.catalog.projects().map((p) => p.id)).toEqual([project.id]);
    expect(String(readArtifact(dir)!.manifest.project.id)).toBe(project.id);
    // The id the first versions gave.
    expect(await storage.attach(write("default", "First"))).toBe("default");
  });

  it("gives projects named in Chinese a folder each, written and with files of their own", async () => {
    const { projects, storage, hub } = await machine();
    const made = [projects.create({ name: "记账" }), projects.create({ name: "读书笔记" }), projects.create({ name: "记账" })];
    await settle();
    for (const p of made) expect((await storage.publish(p.id)).state).toBe("synced");
    const dirs = made.map((p) => hub.catalog.project(p.id)!.dir!);
    expect(dirs.map((d) => path.basename(d))).toEqual(["记账", "读书笔记", "记账-2"]);
    expect(dirs.map((d) => String(readArtifact(d)!.manifest.project.id))).toEqual(made.map((p) => p.id));
  });

  it("refuses to make or move a project into another's folder, and leaves nothing half made", async () => {
    const { projects, storage, hub, project, dir, hubDir } = await machine();
    expect(() => projects.create({ name: "记账" }, { dir })).toThrow(FolderTakenError);
    expect(projects.list().map((p) => p.id)).toEqual([project.id]);
    const other = projects.create({ name: "记账" });
    await settle();
    await expect(storage.setFolder(other.id, dir)).rejects.toThrow(FolderTakenError);
    expect(path.basename(hub.catalog.project(other.id)!.dir!)).toBe("记账");
    const chosen = path.join(hubDir, "chosen");
    expect(hub.catalog.project(projects.create({ name: "Chosen" }, { dir: chosen }).id)!.dir).toBe(chosen);
  });

  it("opens no project from a folder that another has, or that is in or around another's, and leaves nothing behind", async () => {
    const { storage, hub, project, ctx } = await machine();
    const from = await machine();
    from.items.create({ title: "Kept", projectId: from.project.id, boardId: from.board.id, by: "human" });
    const state = exportState(from.db, from.project.id);
    const place = tmp("place");
    const at = (...names: string[]) => path.join(place, ...names);
    for (const [has, opened, says] of [
      [at("same"), at("same"), /already belongs/],
      [at("outer"), at("outer", "deep"), /inside the folder/],
      [at("around", "deep"), at("around"), /holds the folder/]
    ] as const) {
      fs.mkdirSync(has, { recursive: true });
      hub.catalog.patchProject(project.id, { dir: has });
      writeArtifact(opened, state);
      const manifest = read(opened, "project.json");
      const refused = await storage.attach(opened).catch((e: Error) => e);
      expect(refused).toBeInstanceOf(FolderTakenError);
      expect((refused as Error).message).toMatch(says);
      expect((refused as Error).message).toContain(project.name);
      expect(hub.catalog.projects().map((p) => p.id)).toEqual([project.id]);
      expect(ctx.db.has(from.project.id)).toBe(false);
      expect(read(opened, "project.json")).toBe(manifest);
    }
    // Beside it, the same project opens.
    writeArtifact(at("free"), state);
    expect(await storage.attach(at("free"))).toBe(from.project.id);
  });

  it("opens one of two copies of a project asked for at once", async () => {
    const { storage, hub } = await machine();
    const from = await machine();
    const copies = [tmp("copy"), tmp("copy")];
    for (const copy of copies) writeArtifact(copy, exportState(from.db, from.project.id));
    const opened = await Promise.allSettled(copies.map((copy) => storage.attach(copy)));
    expect(opened.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(hub.catalog.project(from.project.id)!.dir).toBe(copies[opened.findIndex((o) => o.status === "fulfilled")]);
  });

  it("keeps the folder of all projects when a project an earlier build let have it is deleted", async () => {
    const { projects, storage, hub, project, hubDir } = await machine();
    const all = projects.create({ name: "All" });
    await settle();
    hub.catalog.patchProject(all.id, { dir: hubDir });
    projects.remove(project.id);
    expect((await storage.info(all.id)).alsoIn).toEqual([hub.projectsDir]);
    projects.remove(all.id, { deleteFolder: true });
    expect(fs.existsSync(hub.projectsDir)).toBe(true);
  });

  it("moves no project into another's folder or around it, and leaves two that lie so already as they are", async () => {
    const { projects, storage, hub, items, board, project, dir } = await machine();
    const other = projects.create({ name: "Other" });
    await settle();
    const before = hub.catalog.project(other.id)!.dir!;
    const inside = path.join(dir, "inside");
    await expect(storage.setFolder(other.id, inside)).rejects.toThrow(FolderTakenError);
    await expect(storage.setFolder(other.id, hub.projectsDir)).rejects.toThrow(FolderTakenError);
    expect(() => projects.create({ name: "Third" }, { dir: inside })).toThrow(FolderTakenError);
    expect(fs.existsSync(inside)).toBe(false);
    expect(hub.catalog.project(other.id)!.dir).toBe(before);

    // As earlier builds left it.
    fs.renameSync(before, inside);
    hub.catalog.patchProject(other.id, { dir: inside });
    items.create({ title: "Outer goes on", projectId: project.id, boardId: board.id, by: "human" });
    for (const [id, own] of [[project.id, dir], [other.id, inside]] as const) {
      expect((await storage.setFolder(id, own)).dir).toBe(own);
      expect((await storage.publish(id)).state).toBe("synced");
      await storage.rebuild(id);
    }
    expect(items.list({ projectId: project.id }).map((i) => i.title)).toEqual(["Outer goes on"]);
  });

  it("lets one of two projects take a folder both ask for at once", async () => {
    const { projects, storage, hub, hubDir } = await machine();
    const [a, b] = [projects.create({ name: "A" }), projects.create({ name: "B" })];
    await settle();
    const both = path.join(hubDir, "both");
    const moved = await Promise.allSettled([storage.setFolder(a.id, both), storage.setFolder(b.id, both)]);
    expect(moved.map((m) => m.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(moved.find((m) => m.status === "rejected")).toMatchObject({ reason: expect.any(FolderTakenError) });
    expect(hub.catalog.projects().filter((p) => p.dir === both)).toHaveLength(1);
  });

  it("lets a project choose its own folder again when the manifest there is damaged", async () => {
    const { storage, project, dir } = await machine();
    fs.writeFileSync(path.join(dir, ARTIFACT_DIR, "project.json"), "<<<<<<< ours\n");
    expect((await storage.setFolder(project.id, dir)).alsoIn).toEqual([]);
  });

  it("keeps a folder asked to be deleted while another project is in it", async () => {
    const { projects, storage, hub, project, dir } = await machine();
    const astray = projects.create({ name: "Astray" });
    await settle();
    // As earlier builds left it: two projects on one folder.
    hub.catalog.patchProject(astray.id, { dir });
    expect((await storage.info(astray.id)).alsoIn).toEqual([project.name]);
    projects.remove(astray.id, { deleteFolder: true });
    expect(projects.get(astray.id)).toBeNull();
    expect(String(readArtifact(dir)!.manifest.project.id)).toBe(project.id);
    expect((await storage.info(project.id)).alsoIn).toEqual([]);
  });

  it("leaves a folder that lost the project alone, since another project may have it now", async () => {
    const a = await machine();
    const b = await machine();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    // The folder goes, and another Tomrade makes a fresh one at the same path.
    fs.rmSync(a.dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(a.dir, "files"), { recursive: true });
    await a.storage.publish(a.project.id);
    await a.storage.reconcile(a.project.id);
    expect(fs.existsSync(path.join(a.dir, ARTIFACT_DIR))).toBe(false);
    expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "unavailable", detail: expect.stringContaining("no longer holds this project") });

    await b.storage.setFolder(b.project.id, a.dir);
    expect(String(readArtifact(a.dir)!.manifest.project.id)).toBe(b.project.id);
    await a.storage.publish(a.project.id).catch(() => {});
    expect(String(readArtifact(a.dir)!.manifest.project.id)).toBe(b.project.id);
  });

  it("writes the project back when its folder is chosen again", async () => {
    const { storage, items, board, project, dir } = await machine();
    items.create({ title: "Restored", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    fs.rmSync(path.join(dir, ARTIFACT_DIR), { recursive: true, force: true });
    expect((await storage.statusFor(project.id)).state).toBe("unavailable");
    await storage.setFolder(project.id, dir);
    expect(read(dir, "state/items.jsonl")).toMatch(/Restored/);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
  });

  it("puts .tomrade back in a code checkout whose branch had none", async () => {
    const { storage, items, board, project, hubDir } = await machine();
    const code = path.join(hubDir, "code");
    fs.mkdirSync(code);
    execFileSync("git", ["init", "-q", code]);
    await storage.setFolder(project.id, code);
    expect(storage.entry(project.id)?.git).toBe("shared");
    fs.rmSync(path.join(code, ARTIFACT_DIR), { recursive: true, force: true });
    items.create({ title: "Back again", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    expect(read(code, "state/items.jsonl")).toMatch(/Back again/);
  });

  it("moves to another folder and leaves the old one as it was", async () => {
    const { storage, items, board, project, dir, hubDir } = await machine();
    items.create({ title: "Moving", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    const next = path.join(hubDir, "elsewhere");
    const info = await storage.setFolder(project.id, next);
    expect(info.dir).toBe(next);
    expect(read(next, "state/items.jsonl")).toMatch(/Moving/);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "project.json"))).toBe(true);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
  });

  describe("a folder that holds an older state of the project, chosen as its folder", () => {
    /** A project with two tickets and a demo plugin's notes that travel, published in `dir`. */
    async function used(cacheDir?: string) {
      const a = await machine({ cacheDir });
      a.ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
        tables: { plugin_demo_notes: { project: "project_id", export: { order: "id" } } }
      });
      const id = a.project.id;
      const add = (title: string, on: { items: typeof a.items } = a) => on.items.create({ title, projectId: id, boardId: a.board.id, by: "human" });
      const note = (body: string) => a.db.prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body").run(id, body);
      const kept = add("Kept");
      const gone = add("Gone");
      note("old");
      await a.storage.setExports(id, ["demo"]);
      const titles = (on: { items: typeof a.items } = a) => on.items.list({ projectId: id }).map((i) => i.title).sort();
      const written = (dir: string) => readArtifact(dir)!.tables.items.map((r) => String(r.title)).sort();
      const work = () => {
        add("New");
        a.items.update(id, kept.id, { title: "Renamed" }, "human");
        a.items.delete(id, gone.id, "human");
        note("new");
      };
      return { ...a, id, add, note, kept, gone, titles, written, work };
    }
    /** Another machine that has the project in a copy of `dir`; what it writes goes back there. */
    async function teammate(dir: string, change: (b: Awaited<ReturnType<typeof machine>>, id: string) => void) {
      const b = await machine({ device: "teammate" });
      const copy = tmp("teammate");
      fs.cpSync(path.join(dir, ARTIFACT_DIR), path.join(copy, ARTIFACT_DIR), { recursive: true });
      const id = await b.storage.attach(copy);
      change(b, id);
      await b.storage.publish(id);
      fs.cpSync(path.join(copy, ARTIFACT_DIR), path.join(dir, ARTIFACT_DIR), { recursive: true });
    }
    const after = ["New", "Renamed"];

    for (const [how, cache] of [["it left", true], ["it left before Tomrade kept what it left", false]] as const) {
      it(`${how}, takes nothing back`, async () => {
        const a = await used(cache ? tmp("cache") : undefined);
        const next = tmp("next");
        await a.storage.setFolder(a.id, next);
        a.work();
        await a.storage.publish(a.id);
        await a.storage.setFolder(a.id, a.dir);
        expect(a.titles()).toEqual(after);
        expect(a.written(a.dir)).toEqual(after);
        expect(readArtifact(a.dir)!.plugins.demo.plugin_demo_notes).toMatchObject([{ body: "new" }]);
        // Its log tells the other machines of it.
        expect(read(a.dir, `log/${a.hub.deviceId}.jsonl`)).toContain('"New"');
        expect(a.ctx.oplog.historyFor(a.id, "item", a.kept.id).filter((e) => e.op === "merge")).toEqual([]);
        expect((await a.storage.statusFor(a.id)).state).toBe("synced");
        // And there again, the other way round.
        a.add("Last");
        await a.storage.setFolder(a.id, next);
        expect(a.written(next)).toEqual(["Last", ...after]);
      });
    }

    it("it left, is still known after a rebuild: what somebody deleted there stays deleted", async () => {
      const a = await used(tmp("cache"));
      const next = tmp("next");
      await a.storage.setFolder(a.id, next);
      await a.storage.rebuild(a.id);
      await teammate(a.dir, (b, id) => b.items.delete(id, a.gone.id, "human"));
      await a.storage.setFolder(a.id, a.dir);
      expect(a.titles()).toEqual(["Kept"]);
      expect(a.written(a.dir)).toEqual(["Kept"]);
    });

    it("copied from it and never its folder before, takes nothing back", async () => {
      const a = await used(tmp("cache"));
      const copy = tmp("copy");
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(copy, ARTIFACT_DIR), { recursive: true });
      a.work();
      await a.storage.setFolder(a.id, copy);
      expect(a.titles()).toEqual(after);
      expect(a.written(copy)).toEqual(after);
    });

    it("and that somebody went on writing in, is merged: what either side made, changed or deleted stays so", async () => {
      const a = await used(tmp("cache"));
      const theirs = a.add("Theirs to delete");
      const field = a.ctx.fields.create({ projectId: a.id, name: "Points", type: "number" });
      await a.storage.publish(a.id);
      await a.storage.setFolder(a.id, tmp("next"));
      a.work();
      await a.storage.publish(a.id);
      await teammate(a.dir, (b, id) => {
        b.items.delete(id, theirs.id, "human");
        a.add("From a teammate", b);
        b.ctx.fields.update(id, field.id, { name: "Size" });
      });
      await a.storage.setFolder(a.id, a.dir);
      const both = ["From a teammate", ...after];
      expect(a.titles()).toEqual(both);
      expect(a.written(a.dir)).toEqual(both);
      expect(a.ctx.fields.list(a.id).map((f) => f.name)).toContain("Size");
      expect(a.db.prepare("SELECT body FROM plugin_demo_notes").all()).toEqual([{ body: "new" }]);
    });

    describe("never its folder before, and that somebody went on writing in", () => {
      async function copied() {
        const a = await used(tmp("cache"));
        const field = a.ctx.fields.create({ projectId: a.id, name: "Points", type: "number" });
        await a.storage.publish(a.id);
        const copy = tmp("copy");
        fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(copy, ARTIFACT_DIR), { recursive: true });
        const own = (names: unknown[]) => names.filter((name) => ["Points", "Mine", "Size", "Theirs"].includes(String(name))).sort();
        const fields = () => own(a.ctx.fields.list(a.id).map((f) => f.name));
        const notes = () => a.db.prepare("SELECT body FROM plugin_demo_notes").all();
        return { ...a, copy, field, fields, notes, own };
      }

      it("loses no ticket either side made or changed", async () => {
        const a = await copied();
        a.work();
        await a.storage.publish(a.id);
        await teammate(a.copy, (b) => void a.add("From a teammate", b));
        await a.storage.setFolder(a.id, a.copy);
        expect(a.titles()).toEqual(expect.arrayContaining(["From a teammate", ...after]));
        expect(a.titles()).not.toContain("Kept");
        expect(a.notes()).toEqual([{ body: "new" }]);
      });

      it("loses nothing made here that no log tells of", async () => {
        const a = await copied();
        a.ctx.fields.create({ projectId: a.id, name: "Mine", type: "text" });
        a.note("new");
        await a.storage.publish(a.id);
        await teammate(a.copy, (b) => void a.add("From a teammate", b));
        await a.storage.setFolder(a.id, a.copy);
        expect(a.titles()).toEqual(["From a teammate", "Gone", "Kept"]);
        expect(a.fields()).toEqual(["Mine", "Points"]);
        expect(a.notes()).toEqual([{ body: "new" }]);
      });

      it("loses nothing made there that no log tells of", async () => {
        const a = await copied();
        await sleep(5);
        await teammate(a.copy, (b, id) => {
          b.ctx.fields.update(id, a.field.id, { name: "Size" });
          b.ctx.fields.create({ projectId: id, name: "Theirs", type: "text" });
        });
        a.work();
        await a.storage.publish(a.id);
        await a.storage.setFolder(a.id, a.copy);
        expect(a.titles()).toEqual(after);
        expect(a.fields()).toEqual(["Size", "Theirs"]);
        expect(a.own(readArtifact(a.copy)!.tables.fields.map((f) => f.name))).toEqual(["Size", "Theirs"]);
      });
    });

    it("and that holds another line of work by now, is no word that ours was deleted", async () => {
      const a = await used(tmp("cache"));
      const early = tmp("early");
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(early, ARTIFACT_DIR), { recursive: true });
      a.add("Ours");
      await a.storage.publish(a.id);
      await a.storage.setFolder(a.id, tmp("next"));
      await teammate(early, (b) => void a.add("Theirs", b));
      fs.rmSync(path.join(a.dir, ARTIFACT_DIR), { recursive: true });
      fs.cpSync(path.join(early, ARTIFACT_DIR), path.join(a.dir, ARTIFACT_DIR), { recursive: true });
      await a.storage.setFolder(a.id, a.dir);
      expect(a.titles()).toEqual(["Gone", "Kept", "Ours", "Theirs"]);
    });

    it("and that holds another line of work by now, is no word on what no log tells of either", async () => {
      const a = await used(tmp("cache"));
      const early = tmp("early");
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(early, ARTIFACT_DIR), { recursive: true });
      a.ctx.fields.create({ projectId: a.id, name: "Mine", type: "text" });
      a.note("mine");
      await a.storage.publish(a.id);
      await a.storage.setFolder(a.id, tmp("next"));
      await teammate(early, (b) => void a.add("Theirs", b));
      fs.rmSync(path.join(a.dir, ARTIFACT_DIR), { recursive: true });
      fs.cpSync(path.join(early, ARTIFACT_DIR), path.join(a.dir, ARTIFACT_DIR), { recursive: true });
      await a.storage.setFolder(a.id, a.dir);
      expect(a.titles()).toEqual(["Gone", "Kept", "Theirs"]);
      expect(a.ctx.fields.list(a.id).map((f) => f.name)).toContain("Mine");
      expect(a.db.prepare("SELECT body FROM plugin_demo_notes").all()).toEqual([{ body: "mine" }]);
    });

    it("loses nothing made here under the numbers of work that was undone", async () => {
      const a = await used(tmp("cache"));
      const runId = "run-1";
      for (const title of ["Run 1", "Run 2"]) a.db.prepare("UPDATE oplog SET run_id = ? WHERE entity_id = ?").run(runId, a.add(title).id);
      await a.storage.publish(a.id);
      const copy = tmp("copy");
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(copy, ARTIFACT_DIR), { recursive: true });
      expect((await a.ctx.oplog.undoRun(a.id, runId)).reverted).toBe(2);
      a.add("New 1");
      a.add("New 2");
      await a.storage.publish(a.id);
      await teammate(copy, (b) => void a.add("Theirs", b));
      await a.storage.setFolder(a.id, copy);
      expect(a.titles()).toEqual(expect.arrayContaining(["Gone", "Kept", "New 1", "New 2", "Theirs"]));
    });

    it("can be chosen where both made a label of the same name", async () => {
      const a = await used(tmp("cache"));
      await a.storage.setFolder(a.id, tmp("next"));
      const label = (m: { items: typeof a.items }, title: string) => m.items.create({ title, projectId: a.id, boardId: a.board.id, labels: ["ui"], by: "human" });
      label(a, "Mine");
      await teammate(a.dir, (b) => void label(b, "Theirs"));
      await a.storage.setFolder(a.id, a.dir);
      expect(a.items.list({ projectId: a.id }).filter((i) => i.labels.includes("ui")).map((i) => i.title).sort()).toEqual(["Mine", "Theirs"]);
      expect(readArtifact(a.dir)!.tables.labels.filter((l) => l.name === "ui")).toHaveLength(1);
    });

    it.each([
      ["one's id under another's name", (rows: Record<string, unknown>[]) => rows.map((r) => (r.name === "bug" ? { ...r, name: "ui" } : r))],
      ["their names swapped", (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, name: r.name === "bug" ? "ui" : r.name === "ui" ? "bug" : r.name }))],
      ["one id for all", (rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, id: "0" }))]
    ])("does not label tickets anew where its labels are muddled: %s", async (_, muddle) => {
      const a = await used(tmp("cache"));
      const names = ["bug", "security", "ui"];
      for (const name of names) a.items.create({ title: name, projectId: a.id, boardId: a.board.id, labels: [name], by: "human" });
      await a.storage.publish(a.id);
      const copy = tmp("copy");
      const state = readArtifact(a.dir)!;
      state.tables.labels = muddle(state.tables.labels);
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(copy, state);
      // Refused or taken in: either way ours stay as they are.
      await a.storage.setFolder(a.id, copy).catch(() => undefined);
      const labelled = a.items.list({ projectId: a.id }).filter((i) => i.labels.length).map((i) => [i.title, ...i.labels]).sort();
      expect(labelled).toEqual(names.map((name) => [name, name]));
    });

    it("does not put a label back on a ticket where somebody else made it too", async () => {
      const a = await used(tmp("cache"));
      const label = (labels: string[]) => a.items.update(a.id, a.kept.id, { labels }, "human");
      label(["ui"]);
      await a.storage.publish(a.id);
      await a.storage.setFolder(a.id, tmp("next"));
      label([]);
      // Another machine's merge let our id go for a lesser one.
      const state = readArtifact(a.dir)!;
      const id = state.tables.labels[0]!.id;
      state.tables.labels[0]!.id = "0";
      for (const row of state.tables.item_labels) if (row.label_id === id) row.label_id = "0";
      state.manifest.snapshot = { ...state.manifest.snapshot!, at: Date.now(), digest: digestState(state) };
      writeArtifact(a.dir, state);
      await a.storage.setFolder(a.id, a.dir);
      expect(a.items.get(a.id, a.kept.id)!.labels).toEqual([]);
    });

    it("is not told by what it held the time before the last", async () => {
      const a = await used(tmp("cache"));
      const next = tmp("next");
      await a.storage.setFolder(a.id, next);
      await a.storage.setFolder(a.id, a.dir);
      const late = a.add("Deleted since");
      await a.storage.publish(a.id);
      // Away while the project leaves it, so what it holds then is not kept.
      const away = tmp("away");
      fs.renameSync(path.join(a.dir, ARTIFACT_DIR), path.join(away, ARTIFACT_DIR));
      await a.storage.setFolder(a.id, next);
      a.items.delete(a.id, late.id, "human");
      a.note("new");
      await a.storage.publish(a.id);
      fs.renameSync(path.join(away, ARTIFACT_DIR), path.join(a.dir, ARTIFACT_DIR));
      await a.storage.setFolder(a.id, a.dir);
      expect(a.titles()).toEqual(["Gone", "Kept"]);
      expect(a.db.prepare("SELECT body FROM plugin_demo_notes").all()).toEqual([{ body: "new" }]);
    });

    it("with a digest in its manifest that its rows do not have, is not taken for the one published last", async () => {
      const a = await used(tmp("cache"));
      const copy = tmp("copy");
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(copy, ARTIFACT_DIR), { recursive: true });
      const manifest = path.join(copy, ARTIFACT_DIR, "project.json");
      fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, "utf8")), v: 1 }));
      fs.writeFileSync(path.join(copy, ARTIFACT_DIR, "state", "items.jsonl"), "");
      await a.storage.setFolder(a.id, copy);
      expect(a.titles()).toEqual(["Gone", "Kept"]);
    });

    it("with lines in its logs that are none, is taken in without them", async () => {
      const a = await used(tmp("cache"));
      await a.storage.setFolder(a.id, tmp("next"));
      a.work();
      fs.writeFileSync(path.join(a.dir, ARTIFACT_DIR, "log", "evil.jsonl"), '{"id":7}\n{"id":"evil:1","at":"now"}\n{"id":"evil:2","at":1,"by":"human","entity":"item","entityId":"x","op":"update","patch":"y"}\n');
      await a.storage.setFolder(a.id, a.dir);
      expect(a.titles()).toEqual(after);
      expect(a.db.prepare("SELECT COUNT(*) AS n FROM oplog WHERE device = 'evil'").get()).toEqual({ n: 0 });
    });

    it("keeps what came in since for a plugin that is not loaded here", async () => {
      const a = await used();
      const b = await machine({ device: "teammate", cacheDir: tmp("cache") });
      const [old, next] = [tmp("old"), tmp("next")];
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(old, ARTIFACT_DIR), { recursive: true });
      await b.storage.attach(old);
      await b.storage.setFolder(a.id, next);
      a.note("new");
      await a.storage.publish(a.id);
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(next, ARTIFACT_DIR), { recursive: true });
      await b.storage.refresh(a.id);
      a.add("Made there", b);
      await b.storage.setFolder(a.id, old);
      expect(readArtifact(old)!.plugins.demo.plugin_demo_notes).toMatchObject([{ body: "new" }]);
      expect(a.written(old)).toContain("Made there");
    });

    // The first before anything is written, the others between one write and the next, as a crash would.
    for (const step of ["mergeWith", "importForeignLogs", "savePublished"]) {
      it(`is not chosen when ${step} fails: the project stays where it is, with all it has`, async () => {
        const a = await used(tmp("cache"));
        const next = tmp("next");
        await a.storage.setFolder(a.id, next);
        a.work();
        await a.storage.publish(a.id);
        const storage = a.storage as unknown as Record<string, unknown>;
        storage[step] = () => { throw new Error("cut short"); };
        await expect(a.storage.setFolder(a.id, a.dir)).rejects.toThrow(/cut short/);
        delete storage[step];
        expect(a.storage.entry(a.id)).toMatchObject({ dir: next, exports: ["demo"] });
        await a.storage.reconcile(a.id);
        expect(a.titles()).toEqual(after);
        expect(a.written(next)).toEqual(after);
        await a.storage.setFolder(a.id, a.dir);
        expect(a.written(a.dir)).toEqual(after);
      });
    }
  });

  it("takes what was written in its folder after it was moved by hand, deletions too", async () => {
    const a = await machine({ cacheDir: tmp("cache") });
    const add = (title: string) => a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
    const gone = add("Gone");
    add("Kept");
    await a.storage.publish(a.project.id);
    const b = await machine({ device: "teammate" });
    const moved = tmp("moved");
    fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(moved, ARTIFACT_DIR), { recursive: true });
    fs.rmSync(a.dir, { recursive: true });
    await b.storage.attach(moved);
    b.items.delete(a.project.id, gone.id, "human");
    await b.storage.publish(a.project.id);
    add("Not written yet");
    await a.storage.setFolder(a.project.id, moved);
    expect(readArtifact(moved)!.tables.items.map((r) => r.title).sort()).toEqual(["Kept", "Not written yet"]);
  });

  it("rebuilds the cache from the folder, history included", async () => {
    const cacheDir = tmp("cache");
    const { ctx, storage, items, board, project, dir } = await machine({ cacheDir });
    const a = items.create({ title: "Kept", projectId: project.id, boardId: board.id, by: "human" });
    items.update(project.id, a.id, { status: "doing" }, "human");
    await storage.publish(project.id);
    ctx.db.for(project.id).prepare("DELETE FROM items").run();
    await storage.rebuild(project.id);
    expect(items.get(project.id, a.id)?.status).toBe("doing");
    expect(ctx.oplog.historyFor(project.id, "item", a.id).map((e) => e.op)).toEqual(["update", "create"]);
    expect(fs.existsSync(path.join(cacheDir, "projects", project.id, "published", ARTIFACT_DIR, "project.json"))).toBe(true);
    expect(read(dir, "state/items.jsonl")).toMatch(/Kept/);
  });

  it("keeps through a rebuild what the project's folder does not hold because it is not to travel", async () => {
    const { ctx, storage, db, project, dir } = await machine({ cacheDir: tmp("cache") });
    ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
    });
    db.prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t1', ?, 'only here')").run(project.id);
    await storage.setExports(project.id, []);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "plugins", "talk"))).toBe(false);
    await storage.rebuild(project.id);
    expect(ctx.db.for(project.id).prepare("SELECT body FROM plugin_talk_lines").all()).toEqual([{ body: "only here" }]);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "plugins", "talk"))).toBe(false);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
  });

  describe("a rebuild before what is ticked was written out", () => {
    /** A plugin whose rows are in no log, ticked, with two lines in the folder. */
    async function talking() {
      const bag = await machine({ cacheDir: tmp("cache") });
      const { ctx, storage, project, dir } = bag;
      const off = ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      const db = () => ctx.db.for(project.id);
      const say = (id: string, body: string) => void db().prepare("INSERT OR REPLACE INTO plugin_talk_lines (id, project_id, body) VALUES (?, ?, ?)").run(id, project.id, body);
      say("t1", "one");
      say("t2", "two");
      await storage.setExports(project.id, ["talk"]);
      const lines = () => Object.fromEntries((db().prepare("SELECT id, body FROM plugin_talk_lines ORDER BY id").all() as { id: string; body: string }[]).map((r) => [r.id, r.body]));
      const inFolder = () => Object.fromEntries(readArtifact(dir)!.plugins!.talk!.plugin_talk_lines!.map((r) => [r.id, r.body]));
      return { ...bag, off, db, say, lines, inFolder };
    }

    it("keeps what was added and changed, and writes it out", async () => {
      const { storage, project, say, lines, inFolder } = await talking();
      say("t2", "two, changed");
      say("t3", "three");
      const all = { t1: "one", t2: "two, changed", t3: "three" };
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(lines()).toEqual(all);
      await storage.publish(project.id);
      expect(inFolder()).toEqual(all);
    });

    it("goes by the folder where that has moved on, and for what only it has", async () => {
      const { storage, project, dir, say, db, lines } = await talking();
      say("t2", "two, as here");
      say("t3", "three, as here");
      // Gone from the cache with nothing to tell why: what a rebuild is there to bring back.
      db().prepare("DELETE FROM plugin_talk_lines WHERE id = 't1'").run();
      const state = readArtifact(dir)!;
      const rows = [["t1", "one"], ["t2", "two, as there"], ["t4", "four, as there"]].map(([id, body]) => ({ id, project_id: project.id, body }));
      const theirs = { ...state, plugins: { ...state.plugins, talk: { plugin_talk_lines: rows } } } as typeof state;
      writeArtifact(dir, { ...theirs, manifest: { ...state.manifest, snapshot: { ...state.manifest.snapshot!, digest: digestState(theirs) } } });
      await storage.rebuild(project.id);
      expect(lines()).toEqual({ t1: "one", t2: "two, as there", t3: "three, as here", t4: "four, as there" });
    });

    it("does not bring back what another machine deleted and nobody changed here", async () => {
      const { storage, project, dir, say, lines } = await talking();
      say("t3", "three");
      const state = readArtifact(dir)!;
      const theirs = { ...state, plugins: { ...state.plugins, talk: { plugin_talk_lines: state.plugins!.talk!.plugin_talk_lines!.filter((r) => r.id !== "t1") } } } as typeof state;
      writeArtifact(dir, { ...theirs, manifest: { ...state.manifest, snapshot: { ...state.manifest.snapshot!, digest: digestState(theirs) } } });
      await storage.rebuild(project.id);
      expect(lines()).toEqual({ t2: "two", t3: "three" });
    });

    it("keeps what was added and changed in a table that always travels", async () => {
      const { ctx, storage, project } = await machine({ cacheDir: tmp("cache") });
      ctx.db.migrate("cast", [{ version: 1, up: "CREATE TABLE plugin_cast_roles (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT)" }], {
        tables: { plugin_cast_roles: { project: "project_id", export: { order: "id", always: true } } }
      });
      const db = () => ctx.db.for(project.id);
      const name = (id: string, as: string) => void db().prepare("INSERT OR REPLACE INTO plugin_cast_roles (id, project_id, name) VALUES (?, ?, ?)").run(id, project.id, as);
      name("r1", "Reviewer");
      await storage.publish(project.id);
      name("r1", "Editor");
      name("r2", "Tester");
      await storage.rebuild(project.id);
      expect(db().prepare("SELECT id, name FROM plugin_cast_roles ORDER BY id").all()).toEqual([{ id: "r1", name: "Editor" }, { id: "r2", name: "Tester" }]);
    });

    /** The folder as another machine left it: its rows made of ours. */
    const left = (dir: string, of: (rows: Record<string, unknown>[]) => Record<string, unknown>[]) => {
      const state = readArtifact(dir)!;
      const theirs = { ...state, plugins: { ...state.plugins, talk: { plugin_talk_lines: of(state.plugins!.talk!.plugin_talk_lines!) } } } as typeof state;
      writeArtifact(dir, { ...theirs, manifest: { ...state.manifest, snapshot: { ...state.manifest.snapshot!, digest: digestState(theirs) } } });
    };

    it("does not take a newer version's added column for news", async () => {
      const { storage, project, dir, say, lines } = await talking();
      say("t2", "two, changed");
      left(dir, (rows) => rows.map((r) => ({ ...r, mood: "calm" })));
      await storage.rebuild(project.id);
      expect(lines()).toEqual({ t1: "one", t2: "two, changed" });
    });

    it("does not take a column added here for a change, only what was put in it", async () => {
      const { ctx, storage, project, dir, db, off } = await talking();
      off();
      const plain = { version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" };
      ctx.db.migrate("talk", [plain, { version: 2, up: "ALTER TABLE plugin_talk_lines ADD COLUMN mood TEXT NOT NULL DEFAULT 'calm'; ALTER TABLE plugin_talk_lines ADD COLUMN note TEXT" }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      db().prepare("UPDATE plugin_talk_lines SET mood = 'glad' WHERE id = 't2'").run();
      left(dir, (rows) => rows.filter((r) => r.id !== "t1"));
      await storage.rebuild(project.id);
      expect(db().prepare("SELECT id, mood FROM plugin_talk_lines").all()).toEqual([{ id: "t2", mood: "glad" }]);
    });

    it("keeps a change where an earlier version wrote the folder again without a column it does not know", async () => {
      const { ctx, storage, project, dir, db, off } = await talking();
      off();
      const plain = { version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" };
      ctx.db.migrate("talk", [plain, { version: 2, up: "ALTER TABLE plugin_talk_lines ADD COLUMN mood TEXT NOT NULL DEFAULT 'calm'" }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      db().prepare("UPDATE plugin_talk_lines SET mood = 'glad'").run();
      await storage.publish(project.id);
      db().prepare("UPDATE plugin_talk_lines SET body = 'two, changed' WHERE id = 't2'").run();
      left(dir, (rows) => rows.map(({ mood: _, ...r }) => r));
      await storage.rebuild(project.id);
      expect(db().prepare("SELECT body, mood FROM plugin_talk_lines WHERE id = 't2'").all()).toEqual([{ body: "two, changed", mood: "glad" }]);
    });

    it("takes the defaults of added columns as SQLite does, however they are written", async () => {
      const { ctx, storage, project, dir, db, off } = await talking();
      off();
      const plain = { version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" };
      const added = ['a TEXT NOT NULL DEFAULT ""', "b INTEGER DEFAULT '7'", "c TEXT DEFAULT 5", "d INTEGER DEFAULT (1 + 1)", "e TEXT DEFAULT bare"];
      ctx.db.migrate("talk", [plain, { version: 2, up: added.map((c) => `ALTER TABLE plugin_talk_lines ADD COLUMN ${c}`).join("; ") }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      db().prepare("UPDATE plugin_talk_lines SET body = 'two, changed' WHERE id = 't2'").run();
      db().prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t3', ?, 'three')").run(project.id);
      left(dir, (rows) => rows.filter((r) => r.id !== "t1"));
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      const defaults = { a: "", b: 7, c: "5", d: 2, e: "bare" };
      expect(db().prepare("SELECT id, body, a, b, c, d, e FROM plugin_talk_lines ORDER BY id").all()).toEqual([{ id: "t2", body: "two, changed", ...defaults }, { id: "t3", body: "three", ...defaults }]);
    });

    it("takes nothing along that hangs on a changed row", async () => {
      const { ctx, storage, project } = await machine({ cacheDir: tmp("cache") });
      ctx.db.migrate("tree", [{ version: 1, up: "CREATE TABLE plugin_tree_a (id TEXT PRIMARY KEY, name TEXT); CREATE TABLE plugin_tree_b (id TEXT PRIMARY KEY, a_id TEXT NOT NULL REFERENCES plugin_tree_a(id) ON DELETE CASCADE, name TEXT)" }], {
        tables: { plugin_tree_a: { project: { via: "id", table: "plugin_tree_a" }, export: { order: "id" } }, plugin_tree_b: { project: { via: "a_id", table: "plugin_tree_a" }, export: { order: "id" } } }
      });
      const db = () => ctx.db.for(project.id);
      db().exec("INSERT INTO plugin_tree_a VALUES ('a1', 'one'); INSERT INTO plugin_tree_b VALUES ('b1', 'a1', 'leaf'), ('b2', 'a1', 'leaf')");
      await storage.setExports(project.id, ["tree"]);
      db().prepare("UPDATE plugin_tree_a SET name = 'one, changed'").run();
      const tree = () => db().prepare("SELECT a.name AS a, b.id, b.name AS b FROM plugin_tree_a a JOIN plugin_tree_b b ON b.a_id = a.id ORDER BY b.id").all();
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(tree()).toEqual([{ a: "one, changed", id: "b1", b: "leaf" }, { a: "one, changed", id: "b2", b: "leaf" }]);
      await storage.publish(project.id);
      // One below alone, whose own is not among what changed.
      db().prepare("UPDATE plugin_tree_b SET name = 'leaf, changed' WHERE id = 'b2'").run();
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(tree()).toEqual([{ a: "one, changed", id: "b1", b: "leaf" }, { a: "one, changed", id: "b2", b: "leaf, changed" }]);
    });

    /** A plugin's one table `plugin_wood_rows`, ticked, with what it held when the folder was written last. */
    async function wood(columns: string, first: string) {
      const bag = await machine({ cacheDir: tmp("cache") });
      const { ctx, storage, project, dir } = bag;
      ctx.db.migrate("wood", [{ version: 1, up: `CREATE TABLE plugin_wood_rows (${columns})` }], {
        tables: { plugin_wood_rows: { project: { via: "id", table: "plugin_wood_rows" }, export: { order: "id" } } }
      });
      const db = () => ctx.db.for(project.id);
      db().exec(first);
      await storage.setExports(project.id, ["wood"]);
      const rows = () => db().prepare("SELECT * FROM plugin_wood_rows ORDER BY id").all();
      const add = (row: Record<string, unknown>) => {
        const state = readArtifact(dir)!;
        const theirs = { ...state, plugins: { ...state.plugins, wood: { plugin_wood_rows: [...state.plugins!.wood!.plugin_wood_rows!, row] } } } as typeof state;
        writeArtifact(dir, { ...theirs, manifest: { ...state.manifest, snapshot: { ...state.manifest.snapshot!, digest: digestState(theirs) } } });
      };
      return { storage, project, db, rows, add };
    }
    const HANGING = "id TEXT PRIMARY KEY, up TEXT REFERENCES plugin_wood_rows(id) ON DELETE CASCADE, name TEXT";

    it("keeps rows that hang on others of their own table", async () => {
      const { storage, project, db, rows } = await wood(HANGING, "INSERT INTO plugin_wood_rows VALUES ('p', NULL, 'p'), ('q', 'p', 'q')");
      db().exec("UPDATE plugin_wood_rows SET name = 'q, changed' WHERE id = 'q'; INSERT INTO plugin_wood_rows VALUES ('a', 'p', 'a')");
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(rows()).toEqual([{ id: "a", up: "p", name: "a" }, { id: "p", up: null, name: "p" }, { id: "q", up: "p", name: "q, changed" }]);
    });

    it("keeps one both sides added under a row changed here", async () => {
      const { storage, project, db, rows, add } = await wood(HANGING, "INSERT INTO plugin_wood_rows VALUES ('p', NULL, 'p')");
      db().exec("UPDATE plugin_wood_rows SET name = 'p, changed'; INSERT INTO plugin_wood_rows VALUES ('q', 'p', 'q')");
      add({ id: "q", up: "p", name: "q" });
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(rows()).toEqual([{ id: "p", up: null, name: "p, changed" }, { id: "q", up: "p", name: "q" }]);
    });

    it("keeps rows that say the same where nothing tells them apart", async () => {
      const { storage, project, db, rows } = await wood("id TEXT, name TEXT", "INSERT INTO plugin_wood_rows VALUES ('a', 'x'), ('a', 'x'), ('b', 'x')");
      db().exec("INSERT INTO plugin_wood_rows VALUES ('b', 'x')");
      await storage.rebuild(project.id);
      expect(rows()).toEqual(["a", "a", "b", "b"].map((id) => ({ id, name: "x" })));
    });

    it("says so and keeps the old cache when that cannot be read", async () => {
      const { ctx, storage, project, db, lines } = await talking();
      db().exec("DROP TABLE plugin_talk_lines; CREATE VIEW plugin_talk_lines AS SELECT 1 AS rowid, id, id AS project_id, abs(-9223372036854775807 - 1) AS body FROM projects");
      const { unkept } = await storage.rebuild(project.id);
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(fs.existsSync(path.join(unkept!.at!, "project.db"))).toBe(true);
      expect(ctx.db.has(project.id)).toBe(true);
      expect(lines()).toEqual({ t1: "one", t2: "two" });
    });
  });

  describe("a rebuild of a cache that is broken", () => {
    const talk = (up: string) => [{ version: 1, up }];
    const tables = { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } };
    const plain = "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)";
    async function talking() {
      const cacheDir = tmp("cache");
      const bag = await machine({ cacheDir });
      const { ctx, storage, items, board, project } = bag;
      const off = ctx.db.migrate("talk", talk(plain), { tables });
      ctx.db.for(project.id).prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t1', ?, 'only here')").run(project.id);
      items.create({ title: "Kept", projectId: project.id, boardId: board.id, by: "human" });
      await storage.setExports(project.id, []);
      await storage.publish(project.id);
      const lines = () => ctx.db.for(project.id).prepare("SELECT body FROM plugin_talk_lines").all();
      const kept = path.join(cacheDir, "kept", project.id);
      return { ...bag, off, lines, kept, cacheDir };
    }
    /** Overwrites the page a table begins on, behind the connection's back. */
    const damage = (ctx: Awaited<ReturnType<typeof machine>>["ctx"], projectId: string, table: string) => {
      const db = ctx.db.for(projectId);
      const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table) as { rootpage: number };
      const size = db.pragma("page_size") as number;
      const file = ctx.db.pathFor(projectId);
      ctx.db.close(projectId);
      const fd = fs.openSync(file, "r+");
      fs.writeSync(fd, Buffer.alloc(size, 0x5a), 0, size, (rootpage - 1) * size);
      fs.closeSync(fd);
      ctx.db.open(projectId);
    };

    /** What SQLite looks in to say whether the table has a row. */
    const ASKED = "sqlite_autoindex_plugin_talk_lines_1";

    it("cures tickets that cannot be read, and carries the conversations over", async () => {
      const { ctx, storage, items, project, lines, kept } = await talking();
      damage(ctx, project.id, "items");
      expect(() => items.list({ projectId: project.id })).toThrow();
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
      expect(lines()).toEqual([{ body: "only here" }]);
      expect(fs.readdirSync(kept)).toEqual([]);
    });

    /** Another machine lets its conversations travel, and its files are here before anything read them. */
    const arrive = (dir: string, projectId: string, rows: [string, string][]) => {
      const state = readArtifact(dir)!;
      const theirs = { ...state, plugins: { ...state.plugins, talk: { plugin_talk_lines: rows.map(([id, body]) => ({ id, project_id: projectId, body })) } } } as typeof state;
      // What this machine wrote last is in it, so a rebuild finds nothing of its own to write out first.
      writeArtifact(dir, { ...theirs, manifest: { ...state.manifest, exports: ["talk"], snapshot: { ...state.manifest.snapshot!, digest: digestState(theirs) } } });
    };

    it("keeps this machine's conversations when another's have just arrived, and theirs stay in the folder", async () => {
      const { storage, project, dir, lines } = await talking();
      arrive(dir, project.id, [["t2", "theirs"]]);
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(lines()).toHaveLength(2);
      expect(lines()).toEqual(expect.arrayContaining([{ body: "only here" }, { body: "theirs" }]));
      // Nobody ticked them here, so the folder keeps theirs alone.
      expect(storage.entry(project.id)).toMatchObject({ exports: [], awaiting: ["talk"] });
      await storage.publish(project.id);
      expect(readArtifact(dir)!.plugins!.talk!.plugin_talk_lines!.map((r) => r.id)).toEqual(["t2"]);
    });

    it("goes by the folder for a conversation both have", async () => {
      const { storage, project, dir, lines } = await talking();
      arrive(dir, project.id, [["t1", "as they have it"]]);
      await storage.rebuild(project.id);
      expect(lines()).toEqual([{ body: "as they have it" }]);
      await storage.publish(project.id);
      expect(readArtifact(dir)!.plugins!.talk!.plugin_talk_lines).toMatchObject([{ body: "as they have it" }]);
    });

    it("keeps the old cache when this machine's conversations cannot be read and another's have just arrived", async () => {
      const { ctx, storage, project, dir } = await talking();
      arrive(dir, project.id, [["t2", "theirs"]]);
      damage(ctx, project.id, "plugin_talk_lines");
      const { unkept } = await storage.rebuild(project.id);
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(unkept?.at && fs.existsSync(path.join(unkept.at, "project.db"))).toBe(true);
    });

    it("cures a project whose own row is gone", async () => {
      const { ctx, storage, items, project, lines } = await talking();
      ctx.db.for(project.id).pragma("foreign_keys = OFF");
      ctx.db.for(project.id).prepare("DELETE FROM projects").run();
      await storage.rebuild(project.id);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
      expect(lines()).toEqual([{ body: "only here" }]);
    });

    it("says which conversations could not be read, and keeps the old cache", async () => {
      const { ctx, storage, items, project, lines, kept } = await talking();
      damage(ctx, project.id, "plugin_talk_lines");
      const { unkept } = await storage.rebuild(project.id);
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(unkept?.at && fs.existsSync(path.join(unkept.at, "project.db"))).toBe(true);
      expect(path.dirname(unkept!.at!)).toBe(kept);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
      expect(lines()).toEqual([]);
      ctx.projects.remove(project.id);
      expect(fs.existsSync(kept)).toBe(false);
    });

    it("rebuilds the project though what only the old cache held does not fit the new one", async () => {
      const { ctx, storage, items, project, off } = await talking();
      off();
      const file = ctx.db.for(project.id);
      ctx.db.migrate("talk", [...talk(plain.replace("body TEXT", "body TEXT, mood TEXT NOT NULL"))], { tables });
      expect(file.prepare("SELECT COUNT(*) AS n FROM plugin_talk_lines").get()).toEqual({ n: 1 });
      const { unkept } = await storage.rebuild(project.id);
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(fs.existsSync(path.join(unkept!.at!, "project.db"))).toBe(true);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
    });

    it("never goes back once the new cache holds, though the old one could not be cleared away", async () => {
      const { ctx, storage, items, board, project, dir, cacheDir } = await talking();
      const real = fs.renameSync;
      const held = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).startsWith(path.join(cacheDir, "kept"))) throw new Error("EBUSY");
        real(from, to);
      });
      await storage.rebuild(project.id);
      expect(fs.existsSync(path.join(cacheDir, "aside", project.id))).toBe(true);
      items.create({ title: "After", projectId: project.id, boardId: board.id, by: "human" });
      const titles = () => items.list({ projectId: project.id }).map((i) => i.title);
      // Nor when another rebuild cannot begin for it.
      await expect(storage.rebuild(project.id)).rejects.toThrow("EBUSY");
      expect(titles()).toContain("After");
      held.mockRestore();
      ctx.db.close(project.id);
      ctx.db.open(project.id);
      expect(titles()).toContain("After");
      await storage.rebuild(project.id);
      expect(titles()).toEqual(expect.arrayContaining(["Kept", "After"]));
      expect(read(dir, "state/items.jsonl")).toMatch(/After/);
      expect(fs.existsSync(path.join(cacheDir, "aside", project.id))).toBe(false);
    });

    for (const [what, table] of [["the record of its edits", "oplog"], ["its tickets", "items"]] as const) {
      it(`cures a cache that opens but is damaged in ${what}, with an edit the folder lacks, and says so`, async () => {
        const { ctx, storage, items, board, project, lines, dir } = await talking();
        items.create({ title: "Lacking", projectId: project.id, boardId: board.id, by: "human" });
        expect(read(dir, "state/items.jsonl")).not.toMatch(/Lacking/);
        damage(ctx, project.id, table);
        const { unkept } = await storage.rebuild(project.id);
        expect(unkept).toMatchObject({ plugins: [], unread: true });
        expect(fs.existsSync(path.join(unkept!.at!, "project.db"))).toBe(true);
        expect(items.list({ projectId: project.id }).map((i) => i.title)).toEqual(["Kept"]);
        expect(lines()).toEqual([{ body: "only here" }]);
        expect((await storage.statusFor(project.id)).state).toBe("synced");
      });
    }

    it("goes on without what folders it left had in common, where that cannot be copied", async () => {
      const { storage, items, project } = await talking();
      const real = fs.cpSync;
      await storage.setFolder(project.id, tmp("next"));
      const held = vi.spyOn(fs, "cpSync").mockImplementation((from, to, opts) => {
        if (path.basename(String(from)) === "left") throw new Error("no room");
        real(from, to, opts);
      });
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
      expect(held.mock.calls.some(([from]) => path.basename(String(from)) === "left")).toBe(true);
      held.mockRestore();
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toEqual(["Kept"]);
    });

    it("lets a cache that was kept go after its time", async () => {
      const { ctx, project, kept } = await talking();
      const day = 86_400_000;
      const [old, young] = [Date.now() - 31 * day, Date.now() - day].map((at) => path.join(kept, String(at)));
      const other = path.join(kept, "2023");
      for (const at of [old!, young!, other]) fs.mkdirSync(at, { recursive: true });
      ctx.db.close(project.id);
      ctx.db.open(project.id);
      expect([old!, young!, other].map((at) => fs.existsSync(at))).toEqual([false, true, true]);
    });

    it("waits for a plugin that is switched off, unless the cache cannot say what it has there; then it tells, and keeps that cache", async () => {
      const { ctx, storage, project, off } = await talking();
      off();
      await expect(storage.rebuild(project.id)).rejects.toThrow(/talk.*is off/);
      damage(ctx, project.id, ASKED);
      const { unkept } = await storage.rebuild(project.id);
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(fs.existsSync(path.join(unkept!.at!, "project.db"))).toBe(true);
    });

    it("keeps in the folder what a switched off plugin has there, though stopped right after the new cache holds", async () => {
      const { ctx, hub, storage, project, dir, off } = await talking();
      await storage.setExports(project.id, ["talk"]);
      off();
      damage(ctx, project.id, ASKED);
      const real = hub.catalog.patchProject.bind(hub.catalog);
      // As the catalog is left by a stop there: nothing said once the old cache is out of use.
      const stopped = vi.spyOn(hub.catalog, "patchProject").mockImplementation((id, patch) => ("lastPublishedDigest" in patch ? null : real(id, patch)));
      await storage.rebuild(project.id);
      stopped.mockRestore();
      expect(hub.catalog.project(project.id)?.unimported).toEqual(["talk"]);
      ctx.db.migrate("talk", talk(plain), { tables });
      await storage.publish(project.id);
      expect(read(dir, "plugins/talk/plugin_talk_lines.jsonl")).toMatch(/only here/);
      expect(ctx.db.for(project.id).prepare("SELECT body FROM plugin_talk_lines").all()).toEqual([{ body: "only here" }]);
    });

    it("says nothing is left to take in when it goes back to the old cache", async () => {
      const { ctx, hub, storage, project, off } = await talking();
      await storage.setExports(project.id, ["talk"]);
      off();
      damage(ctx, project.id, ASKED);
      const real = fs.writeFileSync;
      const held = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...rest) => {
        if (String(file).endsWith("superseded")) throw new Error("no room");
        real(file, ...rest);
      });
      await expect(storage.rebuild(project.id)).rejects.toThrow("no room");
      held.mockRestore();
      expect(hub.catalog.project(project.id)?.unimported).toEqual([]);
      expect(ctx.db.has(project.id)).toBe(true);
    });

    it("goes back to the old cache when the folder cannot be brought in, also after a crash", async () => {
      const { ctx, storage, items, project, lines, cacheDir } = await talking();
      const oplog = vi.spyOn(ctx.oplog, "importForeign").mockImplementation(() => {
        throw new Error("no room");
      });
      await expect(storage.rebuild(project.id)).rejects.toThrow("no room");
      oplog.mockRestore();
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
      expect(lines()).toEqual([{ body: "only here" }]);

      // As a crash leaves it: the old cache aside, a new and empty one in its place.
      ctx.db.close(project.id);
      fs.mkdirSync(path.join(cacheDir, "aside"), { recursive: true });
      fs.renameSync(path.join(cacheDir, "projects", project.id), path.join(cacheDir, "aside", project.id));
      fs.mkdirSync(path.join(cacheDir, "projects", project.id));
      ctx.db.open(project.id);
      expect(lines()).toEqual([{ body: "only here" }]);
      expect(fs.existsSync(path.join(cacheDir, "aside", project.id))).toBe(false);
      expect((await storage.rebuild(project.id)).unkept).toBeUndefined();
    });

    it("does not take a half-made cache for the good one when it cannot be deleted", async () => {
      const { ctx, storage, project, lines, cacheDir } = await talking();
      const live = path.join(cacheDir, "projects", project.id);
      const real = fs.rmSync;
      const held = vi.spyOn(fs, "rmSync").mockImplementation((at, opts) => {
        if (at !== live) return real(at, opts);
        // As Windows leaves it when something holds the database.
        for (const name of fs.readdirSync(live)) if (name !== "project.db") real(path.join(live, name), { recursive: true });
        throw new Error("EBUSY");
      });
      const oplog = vi.spyOn(ctx.oplog, "importForeign").mockImplementation(() => {
        throw new Error("no room");
      });
      await expect(storage.rebuild(project.id)).rejects.toThrow("no room");
      oplog.mockRestore();
      expect(() => ctx.db.open(project.id)).toThrow("EBUSY");
      // Nor may another rebuild put the good one away.
      await expect(storage.rebuild(project.id)).rejects.toThrow("EBUSY");
      held.mockRestore();
      ctx.db.open(project.id);
      expect(lines()).toEqual([{ body: "only here" }]);
    });

    it("reads the folder, not an old cache left behind, when the one in use is gone", async () => {
      const { ctx, storage, items, board, project, dir, cacheDir } = await talking();
      const real = fs.renameSync;
      const held = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).startsWith(path.join(cacheDir, "kept"))) throw new Error("EBUSY");
        real(from, to);
      });
      await storage.rebuild(project.id);
      held.mockRestore();
      items.create({ title: "Newer", projectId: project.id, boardId: board.id, by: "human" });
      await storage.publish(project.id);
      ctx.db.close(project.id);
      fs.rmSync(path.join(cacheDir, "projects", project.id), { recursive: true });
      ctx.db.open(project.id);
      expect(items.list({ projectId: project.id })).toEqual([]);
      await storage.reconcile(project.id).catch(() => {});
      expect(read(dir, "state/items.jsonl")).toMatch(/Newer/);
      await storage.rebuild(project.id);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Newer");
    });

    it("finishes though the catalog cannot be written, and keeps logging new edits", async () => {
      const { ctx, hub, storage, items, board, project, dir, off } = await talking();
      off();
      damage(ctx, project.id, ASKED);
      const log = path.join(dir, ARTIFACT_DIR, "log");
      const files = (fs.readdirSync(log, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(log, f));
      for (const f of files) fs.writeFileSync(f, `${fs.readFileSync(f, "utf8").trim().split("\n").pop()}\n`);
      const heard = vi.fn();
      ctx.on("storage/imported", heard);
      const real = hub.catalog.patchProject.bind(hub.catalog);
      const full = vi.spyOn(hub.catalog, "patchProject").mockImplementation((id, patch) => {
        real(id, patch);
        throw new Error("ENOSPC");
      });
      const { unkept } = await storage.rebuild(project.id);
      full.mockRestore();
      expect(unkept?.plugins).toEqual(["talk"]);
      expect(heard).toHaveBeenCalledWith(project.id);
      items.create({ title: "Logged", projectId: project.id, boardId: board.id, by: "human" });
      expect(files.some((f) => /Logged/.test(fs.readFileSync(f, "utf8")))).toBe(true);
    });

    it("puts the count of logged edits right on the next start when a rebuild was cut short before the catalog heard", async () => {
      const { ctx, hub, items, board, project } = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache") });
      const start = async () => {
        const fiber = await ctx.plugin(Storage, QUIET);
        await settle();
        await ctx.storage.ready;
        return fiber;
      };
      const first = await start();
      await ctx.storage.publish(project.id);
      await first.dispose();
      hub.catalog.patchProject(project.id, { lastLoggedSeq: 999 });
      await start();
      items.create({ title: "Logged", projectId: project.id, boardId: board.id, by: "human" });
      expect(readLogs(hub.catalog.project(project.id)!.dir!).flatMap((l) => l.ops).some((op) => JSON.stringify(op).includes("Logged"))).toBe(true);
    });

    it("cures a cache that cannot be opened at all, keeps it, and says edits may be in it", async () => {
      const { ctx, storage, items, project, cacheDir } = await talking();
      const file = path.join(cacheDir, "projects", project.id, "project.db");
      ctx.db.close(project.id);
      for (const side of ["-wal", "-shm"]) fs.rmSync(file + side, { force: true });
      fs.writeFileSync(file, "garbage ".repeat(1000));
      expect(() => ctx.db.open(project.id)).toThrow(/not a database/);
      expect(await storage.statusFor(project.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/not a database/) });
      const { unkept, state } = await storage.rebuild(project.id);
      expect(unkept).toMatchObject({ plugins: ["talk"], unread: true });
      expect(fs.readFileSync(path.join(unkept!.at!, "project.db"), "utf8")).toMatch(/^garbage/);
      expect(state).toBe("synced");
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Kept");
    });

    it("does not give up a cache that only cannot be opened just now", async () => {
      const { ctx, storage, project, lines, kept } = await talking();
      ctx.db.close(project.id);
      const barred = vi.spyOn(ctx.db, "open").mockImplementation(() => {
        throw Object.assign(new Error("unable to open database file"), { code: "SQLITE_CANTOPEN" });
      });
      await expect(storage.rebuild(project.id)).rejects.toThrow("unable to open");
      barred.mockRestore();
      expect(fs.existsSync(kept)).toBe(false);
      ctx.db.open(project.id);
      expect(lines()).toEqual([{ body: "only here" }]);
    });

    it("leaves the cache in use when a project's old one is held while it is removed", async () => {
      const { ctx, storage, items, board, project, cacheDir } = await talking();
      const [move, drop] = [fs.renameSync, fs.rmSync];
      const old = path.join(cacheDir, "aside", project.id);
      const stuck = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).startsWith(path.join(cacheDir, "kept"))) throw new Error("EBUSY");
        move(from, to);
      });
      await storage.rebuild(project.id);
      stuck.mockRestore();
      items.create({ title: "Newer", projectId: project.id, boardId: board.id, by: "human" });
      const held = vi.spyOn(fs, "rmSync").mockImplementation((at, opts) => {
        if (at === path.join(old, "project.db")) throw new Error("EBUSY");
        drop(at, opts);
      });
      expect(() => ctx.db.remove(project.id)).toThrow("EBUSY");
      held.mockRestore();
      ctx.db.open(project.id);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Newer");
      // Nor when it is stopped further on, the old one's database and mark already gone.
      fs.rmSync(path.join(old, "project.db"), { force: true });
      fs.rmSync(path.join(old, "superseded"), { force: true });
      fs.mkdirSync(path.join(old, "published"), { recursive: true });
      ctx.db.close(project.id);
      ctx.db.open(project.id);
      expect(items.list({ projectId: project.id }).map((i) => i.title)).toContain("Newer");
      expect(fs.existsSync(old)).toBe(false);
    });
  });

  it("refuses a folder whose project id leads out of the cache, and one that differs from a project here in case only", async () => {
    const cacheDir = path.join(tmp("app"), "cache");
    const { ctx, storage, db, project } = await machine({ cacheDir });
    const victim = path.join(path.dirname(cacheDir), "victim");
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "thesis.txt"), "mine");
    const from = (id: string) => {
      const state = exportState(db, project.id);
      state.manifest.project = { ...state.manifest.project, id };
      const dir = tmp("theirs");
      writeArtifact(dir, state);
      return dir;
    };
    for (const id of ["../../victim", "..", ".", "", "a/b", "a\\b", victim]) await expect(storage.attach(from(id))).rejects.toThrow(/is not an id Tomrade gives a project/);
    for (const id of ["../../victim", ".."]) {
      expect(() => ctx.db.open(id)).toThrow(/names no cache folder of its own/);
      expect(() => ctx.db.remove(id)).toThrow(/names no cache folder of its own/);
    }
    expect(fs.readFileSync(path.join(victim, "thesis.txt"), "utf8")).toBe("mine");
    await expect(storage.attach(from(project.id.toUpperCase()))).rejects.toThrow(/is not an id Tomrade gives a project/);
  });

  it("names what a first push would take along from the folder, and leaves out what is Tomrade's or ignored", async () => {
    const { storage, project, dir } = await machine();
    expect(await storage.setupCheck(project.id)).toEqual({ others: [], heldPrivate: false, back: [], branch: null, refused: null });
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
    fs.writeFileSync(path.join(dir, "taxes.txt"), "");
    fs.mkdirSync(path.join(dir, "node_modules"));
    execFileSync("git", ["init", "-q", path.join(dir, "code")]);
    fs.writeFileSync(path.join(dir, "code", "main.c"), "");
    // Git takes neither for a repository, so what is in them would be committed.
    fs.mkdirSync(path.join(dir, "husk", ".git"), { recursive: true });
    fs.writeFileSync(path.join(dir, "husk", ".env"), "");
    fs.mkdirSync(path.join(dir, "worktree"));
    fs.writeFileSync(path.join(dir, "worktree", ".git"), "gitdir: /gone/.git/worktrees/x\n");
    fs.writeFileSync(path.join(dir, "worktree", ".env"), "");
    fs.writeFileSync(path.join(dir, "node_modules", "x.js"), "");
    fs.writeFileSync(path.join(dir, "keep"), "");
    fs.writeFileSync(path.join(dir, "secrets"), "a file, where only a folder is ignored");
    fs.appendFileSync(path.join(dir, ".gitignore"), "node_modules/\nsecrets/\nkeep\n!keep\n");
    expect((await storage.setupCheck(project.id)).others).toEqual([".env", "husk", "keep", "secrets", "taxes.txt", "worktree"]);
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
  });

  it("names the data of a plugin that is not loaded among what a first push would take along", async () => {
    const { ctx, storage, db, project, dir } = await machine();
    const off = ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
    });
    db.prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t1', ?, 'private')").run(project.id);
    await storage.setExports(project.id, ["talk"]);
    expect((await storage.setupCheck(project.id)).others).toEqual([]);
    off();
    expect((await storage.setupCheck(project.id)).others).toEqual([".tomrade/plugins/talk"]);
    // Gone from the folder, but not from the history that would be pushed.
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "in");
    fs.rmSync(path.join(dir, ARTIFACT_DIR, "plugins"), { recursive: true });
    git("commit", "-qam", "out");
    execFileSync("git", ["config", "tomrade.project", project.id], { cwd: dir });
    execFileSync("git", ["config", "tomrade.folder", fs.realpathSync(dir)], { cwd: dir });
    ctx.hub.catalog.patchProject(project.id, { git: "dedicated" });
    vi.spyOn(storage, "loadPublished").mockReturnValue(null);
    expect((await storage.setupCheck(project.id)).others).toEqual([".tomrade/plugins/talk"]);
  });

  it("names what claiming the folder's repository would push, its history and what was ticked before included", async () => {
    const { ctx, storage, project } = await machine();
    ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
    });
    await storage.setExports(project.id, ["talk"]);
    const dir = tmp("theirs");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir });
    git("init", "-q");
    fs.writeFileSync(path.join(dir, ".env"), "SECRET=1");
    git("add", "-A");
    git("commit", "-qm", "in");
    fs.rmSync(path.join(dir, ".env"));
    git("commit", "-qam", "out");
    fs.writeFileSync(path.join(dir, "notes.txt"), "");
    await storage.setFolder(project.id, dir);
    expect(await storage.info(project.id)).toMatchObject({ git: "shared", claimable: true, exports: [] });
    expect(await storage.setupCheck(project.id)).toMatchObject({ others: [".env", "notes.txt"], back: ["talk"] });
    expect((await storage.claim(project.id)).exports).toEqual(["talk"]);
    expect((await storage.setupCheck(project.id)).back).toEqual([]);
  });

  it("reads a folder whose list of what travels is no list", async () => {
    const { hub, storage, project, dir } = await machine();
    await storage.publish(project.id);
    const file = path.join(dir, ARTIFACT_DIR, "project.json");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    for (const exports of ["talk", { talk: true }, 7, null]) {
      fs.writeFileSync(file, JSON.stringify({ ...manifest, exports, project: { ...(manifest.project as object), name: `Named ${JSON.stringify(exports)}` } }));
      await storage.refresh(project.id);
      expect((await storage.statusFor(project.id)).state, String(exports)).not.toBe("error");
      expect(hub.catalog.project(project.id)?.exports).toEqual([]);
    }
  });

  it("writes this machine's unpublished edits to the folder before rebuilding, so none is lost", async () => {
    const { ctx, storage, items, board, project, dir } = await machine({ cacheDir: tmp("cache") });
    const a = items.create({ title: "Published", projectId: project.id, boardId: board.id, by: "human" });
    await storage.publish(project.id);
    // Up to snapshotMaxMs of edits sit in the log alone; the quiet timers here never fire.
    items.update(project.id, a.id, { status: "doing" }, "human");
    const b = items.create({ title: "Unpublished", projectId: project.id, boardId: board.id, by: "human" });
    expect(read(dir, "state/items.jsonl")).not.toMatch(/Unpublished/);
    await storage.rebuild(project.id);
    expect(items.get(project.id, a.id)?.status).toBe("doing");
    expect(items.get(project.id, b.id)?.title).toBe("Unpublished");
    expect(read(dir, "state/items.jsonl")).toMatch(/Unpublished/);
    expect(ctx.oplog.historyFor(project.id, "item", a.id).map((e) => e.op)).toEqual(["update", "create"]);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
  });

  it("refuses to rebuild while the folder cannot take the unpublished edits, and keeps the cache", async () => {
    const { storage, items, board, project, dir } = await machine({ cacheDir: tmp("cache") });
    await storage.publish(project.id);
    const a = items.create({ title: "Kept in the cache", projectId: project.id, boardId: board.id, by: "human" });
    const manifestFile = path.join(dir, ARTIFACT_DIR, "project.json");
    const manifest = fs.readFileSync(manifestFile, "utf8");
    fs.writeFileSync(manifestFile, "<<<<<<< HEAD\n" + manifest);
    await expect(storage.rebuild(project.id)).rejects.toThrow(/edits the folder does not hold yet — .*conflict markers/);
    expect(items.get(project.id, a.id)?.title).toBe("Kept in the cache");
    expect(fs.readFileSync(manifestFile, "utf8")).toMatch(/^<<<<<<< HEAD/);
    fs.writeFileSync(manifestFile, manifest);
    await storage.rebuild(project.id);
    expect(items.get(project.id, a.id)?.title).toBe("Kept in the cache");
    expect(read(dir, "state/items.jsonl")).toMatch(/Kept in the cache/);
  });

  it("leaves the Hub folder untouched while its manifest cannot be read, and says why", async () => {
    const { storage, hubDir } = await machine();
    const manifestFile = path.join(hubDir, "hub.json");
    const ignoreFile = path.join(hubDir, ".gitignore");
    expect(JSON.parse(fs.readFileSync(manifestFile, "utf8")).v).toBe(1);
    const ignore = fs.readFileSync(ignoreFile, "utf8");
    fs.writeFileSync(manifestFile, "{ not json");
    fs.rmSync(ignoreFile);
    expect(await storage.writeHub()).toBeNull();
    expect(fs.readFileSync(manifestFile, "utf8")).toBe("{ not json");
    expect(fs.existsSync(ignoreFile)).toBe(false);
    expect(await storage.hubStatus()).toMatchObject({ state: "error", detail: expect.stringContaining("hub.json could not be read") });
    expect(storage.hubManifest()).toBeNull();
    // Valid JSON of the wrong shape is no better.
    const odd = JSON.stringify({ v: 1, projects: "none" });
    fs.writeFileSync(manifestFile, odd);
    expect(await storage.writeHub()).toBeNull();
    expect(fs.readFileSync(manifestFile, "utf8")).toBe(odd);
    // Repaired, it is written again — with the other machine's project kept.
    fs.writeFileSync(manifestFile, JSON.stringify({ v: 1, projects: [{ id: "elsewhere", name: "Other machine's", keyPrefix: "OTH", remote: null, hint: null, updatedAt: 1 }], repos: [], removed: [] }));
    expect((await storage.writeHub())?.projects.map((p) => p.id)).toContain("elsewhere");
    expect(fs.readFileSync(ignoreFile, "utf8")).toBe(ignore);
    expect((await storage.hubStatus()).state).toBe("local");
  });

  it("names where a project was last seen without its branch, and takes a record whose keys came back reordered as the same", () => {
    const entry = { id: "p", name: "P", keyPrefix: "P", git: "shared", remote: null } as unknown as Parameters<typeof hubProjectOf>[0];
    const seen = hubProjectOf(entry, { url: "github.com/acme/app", branch: "tom-1/a-ticket" }, 1);
    expect(seen.hint).toBe("github.com/acme/app");
    expect(hubProjectOf(entry, { url: "github.com/acme/app", branch: "main" }, 2)).toEqual({ ...seen, updatedAt: 2 });
    // In a person's repository it says neither more nor less of the remote than the Hub does.
    const remote = { provider: "git", config: { remote: "github.com/acme/tickets" } };
    const theirs = { ...entry, remote } as typeof entry;
    expect(hubProjectOf(theirs, null, 1).remote).toBeNull();
    expect(hubProjectOf(theirs, null, 1, remote).remote).toEqual(remote);
    expect(hubProjectOf(entry, null, 1, remote).remote).toBeNull();
    const reordered = { updatedAt: 9, hint: seen.hint, keyPrefix: "P", remote: null, name: "P", id: "p" };
    expect(sameHubProject(seen, reordered)).toBe(true);
    expect(sameHubProject(seen, { ...reordered, name: "Q" })).toBe(false);
  });

  it("removing a project keeps its folder unless asked", async () => {
    const { projects, dir } = await machine();
    const kept = projects.create({ name: "Kept" });
    const gone = projects.create({ name: "Gone" });
    await settle();
    await new Promise((r) => setTimeout(r, 50));
    const keptDir = projects.get(kept.id) && (await import("@tomradex/hub")).Catalog ? path.join(path.dirname(dir), "kept") : null;
    expect(keptDir && fs.existsSync(path.join(keptDir, ARTIFACT_DIR, "project.json"))).toBe(true);
    const goneDir = path.join(path.dirname(dir), "gone");
    expect(fs.existsSync(path.join(goneDir, ARTIFACT_DIR, "project.json"))).toBe(true);
    projects.remove(kept.id);
    projects.remove(gone.id, { deleteFolder: true });
    expect(fs.existsSync(path.join(keptDir!, ARTIFACT_DIR, "project.json"))).toBe(true);
    expect(fs.existsSync(goneDir)).toBe(false);
  });

  it("refuses a provider that puts a secret in its per-project config", async () => {
    const { storage } = await machine();
    expect(() =>
      storage.register({
        id: "leaky",
        title: "Leaky",
        configSchema: z.object({ token: z.string().meta({ format: "password" }) }),
        defaults: { token: "" },
        toRemote: () => ({ url: "", branch: "main" })
      })
    ).toThrow(/secret/);
  });

  it("keeps a plugin's tables while the plugin is not loaded, and gives it what it missed when it is", async () => {
    const { ctx, storage, project, dir } = await machine();
    // A plugin that loads after storage — as most do, early in a launch — or is switched off.
    const notes = {
      name: "demo-notes",
      inject: ["db"],
      apply(c: Context) {
        c.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
          tables: { plugin_demo_notes: { project: "project_id", export: { order: "id", always: true } } }
        });
      }
    };
    const rows = () => ctx.db.for(project.id).prepare("SELECT id, body FROM plugin_demo_notes ORDER BY id").all();
    let fiber = ctx.plugin(notes);
    await settle();
    ctx.db.for(project.id).prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, 'mine')").run(project.id);
    await storage.publish(project.id);
    const file = path.join(dir, ARTIFACT_DIR, "plugins", "demo", "plugin_demo_notes.jsonl");
    const published = fs.readFileSync(file, "utf8");
    expect(published).toContain("mine");

    // Not loaded: its silence is not a deletion, so there is nothing to publish and nothing goes.
    await fiber.dispose();
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    await storage.publish(project.id);
    expect(fs.readFileSync(file, "utf8")).toBe(published);

    // Someone else adds a note while it is off here: it is taken in and not published back over.
    const theirs = readArtifact(dir)!;
    theirs.plugins.demo.plugin_demo_notes.push({ id: "n2", project_id: project.id, body: "theirs" });
    theirs.manifest.snapshot!.digest = digestState(theirs);
    writeArtifact(dir, theirs);
    await storage.refresh(project.id);
    expect(ctx.hub.catalog.project(project.id)?.unimported).toEqual(["demo"]);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    await storage.publish(project.id);
    expect(fs.readFileSync(file, "utf8")).toContain("theirs");

    // Back on, it starts from the folder's rows, not the ones it left in the cache.
    fiber = ctx.plugin(notes);
    await settle();
    expect(rows()).toEqual([{ id: "n1", body: "mine" }, { id: "n2", body: "theirs" }]);
    expect(ctx.hub.catalog.project(project.id)?.unimported).toEqual([]);
    expect((await storage.statusFor(project.id)).state).toBe("synced");
    await storage.publish(project.id);
    expect(fs.readFileSync(file, "utf8")).toContain("theirs");
    await fiber.dispose();
  });

  it("merges around a plugin that is not loaded: our issue and their note both survive", async () => {
    const { ctx, storage, project, board, items, dir } = await machine();
    const fiber = ctx.plugin({
      name: "demo-notes",
      inject: ["db"],
      apply(c: Context) {
        c.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
          tables: { plugin_demo_notes: { project: "project_id", export: { order: "id", always: true } } }
        });
      }
    });
    await settle();
    ctx.db.for(project.id).prepare("INSERT INTO plugin_demo_notes (id, project_id, body) VALUES ('n1', ?, 'mine')").run(project.id);
    await storage.publish(project.id);
    await fiber.dispose();

    items.create({ title: "Ours", projectId: project.id, boardId: board.id, by: "human" });
    const theirs = readArtifact(dir)!;
    theirs.plugins.demo.plugin_demo_notes.push({ id: "n2", project_id: project.id, body: "theirs" });
    theirs.manifest.snapshot!.digest = digestState(theirs);
    writeArtifact(dir, theirs);
    expect((await storage.statusFor(project.id)).state).toBe("diverged");
    await storage.refresh(project.id);
    await storage.publish(project.id);
    expect(read(dir, "state/items.jsonl")).toContain("Ours");
    expect(read(dir, path.join("plugins", "demo", "plugin_demo_notes.jsonl"))).toContain("theirs");
  });

  it("describes what can travel and what does", async () => {
    const { ctx, storage, project, dir } = await machine();
    ctx.db.migrate("demo", [{ version: 1, up: "CREATE TABLE plugin_demo_notes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL)" }], {
      tables: { plugin_demo_notes: { project: "project_id", export: { order: "id" } } }
    });
    ctx.db.migrate("pin", [{ version: 1, up: "CREATE TABLE plugin_pin_binding (project_id TEXT PRIMARY KEY, url TEXT NOT NULL)" }], {
      tables: { plugin_pin_binding: { project: "project_id", export: { order: "project_id", always: true } } }
    });
    ctx.db.for(project.id).prepare("INSERT INTO plugin_pin_binding (project_id, url) VALUES (?, 'git@example.com:docs.git')").run(project.id);
    let info = await storage.info(project.id);
    // The binding is not a choice, so it is not listed.
    expect(info.exportable).toEqual([{ namespace: "demo", tables: ["plugin_demo_notes"], private: false, asks: false }]);
    info = await storage.setExports(project.id, ["demo", "unknown", "pin"]);
    expect(info.exports).toEqual(["demo"]);
    expect(JSON.parse(read(dir, "project.json")).exports).toEqual(["demo"]);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "plugins", "demo", "plugin_demo_notes.jsonl"))).toBe(true);
    await storage.setExports(project.id, []);
    expect(fs.existsSync(path.join(dir, ARTIFACT_DIR, "plugins", "demo"))).toBe(false);
    // …and travels with nothing ticked at all.
    expect(read(dir, path.join("plugins", "pin", "plugin_pin_binding.jsonl"))).toContain("git@example.com:docs.git");
  });
});
