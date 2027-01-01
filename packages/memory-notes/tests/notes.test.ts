import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { STORE_CHECKS, sampleEntry } from "@tomradex/memory/store-contract";
import { NotesStore } from "@tomradex/memory-notes";

const scope = { layer: "personal" } as const;
const folder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-notes-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const put = (id: string, over = {}) => ({ op: "put" as const, entry: sampleEntry(id, { body: "", ...over }), expected: null });

vi.setConfig({ testTimeout: 30_000 });

describe("notes in a folder", () => {
  for (const check of STORE_CHECKS) it(check.name, () => check.run(async () => {
    const dir = folder();
    return { store: await NotesStore.open(dir), scope, again: () => NotesStore.open(dir) };
  }));

  it("is a note a person reads, named by what it says, and only they can read it", async () => {
    const dir = folder();
    await (await NotesStore.open(dir)).commit(scope, [put("0a1b", { title: "始终用中文回复我: always" })]);
    expect(fs.readdirSync(dir)).toEqual(["始终用中文回复我 always 0a1b.md"]);
    const file = path.join(dir, fs.readdirSync(dir)[0]!);
    expect(fs.readFileSync(file, "utf8")).toMatch(/^---\ntomrade-memory: 1\nid: 0a1b\nkind: rule\n[\s\S]*\n---\n始终用中文回复我: always\n$/);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves other notes alone, and names those of ours that do not read", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a")]);
    const [mine] = fs.readdirSync(dir);
    fs.writeFileSync(path.join(dir, "Diary.md"), "---\ntags: [x]\n---\nDear diary");
    fs.copyFileSync(path.join(dir, mine!), path.join(dir, `z ${mine}`));
    fs.writeFileSync(path.join(dir, "Broken.md"), "---\ntomrade-memory: 1\nid: [\n---\nx");
    fs.writeFileSync(path.join(dir, "Later.md"), "---\ntomrade-memory: 2\nid: q\n---\nx");
    if (process.platform !== "win32") fs.symlinkSync(path.join(dir, mine!), path.join(dir, "Link.md"));
    const { entries, unreadable } = await store.load(scope);
    expect(entries.map(({ id }) => id)).toEqual(["a"]);
    expect(unreadable.map(({ at }) => at)).toEqual(["Broken.md", "Later.md", `z ${mine}`]);
    expect(fs.readFileSync(path.join(dir, "Diary.md"), "utf8")).toContain("Dear diary");
  });

  it("reads a note an editor saved its own way as the same", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a", { meta: { projects: ["p1", "p2"], offered: null } })]);
    const [before] = (await store.load(scope)).entries;
    const file = path.join(dir, fs.readdirSync(dir)[0]!);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("id: a", 'id: "a"').replace("- p1", '- "p1"').replaceAll("\n", "\r\n"));
    expect((await store.load(scope)).entries).toEqual([before]);
  });

  it("says that a folder is gone, not that it is empty", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    fs.rmSync(dir, { recursive: true });
    await expect(store.load(scope)).rejects.toThrow("is not there");
    await expect(NotesStore.open(dir)).rejects.toThrow("is not there");
    await expect(NotesStore.open("")).rejects.toThrow("no folder was picked");
  });

  it("never writes over a note of the person's that has the name", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "Title of a a.md"), "my own words");
    await (await NotesStore.open(dir)).commit(scope, [put("a"), put("a_", { title: "Same" }), put("a/", { title: "Same" })]);
    expect(fs.readFileSync(path.join(dir, "Title of a a.md"), "utf8")).toBe("my own words");
    expect(fs.readdirSync(dir).sort()).toEqual(["Same (2) a_.md", "Same a_.md", "Title of a (2) a.md", "Title of a a.md"]);
    expect((await (await NotesStore.open(dir)).load(scope)).entries).toHaveLength(3);
  });

  it("keeps the person's properties and the name they gave, and else is named by what it says", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a", { title: "Use tabs" }), put("b", { title: "Small steps" })]);
    const file = path.join(dir, "Use tabs a.md");
    fs.writeFileSync(path.join(dir, "Mine.md"), fs.readFileSync(file, "utf8").replace("---\n", "---\ntags:\n  - style\n").replace("---\nUse", "---\n\n\nUse"));
    fs.rmSync(file);
    const { entries } = await store.load(scope);
    expect(entries.map(({ title }) => title)).toEqual(["Use tabs", "Small steps"]);
    await store.commit(scope, entries.map(({ rev, ...entry }) => ({ op: "put" as const, entry: { ...entry, title: `${entry.title} always` }, expected: rev })));
    expect(fs.readdirSync(dir).sort()).toEqual(["Mine.md", "Small steps always b.md"]);
    expect(fs.readFileSync(path.join(dir, "Mine.md"), "utf8")).toMatch(/tags:\n {2}- style\n[\s\S]*Use tabs always/);
  });

  it("goes on with its own note beside a sync program's copy, and deletes one that says the same with it", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a", { title: "Use tabs" })]);
    const text = fs.readFileSync(path.join(dir, "Use tabs a.md"), "utf8");
    fs.writeFileSync(path.join(dir, "Use tabs a (conflicted copy).md"), text);
    fs.writeFileSync(path.join(dir, "Use tabs a 1.md"), text.replace("Use tabs", "My own new thought"));
    const { entries, unreadable } = await store.load(scope);
    expect(entries.map(({ title }) => title)).toEqual(["Use tabs"]);
    expect(unreadable.map(({ at }) => at)).toEqual(["Use tabs a (conflicted copy).md", "Use tabs a 1.md"]);
    await store.commit(scope, [{ op: "remove", id: "a", expected: entries[0]!.rev }]);
    expect((await store.load(scope)).entries.map(({ title }) => title)).toEqual(["My own new thought"]);
  });

  it("leaves the person's properties as they wrote them, and reads past blanks", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a", { title: "Use tabs" })]);
    const file = path.join(dir, "Use tabs a.md");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("---\nUse tabs", "version: 1.10 # mine\nlong: 12345678901234567890\n---\nUse tabs  "));
    const [{ rev, ...entry }] = (await store.load(scope)).entries as [Stored];
    expect(entry.title).toBe("Use tabs");
    await store.commit(scope, [{ op: "put", entry: { ...entry, title: "Use tabs now" }, expected: rev }]);
    expect(fs.readFileSync(path.join(dir, "Use tabs now a.md"), "utf8")).toMatch(/version: 1\.10 # mine\nlong: 12345678901234567890\n/);
  });

  it("refuses properties that take long to read, and stops when nobody waits any more", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "Many.md"), `---\ntomrade-memory: 1\n${Array.from({ length: 2000 }, (_, i) => `k${i}: 1`).join("\n")}\n---\nText`);
    const store = await NotesStore.open(dir);
    expect((await store.load(scope)).unreadable).toEqual([{ at: "Many.md", why: "its properties are too long" }]);
    await expect(store.load(scope, AbortSignal.abort())).rejects.toThrow();
  });

  it("says that a note of ours grew too long, and clears what a cut-off commit left", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "Big.md"), `---\ntomrade-memory: 1\n---\n${"x".repeat(70_000)}`);
    fs.writeFileSync(path.join(dir, "Essay.md"), "x".repeat(70_000));
    const [old, fresh] = [path.join(dir, ".tomrade-0123456789ab.part"), path.join(dir, ".tomrade-ba9876543210.part")];
    for (const half of [old, fresh]) fs.writeFileSync(half, "");
    fs.utimesSync(old, 1, 1);
    expect((await (await NotesStore.open(dir)).load(scope)).unreadable.map(({ at }) => at)).toEqual(["Big.md"]);
    expect([old, fresh].map((half) => fs.existsSync(half))).toEqual([false, true]);
  });

  it("puts everything back when a commit cannot be finished", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a"), put("b", { order: 2 })]);
    const [a, b] = (await store.load(scope)).entries;
    const before = fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")]);
    const bad = { ...b!, title: "two\nlines" };
    await expect(store.commit(scope, [{ op: "remove", id: "a", expected: a!.rev }, { op: "put", entry: bad, expected: b!.rev }])).rejects.toThrow("one line");
    expect(fs.readdirSync(dir).map((name) => [name, fs.readFileSync(path.join(dir, name), "utf8")])).toEqual(before);
  });

  it("does nothing for who gave up on it", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await expect(store.commit(scope, [put("a")], AbortSignal.abort())).rejects.toThrow();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("keeps the old name where the old file will not go", async () => {
    const dir = folder();
    const store = await NotesStore.open(dir);
    await store.commit(scope, [put("a", { title: "Use tabs" })]);
    const [old] = (await store.load(scope)).entries;
    const rm = vi.spyOn(fs.promises, "rm");
    rm.mockImplementationOnce(async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); });
    const { rev, ...entry } = old!;
    expect(await store.commit(scope, [{ op: "put", entry: { ...entry, title: "Use spaces" }, expected: rev }])).toMatchObject({ ok: true });
    rm.mockRestore();
    expect(fs.readdirSync(dir)).toEqual(["Use tabs a.md"]);
    expect((await store.load(scope)).entries.map(({ title }) => title)).toEqual(["Use spaces"]);
  });

  it("notices that its folder became a repository, or a link into one that is synced", async () => {
    const dir = folder();
    const [plain, synced] = [path.join(dir, "plain"), path.join(dir, "Dropbox")];
    for (const one of [plain, synced]) fs.mkdirSync(one);
    const store = await NotesStore.open(plain);
    expect(store.info.remote).toBe(false);
    fs.mkdirSync(path.join(plain, ".git"));
    await store.load(scope);
    expect(store.info.remote).toBe(true);
    fs.rmSync(plain, { recursive: true });
    fs.symlinkSync(synced, plain);
    await store.load(scope);
    expect(store.info.remote).toBe(true);
  });

  it("knows a folder that is copied elsewhere", async () => {
    const dir = folder();
    expect((await NotesStore.open(dir)).info.remote).toBe(false);
    fs.mkdirSync(path.join(dir, ".git"));
    fs.mkdirSync(path.join(dir, "vault"));
    expect((await NotesStore.open(path.join(dir, "vault"))).info.remote).toBe(true);
    fs.mkdirSync(path.join(dir, "Dropbox"));
    fs.rmdirSync(path.join(dir, ".git"));
    for (const name of ["Dropbox", "Box Sync", "iCloudDrive", "坚果云", "OneDrive - Work"]) {
      fs.mkdirSync(path.join(dir, name), { recursive: true });
      expect((await NotesStore.open(path.join(dir, name))).info.remote, name).toBe(true);
    }
    fs.mkdirSync(path.join(dir, "Boxes"));
    expect((await NotesStore.open(path.join(dir, "Boxes"))).info.remote).toBe(false);
  });
});
