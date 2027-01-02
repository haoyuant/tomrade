/** What others ticked and this machine does not: it is carried for them, whatever happens to the folder here. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { bareRemote, bind, boot, checkout, copyOf, edit, everPushed, git, inFolder, mate, notesPlugin, owner, root, table, talkPlugin } from "./ticks-kit.js";

describe("conversations others ticked, on a machine that did not", () => {
  const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
  type Mate = Awaited<ReturnType<typeof mate>>;
  /** Its copy of what was last written goes, as where the disk was full, and what it has in mind of it. */
  const loseCopy = (m: Mate) => {
    const storage = m.storage as unknown as { publishedDir(id: string): string; carries: Map<string, unknown> };
    fs.rmSync(storage.publishedDir(m.id), { recursive: true });
    storage.carries.clear();
  };

  /** b sent what it said, which c has not seen, who has some too; a has news of its own, and something said that nobody else is to see. */
  async function apart() {
    const bag = await boot("owner");
    const a = bag.on(bag.project.id);
    a.note("p1");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote, "b");
    const c = await mate(remote, "c");
    await b.tick("notes", "talk");
    b.say("b1");
    b.say("b2");
    await b.sync();
    a.say("private");
    a.ticket("From a");
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    c.say("c1");
    await c.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    return { a, b, c, remote };
  }

  async function settled(machines: Mate[]) {
    for (let i = 0; i < 2; i++) for (const m of machines) await m.sync();
    for (const m of machines) expect((await m.storage.statusFor(m.id)).state).toBe("synced");
  }

  it.each([
    ["merged by hand, with all files as they were here", ["merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"]],
    ["merged by hand, with ours where both changed", ["merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"]],
    ["merged by hand, with theirs where both changed", ["merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"]],
    ["rebased by hand, with ours where both changed", ["rebase", "-q", "-X", "theirs", "origin/main"]]
  ])("are still there for everybody once they were %s", async (_how, args) => {
    const { a, b, c, remote } = await apart();
    if (args[0] === "rebase") await new Promise((done) => setTimeout(done, 1100));
    git([...someone, ...args], a.dir());
    await settled([a, c, b]);
    for (const m of [b, c]) expect(m.said()).toEqual(["b1", "b2", "c1"]);
    expect(a.said()).toEqual(["b1", "b2", "c1", "private"]);
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(40_000));

  it("are still there where the merge by hand was pushed before Tomrade saw it", async () => {
    const { a, b, c, remote } = await apart();
    git([...someone, "merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"], a.dir());
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    await settled([a, c, b]);
    for (const m of [b, c]) expect(m.said()).toEqual(["b1", "b2", "c1"]);
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(40_000));

  it.each([["with all files as they were here", "-s"], ["with ours where both changed", "-X"]])("are still there, and nothing of this machine's own with them, where its copy of what was last written is lost and they were merged by hand %s", async (_how, flag) => {
    const { a, b, c, remote } = await apart();
    git([...someone, "merge", "-q", flag, "ours", "-m", "by hand", "origin/main"], a.dir());
    loseCopy(a);
    await settled([a, c, b]);
    for (const m of [b, c]) expect(m.said()).toEqual(["b1", "b2", "c1"]);
    expect(a.said()).toEqual(["b1", "b2", "c1", "private"]);
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(40_000));

  it("take nothing of this machine's own along where they are listed without any, and its copy of what was last written is lost", async () => {
    const { a, b, c, remote } = await apart();
    const work = path.join(root, "listed-only");
    git(["clone", "-q", remote, work], root);
    // The page is changed there too, so that the files do not go together once merged, and are told by the commits.
    edit(work, (state) => {
      delete state.plugins.talk;
      state.plugins.notes!.plugin_notes_pages![0]!.body = "p1, by them";
    });
    git(["add", "-A"], work);
    git([...someone, "commit", "-q", "-m", "tomrade: write — 1 boards"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, "merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"], a.dir());
    loseCopy(a);
    await settled([a, c, b]);
    expect(a.said()).toContain("private");
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(40_000));

  it("go where they were taken away there, also over a merge by hand", async () => {
    const { a, b, c, remote } = await apart();
    await settled([a, c, b]);
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'b1'").run();
    b.say("b3");
    await b.sync();
    a.ticket("Another");
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, "merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"], a.dir());
    await settled([a, c, b]);
    for (const m of [b, c]) expect(m.said()).toEqual(["b2", "b3", "c1"]);
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(40_000));

  it.each([["with all files as they were here", "-s"], ["with ours where both changed", "-X"]])("are still there where they came with another branch merged by hand, %s, and the remote has news as well", async (_how, flag) => {
    const { a, b, c, remote } = await apart();
    const side = bareRemote();
    fs.renameSync(remote, `${remote}.away`);
    b.say("b3");
    b.note("pb");
    await b.storage.publish(b.id);
    git(["push", "-q", side, "HEAD:main"], b.dir());
    fs.renameSync(`${remote}.away`, remote);
    await c.sync();
    git(["fetch", "-q", side, "main"], a.dir());
    git([...someone, "merge", "-q", flag, "ours", "-m", "by hand", "FETCH_HEAD"], a.dir());
    // What only that branch has is not a's to send.
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    for (const m of [c, b, c, a]) await m.sync();
    await settled([b, c, a]);
    for (const m of [b, c]) expect([m.said(), m.noted()]).toEqual([["b1", "b2", "b3", "c1"], ["p1", "pb"]]);
    expect(a.said()).toEqual(["b1", "b2", "b3", "c1", "private"]);
    expect(everPushed(remote)).not.toContain("private");
  }, spawnBudget(50_000));

  it("are not brought up to date in a checkout of somebody's code, be they this machine's or carried here for others", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const [one, two] = [copyOf(a.dir(), checkout()), copyOf(a.dir(), checkout())];
    const b = await mate(remote);
    a.say("later", "said at home");
    await a.sync();
    await b.sync();
    await a.storage.setFolder(a.id, one);
    await b.storage.setFolder(b.id, two);
    for (const code of [one, two]) expect(inFolder(code, "talk")).toEqual(["a1"]);
  }, spawnBudget(40_000));

  it("stay as they are in a newer folder the project moves to", async () => {
    const a = await owner();
    a.say("a2");
    await a.storage.publish(a.id);
    const bag = await boot("b");
    const b = bag.on(await bag.ctx.storage.attach(copyOf(a.dir())));
    b.note("n9");
    await b.storage.publish(b.id);
    a.ctx.db.for(a.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a1'").run();
    a.say("a2", "a2, edited");
    a.ticket("Newer");
    await a.storage.publish(a.id);
    const newer = copyOf(a.dir());
    await b.storage.setFolder(b.id, newer);
    expect(inFolder(newer, "talk")).toEqual(["a2, edited"]);
  }, spawnBudget(40_000));

  it.each([["pulled", false], ["merged by hand", true]])("take nothing along that was unticked here before it ever went, once others ticked them again, %s", async (_how, byHand) => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    a.say("secret", "never to go");
    await a.unload(talkPlugin);
    b.note("p1", "p1, by b");
    await b.sync();
    const fetched = () => git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    fetched();
    // Nothing is written while this is under way.
    git([...someone, "merge", "-q", "--no-commit", "--no-ff", "origin/main"], a.dir());
    await a.tick("notes").catch(() => undefined);
    git(["merge", "--abort"], a.dir());
    await new Promise((done) => setTimeout(done, 20));
    await b.tick("notes");
    await b.tick("notes", "talk");
    b.say("b2");
    await b.sync();
    await a.load(talkPlugin);
    a.ticket("From a");
    if (byHand) {
      fetched();
      git([...someone, "commit", "-q", "--allow-empty", "-m", "by hand"], a.dir());
      git([...someone, "merge", "-q", "-m", "by hand", "origin/main"], a.dir());
    }
    for (let i = 0; i < 2; i++) await a.sync().catch(() => undefined);
    expect(a.storage.entry(a.id)!.awaiting).toContain("talk");
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(40_000));

  describe("with the brief, which has an old place among them", () => {
    const brief: typeof notesPlugin = {
      name: "brief",
      inject: ["db"],
      apply(ctx) {
        ctx.db.migrate("brief", [{ version: 1, up: "CREATE TABLE plugin_brief_texts (project_id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL)" }], {
          tables: { plugin_brief_texts: { project: "project_id", export: { order: "project_id", private: true, byDefault: true } } }
        });
      }
    };
    const plugins = [table("agent", "plugin_agent_lines", true), brief, notesPlugin];
    const write = (m: Mate, body: string, at: number) => void m.ctx.db.for(m.id).prepare("INSERT OR REPLACE INTO plugin_brief_texts (project_id, body, updated_at) VALUES (?, ?, ?)").run(m.id, body, at);

    it("carry the one others wrote last in both places", async () => {
      const bag = await boot("owner", plugins);
      const a = bag.on(bag.project.id);
      write(a, "v1", 1000);
      a.note("p1");
      await a.tick("notes", "agent", "brief");
      const code = copyOf(a.dir(), checkout());
      const other = await boot("b", plugins);
      const b = other.on(await other.ctx.storage.attach(code));
      write(a, "v2", 2000);
      await a.storage.publish(a.id);
      copyOf(a.dir(), code);
      b.note("mine");
      await b.storage.refresh(b.id);
      await b.storage.publish(b.id);
      expect(inFolder(code, "notes")).toContain("mine");
      for (const place of ["agent", "brief"]) expect(inFolder(code, place)).toEqual(["v2"]);
    }, spawnBudget(40_000));

    it("take no brief of this machine's along in the old one, where its copy of what was last written is lost", async () => {
      const bag = await boot("owner", plugins);
      const a = bag.on(bag.project.id);
      a.note("p1");
      await a.tick("notes", "agent", "brief");
      const remote = bareRemote();
      await bind(a, remote);
      const other = await boot("b", plugins);
      const b = other.on(await other.ctx.storage.attachRemote("git", { remote, branch: "main" }));
      await b.tick("notes", "agent");
      write(b, "my own words", 1000);
      b.ticket("From b");
      a.note("p1", "p1, by a");
      a.ticket("From a");
      await a.sync();
      fs.renameSync(remote, `${remote}.away`);
      b.note("p1", "p1, by b");
      await b.storage.publish(b.id);
      fs.renameSync(`${remote}.away`, remote);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], b.dir());
      git([...someone, "merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"], b.dir());
      loseCopy(b);
      await b.sync();
      expect(everPushed(remote)).toContain("From b");
      expect(everPushed(remote)).not.toContain("my own words");
    }, spawnBudget(40_000));
  });
});
