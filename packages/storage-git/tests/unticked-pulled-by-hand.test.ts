/** What was said here, committed and not pushed when it was unticked stays here, whatever a person does with git in the folder afterwards. */
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { bareRemote, bind, everPushed, git, inFolder, mate, owner, talkPlugin } from "./ticks-kit.js";

const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
type Mate = Awaited<ReturnType<typeof mate>>;

describe("conversations unticked here that were committed and had not gone", () => {
  /** a unticks while its folder is somebody's to settle, so that nothing is written there; b, which has never seen "secret", has them ticked. */
  async function unticked(off = false) {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    a.say("secret", "never to go");
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    git(["branch", "aside", "HEAD~1"], a.dir());
    git(["checkout", "-q", "aside"], a.dir());
    git([...someone, "commit", "-q", "--allow-empty", "-m", "aside"], a.dir());
    git(["checkout", "-q", "main"], a.dir());
    git([...someone, "merge", "-q", "--no-commit", "--no-ff", "aside"], a.dir());
    await a.tick("notes").catch(() => undefined);
    if (off) await a.unload(talkPlugin);
    git(["merge", "--abort"], a.dir());
    git(["branch", "-q", "-D", "aside"], a.dir());
    await new Promise((done) => setTimeout(done, 20));
    return { a, b, remote };
  }
  async function tickedAgain(b: Mate) {
    await b.tick("notes");
    await b.tick("notes", "talk");
    await b.sync();
  }
  const synced = async (...machines: Mate[]) => {
    for (let i = 0; i < 2; i++) for (const m of machines) await m.sync().catch(() => undefined);
  };
  /** As an earlier Tomrade left it: no note of what the plugin declares, nor of who unticked it. */
  const forget = (a: Mate) => {
    const { catalog } = (a.storage as unknown as { hub: { catalog: { declared(): Record<string, unknown>; patchProject(id: string, patch: object): void } } }).hub;
    delete catalog.declared().talk;
    const { talk: _word, ...ticks } = a.storage.entry(a.id)!.ticks;
    catalog.patchProject(a.id, { ticks });
  };
  const pull = (m: Mate, ...how: string[]) => git([...someone, "pull", "-q", ...how, "origin", "main"], m.dir());
  const state = async (m: Mate) => (await m.storage.statusFor(m.id)).state;

  describe.each([["with their plugin on", false], ["with their plugin off", true]])("%s", (_on, off) => {
    it.each([
      ["merged", ["--no-rebase", "--no-edit", "-X", "ours"]],
      ["rebased", ["--rebase", "-X", "theirs"]]
    ])("do not go where the remote's news was pulled by hand, %s", async (_how, how) => {
      const { a, b, remote } = await unticked(off);
      await tickedAgain(b);
      if (how[0] === "--rebase") await new Promise((done) => setTimeout(done, 1100));
      pull(a, ...how);
      a.ticket("From a");
      await synced(a);
      expect(everPushed(remote)).not.toContain("never to go");
      if (off) await a.load(talkPlugin);
      await synced(a, b);
      expect(everPushed(remote)).not.toContain("never to go");
      expect(a.said()).toContain("never to go");
      expect(b.said()).toEqual(["a1"]);
    }, spawnBudget(60_000));
  });

  it("stay here, and the rest goes, once a person took them out of the commits", async () => {
    const { a, b, remote } = await unticked();
    await tickedAgain(b);
    pull(a, "--no-rebase", "--no-edit", "-X", "ours");
    a.ticket("From a");
    await synced(a);
    expect(await state(a)).toBe("error");
    git(["reset", "-q", "--soft", "origin/main"], a.dir());
    git([...someone, "commit", "-q", "--allow-empty", "-m", "without"], a.dir());
    await synced(a, b);
    expect(everPushed(remote)).toContain("From a");
    expect(everPushed(remote)).not.toContain("never to go");
    expect(a.said()).toEqual(["a1", "never to go"]);
  }, spawnBudget(60_000));

  it("do not go where git no longer knows what the remote last had", async () => {
    const { a, b, remote } = await unticked();
    await tickedAgain(b);
    pull(a, "--no-rebase", "--no-edit", "-X", "ours");
    git(["update-ref", "-d", "refs/remotes/origin/main"], a.dir());
    a.ticket("From a");
    await a.storage.publish(a.id).catch(() => undefined);
    await synced(a, b);
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));

  it("are as others last had them where their news was pulled from an address, which git does not note as the remote's", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await a.tick("notes");
    await b.sync();
    await b.tick("notes", "talk");
    b.say("b1");
    await synced(b, a);
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'b1'").run();
    b.say("b2");
    await b.sync();
    git(["pull", "-q", "--ff-only", remote, "main"], a.dir());
    a.ticket("From a");
    await a.storage.publish(a.id);
    await synced(a, b);
    expect(everPushed(remote)).toContain("From a");
    expect(inFolder(a.dir(), "talk")).toEqual(inFolder(b.dir(), "talk"));
    expect(b.said()).toContain("b2");
    expect(b.said()).not.toContain("b1");
  }, spawnBudget(60_000));

  it.each([
    ["synced", null],
    ["pulled by hand, merged", ["--no-rebase", "--no-edit", "-X", "ours"]],
    ["pulled by hand, rebased", ["--rebase", "-X", "theirs"]]
  ])("do not go with the commits they are in, their plugin being off since an earlier Tomrade, once the remote's news was %s", async (_how, how) => {
    const { a, b, remote } = await unticked(true);
    forget(a);
    await tickedAgain(b);
    if (how?.[0] === "--rebase") await new Promise((done) => setTimeout(done, 1100));
    if (how) pull(a, ...how);
    a.ticket("From a");
    await synced(a, b);
    expect(await state(a)).toBe(how?.[0] === "--no-rebase" ? "error" : "synced");
    expect(everPushed(remote)).not.toContain("never to go");
    expect(b.said()).toEqual(["a1"]);
  }, spawnBudget(60_000));

  it("do not go where their plugin was off since before Tomrade noted what a plugin declares and who unticked it", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    a.say("secret", "never to go");
    await a.unload(talkPlugin);
    // Nothing is written there meanwhile.
    b.note("p1", "p1, by b");
    await b.sync();
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, "merge", "-q", "--no-commit", "--no-ff", "origin/main"], a.dir());
    await a.tick("notes").catch(() => undefined);
    git(["merge", "--abort"], a.dir());
    await new Promise((done) => setTimeout(done, 20));
    forget(a);
    await tickedAgain(b);
    a.ticket("From a");
    await synced(a, b);
    expect(everPushed(remote)).toContain("From a");
    expect(everPushed(remote)).not.toContain("never to go");
    await a.load(talkPlugin);
    b.say("b1");
    await synced(b, a);
    expect(b.said()).toEqual(["a1", "b1"]);
    expect(a.said()).toEqual(["a1", "b1", "never to go"]);
    expect(everPushed(remote)).not.toContain("never to go");
  }, spawnBudget(60_000));
});
