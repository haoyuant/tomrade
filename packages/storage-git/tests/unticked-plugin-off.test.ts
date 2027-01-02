/** What was said here and had not gone when it was unticked stays here, though others tick it again while its plugin is off. */
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { bareRemote, bind, boot, edit, everPushed, git, mate, owner, talkPlugin } from "./ticks-kit.js";

const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
type Mate = Awaited<ReturnType<typeof mate>>;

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
    const bag = await boot("owner", [mixed]);
    const a = bag.on(bag.project.id);
    const put = (m: Mate, name: string, line: string) => void m.ctx.db.for(m.id).prepare(`INSERT INTO ${name} (id, project_id, body) VALUES (?, ?, ?)`).run(line, m.id, line);
    const all = (m: Mate) => (m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_mixed_all ORDER BY id").all() as { body: string }[]).map((r) => r.body);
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
});
