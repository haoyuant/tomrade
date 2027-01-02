/** What others ticked and this machine does not: it is carried for them, whatever happens to the folder here. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { bareRemote, bind, boot, edit, git, mate, root } from "./ticks-kit.js";

describe("conversations others ticked, on a machine that did not", () => {
  const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
  type Mate = Awaited<ReturnType<typeof mate>>;
  const everPushed = (remote: string) => git(["log", "-p", "--all"], remote);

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
    const kept = (a.storage as unknown as { publishedDir(id: string): string }).publishedDir(a.id);
    fs.rmSync(kept, { recursive: true });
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
    fs.rmSync((a.storage as unknown as { publishedDir(id: string): string }).publishedDir(a.id), { recursive: true });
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
});
