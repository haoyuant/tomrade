/**
 * What a person did with git before Tomrade looked: commits moved, amended and squashed, merges pushed from elsewhere.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { git, machine, next, root } from "./git-kit.js";
import { as, begun, both, later, pushedByHand, settled, titled, titles, tryGit, twoShared } from "./merge-by-hand-kit.js";

describe("a merge the person began in the folder", { timeout: spawnBudget(90_000) }, () => {
  describe("commits that were put elsewhere", () => {
    type M = Awaited<ReturnType<typeof machine>>;
    /** What `work` commits here stays here, and the remote is then known as it is by now. */
    const apart = async (three: { remote: string; id: string }, m: M, work: () => void | Promise<void>) => {
      fs.renameSync(three.remote, `${three.remote}-away`);
      await work();
      await m.storage.sync(three.id).catch(() => {});
      fs.renameSync(`${three.remote}-away`, three.remote);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], dirOf(m, three.id));
      await later();
    };
    const dirOf = (m: M, id: string) => m.storage.entry(id)!.dir!;
    const rebased = (dir: string, take: string) => {
      const tip = git(["rev-parse", "HEAD"], dir);
      tryGit([...as, "rebase", "-q", "origin/main"], dir);
      for (let i = 0; i < 20 && fs.existsSync(path.join(dir, ".git", "rebase-merge")); i++) {
        tryGit(["checkout", take, "--", ".tomrade"], dir);
        git(["add", "-A"], dir);
        tryGit([...as, "rebase", "--continue"], dir);
      }
      expect(git(["merge-base", "HEAD", "origin/main"], dir)).toBe(git(["rev-parse", "origin/main"], dir));
      expect(git(["rev-parse", "HEAD"], dir)).not.toBe(tip);
    };
    const numbered = (m: M, id: string) => m.items.list({ projectId: id }).map((i) => `${i.keyNum} ${i.title}`).sort();
    const alike = async (id: string, machines: M[], want: string[]) => {
      for (let i = 0; i < 2; i++) for (const m of machines) await m.storage.sync(id);
      for (const m of machines) {
        expect(titles(m, id)).toEqual(want);
        expect(numbered(m, id)).toEqual(numbered(machines[0]!, id));
        expect(new Set(m.items.list({ projectId: id }).map((i) => i.keyNum)).size).toBe(want.length);
      }
    };

    for (const take of ["REBASE_HEAD", "--theirs"])
      it(`leaves a ticket others have its number, and goes on, when a rebase kept only its own: ${take}`, async () => {
        const { a, b, remote, id } = await twoShared();
        a.items.create({ title: "Of A", projectId: id, boardId: a.board.id, by: "human" });
        await a.storage.sync(id);
        const was = numbered(a, id).find((row) => row.endsWith("Of A"))!;
        await apart({ remote, id }, b, () => void b.items.create({ title: "Of B", projectId: id, boardId: a.board.id, by: "human" }));
        rebased(dirOf(b, id), take);
        a.items.create({ title: "Of A too", projectId: id, boardId: a.board.id, by: "human" });
        await a.storage.sync(id);
        await alike(id, [b, a], ["Mine", "Of A", "Of A too", "Of B", "Second", "Theirs"]);
        expect(numbered(b, id)).toContain(was);
      });

    it("takes in what somebody squashed into a commit it had read", async () => {
      const { a, b, remote, id } = await twoShared();
      const c = await machine("begun-c", {}, "device-c");
      await c.storage.attachRemote("git", { remote, branch: "main" });
      const dir = dirOf(b, id);
      const under = git(["rev-parse", "HEAD"], dir);
      const make = (m: M, title: string) => m.items.create({ title, projectId: id, boardId: a.board.id, by: "human" });
      make(b, "Of B");
      await b.storage.sync(id);
      await a.storage.sync(id);
      const first = git(["log", "-1", "--format=%ad", "--date=raw"], dir);
      await later();
      await apart({ remote, id }, b, () => void make(b, "New"));
      // As a fixup onto a branch that has gone on leaves it: the first one's time, and what both had.
      git(["branch", "-q", "tip"], dir);
      git(["checkout", "-q", "--detach", under], dir);
      git([...as, "commit", "-q", "--allow-empty", "-m", "the branch went on"], dir);
      git(["checkout", "tip", "--", "."], dir);
      const [name, email] = git(["log", "-1", "--format=%an%n%ae", "origin/main"], dir).split("\n");
      git(["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "--date", first, "-m", "squashed"], dir);
      git(["push", "-q", "--force", "origin", "HEAD:main"], dir);
      git(["checkout", "-q", "-B", "main"], dir);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], dirOf(a, id));
      git(["reset", "-q", "--hard", "origin/main"], dirOf(a, id));
      await alike(id, [a, b, c], ["Mine", "New", "Of B", "Second", "Theirs"]);
    });

    for (const table of ["oplog", "items"])
      it(`rebuilds a cache damaged in its ${table} though the person has merged since`, async () => {
        const { a: first, b, remote, id } = await twoShared();
        const a = await machine("begun-c", {}, "device-c", fs.mkdtempSync(path.join(root, "cache-")));
        await a.storage.attachRemote("git", { remote, branch: "main" });
        b.items.create({ title: "Of B", projectId: id, boardId: first.board.id, by: "human" });
        await b.storage.sync(id);
        await apart({ remote, id }, a, () => void a.items.create({ title: "Of A", projectId: id, boardId: first.board.id, by: "human" }));
        const pool = a.ctx.db;
        const { rootpage } = pool.for(id).prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table) as { rootpage: number };
        const size = pool.for(id).pragma("page_size", { simple: true }) as number;
        pool.close(id);
        const fd = fs.openSync(pool.pathFor(id), "r+");
        fs.writeSync(fd, Buffer.alloc(size, 0x5a), 0, size, (rootpage - 1) * size);
        fs.closeSync(fd);
        pool.open(id);
        pushedByHand(dirOf(a, id), (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir));
        await a.storage.sync(id).catch(() => {});
        expect((await a.storage.rebuild(id)).unkept).toMatchObject({ unread: true });
        expect((await a.storage.statusFor(id)).state).not.toBe("error");
        await alike(id, [a, b], ["Mine", "Of A", "Of B", "Second", "Theirs"]);
      });

    it("does not bring back what was made and deleted before a rebase", async () => {
      const { a, b, remote, id } = await twoShared();
      titled(a, id, "Mine", "Mine, by A");
      await a.storage.sync(id);
      await apart({ remote, id }, b, async () => {
        const gone = b.items.create({ title: "Gone", projectId: id, boardId: a.board.id, by: "human" });
        await b.storage.sync(id).catch(() => {});
        b.items.delete(id, gone.id, "human");
      });
      rebased(dirOf(b, id), "--theirs");
      await alike(id, [b, a], ["Mine, by A", "Second", "Theirs"]);
    });

    it("loses nothing when a rebased commit that did not read is mended, and then amended", async () => {
      const { a, b, remote, id } = await twoShared();
      titled(a, id, "Mine", "Mine, by A");
      a.items.create({ title: "Of A", projectId: id, boardId: a.board.id, by: "human" });
      await a.storage.sync(id);
      await apart({ remote, id }, b, () => {
        titled(b, id, "Second", "Second, by B");
        b.items.delete(id, b.items.list({ projectId: id }).find((i) => i.title === "Theirs")!.id, "human");
      });
      rebased(dirOf(b, id), "--theirs");
      await apart({ remote, id }, b, () => {});
      git([...as, "commit", "-q", "--amend", "-m", "my own words"], dirOf(b, id));
      await alike(id, [b, a], ["Mine, by A", "Of A", "Second, by B"]);
    });

    for (const words of [["--no-edit"], ["-m", "my own words"]])
      it(`takes a merge of Tomrade's at its word though a person amended it: ${words[0]}`, async () => {
        const { a, b, remote, id } = await twoShared();
        const c = await machine("begun-c", {}, "device-c");
        await c.storage.attachRemote("git", { remote, branch: "main" });
        await apart({ remote, id }, a, () => titled(a, id, "Mine", "Mine, by A"));
        b.items.create({ title: "Of B", projectId: id, boardId: a.board.id, by: "human" });
        await b.storage.sync(id);
        a.items.create({ title: "During", projectId: id, boardId: a.board.id, by: "human" });
        a.items.delete(id, a.items.list({ projectId: id }).find((i) => i.title === "Second")!.id, "human");
        await a.storage.sync(id);
        await later();
        git([...as, "commit", "-q", "--amend", ...words], a.dir);
        git(["push", "-q", "--force", "origin", "HEAD:main"], a.dir);
        await alike(id, [c, a, b], ["During", "Mine, by A", "Of B", "Theirs"]);
      });

    it("does not bring back what was deleted on top of a merge of Tomrade's that a person amended", async () => {
      const { a, b, remote, id } = await twoShared();
      const c = await machine("begun-c", {}, "device-c");
      await c.storage.attachRemote("git", { remote, branch: "main" });
      // Only the merge itself has this one: c's own commit under it is older than all of b's.
      await apart({ remote, id }, c, () => {});
      fs.writeFileSync(path.join(dirOf(c, id), "README.md"), "by c\n");
      git([...as, "commit", "-q", "-am", "by c"], dirOf(c, id));
      titled(b, id, "Mine", "Mine, by B");
      await b.storage.sync(id);
      c.items.create({ title: "Of C", projectId: id, boardId: a.board.id, by: "human" });
      await c.storage.sync(id);
      await later();
      git([...as, "commit", "-q", "--amend", "-m", "my own words"], dirOf(c, id));
      git(["push", "-q", "--force", "origin", "HEAD:main"], dirOf(c, id));
      await alike(id, [a, b, c], ["Mine, by B", "Of C", "Second", "Theirs"]);
      a.items.delete(id, a.items.list({ projectId: id }).find((i) => i.title === "Of C")!.id, "human");
      await alike(id, [a, b, c], ["Mine, by B", "Second", "Theirs"]);
    });

    it("does not bring back what was deleted after a merge that had left it out", async () => {
      const { a, b, remote, id } = await twoShared();
      b.items.create({ title: "Of B", projectId: id, boardId: a.board.id, by: "human" });
      await b.storage.sync(id);
      await apart({ remote, id }, a, () => titled(a, id, "Mine", "Mine, by A"));
      pushedByHand(a.dir, (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir));
      await b.storage.sync(id);
      await apart({ remote, id }, a, () => {});
      b.items.delete(id, b.items.list({ projectId: id }).find((i) => i.title === "Of B")!.id, "human");
      await alike(id, [b, a], ["Mine, by A", "Second", "Theirs"]);
    });
  });

  it("rebuilds from no folder that a person is at, and looks through what they did first", async () => {
    const three = await both(["merge", "-q", "origin/main"]);
    const { a } = three;
    git(["checkout", "origin/main", "--", ".tomrade"], a.dir);
    await expect(a.storage.rebuild(a.project.id)).rejects.toThrow("git merge --abort");
    git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
    await a.storage.rebuild(a.project.id);
    await settled(three, ["Later", "Mine", "Theirs"]);
  });

  it("syncs a project moved out of a repository the person is at", async () => {
    const { a } = await both(["merge", "-q", "origin/main"]);
    await a.storage.sync(a.project.id).catch(() => {});
    const plain = path.join(root, `moved-${next()}`);
    fs.mkdirSync(plain);
    await a.storage.setFolder(a.project.id, plain).catch(() => {});
    if (a.storage.entry(a.project.id)!.dir === plain) expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    else throw new Error("not moved");
  });

  it("knows what was there before a merge that was open at the first look", async () => {
    const three = await both(["merge", "-q", "origin/main"]);
    const { a } = three;
    (a.storage as unknown as { note: (id: string, name: string, text: null) => void }).note(a.project.id, "read", null);
    await a.storage.sync(a.project.id).catch(() => {});
    git(["checkout", "HEAD", "--", ".tomrade"], a.dir);
    git(["add", "-A"], a.dir);
    git([...as, "commit", "-q", "-m", "merged by hand"], a.dir);
    await settled(three, ["Later", "Mine", "Theirs"]);
  });

  it("does not take for deleted what a repository cloned anew never had", async () => {
    const three = await both(["status"]);
    const { a, remote } = three;
    fs.rmSync(path.join(a.dir, ".git"), { recursive: true });
    for (const name of fs.readdirSync(a.dir)) fs.rmSync(path.join(a.dir, name), { recursive: true });
    git(["clone", "-q", "--branch", "main", remote, a.dir], root);
    await settled(three, ["Later", "Mine", "Theirs"]);
  });

  it("sorts out a merge finished and pushed by hand before Tomrade looked, and a branch thrown away for the remote's", async () => {
    const pushed = await both(["merge", "-q", "--no-commit", "-X", "ours", "origin/main"]);
    git(["checkout", "HEAD", "--", ".tomrade"], pushed.a.dir);
    git([...as, "commit", "-q", "-m", "merged by hand"], pushed.a.dir);
    git(["push", "-q", "origin", "HEAD:main"], pushed.a.dir);
    await settled(pushed, ["Later", "Mine", "Theirs"]);
    const reset = await both(["reset", "-q", "--hard", "origin/main"]);
    await settled(reset, ["Later", "Mine", "Theirs"]);
  });

  it("does not bring back what somebody deleted, when a plain pull by hand brought it", async () => {
    const { a, b, remote } = await begun();
    await b.storage.sync(a.project.id);
    await a.storage.sync(a.project.id);
    const gone = b.items.list({ projectId: a.project.id }).find((i) => i.title === "Mine")!;
    b.items.delete(a.project.id, gone.id, "human");
    await b.storage.sync(a.project.id);
    git([...as, "pull", "-q", "--ff-only", "origin", "main"], a.dir);
    await a.storage.reconcile(a.project.id);
    await a.storage.sync(a.project.id);
    expect(titles(a, a.project.id)).toEqual(["Theirs"]);
    expect(git(["rev-parse", "HEAD"], a.dir)).toBe(git(["rev-parse", "main"], remote));
  });

  it("lets a later edit here stand against an earlier one there, both made before a merge finished by hand", async () => {
    const { a, b, remote } = await begun();
    await b.storage.sync(a.project.id);
    await a.storage.sync(a.project.id);
    const mine = a.items.list({ projectId: a.project.id }).find((i) => i.title === "Mine")!;
    b.items.update(a.project.id, mine.id, { title: "Earlier, there" }, "human");
    await b.storage.sync(a.project.id);
    fs.renameSync(remote, `${remote}-away`);
    a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.sync(a.project.id).catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
    tryGit([...as, "merge", "-q", "origin/main"], a.dir);
    a.items.update(a.project.id, mine.id, { title: "Later, here" }, "human");
    await a.storage.publish(a.project.id, "write").catch(() => {});
    git(["merge", "--abort"], a.dir);
    await a.storage.reconcile(a.project.id);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    await b.storage.sync(a.project.id);
    for (const m of [a, b]) expect(titles(m, a.project.id)).toEqual(["Later", "Later, here", "Theirs"]);
  });
});
