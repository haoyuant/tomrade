/** What was said here and had not gone when it was unticked stays here, though others tick it again while its plugin is off; what others have stays theirs. */
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { bareRemote, bind, boot, edit, everPushed, git, mate, notesPlugin, owner, table, talkPlugin } from "./ticks-kit.js";

const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
type Mate = Awaited<ReturnType<typeof mate>>;

const mixed: typeof talkPlugin = {
  name: "mixed",
  inject: ["db"],
  apply(ctx) {
    const columns = "(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)";
    ctx.db.migrate("mixed", [{ version: 1, up: `CREATE TABLE plugin_mixed_lines ${columns}; CREATE TABLE plugin_mixed_all ${columns}` }], {
      tables: { plugin_mixed_lines: { project: "project_id", export: { order: "id", private: true } }, plugin_mixed_all: { project: "project_id", export: { order: "id", always: true } } }
    });
  }
};
const put = (m: Mate, name: string, line: string) => void m.ctx.db.for(m.id).prepare(`INSERT INTO ${name} (id, project_id, body) VALUES (?, ?, ?)`).run(line, m.id, line);
const all = (m: Mate) => (m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_mixed_all ORDER BY id").all() as { body: string }[]).map((r) => r.body);

describe("conversations unticked here before they ever went, with their plugin off", () => {
  const fetched = (m: Mate) => git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], m.dir());
  /** a has said something that has not gone out, and nothing is written there until `goOn`. */
  async function heldUp(how: { written?: boolean } = {}) {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    a.say("secret", "never to go");
    if (how.written) {
      fs.renameSync(remote, `${remote}.away`);
      await a.storage.publish(a.id);
      fs.renameSync(`${remote}.away`, remote);
    }
    b.note("p1", "p1, by b");
    await b.sync();
    fetched(a);
    git([...someone, "merge", "-q", "--no-commit", "--no-ff", ...(how.written ? ["-X", "ours"] : []), "origin/main"], a.dir());
    const goOn = async () => {
      git(["merge", "--abort"], a.dir());
      await new Promise((done) => setTimeout(done, 20));
    };
    return { a, b, remote, goOn };
  }
  async function tickedAgain(b: Mate) {
    await b.tick("notes");
    await b.tick("notes", "talk");
    b.say("b2");
    await b.sync();
  }

  it.each([
    ["switched off before", {}, "before"],
    ["switched off after", {}, "after"],
    ["switched off before, what was said being in the folder", { written: true }, "before"],
    ["switched off after, what was said being in the folder", { written: true }, "after"],
    ["switched off after, what was said being in the folder, which somebody changed", { written: true, edited: true }, "after"]
  ] as [string, { written?: boolean; edited?: boolean }, string][])("take nothing along that was unticked here before it ever went, %s", async (_how, how, off) => {
    const { a, b, remote, goOn } = await heldUp(how);
    if (off === "before") await a.unload(talkPlugin);
    await a.tick("notes").catch(() => undefined);
    if (off === "after") await a.unload(talkPlugin);
    await goOn();
    if (how.edited) edit(a.dir(), (state) => void (state.plugins.notes!.plugin_notes_pages![0]!.body = "p1, by hand"));
    await tickedAgain(b);
    a.ticket("From a");
    for (let i = 0; i < 2; i++) await a.sync().catch(() => undefined);
    expect(everPushed(remote)).not.toContain("never to go");
    await b.sync();
    expect(b.said()).toEqual(["a1", "b2"]);
    await a.load(talkPlugin);
    for (const m of [a, b]) await m.sync();
    expect(a.said()).toEqual(["a1", "b2", "never to go"]);
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));

  it("take nothing along that had not gone when somebody else unticked them and ticked them again", async () => {
    const { a, b, remote, goOn } = await heldUp();
    await a.unload(talkPlugin);
    await goOn();
    await b.tick("notes");
    fetched(a);
    await a.storage.refresh(a.id);
    await tickedAgain(b);
    a.ticket("From a");
    for (let i = 0; i < 2; i++) await a.sync().catch(() => undefined);
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));

  it("go out after all once they are ticked here again", async () => {
    const { a, b, goOn } = await heldUp();
    await a.unload(talkPlugin);
    await a.tick("notes").catch(() => undefined);
    await goOn();
    await tickedAgain(b);
    await a.sync();
    await a.load(talkPlugin);
    await a.tick("notes", "talk");
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) expect(m.said()).toEqual(["a1", "b2", "never to go"]);
  }, spawnBudget(60_000));

  it("keep back nothing that travels whatever is ticked", async () => {
    const bag = await boot("owner", [mixed]);
    const a = bag.on(bag.project.id);
    put(a, "plugin_mixed_all", "a1");
    const remote = bareRemote();
    await bind(a, remote);
    const other = await boot("mate", [mixed]);
    const b = other.on(await other.ctx.storage.attachRemote("git", { remote, branch: "main" }));
    put(a, "plugin_mixed_lines", "never to go");
    put(a, "plugin_mixed_all", "a2");
    await a.unload(mixed);
    await b.tick("mixed");
    put(b, "plugin_mixed_all", "b1");
    await b.sync();
    for (const m of [a, b]) await m.sync();
    expect(a.storage.entry(a.id)!.awaiting).toContain("mixed");
    expect(all(b)).toEqual(["a1", "a2", "b1"]);
    await a.load(mixed);
    for (const m of [a, b]) await m.sync();
    for (const m of [a, b]) expect(all(m)).toEqual(["a1", "a2", "b1"]);
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));

  it("stay out once they were taken out of the commits by hand, as was asked for", async () => {
    const { a, b, remote, goOn } = await heldUp({ written: true });
    await a.unload(talkPlugin);
    await a.tick("notes").catch(() => undefined);
    await goOn();
    await tickedAgain(b);
    git([...someone, "pull", "-q", "--no-rebase", "-X", "ours", "origin", "main"], a.dir());
    a.ticket("From a");
    await a.sync().catch(() => undefined);
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    git(["reset", "-q", "--soft", "origin/main"], a.dir());
    git(["checkout", "-q", "origin/main", "--", ".tomrade/plugins"], a.dir());
    git([...someone, "commit", "-q", "--allow-empty", "-m", "without"], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect(everPushed(remote)).toContain("From a");
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));

  it("do not go by the old place of the brief, whose folder somebody changed", async () => {
    const brief: typeof talkPlugin = {
      name: "brief",
      inject: ["db"],
      apply(ctx) {
        ctx.db.migrate("brief", [{ version: 1, up: "CREATE TABLE plugin_brief_texts (project_id TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at INTEGER NOT NULL)" }], {
          tables: { plugin_brief_texts: { project: "project_id", export: { order: "project_id", private: true, byDefault: true } } }
        });
      }
    };
    const agent = table("agent", "plugin_agent_lines", true);
    const write = (m: Mate, body: string, at: number) => void m.ctx.db.for(m.id).prepare("INSERT OR REPLACE INTO plugin_brief_texts (project_id, body, updated_at) VALUES (?, ?, ?)").run(m.id, body, at);
    const bag = await boot("owner", [agent, brief, notesPlugin]);
    const a = bag.on(bag.project.id);
    write(a, "v1", 1000);
    a.note("p1");
    await a.tick("notes", "agent", "brief");
    const remote = bareRemote();
    await bind(a, remote);
    const other = await boot("mate", [agent, brief, notesPlugin]);
    const b = other.on(await other.ctx.storage.attachRemote("git", { remote, branch: "main" }));
    await b.tick("notes", "agent", "brief");
    await b.sync();
    await a.sync();
    write(a, "never to go", 2000);
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    b.note("p1", "p1, by b");
    await b.sync();
    fetched(a);
    git([...someone, "merge", "-q", "--no-commit", "--no-ff", "-X", "ours", "origin/main"], a.dir());
    await a.tick("notes", "agent").catch(() => undefined);
    await a.unload(brief);
    await a.unload(agent);
    git(["merge", "--abort"], a.dir());
    await new Promise((done) => setTimeout(done, 20));
    edit(a.dir(), (state) => void (state.plugins.notes!.plugin_notes_pages![0]!.body = "p1, by hand"));
    await b.tick("notes", "agent");
    await b.tick("notes", "agent", "brief");
    await b.sync();
    a.ticket("From a");
    for (const m of [a, a, b]) await m.sync();
    expect(everPushed(remote)).toContain("From a");
    expect(everPushed(remote)).not.toContain("never to go");
    expect(b.ctx.db.for(b.id).prepare("SELECT body FROM plugin_brief_texts").all()).toEqual([{ body: "v1" }]);
  }, spawnBudget(60_000));

  it("are no reason to drop what others have of a plugin that was never here", async () => {
    const bag = await boot("owner", [mixed]);
    const b = bag.on(bag.project.id);
    put(b, "plugin_mixed_all", "b1");
    const remote = bareRemote();
    await bind(b, remote);
    const [without, third] = [await boot("without", [notesPlugin]), await boot("third", [mixed])];
    const a = without.on(await without.ctx.storage.attachRemote("git", { remote, branch: "main" }));
    const c = third.on(await third.ctx.storage.attachRemote("git", { remote, branch: "main" }));
    put(c, "plugin_mixed_all", "c1");
    fs.renameSync(remote, `${remote}.away`);
    await c.storage.publish(c.id).catch(() => undefined);
    fs.renameSync(`${remote}.away`, remote);
    git([...someone, "pull", "-q", "--no-rebase", c.dir(), "main"], a.dir());
    await a.storage.refresh(a.id);
    await b.tick("mixed");
    put(b, "plugin_mixed_all", "b2");
    await b.sync();
    a.ticket("From a");
    for (const m of [a, b, a, c, b, c]) await m.sync();
    for (const m of [b, c]) expect(all(m)).toEqual(["b1", "b2", "c1"]);
  }, spawnBudget(60_000));
});
