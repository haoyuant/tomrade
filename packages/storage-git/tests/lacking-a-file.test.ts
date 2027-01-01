/**
 * An earlier version could push a snapshot without a file that git ignored, which nobody else can read. Whoever joins it by
 * hand pushes nothing on top of it until it is whole: what came with it would be gone there without a word.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR } from "@tomradex/storage";
import { bareRemote, bind, boot, edit, git, mate, root } from "./ticks-kit.js";

describe("a snapshot that lacks a file, pushed by an earlier version and joined by hand on another machine", () => {
  const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
  type Mate = Awaited<ReturnType<typeof mate>>;
  const titles = (m: Mate) => m.items.list({ projectId: m.id }).map((i) => i.title).sort();
  const tip = (remote: string) => git(["rev-parse", "main"], remote);
  const ignore = (m: Mate, rules: string) => fs.writeFileSync(path.join(m.dir(), ".git", "info", "exclude"), rules);
  const fetched = (m: Mate) => git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], m.dir());

  /** b changed, added and took away, and sent a talk nobody else can have with it; a has news of its own. */
  async function apart(own = true) {
    const bag = await boot("owner");
    const a = bag.on(bag.project.id);
    a.note("p0");
    a.note("p1");
    a.ticket("First");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    fs.renameSync(remote, `${remote}.away`);
    if (own) {
      a.ticket("From a");
      a.note("pa");
      await a.storage.publish(a.id);
    }
    b.say("b1");
    b.ticket("From b");
    b.note("pb");
    b.note("p1", "p1, by b");
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_notes_pages WHERE id = 'p0'").run();
    ignore(b, "talk/\n");
    await b.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    // As the earlier version did by itself.
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    fetched(a);
    return { a, b, remote };
  }

  const MERGE = ["merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"];
  const WAITS = { state: "error", detail: expect.stringMatching(/origin\/main cannot be read.*nobody's changes are lost/s) };

  /** a keeps its own here, and what b sent stays where it is. */
  async function waits({ a, remote }: Awaited<ReturnType<typeof apart>>, more: string[] = []) {
    const was = tip(remote);
    for (let i = 0; i < 2; i++) {
      await a.sync();
      expect(await a.storage.statusFor(a.id)).toMatchObject(WAITS);
    }
    expect(tip(remote)).toBe(was);
    expect([titles(a), a.noted()]).toEqual([["First", "From a"], ["p0", "p1", "pa", ...more]]);
  }

  /** Once b's rule is gone, both have all of it. */
  async function together({ a, b }: Awaited<ReturnType<typeof apart>>, more: string[] = []) {
    ignore(b, "");
    for (const m of [b, a, b, a, b]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb", ...more], ["b1"]]);
    }
  }

  it.each([
    ["merged, with ours where both changed", MERGE],
    ["merged, with all files as they were here", ["merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"]],
    ["merged, with theirs where both changed", ["merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"]],
    ["rebased, with ours where both changed", ["rebase", "-q", "-X", "theirs", "origin/main"]],
    ["rebased, with theirs where both changed", ["rebase", "-q", "-X", "ours", "origin/main"]]
  ])("is not written over: %s", async (_, how) => {
    const both = await apart();
    // git tells a commit that was put elsewhere by its time, in seconds.
    if (how[0] === "rebase") await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, ...how], both.a.dir());
    await waits(both);
    await together(both);
  }, spawnBudget(40_000));

  it.each(["pulled by hand", "taken in by Tomrade"])("is not written over by what is made here later: %s", async (how) => {
    const both = await apart(false);
    const { a, remote } = both;
    if (how === "pulled by hand") git(["merge", "-q", "--ff-only", "origin/main"], a.dir());
    const was = tip(remote);
    await a.sync().catch(() => undefined);
    a.ticket("From a");
    a.note("pa");
    await a.sync().catch(() => undefined);
    expect(tip(remote)).toBe(was);
    expect(titles(a)).toEqual(["First", "From a"]);
    await together(both);
  }, spawnBudget(40_000));

  it("is not written over on the way out", async () => {
    const both = await apart();
    const { a, remote } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    const was = tip(remote);
    a.ticket("Last");
    await a.storage.flushAll();
    expect(tip(remote)).toBe(was);
  }, spawnBudget(40_000));

  it.each([false, true])("is not written over where it came in with a merge somebody else did by hand, which does not read either; with news of theirs: %s", async (news) => {
    const both = await apart();
    const { remote } = both;
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    git(["checkout", "-q", "-b", "side", "HEAD~1"], work);
    fs.writeFileSync(path.join(work, "README.md"), "theirs\n");
    if (news) edit(work, (state) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "pc", body: "pc" }));
    git(["add", "-A"], work);
    git([...someone, "commit", "-q", "-m", "tomrade: write"], work);
    git([...someone, "merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    const more = news ? ["pc"] : [];
    await waits(both, more);
    await together(both, more);
  }, spawnBudget(40_000));

  it("is not written over by one who does nothing by hand, where the earlier version merged and left the file out again", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    await expect(a.sync()).rejects.toThrow();
    // As that version does with what came in before its own went out.
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    git(["push", "-q", "--force", "origin", "HEAD~1:main"], work);
    await a.sync();
    fetched(b);
    git([...someone, "merge", "-q", "-X", "ours", "-m", "tomrade: merge — 1 boards", "origin/main"], b.dir());
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    const was = tip(remote);
    for (let i = 0; i < 2; i++) await a.sync().catch(() => undefined);
    a.ticket("Later");
    await a.sync().catch(() => undefined);
    expect(tip(remote)).toBe(was);
    ignore(b, "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect(titles(m)).toEqual(["First", "From a", "From b", "Later"]);
  }, spawnBudget(40_000));

  it("is not written over where it is the earlier version's merge of two that read, which may have more than those", async () => {
    const both = await apart();
    const { a, remote } = both;
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    git(["reset", "-q", "--hard", "HEAD~1"], work);
    git(["checkout", "-q", "-b", "side"], work);
    git([...someone, "commit", "-q", "--allow-empty", "-m", "side"], work);
    git(["checkout", "-q", "main"], work);
    git([...someone, "merge", "-q", "--no-ff", "--no-commit", "side"], work);
    fs.appendFileSync(path.join(work, ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl"), "{}\n");
    git([...someone, "commit", "-q", "-a", "-m", "tomrade: merge — 1 boards"], work);
    expect(git(["rev-list", "--parents", "-1", "HEAD"], work).split(" ")).toHaveLength(3);
    git(["push", "-q", "--force", "origin", "HEAD:main"], work);
    fetched(a);
    git([...someone, ...MERGE], a.dir());
    await waits(both);
  }, spawnBudget(40_000));

  it("is not written over where another comes after it, nor once the cache was made anew", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    fs.renameSync(remote, `${remote}.away`);
    b.ticket("Second from b");
    await b.storage.publish(b.id);
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    fetched(a);
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    await a.storage.rebuild(a.id);
    await waits(both);
    ignore(b, "");
    for (const m of [b, a, b, a, b]) await m.sync();
    for (const m of [a, b]) expect(titles(m)).toEqual(["First", "From a", "From b", "Second from b"]);
  }, spawnBudget(40_000));

  it("has what was unticked meanwhile taken out of what waits, before a push by hand is named", async () => {
    const both = await apart();
    const { a, remote } = both;
    git(["reset", "-q", "--hard", "origin/main"], a.dir());
    await waits(both);
    a.say("private");
    await a.tick("notes", "talk");
    await a.tick("notes");
    await a.sync();
    const { detail } = await a.storage.statusFor(a.id);
    expect(detail).toContain(`\`git push origin 'HEAD:main'\` in ${a.dir()}`);
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    expect(git(["log", "-p", "main"], remote)).not.toContain("private");
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(40_000));

  it("is not written over where the one who joined it took the snapshot away and chose the folder again", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    fs.rmSync(path.join(a.dir(), ARTIFACT_DIR), { recursive: true });
    await a.storage.setFolder(a.id, a.dir());
    await waits(both);
    await together(both);
  }, spawnBudget(40_000));

  it("keeps no two waiting for one another who each pushed a part, joined by hand", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    a.say("a1");
    ignore(a, "talk/\n");
    fs.renameSync(remote, `${remote}.away`);
    await a.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    git([...someone, "merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"], a.dir());
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    for (const m of [a, b]) ignore(m, "");
    for (const m of [b, a, b, a, b]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said().sort()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"], ["a1", "b1"]]);
    }
  }, spawnBudget(40_000));

  it("keeps nobody waiting for what was whole again before it pushed one of its own", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    ignore(b, "");
    await b.sync();
    fetched(a);
    git([...someone, ...MERGE], a.dir());
    a.say("a1");
    ignore(a, "talk/\n");
    fs.renameSync(remote, `${remote}.away`);
    await a.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    ignore(a, "");
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.said().sort()]).toEqual([["First", "From a", "From b"], ["a1", "b1"]]);
    }
  }, spawnBudget(40_000));

  it("keeps nobody waiting for their own, once the remote was disconnected and connected again", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    await b.storage.unbind(b.id);
    await bind(b, remote).catch(() => undefined);
    await together(both);
  }, spawnBudget(40_000));

  it("is not written over where git is told to show signatures with every log", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    const key = path.join(fs.mkdtempSync(path.join(root, "key-")), "key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", key]);
    fs.writeFileSync(`${key}.allowed`, `o@localhost ${fs.readFileSync(`${key}.pub`, "utf8")}`);
    const signed = git([...someone, "-c", "gpg.format=ssh", "-c", `user.signingKey=${key}`, "commit-tree", "-S", "HEAD^{tree}", "-p", "HEAD~1", "-m", "tomrade: exports — 1 boards"], b.dir());
    git(["push", "-q", "--force", "origin", `${signed}:main`], b.dir());
    fetched(a);
    for (const [name, value] of [["gpg.ssh.allowedSignersFile", `${key}.allowed`], ["log.showSignature", "true"]]) git(["config", name!, value!], a.dir());
    expect(git(["log", "-1", "--format=", "origin/main"], a.dir())).toMatch(/signature/);
    git([...someone, ...MERGE], a.dir());
    await waits(both);
  }, spawnBudget(30_000));

  it("is told apart in no time where merges that do not read cross over and over", async () => {
    const both = await apart();
    const { a, remote } = both;
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    const tree = git(["rev-parse", "HEAD^{tree}"], work);
    const base = git(["rev-parse", "HEAD~1"], work);
    const make = (...on: string[]) => git([...someone, "commit-tree", tree, "-m", "by hand", ...on.flatMap((each) => ["-p", each])], work);
    let pair = [base, git([...someone, "commit-tree", `${base}^{tree}`, "-m", "side", "-p", base], work)];
    for (let i = 0; i < 12; i++) pair = [make(...pair), make(...[...pair].reverse())];
    git(["push", "-q", "--force", "origin", `${pair[0]}:main`], work);
    fetched(a);
    const reads = vi.spyOn(a.storage as unknown as { readsAt(): Promise<boolean> }, "readsAt");
    const g = (a.storage as unknown as { git(dir: string): { tip(branch: string): Promise<string> } }).git(a.dir());
    const told = (a.storage as unknown as { toldAt(g: unknown, commit: string, known: Set<string>): Promise<boolean> }).toldAt.bind(a.storage);
    expect(await told(g, await g.tip("main"), new Set())).toBe(true);
    expect(reads.mock.calls.length).toBeLessThan(30);
  }, spawnBudget(40_000));

  it("gives way to what a person pushes by hand, and whoever pushed it loses nothing by that", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    await together(both);
  }, spawnBudget(40_000));

  it("keeps nobody waiting who pushed by hand what does not read either, which nobody else can mend", async () => {
    const both = await apart();
    const { a } = both;
    await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, "rebase", "-q", "-X", "ours", "origin/main"], a.dir());
    fs.appendFileSync(path.join(a.dir(), ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl"), "\n{}\n");
    git([...someone, "commit", "-q", "-a", "--amend", "--no-edit"], a.dir());
    git(["push", "-q", "origin", "HEAD:main"], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    await together(both);
  }, spawnBudget(40_000));

  it("keeps nobody waiting once an earlier version went over it", async () => {
    const both = await apart();
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    await waits(both);
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    git(["checkout", "-q", "HEAD~1", "--", ARTIFACT_DIR], work);
    git([...someone, "commit", "-q", "-m", "tomrade: write"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    ignore(b, "");
    for (const m of [b, a]) await m.sync();
    for (const m of [a, b]) expect(titles(m)).toEqual(["First", "From a", "From b"]);
  }, spawnBudget(40_000));
});
