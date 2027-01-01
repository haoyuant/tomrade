/**
 * An earlier version could push a snapshot without a file that git ignored. What came with it reaches those who join it
 * by hand, and nobody's goes missing by it, whatever version the others have.
 */
import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR } from "@tomradex/storage";
import { bareRemote, bind, boot, edit, git, mate, notesPlugin, root, talkPlugin } from "./ticks-kit.js";

describe("a snapshot that lacks a file, pushed by an earlier version and joined by hand on another machine", () => {
  const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
  type Mate = Awaited<ReturnType<typeof mate>>;
  const titles = (m: Mate) => m.items.list({ projectId: m.id }).map((i) => i.title).sort();

  /** b changed, added and took away, and sent a talk nobody else can have with it; a, with `plugins`, has news of its own. */
  async function apart(plugins = [talkPlugin, notesPlugin]) {
    const bag = await boot("owner", plugins);
    const a = bag.on(bag.project.id);
    a.note("p0");
    a.note("p1");
    a.ticket("First");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    fs.renameSync(remote, `${remote}.away`);
    a.ticket("From a");
    a.note("pa");
    await a.storage.publish(a.id);
    b.say("b1");
    b.ticket("From b");
    b.note("pb");
    b.note("p1", "p1, by b");
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_notes_pages WHERE id = 'p0'").run();
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "talk/\n");
    await b.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    // As the earlier version did by itself.
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    return { a, b, remote };
  }

  const MERGE = ["merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"];

  /** a has the rest at once and can send it; b waits for its rule to go, and then both have all of it. */
  async function together({ a, b }: Awaited<ReturnType<typeof apart>>, talk = ["b1"]) {
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
    await expect(b.sync()).rejects.toThrow(/plugins\/talk\/.*ignores/);
    expect([titles(b), b.said()]).toEqual([["First", "From b"], ["b1"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said().sort()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"], talk]);
    }
  }

  it.each([
    ["merged, with ours where both changed", MERGE],
    ["merged, with all files as they were here", ["merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"]],
    ["merged, with theirs where both changed", ["merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"]],
    ["rebased, with ours where both changed", ["rebase", "-q", "-X", "theirs", "origin/main"]],
    ["rebased, with theirs where both changed", ["rebase", "-q", "-X", "ours", "origin/main"]]
  ])("loses nothing of either: %s", async (_, how) => {
    const both = await apart();
    // git tells a commit that was put elsewhere by its time, in seconds.
    if (how[0] === "rebase") await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, ...how], both.a.dir());
    await together(both);
  }, spawnBudget(40_000));

  it("loses nothing where somebody changed it by hand before it was joined, which is not taken for what it says", async () => {
    const both = await apart();
    const { a, remote } = both;
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    const file = path.join(work, ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n").filter((line) => !line.includes('"pb"')).join("\n"));
    git([...someone, "commit", "-q", "-a", "-m", "by hand"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    await together(both);
  }, spawnBudget(40_000));

  it("loses nothing where the one who joined it has talk of its own by then", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    await a.sync();
    a.say("a1");
    await a.tick("notes", "talk");
    await together(both, ["a1", "b1"]);
  }, spawnBudget(40_000));

  it("loses nothing where the one who joined it has never had the plugin", async () => {
    const both = await apart([notesPlugin]);
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b, await mate(remote, "later")]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
      if (m !== a) expect(m.said()).toEqual(["b1"]);
    }
  }, spawnBudget(40_000));

  it.each(["is ignored no more", "is taken away"])("loses nothing where it lacks one table of a plugin and has the other, and that file %s", async (then) => {
    const pair = {
      name: "pair",
      inject: ["db"],
      apply(ctx: Context) {
        const columns = "(id TEXT PRIMARY KEY, project_id TEXT NOT NULL)";
        const kept = { project: "project_id", export: { order: "id" } };
        ctx.db.migrate("pair", [{ version: 1, up: `CREATE TABLE plugin_pair_left ${columns}; CREATE TABLE plugin_pair_right ${columns}` }], { tables: { plugin_pair_left: kept, plugin_pair_right: kept } });
      }
    };
    const { a, b, remote } = await apart();
    const rows = (m: typeof a) => ["left", "right"].map((side) => m.ctx.db.for(m.id).prepare(`SELECT id FROM plugin_pair_${side}`).all().length);
    for (const m of [a, b]) await m.load(pair);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "plugin_pair_right.jsonl\n");
    for (const side of ["left", "right"]) b.ctx.db.for(b.id).prepare(`INSERT INTO plugin_pair_${side} VALUES ('b', ?)`).run(b.id);
    b.ticket("Later");
    fs.renameSync(remote, `${remote}.away`);
    await b.tick("notes", "talk", "pair");
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), rows(a)]).toEqual([["First", "From a", "From b", "Later"], [1, 0]]);
    // An empty file would say that it was emptied.
    expect(fs.readdirSync(path.join(a.dir(), ARTIFACT_DIR, "plugins/pair"))).toEqual(["plugin_pair_left.jsonl"]);
    if (then === "is taken away") {
      for (const file of ["talk/plugin_talk_lines.jsonl", "pair/plugin_pair_right.jsonl"]) fs.rmSync(path.join(b.dir(), ARTIFACT_DIR, "plugins", file), { force: true });
      for (let i = 0; i < 2; i++) await b.sync().catch(() => undefined);
      expect([rows(b), b.said()]).toEqual([[1, 1], ["b1"]]);
    }
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    expect([a, b].map(rows)).toEqual([[1, 1], [1, 1]]);
  }, spawnBudget(40_000));

  it("takes no ticket for deleted where it lacks those", async () => {
    const { a, b } = await apart();
    git(["rm", "-q", "--cached", `${ARTIFACT_DIR}/state/items.jsonl`], b.dir());
    git([...someone, "commit", "-q", "-m", "tomrade: write"], b.dir());
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, "merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect(titles(a)).toEqual(["First", "From a", "From b"]);
  }, spawnBudget(30_000));

  it.each(["syncs", "merges by hand too", "syncs, with somebody else's merge on top"])("loses nothing where an earlier version passed it over and sent its own, and whoever pushed it then %s", async (then) => {
    const both = await apart();
    const { a, b } = both;
    const first = (m: typeof a) => m.items.list({ projectId: m.id }).find((i) => i.title.startsWith("First"))!;
    b.items.update(b.id, first(b).id, { priority: 3 }, "human");
    fs.renameSync(both.remote, `${both.remote}.away`);
    await b.storage.publish(b.id);
    fs.renameSync(`${both.remote}.away`, both.remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    const earlier = vi.spyOn(a.storage as unknown as { partAt(): Promise<null> }, "partAt").mockResolvedValue(null);
    a.items.update(a.id, first(a).id, { body: "By a" }, "human");
    await a.storage.publish(a.id).catch(() => undefined);
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a"], ["p0", "p1", "pa"]]);
    earlier.mockRestore();
    const more = then.includes("somebody else") ? ["pc"] : [];
    if (more.length) {
      const work = fs.mkdtempSync(path.join(root, "work-"));
      git(["clone", "-q", both.remote, "."], work);
      git(["checkout", "-q", "-b", "side", git(["rev-list", "--max-parents=0", "HEAD"], work)], work);
      edit(work, (state) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "pc", body: "pc" }));
      git([...someone, "commit", "-q", "-a", "-m", "tomrade: write"], work);
      git([...someone, "merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"], work);
      git(["push", "-q", "origin", "HEAD:main"], work);
    }
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    if (then.includes("by hand too")) {
      fs.renameSync(both.remote, `${both.remote}.away`);
      await b.storage.publish(b.id);
      fs.renameSync(`${both.remote}.away`, both.remote);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], b.dir());
      git([...someone, "merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"], b.dir());
    }
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb", ...more], ["b1"]]);
      expect(first(m)).toMatchObject({ priority: 3, body: "By a" });
    }
  }, spawnBudget(40_000));

  /** b sends one that lacks a file, with what `theirs` does, and a has done `mine` by then; `earlier`: a passes it over. */
  async function met(mine: (a: Mate) => void, theirs: (b: Mate) => void, earlier = true) {
    const bag = await boot("owner");
    const a = bag.on(bag.project.id);
    for (const id of ["p0", "p1"]) a.note(id);
    a.ticket("First");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    if (earlier) vi.spyOn(a.storage as unknown as { partAt(): Promise<null> }, "partAt").mockResolvedValue(null);
    fs.renameSync(remote, `${remote}.away`);
    mine(a);
    await a.storage.publish(a.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    theirs(b);
    b.say("b1");
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "talk/\n");
    await b.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    return { a, b, remote };
  }
  const the = (m: Mate) => m.items.list({ projectId: m.id }).find((i) => i.title.startsWith("First"))!;
  async function settled({ a, b }: { a: Mate; b: Mate }) {
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect((await m.storage.statusFor(m.id)).state).toBe("synced");
    return [a, b];
  }

  it("has the later title stand where both changed it, and a passed it over", async () => {
    const both = await met((a) => a.items.update(a.id, the(a).id, { title: "First, by a" }, "human"), (b) => b.items.update(b.id, the(b).id, { title: "First, by b" }, "human"));
    await both.a.sync();
    for (const m of await settled(both)) expect(titles(m)).toEqual(["First, by b"]);
  }, spawnBudget(40_000));

  it("keeps what it changed of a ticket and a note that were deleted by one who passed it over", async () => {
    const both = await met((a) => {
      a.ctx.db.for(a.id).prepare("DELETE FROM plugin_notes_pages WHERE id = 'p1'").run();
      a.items.delete(a.id, the(a).id, "human");
    }, (b) => {
      b.note("p1", "p1, by b");
      b.items.update(b.id, the(b).id, { title: "First, by b" }, "human");
    });
    await both.a.sync();
    for (const m of await settled(both)) expect([titles(m), m.noted()]).toEqual([["First, by b"], ["p0", "p1, by b"]]);
  }, spawnBudget(40_000));

  it("keeps both deliveries of a ticket, and a passed one over", async () => {
    const submit = (m: Mate, report: string) => void m.items.submitDelivery(m.id, the(m).id, { report, artifactIds: [] }, "ai:x");
    const both = await met((a) => submit(a, "by a"), (b) => submit(b, "by b"));
    await both.a.sync();
    for (const m of await settled(both)) expect(the(m).evidence.submissions.map((each) => each.report)).toEqual(["by a", "by b"]);
  }, spawnBudget(40_000));

  it("keeps nobody from syncing where a ticket it gave a delivery is deleted by one who took it in", async () => {
    const both = await met((a) => void a.ticket("From a"), (b) => void b.items.submitDelivery(b.id, the(b).id, { report: "by b", artifactIds: [] }, "ai:x"), false);
    await both.a.sync();
    expect(the(both.a).evidence.submissions).toHaveLength(1);
    both.a.items.delete(both.a.id, the(both.a).id, "human");
    await both.a.sync();
    for (const m of await settled(both)) expect(titles(m)).toEqual(["First", "From a"]);
  }, spawnBudget(40_000));

  it("loses nothing where the merge itself was pushed by hand, and one who passed it over sends its own on top", async () => {
    const both = await met((a) => void a.ticket("From a"), (b) => {
      b.ticket("From b");
      b.note("pb");
    });
    const { a, b, remote } = both;
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], b.dir());
    git([...someone, "merge", "-q", "--ff-only", "origin/main"], b.dir());
    fs.renameSync(remote, `${remote}.away`);
    await b.storage.publish(b.id);
    fs.renameSync(`${remote}.away`, remote);
    for (let i = 0; i < 2; i++) await a.sync();
    for (const m of await settled(both)) expect([titles(m), m.noted(), m.said()]).toEqual([["First", "From a", "From b"], ["p0", "p1", "pb"], ["b1"]]);
  }, spawnBudget(40_000));

  it("keeps what was changed and taken away in a file that was there before and is the one it lacks", async () => {
    const { a, b, remote } = await apart();
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    b.say("b2");
    await b.sync();
    await a.tick("notes", "talk");
    for (const m of [a, b]) await m.sync();
    expect(a.said()).toEqual(["b1", "b2"]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "talk/\n");
    git(["rm", "-r", "-q", "--cached", `${ARTIFACT_DIR}/plugins/talk`], b.dir());
    fs.renameSync(remote, `${remote}.away`);
    a.note("p2");
    await a.storage.publish(a.id);
    b.say("b1", "b1, again");
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'b2'").run();
    b.ticket("Later");
    await b.storage.publish(b.id);
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.said()]).toEqual([["First", "From a", "From b", "Later"], ["b1", "b2"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect(m.said()).toEqual(["b1, again"]);
  }, spawnBudget(40_000));

  it("keeps what whoever pushed it has changed since", async () => {
    const { a, b } = await apart();
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    b.note("pb", "pb, later");
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect(m.noted()).toEqual(["p1, by b", "pa", "pb, later"]);
  }, spawnBudget(40_000));

  it("is taken in by one who did nothing by hand, and is whole again for all once that one has sent its own", async () => {
    const both = await apart();
    await both.a.sync();
    expect((await mate(both.remote, "later")).noted()).toEqual(["p1, by b", "pa", "pb"]);
    await together(both);
  }, spawnBudget(40_000));

  it("is not taken for what it says where somebody made it anew with other files", async () => {
    const { a, remote } = await apart();
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    const file = path.join(work, ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl");
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    fs.writeFileSync(file, `${[...lines, lines[0]!.replace(/"id":"[^"]*"/, '"id":"twice"')].join("\n")}\n`);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, "commit", "-q", "-a", "--amend", "--no-edit"], work);
    git(["push", "-q", "--force", "origin", "HEAD:main"], work);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect(a.noted()).toEqual(["p0", "p1", "pa"]);
  }, spawnBudget(30_000));

  it("loses nothing where the one who joined it took the snapshot away and chose the folder again", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    fs.rmSync(path.join(a.dir(), ARTIFACT_DIR), { recursive: true });
    await a.storage.setFolder(a.id, a.dir());
    await together(both);
  }, spawnBudget(40_000));
});
