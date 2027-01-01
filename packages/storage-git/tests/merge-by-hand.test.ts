/**
 * A merge, rebase or reset a person does with git in the project's own folder: the folder is theirs until it is over, and nobody loses anything by how it was settled.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { underWayIn } from "@tomradex/git";
import { digestState, readArtifact, writeArtifact } from "@tomradex/storage";
import { git, machine, next, root } from "./git-kit.js";
import { all, as, begun, both, during, everyone, later, onlyTheirs, pushedByHand, settled, titled, titles, tryGit, twoShared, ways } from "./merge-by-hand-kit.js";

describe("a merge the person began in the folder", { timeout: spawnBudget(90_000) }, () => {
  for (const step of [["merge", "-q", "origin/main"], ["merge", "-q", "--no-commit", "-X", "ours", "origin/main"]]) {
    it(`has nothing taken in until it is undone, and costs nobody a ticket: git ${step.join(" ")}`, async () => {
      const { a, b, remote } = await both(step);
      const before = all(a.dir);
      const at = [git(["rev-parse", "HEAD"], a.dir), git(["rev-parse", "main"], remote)];
      await expect(a.storage.sync(a.project.id)).rejects.toThrow("git merge --abort");
      await a.storage.reconcile(a.project.id).catch(() => {});
      const status = await a.storage.statusFor(a.project.id);
      expect(status.state).toBe("error");
      expect(status.detail).toContain("git merge --abort");
      expect(all(a.dir)).toEqual(before);
      expect([git(["rev-parse", "HEAD"], a.dir), git(["rev-parse", "main"], remote)]).toEqual(at);
      git(["merge", "--abort"], a.dir);
      expect((await a.storage.sync(a.project.id)).state).toBe("synced");
      await b.storage.sync(a.project.id);
      for (const m of [a, b]) expect(titles(m, a.project.id)).toEqual(["Later", "Mine", "Theirs"]);
      expect(() => git(["grep", "-q", "<<<<<<<", "main"], remote)).toThrow();
    });
  }

  // Each stops at README.md, so the project's data still reads and what is made meanwhile is written and committed.
  for (const what of ["rebase", "cherry-pick", "am"]) {
    it(`keeps the tickets made during a ${what} that is undone`, async () => {
      const { a, b } = await begun();
      const readme = path.join(a.dir, "README.md");
      const save = (text: string, name: string) => {
        fs.writeFileSync(readme, text);
        git(["add", "README.md"], a.dir);
        git([...as, "commit", "-q", "-m", name], a.dir);
        return git(["rev-parse", "HEAD"], a.dir);
      };
      await a.storage.sync(a.project.id);
      git(["checkout", "-q", "-b", "side"], a.dir);
      const first = save("side\n", "first");
      const second = save("side, again\n", "second");
      git(["checkout", "-q", "main"], a.dir);
      save("ours\n", "ours");
      const patches = path.join(root, `patches-${next()}`);
      fs.writeFileSync(patches, `${git(["format-patch", "-2", "--stdout", second], a.dir)}\n`);
      tryGit([...as, ...{ rebase: ["rebase", "-q", "side"], "cherry-pick": ["cherry-pick", first, second], am: ["am", patches] }[what]!], a.dir);
      await b.storage.sync(a.project.id);
      a.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
      const failed = await a.storage.publish(a.project.id, "write").then((status) => status.detail, (error: Error) => error.message);
      expect(failed).toContain(`git ${what} --abort`);
      expect((await a.storage.statusFor(a.project.id)).detail).toContain(`git ${what} --abort`);
      git([what, "--abort"], a.dir);
      await a.storage.reconcile(a.project.id);
      expect((await a.storage.sync(a.project.id)).state).toBe("synced");
      await b.storage.sync(a.project.id);
      for (const m of [a, b]) expect(titles(m, a.project.id)).toEqual(["During", "Mine", "Theirs"]);
    });
  }

  for (const [how, settle] of ways)
    it(`loses nobody's ticket when a merge is finished by hand: ${how}`, async () => {
      const three = await both(["merge", "-q", "origin/main"]);
      const { a, remote } = three;
      const tip = git(["rev-parse", "main"], remote);
      const head = git(["rev-parse", "HEAD"], a.dir);
      await during(a, "During");
      expect([git(["rev-parse", "HEAD"], a.dir), git(["rev-parse", "main"], remote)]).toEqual([head, tip]);
      settle(a.dir);
      git(["add", "-A"], a.dir);
      git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
      await settled(three, everyone);
    });

  for (const [how, settle] of ways)
    it(`loses nobody's ticket when a rebase is finished by hand: ${how}`, async () => {
      const three = await both(["fetch", "-q"]);
      const { a } = three;
      await later();
      tryGit([...as, "rebase", "-q", "origin/main"], a.dir);
      expect((await a.storage.statusFor(a.project.id)).detail).toContain("git rebase --abort");
      await during(a, "During");
      for (let i = 0; i < 9 && fs.existsSync(path.join(a.dir, ".git", "rebase-merge")); i++) {
        settle(a.dir);
        git(["add", "-A"], a.dir);
        tryGit(["-c", "core.editor=true", ...as, "rebase", "--continue"], a.dir);
        if (fs.existsSync(path.join(a.dir, ".git", "rebase-merge"))) tryGit(["-c", "core.editor=true", ...as, "rebase", "--skip"], a.dir);
      }
      expect(git(["status"], a.dir)).not.toContain("rebase in progress");
      await settled(three, everyone);
    });

  it("goes on as if nothing had been after a rebase that stopped in its own files is undone", async () => {
    const three = await both(["fetch", "-q"]);
    const { a } = three;
    tryGit([...as, "rebase", "-q", "origin/main"], a.dir);
    await during(a, "During");
    git(["rebase", "--abort"], a.dir);
    await settled(three, everyone);
  });

  it("waits for a person still at files that do not read, and loses nothing once they are done", async () => {
    const three = await both(["merge", "-q", "origin/main"]);
    const { a } = three;
    git(["checkout", "HEAD", "--", ".tomrade"], a.dir);
    git(["add", "-A"], a.dir);
    git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
    const file = path.join(a.dir, ".tomrade/state/items.jsonl");
    const whole = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, `${whole}<<<<<<< at it\n`);
    const head = git(["rev-parse", "HEAD"], a.dir);
    for (let i = 0; i < 2; i++) await a.storage.sync(a.project.id).catch(() => {});
    expect((await a.storage.statusFor(a.project.id)).state).toBe("error");
    expect([fs.readFileSync(file, "utf8"), git(["rev-parse", "HEAD"], a.dir)]).toEqual([`${whole}<<<<<<< at it\n`, head]);
    fs.writeFileSync(file, whole);
    await settled(three, ["Later", "Mine", "Theirs"]);
  });

  for (const [how, settle] of ways)
    it(`loses neither a ticket nor its history when something is made before Tomrade sees the merge done: ${how}`, async () => {
      const three = await both(["merge", "-q", "origin/main"]);
      const { a } = three;
      settle(a.dir);
      git(["add", "-A"], a.dir);
      git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
      fs.writeFileSync(path.join(a.dir, ".tomrade/state/items.jsonl.orig"), "left by a merge tool");
      a.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await settled(three, everyone);
    });

  /** Runs once where Tomrade waits for something else. */
  const whileIn = (m: Awaited<ReturnType<typeof both>>["a"], name: string, then: () => unknown) => {
    const storage = m.storage as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = storage[name]!;
    storage[name] = async function (this: unknown, ...args) {
      storage[name] = real;
      const answer = await real.apply(this, args);
      then();
      return answer;
    };
  };

  for (const how of ["--mixed", "--soft"])
    it(`takes in what a reset went to while the files stayed: ${how}`, async () => {
      const three = await onlyTheirs();
      git(["reset", "-q", how, "origin/main"], three.a.dir);
      await settled(three, ["Mine", "Theirs"]);
    });

  it("takes in what a person pulled while Tomrade was about to write", async () => {
    const three = await onlyTheirs();
    const { a } = three;
    a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
    git(["checkout", "-q", "--", ".tomrade"], a.dir);
    whileIn(a, "checkVisibility", () => git(["merge", "-q", "--ff-only", "origin/main"], a.dir));
    await a.storage.publish(a.project.id, "write").catch(() => {});
    await settled(three, ["Later", "Mine", "Theirs"]);
  });

  for (const where of ["askRemote", "checkVisibility", "ownBy"])
    it(`leaves alone a merge the person begins while Tomrade waits: ${where}`, async () => {
      const three = await both(["status"]);
      const { a } = three;
      a.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
      git(["checkout", "-q", "--", ".tomrade"], a.dir);
      let before = {};
      whileIn(a, where, () => {
        git(["checkout", "-q", "--", ".tomrade"], a.dir);
        tryGit([...as, "merge", "-q", "origin/main"], a.dir);
        git(["checkout", "origin/main", "--", ".tomrade"], a.dir);
        expect(underWayIn(a.dir)).toBe("merge");
        before = all(a.dir);
      });
      await a.storage.sync(a.project.id).catch(() => {});
      expect(all(a.dir)).toEqual(before);
      git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
      await settled(three, everyone);
    });

  it("does not hinder the undoing of a merge begun while Tomrade was about to write", async () => {
    const three = await both(["status"]);
    const { a } = three;
    a.items.update(a.project.id, a.items.list({ projectId: a.project.id }).find((i) => i.title === "Later")!.id, { title: "Later on" }, "human");
    git(["checkout", "-q", "--", ".tomrade"], a.dir);
    whileIn(a, "checkVisibility", () => {
      git(["checkout", "-q", "--", ".tomrade"], a.dir);
      tryGit([...as, "merge", "-q", "origin/main"], a.dir);
      expect(underWayIn(a.dir)).toBe("merge");
    });
    await a.storage.publish(a.project.id, "write").catch(() => {});
    git(["merge", "--abort"], a.dir);
    await a.storage.reconcile(a.project.id);
    await a.storage.sync(a.project.id);
    await three.b.storage.sync(a.project.id);
    for (const m of [a, three.b]) expect(titles(m, a.project.id)).toEqual(["Later on", "Mine", "Theirs"]);
  });

  it("does not take for read what lands beside files that do not read", async () => {
    const three = await both(["merge", "-q", "origin/main"]);
    const { a, b } = three;
    git(["checkout", "origin/main", "--", ".tomrade"], a.dir);
    git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
    git(["push", "-q", "origin", "HEAD:main"], a.dir);
    const file = path.join(a.dir, ".tomrade/state/boards.jsonl");
    const whole = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, `${whole}<<<<<<< at it\n`);
    await a.storage.sync(a.project.id).catch(() => {});
    b.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await b.storage.sync(a.project.id);
    await a.storage.sync(a.project.id).catch(() => {});
    fs.writeFileSync(file, whole);
    await settled(three, everyone);
  });

  for (const [how, settle] of ways)
    it(`takes in both sides of a merge done by hand somewhere else: ${how}`, async () => {
      const three = await both(["push", "-q", "origin", "HEAD:refs/heads/side"]);
      const { a, b, remote } = three;
      const work = path.join(root, `plain-${next()}`);
      git(["clone", "-q", "--branch", "side", remote, work], root);
      tryGit([...as, "merge", "-q", "origin/main"], work);
      settle(work);
      git(["add", "-A"], work);
      git([...as, "commit", "-q", "-m", "merged by hand"], work);
      git(["push", "-q", "origin", "HEAD:main"], work);
      b.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await b.storage.sync(a.project.id);
      await settled(three, everyone);
    });

  it("takes in both sides of a merge done somewhere else, though it was stopped right after that landed", async () => {
    const three = await both(["push", "-q", "origin", "HEAD:refs/heads/side"]);
    const { a, remote } = three;
    const work = path.join(root, `plain-${next()}`);
    git(["clone", "-q", "--branch", "side", remote, work], root);
    tryGit([...as, "merge", "-q", "origin/main"], work);
    git(["checkout", "HEAD", "--", ".tomrade"], work);
    git(["add", "-A"], work);
    git([...as, "commit", "-q", "-m", "merged by hand"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    a.items.create({ title: "During", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const storage = a.storage as unknown as Record<string, unknown>;
    const real = storage.takeSaid;
    storage.takeSaid = () => { storage.takeSaid = real; throw new Error("cut off"); };
    await a.storage.sync(a.project.id).catch(() => {});
    storage.takeSaid = real;
    await settled(three, everyone);
  });

  for (const [how, settle] of ways)
    it(`is settled alike by two that both look through the same merge: ${how}`, async () => {
      const three = await both(["status"]);
      pushedByHand(three.a.dir, settle);
      await three.b.storage.sync(three.a.project.id);
      three.b.items.create({ title: "During", projectId: three.a.project.id, boardId: three.a.board.id, by: "human" });
      await three.b.storage.sync(three.a.project.id);
      await settled(three, everyone);
    });

  for (const words of ["amended", "written anew"])
    it(`takes in Tomrade's commit that a person made their own, under a merge that kept only that: ${words}`, async () => {
      const { a, b, remote, id } = await twoShared();
      const c = await machine("begun-c", {}, "device-c");
      expect(await c.storage.attachRemote("git", { remote, branch: "main" })).toBe(id);
      const cDir = c.storage.entry(id)!.dir!;
      titled(b, id, "Mine", "Mine, by B");
      await b.storage.sync(id);
      fs.renameSync(remote, `${remote}-away`);
      titled(c, id, "Second", "Second, by C");
      await c.storage.sync(id).catch(() => {});
      fs.renameSync(`${remote}-away`, remote);
      if (words === "amended") {
        await later();
        git([...as, "commit", "-q", "--amend", "-m", "my own words"], cDir);
      } else {
        git(["reset", "-q", "--soft", "origin/main"], cDir);
        git([...as, "commit", "-q", "-m", "my own words"], cDir);
      }
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], cDir);
      pushedByHand(cDir, (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir));
      for (const m of [a, c, b, a, c, b, a]) await m.storage.sync(id);
      for (const m of [a, b, c]) expect(titles(m, id)).toEqual(["Mine, by B", "Second, by C", "Theirs"]);
    });

  it("takes in what a person changed in a branch without Tomrade, and merged", async () => {
    const { a, b, remote, id } = await twoShared();
    const work = path.join(root, `plain-${next()}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    const state = readArtifact(work)!;
    state.tables.items.find((row) => row.title === "Second")!.title = "Second, by hand";
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(work, state);
    git([...as, "commit", "-q", "-am", "a word"], work);
    titled(b, id, "Mine", "Mine, by B");
    await b.storage.sync(id);
    git(["fetch", "-q"], work);
    pushedByHand(work, (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir));
    for (const m of [a, b, a, b]) await m.storage.sync(id);
    for (const m of [a, b]) expect(titles(m, id)).toEqual(["Mine, by B", "Second, by hand", "Theirs"]);
  });

  for (const how of ["--mixed", "--soft"])
    it(`takes in a person's own commit that a reset went to while the files stayed: ${how}`, async () => {
      const { a, b, remote, id } = await twoShared();
      const work = path.join(root, `plain-${next()}`);
      git(["clone", "-q", "--branch", "main", remote, work], root);
      const state = readArtifact(work)!;
      state.tables.items.find((row) => row.title === "Second")!.title = "Second, by hand";
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(work, state);
      git([...as, "commit", "-q", "-am", "a word"], work);
      git(["push", "-q", "origin", "HEAD:main"], work);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
      git(["reset", "-q", how, "origin/main"], a.dir);
      for (const m of [a, b, a]) await m.storage.sync(id);
      for (const m of [a, b]) expect(titles(m, id)).toEqual(["Mine", "Second, by hand", "Theirs"]);
    });

  it("rebuilds only once what a merge by hand left out is in the folder", async () => {
    const { a, b, remote, id } = await twoShared();
    titled(b, id, "Mine", "Mine, by B");
    await b.storage.sync(id);
    fs.renameSync(remote, `${remote}-away`);
    titled(a, id, "Second", "Second, by A");
    await a.storage.sync(id).catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
    tryGit([...as, "merge", "-q", "origin/main"], a.dir);
    git(["checkout", "HEAD", "--", ".tomrade"], a.dir);
    git([...as, "commit", "-q", "-am", "merged by hand"], a.dir);
    await a.storage.rebuild(id);
    for (const m of [a, b, a]) await m.storage.sync(id);
    for (const m of [a, b]) expect(titles(m, id)).toEqual(["Mine, by B", "Second, by A", "Theirs"]);
  });

  for (const cut of ["noteConflicts", "savePublished", "goBy"])
    it(`loses nothing when it is stopped while it takes in what a reset went to: ${cut}`, async () => {
      const three = await onlyTheirs();
      const { a } = three;
      git(["reset", "-q", "--mixed", "origin/main"], a.dir);
      const storage = a.storage as unknown as Record<string, unknown>;
      const real = storage[cut];
      storage[cut] = () => { storage[cut] = real; throw new Error("cut off"); };
      await a.storage.sync(a.project.id).catch(() => {});
      storage[cut] = real;
      await settled(three, ["Mine", "Theirs"]);
    });

  it("goes on once the remote no longer has what a newer Tomrade wrote", async () => {
    const three = await onlyTheirs();
    const { a, remote } = three;
    const work = path.join(root, `plain-${next()}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    const file = path.join(work, ".tomrade/project.json");
    const good = fs.readFileSync(file, "utf8");
    const push = (text: string) => {
      fs.writeFileSync(file, text);
      git([...as, "commit", "-q", "-am", "tomrade: another"], work);
      git(["push", "-q", "origin", "HEAD:main"], work);
    };
    push(good.replace(/("schemaVersion":\s*)\d+/, "$19999"));
    for (let i = 0; i < 2; i++) expect((await a.storage.sync(a.project.id)).state).toBe("error");
    push(good);
    await a.storage.sync(a.project.id);
    await settled(three, ["Mine", "Theirs"]);
  });
});
