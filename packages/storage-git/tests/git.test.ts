/**
 * Against a real bare repository, because the point of a dedicated repository
 * is that git does the moving: Tomrade commits and pushes the project's own
 * folder, brings a teammate's push in, and never forces. Inside someone's own
 * checkout it writes its subtree and touches nothing else.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { fakeProgram, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { GitTooOldError, underWayIn } from "@tomradex/git";
import { ARTIFACT_DIR, GitError, GitFolder, Storage, clearStaleIndexLock, digestState, gitRunner, mergeHubManifests, parseHubManifest, probeUrl, readArtifact, writeArtifact, type Git } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-git-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/** Whether this disk takes two spellings in capitals for one folder. */
const foldsCase = fs.existsSync(path.join(path.dirname(root), path.basename(root).toUpperCase()));

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" } }).trim();

let n = 0;
function bareRemote(): string {
  const dir = path.join(root, `remote-${n++}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], dir);
  return dir;
}

// The snapshot timers must never fire mid-test: a timed publish fetches, merges and pushes, and a loaded machine can run a test past a minute.
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

async function machine(label: string, storage: Record<string, unknown> = {}, device?: string, cacheDir?: string) {
  const hubDir = path.join(root, `${label}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, cacheDir, device, plugins: [[Storage, { ...QUIET, ...storage }], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  return { ...bag, storage: bag.ctx.storage, hubDir, dir: bag.hub.catalog.project(bag.project.id)!.dir! };
}

/** A teammate without Tomrade: clone the remote, edit the text, push. */
function teammateEdits(remote: string, edit: (dir: string) => void): void {
  const work = path.join(root, `mate-${n++}`);
  git(["clone", "-q", "--branch", "main", remote, work], root);
  git(["config", "user.email", "mate@localhost"], work);
  git(["config", "user.name", "Mate"], work);
  edit(work);
  git(["add", "-A"], work);
  git(["commit", "-q", "-m", "teammate"], work);
  git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
}

describe.skipIf(process.platform === "win32")("a link a teammate pushed", { timeout: spawnBudget(30_000) }, () => {
  const shared = async (label: string) => {
    const a = await machine(label);
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const outside = path.join(root, `outside-${n++}`);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "keep.txt"), "keep");
    const untouched = () => {
      expect(fs.readdirSync(outside)).toEqual(["keep.txt"]);
      expect(fs.readFileSync(path.join(outside, "keep.txt"), "utf8")).toBe("keep");
    };
    const push = (rel: string, to = path.join(outside, "keep.txt")) =>
      teammateEdits(remote, (work) => {
        const at = path.join(work, ".tomrade", rel);
        fs.rmSync(at, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.symlinkSync(to, at);
        // `*.tmp` is ignored there.
        git(["add", "-f", path.join(".tomrade", rel)], work);
      });
    const mine = (title: string) => a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
    return { ...a, remote, outside, untouched, push, mine };
  };

  for (const moved of [false, true]) {
    const how = moved ? "with changes of ours to merge" : "with nothing of ours to merge";
    it(`stays out of the folder where Tomrade keeps its data, and the status names it, ${how}`, async () => {
      const a = await shared("links");
      a.push("state", a.outside);
      if (moved) a.mine("Later");
      const head = git(["rev-parse", "HEAD"], a.dir);
      await expect(a.storage.sync(a.project.id)).rejects.toThrow(/\.tomrade\/state is a link/);
      await a.storage.reconcile(a.project.id).catch(() => {});
      expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining(".tomrade/state") });
      expect(fs.lstatSync(path.join(a.dir, ".tomrade", "state")).isSymbolicLink()).toBe(false);
      if (!moved) expect(git(["rev-parse", "HEAD"], a.dir)).toBe(head);
      a.untouched();
      // Taken back there, it goes on by itself.
      teammateEdits(a.remote, (work) => git(["checkout", "-q", "HEAD~1", "--", "."], work) || fs.rmSync(path.join(work, "x"), { force: true }));
      await a.storage.reconcile(a.project.id);
      await a.storage.sync(a.project.id);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    });

    it(`where a file is about to be written is not written through, ${how}`, async () => {
      const a = await shared("tmp-links");
      const rels = ["project.json.tmp", "README.md.tmp", ".gitignore.tmp"];
      for (const rel of rels) a.push(rel);
      if (moved) a.mine("Later");
      await a.storage.sync(a.project.id);
      a.mine("After");
      await a.storage.sync(a.project.id);
      a.untouched();
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    });

    it(`in docs/ is theirs, and the sync goes on, ${how}`, async () => {
      const a = await shared("doc-links");
      a.push("docs/adr", a.outside);
      if (moved) a.mine("Later");
      await a.storage.sync(a.project.id);
      expect(fs.lstatSync(path.join(a.dir, ".tomrade", "docs", "adr")).isSymbolicLink()).toBe(true);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
      a.untouched();
    });
  }

  for (const moved of [false, true]) {
    it(`does not land around a link of ours, which stands and is named, ${moved ? "with" : "without"} changes of ours to merge`, async () => {
      const a = await shared("own-link");
      const state = path.join(a.dir, ".tomrade", "state");
      const real = path.join(root, `aside-${n++}`);
      const b = await machine("own-link-b");
      await b.storage.attachRemote("git", { remote: a.remote, branch: "main" });
      b.items.create({ title: "Theirs", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await b.storage.sync(a.project.id);
      if (moved) git(["-c", "user.email=a@localhost", "-c", "user.name=A", "commit", "-q", "--allow-empty", "-m", "ours"], a.dir);
      fs.renameSync(state, real);
      fs.symlinkSync(a.outside, state);
      const head = git(["rev-parse", "HEAD"], a.dir);
      a.mine("Later");
      for (let i = 0; i < 2; i++) await a.storage.reconcile(a.project.id);
      const status = await a.storage.sync(a.project.id);
      expect(status).toMatchObject({ state: "error", detail: expect.stringContaining(state) });
      expect(fs.lstatSync(state).isSymbolicLink()).toBe(true);
      expect(git(["rev-parse", "HEAD"], a.dir)).toBe(head);
      expect(a.items.list({ projectId: a.project.id }).map((i) => i.title)).not.toContain("Theirs");
      a.untouched();
      fs.rmSync(state);
      fs.renameSync(real, state);
      expect((await a.storage.sync(a.project.id)).state).toBe("synced");
      expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["Later", "Mine", "Theirs"]);
    });
  }

  it("keeps a project from being opened or bound, and nothing of it is left", async () => {
    const a = await shared("clone-links");
    a.push("state", a.outside);
    const b = await machine("clone-links-b");
    const before = fs.readdirSync(path.join(b.hubDir, "projects")).sort();
    await expect(b.storage.attachRemote("git", { remote: a.remote, branch: "main" })).rejects.toThrow(/\.tomrade\/state is a link/);
    expect(fs.readdirSync(path.join(b.hubDir, "projects")).sort()).toEqual(before);
    await a.storage.unbind(a.project.id);
    await expect(a.storage.bind(a.project.id, "git", { remote: a.remote, branch: "main" })).rejects.toThrow(/\.tomrade\/state is a link/);
    expect(a.hub.catalog.project(a.project.id)?.remote).toBeNull();
    a.untouched();
  });

  it("does not slip in between the look and the merge", async () => {
    for (const moved of [false, true]) {
      const a = await shared("race-links");
      teammateEdits(a.remote, (work) => fs.writeFileSync(path.join(work, "notes.txt"), "fine\n"));
      if (moved) a.mine("Later");
      const look = GitFolder.prototype.entriesAt;
      const spy = vi.spyOn(GitFolder.prototype, "entriesAt").mockImplementationOnce(async function (this: GitFolder, ...asked) {
        const entries = await look.apply(this, asked);
        a.push("state", a.outside);
        git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
        return entries;
      });
      try {
        await a.storage.sync(a.project.id).catch(() => {});
      } finally {
        spy.mockRestore();
      }
      expect(fs.readFileSync(path.join(a.dir, "notes.txt"), "utf8")).toBe("fine\n");
      expect(fs.lstatSync(path.join(a.dir, ".tomrade", "state")).isSymbolicLink()).toBe(false);
      a.untouched();
    }
  });
});

describe("a merge the person began in the folder", { timeout: spawnBudget(90_000) }, () => {
  const begun = async () => {
    const a = await machine("begun");
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    fs.writeFileSync(path.join(a.dir, "README.md"), "base\n");
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("begun-b", {}, "device-b");
    await b.storage.attachRemote("git", { remote, branch: "main" });
    b.items.create({ title: "Theirs", projectId: a.project.id, boardId: a.board.id, by: "human" });
    return { a, b, remote };
  };
  const titles = (m: { items: { list(q: { projectId: string }): { title: string }[] } }, projectId: string) => m.items.list({ projectId }).map((i) => i.title).sort();
  const as = ["-c", "user.email=a@localhost", "-c", "user.name=A"];
  const tryGit = (args: string[], dir: string) => { try { git(args, dir); } catch { /* it stops at a conflict */ } };

  /** Theirs pushed, ours committed while the remote was out of reach, and the person at it with git. */
  const both = async (step: string[]) => {
    const { a, b, remote } = await begun();
    const theirDir = b.storage.entry(a.project.id)!.dir!;
    fs.mkdirSync(path.join(theirDir, ".tomrade", "docs"), { recursive: true });
    fs.writeFileSync(path.join(theirDir, ".tomrade", "docs", "plan.md"), "theirs\n");
    await b.storage.sync(a.project.id);
    fs.renameSync(remote, `${remote}-away`);
    a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
    fs.mkdirSync(path.join(a.dir, ".tomrade", "docs"), { recursive: true });
    fs.writeFileSync(path.join(a.dir, ".tomrade", "docs", "plan.md"), "ours\n");
    await a.storage.sync(a.project.id).catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
    tryGit([...as, ...step], a.dir);
    return { a, b, remote };
  };
  const all = (dir: string): Record<string, string> => Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as string[]).filter((rel) => !rel.startsWith(".git") && fs.statSync(path.join(dir, rel)).isFile()).map((rel) => [rel, fs.readFileSync(path.join(dir, rel), "utf8")]));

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
      const patches = path.join(root, `patches-${n++}`);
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

  const during = async (m: Awaited<ReturnType<typeof both>>["a"], title: string) => {
    m.items.create({ title, projectId: m.project.id, boardId: m.board.id, by: "human" });
    await m.storage.publish(m.project.id, "write").catch(() => {});
  };
  /** The titles of the tickets the logs in the folder tell the making of. */
  const logged = (dir: string) => fs.readdirSync(path.join(dir, ".tomrade", "log")).flatMap((name) => fs.readFileSync(path.join(dir, ".tomrade", "log", name), "utf8").split("\n"))
    .flatMap((line) => { try { const op = JSON.parse(line) as { op?: string; entity?: string; patch?: { title?: string } }; return op.op === "create" && op.entity === "item" ? [op.patch?.title] : []; } catch { return []; } }).sort();
  const settled = async ({ a, b, remote }: Awaited<ReturnType<typeof both>>, all: string[]) => {
    await a.storage.reconcile(a.project.id);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    for (const m of [b, a, b]) await m.storage.sync(a.project.id);
    const tip = git(["rev-parse", "main"], remote);
    for (const m of [a, b]) await m.storage.sync(a.project.id);
    // Neither goes on telling the other the same.
    expect(git(["rev-parse", "main"], remote)).toBe(tip);
    for (const m of [a, b]) {
      expect(titles(m, a.project.id)).toEqual(all);
      expect((await m.storage.statusFor(a.project.id)).state).toBe("synced");
      expect(logged(m.storage.entry(a.project.id)!.dir!)).toEqual(expect.arrayContaining(all));
    }
    expect(() => git(["grep", "-q", "-E", "<<<<<<<|>>>>>>>", "main", "--", ".tomrade/project.json", ".tomrade/state", ".tomrade/plugins", ".tomrade/log"], remote)).toThrow();
  };
  const everyone = ["During", "Later", "Mine", "Theirs"];
  const later = () => new Promise((resolve) => setTimeout(resolve, 1100));

  // Every way a person can have settled `.tomrade`, to the loss of one side or to files that do not read.
  const ways: [string, (dir: string) => void][] = [
    ["ours", (dir) => git(["checkout", "HEAD", "--", ".tomrade"], dir)],
    ["theirs", (dir) => git(["checkout", "origin/main", "--", ".tomrade"], dir)],
    ["with the marks left in", () => {}],
    ["with the marks taken out", (dir) => {
      for (const rel of git(["diff", "--name-only", "--diff-filter=U"], dir).split("\n").filter(Boolean)) {
        const at = path.join(dir, rel);
        fs.writeFileSync(at, fs.readFileSync(at, "utf8").split("\n").filter((line) => !/^(<{7}|={7}|>{7})/.test(line)).join("\n"));
      }
    }]
  ];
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

  /** Theirs pushed and fetched, and nothing of ours that they lack. */
  const onlyTheirs = async () => {
    const { a, b, remote } = await begun();
    await b.storage.sync(a.project.id);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir);
    return { a, b, remote };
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
      const work = path.join(root, `plain-${n++}`);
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
    const work = path.join(root, `plain-${n++}`);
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

  /** The person's merge, settled and pushed by hand. */
  const pushedByHand = (dir: string, settle: (dir: string) => void) => {
    tryGit([...as, "merge", "-q", "origin/main"], dir);
    settle(dir);
    git(["add", "-A"], dir);
    git([...as, "commit", "-q", "-m", "merged by hand"], dir);
    git(["push", "-q", "origin", "HEAD:main"], dir);
  };

  for (const [how, settle] of ways)
    it(`is settled alike by two that both look through the same merge: ${how}`, async () => {
      const three = await both(["status"]);
      pushedByHand(three.a.dir, settle);
      await three.b.storage.sync(three.a.project.id);
      three.b.items.create({ title: "During", projectId: three.a.project.id, boardId: three.a.board.id, by: "human" });
      await three.b.storage.sync(three.a.project.id);
      await settled(three, everyone);
    });

  const titled = (m: { items: Awaited<ReturnType<typeof both>>["b"]["items"] }, id: string, from: string, to: string) => m.items.update(id, m.items.list({ projectId: id }).find((i) => i.title === from)!.id, { title: to }, "human");

  /** Two tickets everyone has. */
  const twoShared = async () => {
    const { a, b, remote } = await begun();
    const id = a.project.id;
    a.items.create({ title: "Second", projectId: id, boardId: a.board.id, by: "human" });
    await a.storage.sync(id);
    await b.storage.sync(id);
    await a.storage.sync(id);
    return { a, b, remote, id };
  };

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
    const work = path.join(root, `plain-${n++}`);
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
      const work = path.join(root, `plain-${n++}`);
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
    const work = path.join(root, `plain-${n++}`);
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
    const plain = path.join(root, `moved-${n++}`);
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

describe("something a teammate pushed where the files are", { timeout: spawnBudget(30_000) }, () => {
  // The files' own repository, as Files leaves it: ignored by the project's, and all there is of its history.
  const withFiles = async (place: string, ignored = true) => {
    const a = await machine("over");
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    if (ignored) fs.writeFileSync(path.join(a.dir, ".gitignore"), "/files/\n");
    const files = path.join(a.dir, place);
    fs.mkdirSync(files, { recursive: true });
    git(["init", "-q", "-b", "main"], files);
    fs.writeFileSync(path.join(files, "mine.md"), "mine");
    git(["add", "-A"], files);
    git(["-c", "user.email=f@localhost", "-c", "user.name=F", "commit", "-q", "-m", "mine"], files);
    fs.writeFileSync(path.join(files, ".git", "history"), "all of it");
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const kept = () => {
      expect(fs.readFileSync(path.join(files, ".git", "history"), "utf8")).toBe("all of it");
      expect(fs.readFileSync(path.join(files, "mine.md"), "utf8")).toBe("mine");
    };
    kept();
    return { ...a, remote, kept };
  };
  const put = (remote: string, rel: string, link = false) =>
    teammateEdits(remote, (work) => {
      const at = path.join(work, rel);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      if (link) fs.symlinkSync(root, at);
      else fs.writeFileSync(at, "theirs");
      git(["add", "-f", rel], work);
    });
  /** The remote's branch with one entry put in, or taken out, whatever a working copy would make of it. */
  const putEntry = (remote: string, rel: string, mode: string | null) => {
    const work = path.join(root, `entry-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    git(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", rel], work);
    const oid = git(["rev-parse", mode === "160000" ? "HEAD" : "HEAD:.tomrade/project.json"], work);
    if (mode) git(["update-index", "--add", "--cacheinfo", `${mode},${oid},${rel}`], work);
    git(["-c", "user.email=mate@localhost", "-c", "user.name=Mate", "commit", "-q", "-m", "entry"], work);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
  };
  for (const [place, rel] of [["files", "files"], ["files", "files/mine.md"], [".tomrade/files", ".tomrade/files"], [".tomrade/files-archive", ".tomrade/files-archive"]] as const) {
    for (const link of [false, true]) {
      it.skipIf(link && process.platform === "win32")(`takes nothing of them away: a ${link ? "link" : "file"} at ${rel}`, async () => {
        for (const moved of [false, true]) {
          const a = await withFiles(place);
          put(a.remote, rel, link);
          if (moved) a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
          await expect(a.storage.sync(a.project.id)).rejects.toThrow(rel);
          await a.storage.reconcile(a.project.id).catch(() => {});
          a.kept();
          expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining(rel) });
          teammateEdits(a.remote, (work) => fs.rmSync(path.join(work, rel)));
          expect((await a.storage.sync(a.project.id)).state).toBe("synced");
          a.kept();
        }
      });
    }
  }

  for (const [what, place, rel, mode] of [["a file in place of .tomrade", ".tomrade/files", ".tomrade", "100644"], ["a repository's entry in place of a file", "files", "files/mine.md", "160000"], ["the folder's name in other letters", "files", "Files", "100644"]] as const) {
    it.skipIf(rel === "Files" && !foldsCase)(`takes nothing of them away: ${what}`, async () => {
      for (const moved of [false, true]) {
        const a = await withFiles(place);
        const good = git(["rev-parse", "main"], a.remote);
        putEntry(a.remote, rel, mode);
        if (moved) a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
        await expect(a.storage.sync(a.project.id)).rejects.toThrow(`${rel} in `);
        a.kept();
        expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining(rel) });
        git(["update-ref", "refs/heads/main", good], a.remote);
        expect((await a.storage.sync(a.project.id)).state).toBe("synced");
        a.kept();
      }
    });
  }

  it("takes nothing of them away before they are ignored either", async () => {
    for (const rel of ["files", "files/mine.md"]) for (const moved of [false, true]) {
      const a = await withFiles("files", false);
      put(a.remote, rel);
      if (moved) a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await expect(a.storage.sync(a.project.id)).rejects.toThrow(`${rel} in `);
      await a.storage.reconcile(a.project.id).catch(() => {});
      a.kept();
      expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining(rel) });
    }
  });

  it("takes nothing of them away when the project is bound to a remote that has it", async () => {
    const a = await machine("over-bind");
    const remote = bareRemote();
    const work = path.join(root, `over-work-${n++}`);
    fs.mkdirSync(path.join(work, "files"), { recursive: true });
    git(["init", "-q", "-b", "main"], work);
    fs.writeFileSync(path.join(work, "files", "mine.md"), "theirs");
    git(["add", "-A"], work);
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "seed"], work);
    git(["push", "-q", remote, "HEAD:refs/heads/main"], work);
    fs.writeFileSync(path.join(a.dir, ".gitignore"), "/files/\n");
    fs.mkdirSync(path.join(a.dir, "files"));
    fs.writeFileSync(path.join(a.dir, "files", "mine.md"), "mine");
    await expect(a.storage.bind(a.project.id, "git", { remote, branch: "main" })).rejects.toThrow("files/mine.md in ");
    expect(fs.readFileSync(path.join(a.dir, "files", "mine.md"), "utf8")).toBe("mine");
    expect((await a.storage.statusFor(a.project.id)).detail).toContain("files/mine.md");
    // Out of the way, it goes on by itself.
    fs.renameSync(path.join(a.dir, "files"), path.join(root, `aside-${n++}`));
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(fs.readFileSync(path.join(a.dir, "files", "mine.md"), "utf8")).toBe("theirs");
  });

  it("is told that its git is too old to merge, and keeps what was made here", async () => {
    const a = await withFiles("files");
    put(a.remote, "notes.txt");
    a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const spy = vi.spyOn(GitFolder.prototype, "plan").mockRejectedValue(new GitTooOldError());
    await expect(a.storage.sync(a.project.id)).rejects.toThrow(/git 2\.38/);
    expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringContaining("2.38") });
    spy.mockRestore();
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["Later", "Mine"]);
    expect(fs.existsSync(path.join(a.dir, "notes.txt"))).toBe(true);
  });

  it("leaves a repository's own entry at files/ be, as older commits have it", async () => {
    const a = await withFiles("files");
    putEntry(a.remote, "files", "160000");
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    a.kept();
  });

  const steps: Record<string, [(work: string) => void, (work: string) => void]> = {
    "a file becomes a folder": [(w) => fs.writeFileSync(path.join(w, "files", "a"), "a"), (w) => { fs.rmSync(path.join(w, "files", "a")); fs.mkdirSync(path.join(w, "files", "a")); fs.writeFileSync(path.join(w, "files", "a", "b.md"), "b"); }],
    "a folder becomes a file": [(w) => { fs.mkdirSync(path.join(w, "files", "a")); fs.writeFileSync(path.join(w, "files", "a", "b.md"), "b"); }, (w) => { fs.rmSync(path.join(w, "files", "a"), { recursive: true }); fs.writeFileSync(path.join(w, "files", "a"), "a"); }],
    "a letter changes its case": [(w) => fs.writeFileSync(path.join(w, "files", "Readme.md"), "r"), (w) => git(["mv", "files/Readme.md", "files/README.md"], w)]
  };
  for (const [what, [first, then]] of Object.entries(steps)) for (const moved of [false, true]) {
    it(`does not stop for a files/ folder the project's own repository tracks: ${what}, ${moved ? "with" : "without"} changes of ours`, async () => {
      const a = await machine("tracked");
      const remote = bareRemote();
      a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
      teammateEdits(remote, (work) => { fs.mkdirSync(path.join(work, "files")); first(work); });
      await a.storage.sync(a.project.id);
      teammateEdits(remote, then);
      if (moved) a.items.create({ title: "Later", projectId: a.project.id, boardId: a.board.id, by: "human" });
      expect((await a.storage.sync(a.project.id)).state, `${what}, ${moved}`).toBe("synced");
      expect(git(["status", "--porcelain"], a.dir)).toBe("");
      expect(git(["rev-parse", "HEAD:files"], a.dir)).toBe(git(["rev-parse", "main:files"], remote));
    });
  }

  it("does not stop for a file named files both sides have, nor for files left out here that nobody changed there", async () => {
    const a = await machine("same");
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    teammateEdits(remote, (work) => fs.writeFileSync(path.join(work, "files"), "a file"));
    await a.storage.sync(a.project.id);
    teammateEdits(remote, (work) => fs.writeFileSync(path.join(work, "notes.txt"), "one"));
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");

    const b = await machine("left-out");
    const other = bareRemote();
    b.items.create({ title: "Mine", projectId: b.project.id, boardId: b.board.id, by: "human" });
    fs.mkdirSync(path.join(b.dir, "files"));
    fs.writeFileSync(path.join(b.dir, "files", "own.md"), "own");
    await b.storage.bind(b.project.id, "git", { remote: other, branch: "main" });
    git(["rm", "-r", "-q", "--cached", "files"], b.dir);
    fs.writeFileSync(path.join(b.dir, ".gitignore"), "/files/\n");
    git(["add", ".gitignore"], b.dir);
    git(["-c", "user.email=b@localhost", "-c", "user.name=B", "commit", "-q", "-m", "left out"], b.dir);
    teammateEdits(other, (work) => fs.writeFileSync(path.join(work, "notes.txt"), "one"));
    expect((await b.storage.sync(b.project.id)).state).toBe("synced");
    expect(fs.readFileSync(path.join(b.dir, "files", "own.md"), "utf8")).toBe("own");
  });

  it("does not keep a new project from being bound to a repository with files in it, new ones here or not", async () => {
    const seed = await machine("seed");
    const remote = bareRemote();
    const work = path.join(root, `seed-work-${n++}`);
    fs.mkdirSync(path.join(work, "files"), { recursive: true });
    git(["init", "-q", "-b", "main"], work);
    fs.writeFileSync(path.join(work, "files", "new.md"), "there");
    git(["add", "-A"], work);
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "seed"], work);
    git(["push", "-q", remote, "HEAD:refs/heads/main"], work);
    seed.items.create({ title: "Mine", projectId: seed.project.id, boardId: seed.board.id, by: "human" });
    fs.mkdirSync(path.join(seed.dir, "files"));
    fs.writeFileSync(path.join(seed.dir, "files", "new.md"), "here");
    expect((await seed.storage.bind(seed.project.id, "git", { remote, branch: "main" })).state).toBe("synced");
    expect(fs.readFileSync(path.join(seed.dir, "files", "new.md"), "utf8")).toBe("here");
  });

  it("lands where nothing is in its way, and goes on from there", async () => {
    const a = await machine("over-none");
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    for (const body of ["one", "two"]) {
      teammateEdits(remote, (work) => {
        fs.mkdirSync(path.join(work, "files"), { recursive: true });
        fs.writeFileSync(path.join(work, "files", "brief.md"), body);
      });
      expect((await a.storage.sync(a.project.id)).state).toBe("synced");
      expect(fs.readFileSync(path.join(a.dir, "files", "brief.md"), "utf8")).toBe(body);
    }
  });
});

describe("a dedicated repository", () => {
  it("registers a provider whose config holds no secrets", async () => {
    const { storage } = await machine("providers");
    const provider = storage.describe().find((p) => p.id === "git");
    expect(provider).toBeDefined();
    expect(Object.keys((provider!.schema as { properties: Record<string, unknown> }).properties)).toEqual(["remote", "branch"]);
  });

  it("keeps what the last sync did, where it went and each step, for the person to read", async () => {
    const a = await machine("trace");
    const remote = bareRemote();
    a.items.create({ title: "Traced", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    await a.storage.sync(a.project.id);
    const status = await a.storage.statusFor(a.project.id);
    expect(status.progress).toBeUndefined();
    expect(status.trace).toMatchObject({ remote, branch: "main" });
    expect(status.trace!.steps.map((s) => s.step)).toEqual(expect.arrayContaining(["reaching", "fetching"]));
    expect(status.trace!.steps.every((s) => s.ok)).toBe(true);
  });

  it("binds the project's own folder to a remote, pushes, and a second machine clones it", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    a.items.create({ title: "Pushed", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const status = await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(status.state).toBe("synced");
    expect(status.location).toContain("remote-");
    expect(a.hub.catalog.project(a.project.id)?.git).toBe("dedicated");
    expect(path.normalize(git(["rev-parse", "--show-toplevel"], a.dir))).toBe(fs.realpathSync(a.dir));
    expect(git(["ls-tree", "--name-only", "main", ".tomrade/"], remote)).toContain(".tomrade/project.json");
    expect(JSON.parse(git(["show", "main:.tomrade/project.json"], remote)).repo).toBe("dedicated");

    const b = await machine("b");
    const id = await b.storage.attachRemote("git", { remote, branch: "main" });
    expect(id).toBe(a.project.id);
    expect(b.items.list({ projectId: id }).map((i) => i.title)).toEqual(["Pushed"]);
    const entry = b.hub.catalog.project(id)!;
    expect(entry.git).toBe("dedicated");
    expect(entry.remote).toEqual({ provider: "git", config: { remote, branch: "main" } });
    expect(entry.dir.startsWith(path.join(b.hubDir, "projects"))).toBe(true);
  });

  it.runIf(foldsCase)("binds a project and the Hub, and changes the remote, where the folder is recorded with other capitals than on disk", async () => {
    const hubDir = path.join(root, `capitals-${n++}`);
    fs.mkdirSync(hubDir);
    const respelled = path.join(root, path.basename(hubDir).toUpperCase());
    const bag = await fresh({ hubDir: respelled, plugins: [[Storage, QUIET], storageGit] });
    await settle();
    const { storage } = bag.ctx;
    await storage.ready;
    const dir = bag.hub.catalog.project(bag.project.id)!.dir!;
    expect(dir.startsWith(respelled)).toBe(true);
    for (const remote of [bareRemote(), bareRemote()]) {
      expect((await storage.bind(bag.project.id, "git", { remote, branch: "main" })).state).toBe("synced");
      expect(git(["ls-tree", "--name-only", "main", ".tomrade/"], remote)).toContain(".tomrade/project.json");
    }
    for (const remote of [bareRemote(), bareRemote()]) {
      await storage.bindHub("git", { remote, branch: "main" });
      expect(git(["ls-tree", "--name-only", "main"], remote)).toContain("hub.json");
    }
  });

  it("brings a teammate's push in on sync, and publishes nothing when nothing changed", async () => {
    const a = await machine("ff");
    const remote = bareRemote();
    const item = a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const head = git(["rev-parse", "main"], remote);

    teammateEdits(remote, (work) => {
      const state = readArtifact(work)!;
      state.tables.items.find((r) => r.id === item.id)!.title = "Theirs";
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(work, state);
    });
    expect((await a.storage.statusFor(a.project.id)).state).toBe("behind");
    await a.storage.sync(a.project.id);
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Theirs");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    // Nothing of ours changed, so the sync pushed no commit of its own.
    expect(git(["rev-parse", "main"], remote)).not.toBe(head);
    const after = git(["rev-parse", "main"], remote);
    await a.storage.publish(a.project.id);
    expect(git(["rev-parse", "main"], remote)).toBe(after);
  });

  it("merges a teammate's commits with ours into one merge commit, never forcing", async () => {
    const a = await machine("diverge");
    const remote = bareRemote();
    const item = a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    teammateEdits(remote, (work) => {
      const state = readArtifact(work)!;
      state.tables.items.find((r) => r.id === item.id)!.title = "Theirs";
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(work, state);
    });
    const theirs = git(["rev-parse", "main"], remote);
    a.items.update(a.project.id, item.id, { status: "done" }, "human");
    const status = await a.storage.publish(a.project.id);
    expect(status.state).toBe("synced");
    const head = git(["rev-parse", "main"], remote);
    expect(head).not.toBe(theirs);
    // The remote's tip is a merge commit that has the teammate's commit as a parent.
    expect(git(["rev-list", "--parents", "-n", "1", "main"], remote).split(" ")).toContain(theirs);
    const merged = a.items.get(a.project.id, item.id)!;
    expect(merged.title).toBe("Theirs");
    expect(merged.status).toBe("done");
    expect(JSON.parse(git(["show", "main:.tomrade/state/items.jsonl"], remote))).toMatchObject({ title: "Theirs", status: "done" });
  });

  it("a merge keeps what the other side added outside the project's data, the shared files above all, and a removal there still travels", async () => {
    const a = await machine("keep-a");
    const remote = bareRemote();
    a.items.create({ title: "A's", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("keep-b");
    // Two machines, two device logs: each merge writes the other's into its folder.
    b.hub.deviceId = "device-b";
    const id = await b.storage.attachRemote("git", { remote, branch: "main" });
    const bDir = b.hub.catalog.project(id)!.dir!;
    // A already tracks B's device log when B adds to it: a merge on A writes it into A's folder before git merges.
    b.items.create({ title: "B's first", projectId: id, boardId: b.board.id, by: "human" });
    await b.storage.publish(id);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    b.items.create({ title: "B's", projectId: id, boardId: b.board.id, by: "human" });
    await b.storage.publish(id);
    // What the Files projection pushes beside the project's data.
    teammateEdits(remote, (work) => {
      fs.mkdirSync(path.join(work, "project-files"), { recursive: true });
      fs.writeFileSync(path.join(work, "project-files", "report.md"), "new on the remote\n");
    });
    a.items.create({ title: "A's again", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect((await a.storage.publish(a.project.id)).state).toBe("synced");
    expect(git(["rev-list", "--parents", "-n", "1", "main"], remote).split(" ")).toHaveLength(3);
    expect(git(["show", "main:project-files/report.md"], remote)).toBe("new on the remote");
    expect(fs.existsSync(path.join(a.dir, "project-files", "report.md"))).toBe(true);
    expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["A's", "A's again", "B's", "B's first"]);

    // B never saw the file and moved on meanwhile: its merge takes the file in rather than undoing it.
    b.items.create({ title: "B's again", projectId: id, boardId: b.board.id, by: "human" });
    expect((await b.storage.publish(id)).state).toBe("synced");
    expect(git(["show", "main:project-files/report.md"], remote)).toBe("new on the remote");
    expect(fs.existsSync(path.join(bDir, "project-files", "report.md"))).toBe(true);

    // A removal made there is a change like any other, and reaches the folder that moved too.
    teammateEdits(remote, (work) => fs.rmSync(path.join(work, "project-files", "report.md")));
    a.items.create({ title: "A's third", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect((await a.storage.publish(a.project.id)).state).toBe("synced");
    expect(git(["ls-tree", "--name-only", "-r", "main", "project-files"], remote)).toBe("");
    expect(fs.existsSync(path.join(a.dir, "project-files", "report.md"))).toBe(false);
    expect(git(["status", "--porcelain"], a.dir)).toBe("");
  }, spawnBudget(30_000));

  it("goes on reading, merging and pushing where git checks files out with core.autocrlf=true", async () => {
    const a = await machine("crlf");
    const remote = bareRemote();
    const item = a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    git(["config", "core.autocrlf", "true"], a.dir);
    const itemsFile = path.join(a.dir, ARTIFACT_DIR, "state", "items.jsonl");
    const theirEdit = (title: string, keepRule: boolean) =>
      teammateEdits(remote, (work) => {
        const state = readArtifact(work)!;
        state.tables.items.find((r) => r.id === item.id)!.title = title;
        state.manifest.snapshot!.digest = digestState(state);
        writeArtifact(work, state);
        const attributes = path.join(work, ARTIFACT_DIR, ".gitattributes");
        if (!keepRule) fs.writeFileSync(attributes, fs.readFileSync(attributes, "utf8").split("\n").filter((l) => !l.includes("eol=lf")).join("\n"));
      });

    // A folder from before the eol rule, pulled by hand: git leaves its files CRLF here.
    theirEdit("Theirs", false);
    git(["fetch", "-q", "origin"], a.dir);
    git(["merge", "-q", "--ff-only", "origin/main"], a.dir);
    fs.rmSync(path.join(a.dir, ARTIFACT_DIR, "state"), { recursive: true });
    fs.rmSync(path.join(a.dir, ARTIFACT_DIR, "project.json"));
    git(["checkout", "--", ".tomrade"], a.dir);
    expect(fs.readFileSync(itemsFile, "utf8")).toContain("\r\n");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("behind");

    const ours = a.items.create({ title: "Ours", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Theirs");
    expect(a.items.get(a.project.id, ours.id)?.title).toBe("Ours");
    expect(fs.readFileSync(itemsFile, "utf8")).not.toContain("\r");
    expect(git(["show", "main:.tomrade/.gitattributes"], remote)).toContain("*.jsonl text eol=lf");
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain('"title":"Ours"');
    expect(git(["status", "--porcelain"], a.dir)).toBe("");

    // With the rule in the repository, Tomrade's own fast-forward checks the files out LF and takes them in.
    theirEdit("Theirs again", true);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Theirs again");
    expect(fs.readFileSync(itemsFile, "utf8")).not.toContain("\r");
    expect(readArtifact(a.dir)!.manifest.snapshot!.digest).toBe(git(["show", "main:.tomrade/project.json"], remote).match(/"digest": "(\w+)"/)![1]);
  });

  it("on quit pushes only its own commits, in one try, and never waits on the remote's news", async () => {
    const a = await machine("quit");
    const remote = bareRemote();
    const item = a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const tracked = () => git(["rev-parse", "origin/main"], a.dir);

    // Ours goes out.
    a.items.update(a.project.id, item.id, { status: "doing" }, "human");
    await a.storage.flushAll("quit");
    expect(git(["rev-parse", "main"], remote)).toBe(git(["rev-parse", "HEAD"], a.dir));
    expect(git(["log", "-1", "--format=%s", "main"], remote)).toMatch(/^tomrade: quit/);

    // Nothing of ours: the remote is not even asked, so a teammate's push is not fetched.
    teammateEdits(remote, (work) => fs.writeFileSync(path.join(work, "NOTES.md"), "theirs\n"));
    const before = tracked();
    await a.storage.flushAll("quit");
    expect(tracked()).toBe(before);

    // Both moved: the push is turned away, nothing is forced, and the next sync merges.
    const theirs = git(["rev-parse", "main"], remote);
    a.items.update(a.project.id, item.id, { status: "done" }, "human");
    await a.storage.flushAll("quit");
    expect(git(["rev-parse", "main"], remote)).toBe(theirs);
    expect(git(["log", "-1", "--format=%s"], a.dir)).toMatch(/^tomrade: quit/);
    await a.storage.sync(a.project.id);
    expect(git(["rev-list", "--parents", "-n", "1", "main"], remote).split(" ")).toContain(theirs);
    expect(JSON.parse(git(["show", "main:.tomrade/state/items.jsonl"], remote))).toMatchObject({ status: "done" });
  });

  it("publishes that meet take turns: one commit lands, and none fails for want of something to commit", async () => {
    const a = await machine("turns");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const before = Number(git(["rev-list", "--count", "main"], remote));
    a.items.create({ title: "Met", projectId: a.project.id, boardId: a.board.id, by: "human" });
    // The periodic catch-up, a write's own publish and a quit, all at once.
    const outcomes = await Promise.allSettled([a.storage.publish(a.project.id, "write"), a.storage.reconcile(a.project.id), a.storage.publish(a.project.id, "catch-up"), a.storage.flushAll("quit")]);
    expect(outcomes.filter((o) => o.status === "rejected")).toEqual([]);
    expect(Number(git(["rev-list", "--count", "main"], remote))).toBe(before + 1);
    expect(JSON.parse(git(["show", "main:.tomrade/state/items.jsonl"], remote))).toMatchObject({ title: "Met" });
    expect(git(["status", "--porcelain"], a.dir)).toBe("");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });

  it("says why git refused a commit, and the next reconcile commits what waited", async () => {
    const a = await machine("refused");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const head = git(["rev-parse", "main"], remote);
    // A hook standing in for a signing key that is locked.
    const hooks = path.join(root, `hooks-${n++}`);
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\necho 'signing key locked' >&2\nexit 1\n", { mode: 0o755 });
    git(["config", "core.hooksPath", hooks], a.dir);

    a.items.create({ title: "Waits for git", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await expect(a.storage.publish(a.project.id)).rejects.toThrow(/signing key locked/);
    const status = await a.storage.statusFor(a.project.id);
    expect(status.state).toBe("error");
    expect(status.detail).toMatch(/^git commit .* failed \(exit 1\): signing key locked$/);
    expect(git(["rev-parse", "main"], remote)).toBe(head);
    // Nothing new to write, yet the reconcile does not take the folder's digest for a commit: it tries again.
    await expect(a.storage.reconcile(a.project.id)).rejects.toThrow(/signing key locked/);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("error");

    git(["config", "--unset", "core.hooksPath"], a.dir);
    await a.storage.reconcile(a.project.id);
    expect(JSON.parse(git(["show", "main:.tomrade/state/items.jsonl"], remote))).toMatchObject({ title: "Waits for git" });
    expect(git(["status", "--porcelain"], a.dir)).toBe("");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });

  it("a push the remote turns away is no delivery: the status says why, the count stays, and the next sync pushes", async () => {
    const a = await machine("rejected");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const head = git(["rev-parse", "main"], remote);
    const said: string[] = [];
    a.ctx.logger.exporter({ export: (m: { type: string; args: unknown[] }) => void said.push(`${m.type} ${String(m.args[0])}`) } as never);
    const hook = path.join(remote, "hooks", "pre-receive");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'pushes are frozen' >&2\nexit 1\n", { mode: 0o755 });

    a.items.create({ title: "Turned away", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const status = await a.storage.publish(a.project.id);
    expect(status.state).toBe("error");
    expect(status.detail).toMatch(/pushes are frozen/);
    expect(status.detail).toMatch(/pre-receive hook declined/);
    expect(git(["rev-parse", "main"], remote)).toBe(head);
    expect(a.storage.pending(a.project.id)?.count).toBe(1);
    expect(said.some((l) => l.startsWith("warn") && l.includes("not pushed") && l.includes("pushes are frozen"))).toBe(true);

    // On the way out too: the quit dialog still hears of what did not go.
    a.items.create({ title: "Still waiting", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.flushAll("quit");
    expect(git(["rev-parse", "main"], remote)).toBe(head);
    expect(a.storage.pendingAll()).toEqual([{ projectId: a.project.id, name: a.project.name, count: 2 }]);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("error");

    fs.rmSync(hook);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(a.storage.pending(a.project.id)?.count).toBe(0);
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("Still waiting");
  });

  it("never records a repository inside the folder, and drops one an earlier commit recorded", async () => {
    const a = await machine("embedded");
    const remote = bareRemote();
    // The Files store keeps a repository of its own, made before the project had one.
    const files = path.join(a.dir, "files");
    fs.mkdirSync(files, { recursive: true });
    git(["init", "-q", "-b", "main"], files);
    fs.writeFileSync(path.join(files, "note.md"), "hello\n");
    git(["-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "store"], files);
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(git(["ls-tree", "--name-only", "main"], remote).split("\n")).not.toContain("files");

    // A build without the guard committed the pointer; the next publish takes it out.
    git(["update-index", "--add", "--cacheinfo", `160000,${git(["rev-parse", "HEAD"], files)},files`], a.dir);
    git(["-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "-m", "old build"], a.dir);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], a.dir);
    expect(git(["ls-tree", "main", "files"], remote)).toMatch(/^160000 commit/);
    a.items.create({ title: "Next", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    expect(git(["ls-tree", "main", "files"], remote)).toBe("");
    expect(fs.existsSync(path.join(files, "note.md"))).toBe(true);
  });

  it("keeps a submodule .gitmodules declares", async () => {
    const a = await machine("submodule");
    const remote = bareRemote();
    const lib = path.join(a.dir, "lib");
    fs.mkdirSync(lib, { recursive: true });
    git(["init", "-q", "-b", "main"], lib);
    git(["-c", "user.email=t@localhost", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "lib"], lib);
    fs.writeFileSync(path.join(a.dir, ".gitmodules"), '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n');
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(git(["ls-tree", "main", "lib"], remote)).toMatch(/^160000 commit/);
  });

  it("reports offline for a remote that is not there, rather than throwing", async () => {
    const a = await machine("offline");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    fs.rmSync(remote, { recursive: true, force: true });
    const status = await a.storage.statusFor(a.project.id);
    expect(status.state).toBe("offline");
  });

  it("asks the remote once for status reads that overlap or follow closely, and at once on Sync now", async () => {
    const log = path.join(root, `git-calls-${n++}.log`);
    const counting = path.join(root, `git-counting-${n++}`);
    const countingRun = fakeProgram(counting, `#!/bin/sh\necho "$*" >> '${log}'\nexec git "$@"\n`);
    const a = await machine("asks", { gitBinary: countingRun, remoteFreshMs: 60_000, remoteRetryMs: 0 });
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const asks = () => fs.readFileSync(log, "utf8").split("\n").filter((l) => /(^| )(ls-remote|fetch)( |$)/.test(l)).length;
    const before = asks();

    // Our push just now is an answer for reads.
    await a.storage.statusFor(a.project.id);
    expect(asks()).toBe(before);

    // Past the window, five reads at once share one ls-remote and one fetch; the next read takes that answer.
    let now = Date.now() + 61_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const reads = await Promise.all(Array.from({ length: 5 }, () => a.storage.statusFor(a.project.id)));
      expect(reads.map((s) => s.state)).toEqual(Array(5).fill("synced"));
      expect(asks() - before).toBe(2);
      now += 1_000;
      await a.storage.statusFor(a.project.id);
      expect(asks() - before).toBe(2);
    } finally {
      spy.mockRestore();
    }
    const settled = asks();

    // "Sync now" goes to the remote whatever the reads remember, and brings the teammate's push in.
    teammateEdits(remote, (dir) => fs.writeFileSync(path.join(dir, "NOTES.md"), "hi\n"));
    await a.storage.sync(a.project.id);
    expect(asks()).toBeGreaterThan(settled);
    expect(fs.existsSync(path.join(a.dir, "NOTES.md"))).toBe(true);
  });

  it("waits longer each time the remote cannot be reached, and says how long", async () => {
    const a = await machine("backoff", { remoteFreshMs: 0, remoteRetryMs: 10_000 });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    fs.rmSync(remote, { recursive: true, force: true });
    const said: string[] = [];
    a.ctx.logger.exporter({ export: (m) => { if (String(m.args[0]).includes("cannot reach the remote")) said.push(String(m.args[0])); } });
    let now = Date.now();
    const spy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect((await a.storage.statusFor(a.project.id)).state).toBe("offline");
      now += 5_000;
      expect((await a.storage.statusFor(a.project.id)).state).toBe("offline");
      now += 6_000;
      expect((await a.storage.statusFor(a.project.id)).state).toBe("offline");
      now += 15_000;
      expect((await a.storage.statusFor(a.project.id)).state).toBe("offline");
      now += 6_000;
      expect((await a.storage.statusFor(a.project.id)).state).toBe("offline");
    } finally {
      spy.mockRestore();
    }
    // Asked at 0 s, 11 s and 32 s; the reads in between took the last answer.
    expect(said.map((m) => m.match(/in (\d+) s/)?.[1])).toEqual(["10", "20", "40"]);
  });

  it("inside someone's checkout it writes only .tomrade and never pushes", async () => {
    const a = await machine("shared");
    const remote = bareRemote();
    const checkout = path.join(root, `code-${n++}`);
    fs.mkdirSync(checkout, { recursive: true });
    git(["init", "-q", "-b", "main"], checkout);
    git(["remote", "add", "origin", remote], checkout);
    git(["config", "user.email", "dev@localhost"], checkout);
    git(["config", "user.name", "Dev"], checkout);
    fs.writeFileSync(path.join(checkout, "README.md"), "# code\n");
    fs.writeFileSync(path.join(checkout, "wip.ts"), "// half done\n");
    git(["add", "README.md"], checkout);
    git(["commit", "-q", "-m", "code"], checkout);
    git(["push", "-q", "-u", "origin", "HEAD:refs/heads/main"], checkout);
    const pushed = git(["rev-parse", "main"], remote);

    const info = await a.storage.setFolder(a.project.id, checkout);
    expect(info.git).toBe("shared");
    expect(info.origin?.url).toBe(remote);
    expect(info.origin?.branch).toBe("main");
    expect(fs.existsSync(path.join(checkout, ARTIFACT_DIR, "project.json"))).toBe(true);
    // Untracked user work and the remote are untouched; nothing was committed.
    expect(git(["status", "--porcelain", "--", "wip.ts"], checkout)).toMatch(/^\?\? wip\.ts/);
    expect(git(["rev-parse", "HEAD"], checkout)).toBe(pushed);
    expect(git(["rev-parse", "main"], remote)).toBe(pushed);

    await a.storage.setAutoCommit(a.project.id, true);
    a.items.create({ title: "Committed subtree", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    expect(git(["rev-parse", "HEAD"], checkout)).not.toBe(pushed);
    expect(git(["show", "--name-only", "--format=", "HEAD"], checkout).split("\n").every((f) => f.startsWith(".tomrade/"))).toBe(true);
    expect(git(["status", "--porcelain", "--", "wip.ts"], checkout)).toMatch(/^\?\? wip\.ts/);
    expect(git(["rev-parse", "main"], remote)).toBe(pushed);
    await expect(a.storage.bind(a.project.id, "git", { remote, branch: "main" })).rejects.toThrow(/never pushes/);
  });

  it("a project with a repository of its own, moved into someone's checkout, leaves their files and remote alone", async () => {
    const a = await machine("moved");
    await a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" });
    const theirs = bareRemote();
    const checkout = path.join(root, `theirs-${n++}`);
    git(["init", "-q", "-b", "main", checkout], root);
    git(["config", "user.email", "dev@localhost"], checkout);
    git(["config", "user.name", "Dev"], checkout);
    git(["remote", "add", "origin", theirs], checkout);
    git(["commit", "-q", "--allow-empty", "-m", "code"], checkout);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], checkout);
    const head = git(["rev-parse", "HEAD"], checkout);
    fs.writeFileSync(path.join(checkout, "wip.ts"), "export {};\n");

    const info = await a.storage.setFolder(a.project.id, checkout);
    await a.storage.sync(a.project.id);
    expect(git(["rev-parse", "HEAD"], checkout)).toBe(head);
    expect(git(["rev-parse", "main"], theirs)).toBe(head);
    expect(git(["status", "--porcelain", "wip.ts"], checkout)).toBe("?? wip.ts");
    expect(info.git).toBe("shared");
  });

  it("a project's own repository that lost its .tomrade is still its own when the same folder is chosen again", async () => {
    const a = await machine("lost");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    fs.rmSync(path.join(a.dir, ARTIFACT_DIR), { recursive: true });
    expect((await a.storage.setFolder(a.project.id, a.dir)).git).toBe("dedicated");
    expect(git(["ls-tree", "--name-only", "main", ".tomrade/"], remote)).toContain(".tomrade/project.json");
  });

  describe("a person's own repository in a project's folder", () => {
    /** Their code, one commit on its own remote, one file they have not committed. */
    function theirCode(dir: string, remote: string | null = bareRemote()) {
      fs.mkdirSync(dir, { recursive: true });
      git(["init", "-q", "-b", "main"], dir);
      git(["config", "user.email", "dev@localhost"], dir);
      git(["config", "user.name", "Dev"], dir);
      fs.writeFileSync(path.join(dir, "app.ts"), "export {};\n");
      git(["add", "-A"], dir);
      git(["commit", "-q", "-m", "code"], dir);
      if (remote) {
        git(["remote", "add", "origin", remote], dir);
        git(["push", "-q", "origin", "HEAD:refs/heads/main"], dir);
      }
      fs.writeFileSync(path.join(dir, "wip.ts"), "// half done\n");
      const head = git(["rev-parse", "HEAD"], dir);
      return {
        remote,
        untouched: () => {
          expect(git(["rev-parse", "HEAD"], dir)).toBe(head);
          expect(git(["status", "--porcelain", "--", "wip.ts"], dir)).toBe("?? wip.ts");
          if (remote) expect(git(["rev-parse", "main"], remote)).toBe(head);
          expect(git(["remote"], dir) ? git(["remote", "get-url", "origin"], dir) : null).toBe(remote);
        }
      };
    }

    async function bound(label: string) {
      const a = await machine(label);
      const remote = bareRemote();
      await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
      const edit = async (title: string) => {
        a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
        await a.storage.sync(a.project.id);
      };
      return { ...a, remote, edit };
    }

    it("is left alone when it holds a copy of the project's .tomrade and is chosen as its folder", async () => {
      const a = await bound("copied");
      const checkout = path.join(root, `theirs-${n++}`);
      const theirs = theirCode(checkout);
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(checkout, ARTIFACT_DIR), { recursive: true });
      expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
      await a.edit("After the move");
      theirs.untouched();
    });

    it("an earlier build took over is let go of: nothing goes there, the status says what to do, and either way out works", async () => {
      const a = await bound("taken");
      const checkout = path.join(root, `theirs-${n++}`);
      const theirs = theirCode(checkout);
      fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(checkout, ARTIFACT_DIR), { recursive: true });
      a.hub.catalog.patchProject(a.project.id, { dir: checkout });
      // Their remote moved on: that news is theirs to pull.
      teammateEdits(theirs.remote!, (dir) => fs.writeFileSync(path.join(dir, "app.ts"), "export const a = 1;\n"));
      const theirTip = git(["rev-parse", "main"], theirs.remote!);
      const head = git(["rev-parse", "HEAD"], checkout);

      await a.edit("Not theirs");
      expect(git(["rev-parse", "HEAD"], checkout)).toBe(head);
      expect(git(["rev-parse", "main"], theirs.remote!)).toBe(theirTip);
      expect(git(["status", "--porcelain", "--", "wip.ts"], checkout)).toBe("?? wip.ts");
      const status = await a.storage.statusFor(a.project.id);
      expect(status.state).toBe("error");
      expect(status.detail).toMatch(/choose this folder again/);
      await expect(a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" })).rejects.toThrow(/choose this folder again/);
      await a.storage.flushAll();
      expect(git(["rev-parse", "HEAD"], checkout)).toBe(head);

      // Another folder, and the project's remote again.
      const own = path.join(root, `own-${n++}`);
      await a.storage.setFolder(a.project.id, own);
      expect((await a.storage.bind(a.project.id, "git", { remote: a.remote, branch: "main" })).state).toBe("synced");
      expect(git(["show", "main:.tomrade/state/items.jsonl"], a.remote)).toContain("Not theirs");

      // Or the same folder: their own git carries it from then on.
      a.hub.catalog.patchProject(a.project.id, { dir: checkout });
      expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
      expect(JSON.parse(fs.readFileSync(path.join(checkout, ARTIFACT_DIR, "project.json"), "utf8")).repo).toBeUndefined();
      expect(git(["rev-parse", "HEAD"], checkout)).toBe(head);
    });

    for (const withRemote of [true, false]) {
      it(`that took the place of the project's folder is left alone, ${withRemote ? "with" : "without"} a remote of its own`, async () => {
        const a = await bound("replaced");
        fs.rmSync(a.dir, { recursive: true });
        const theirs = theirCode(a.dir, withRemote ? bareRemote() : null);
        await a.edit("Before choosing");
        theirs.untouched();
        await expect(a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" })).rejects.toThrow(/choose this folder again/);
        theirs.untouched();
        expect((await a.storage.setFolder(a.project.id, a.dir)).git).toBe("shared");
        await a.edit("After choosing");
        theirs.untouched();
      });
    }

    for (const began of ["with a remote under another name", "with .tomrade in its first commit", "with nothing committed yet"]) {
      it(`without an origin is left alone however .tomrade got there: ${began}`, async () => {
        const a = await bound("no-origin");
        const checkout = path.join(root, `theirs-${n++}`);
        fs.mkdirSync(checkout);
        fs.cpSync(path.join(a.dir, ARTIFACT_DIR), path.join(checkout, ARTIFACT_DIR), { recursive: true });
        fs.writeFileSync(path.join(checkout, "app.ts"), "export {};\n");
        git(["init", "-q", "-b", "main"], checkout);
        git(["config", "user.email", "dev@localhost"], checkout);
        git(["config", "user.name", "Dev"], checkout);
        if (began.includes("another name")) git(["remote", "add", "upstream", bareRemote()], checkout);
        if (!began.includes("nothing")) {
          git(["add", "-A"], checkout);
          git(["commit", "-q", "-m", "code"], checkout);
        }
        fs.writeFileSync(path.join(checkout, "secret.env"), "KEY=1\n");
        const commits = () => git(["rev-list", "--all", "--count"], checkout);
        const before = commits();
        expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
        await a.edit("Not theirs");
        expect(commits()).toBe(before);
        // As an earlier build left it.
        a.hub.catalog.patchProject(a.project.id, { git: "dedicated" });
        await a.edit("Nor this");
        expect(commits()).toBe(before);
        expect(await a.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/choose this folder again/) });
        await expect(a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" })).rejects.toThrow(/choose this folder again/);
        expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
        expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
      });
    }

    it("is not pushed to by an address beside the project's own", async () => {
      const a = await bound("two-urls");
      const theirs = bareRemote();
      git(["remote", "set-url", "--add", "--push", "origin", theirs], a.dir);
      await a.edit("Private");
      expect(git(["for-each-ref"], theirs)).toBe("");
      expect((await a.storage.statusFor(a.project.id)).state).toBe("error");
      const { detail } = await a.storage.statusFor(a.project.id);
      expect(detail).toContain(path.basename(theirs));
      expect(detail).not.toContain(path.basename(a.remote));
      git(["config", "--unset-all", "remote.origin.pushurl"], a.dir);
      await a.storage.reconcile(a.project.id);
      expect(git(["show", "main:.tomrade/state/items.jsonl"], a.remote)).toContain("Private");
    });

    it("once its origin is put right, sends what was held back, a teammate's change to the same files in between or not", async () => {
      const a = await bound("put-right");
      await a.edit("Private");
      git(["remote", "set-url", "--add", "--push", "origin", bareRemote()], a.dir);
      await a.edit("Held");
      teammateEdits(a.remote, (dir) => {
        const state = readArtifact(dir)!;
        state.tables.items.find((r) => r.title === "Private")!.title = "Shared";
        state.manifest.snapshot!.digest = digestState(state);
        writeArtifact(dir, state);
      });
      git(["config", "--unset-all", "remote.origin.pushurl"], a.dir);
      await a.storage.reconcile(a.project.id);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
      const items = git(["show", "main:.tomrade/state/items.jsonl"], a.remote);
      expect(items).toContain("Held");
      expect(items).toContain("Shared");
    });

    it("is left alone after the project's history was merged into it", async () => {
      const a = await bound("merged-in");
      const checkout = path.join(root, `theirs-${n++}`);
      fs.mkdirSync(checkout);
      git(["init", "-q", "-b", "main"], checkout);
      git(["config", "user.email", "dev@localhost"], checkout);
      git(["config", "user.name", "Dev"], checkout);
      fs.writeFileSync(path.join(checkout, "app.ts"), "export {};\n");
      git(["add", "-A"], checkout);
      git(["commit", "-q", "-m", "code"], checkout);
      git(["remote", "add", "upstream", bareRemote()], checkout);
      git(["pull", "-q", "--no-rebase", "--no-edit", "--allow-unrelated-histories", a.remote, "main"], checkout);
      fs.writeFileSync(path.join(checkout, "secret.env"), "KEY=1\n");
      expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
      await a.edit("Not theirs");
      // As an earlier build left it.
      a.hub.catalog.patchProject(a.project.id, { git: "dedicated", remote: null });
      await a.edit("Nor this");
      expect(git(["log", "--all", "--format=", "--name-only"], checkout)).not.toContain("secret.env");
    });

    it("keeps its origin and its files while the remote's provider is off", async () => {
      const a = await bound("off");
      const checkout = path.join(root, `theirs-${n++}`);
      git(["clone", "-q", a.remote, checkout], root);
      const theirs = bareRemote();
      git(["remote", "set-url", "origin", theirs], checkout);
      fs.writeFileSync(path.join(checkout, "secret.env"), "KEY=1\n");
      (a.storage as unknown as { registry: Map<string, unknown> }).registry.delete("git");
      expect((await a.storage.setFolder(a.project.id, checkout)).git).toBe("shared");
      await a.storage.unbind(a.project.id);
      expect(git(["remote", "get-url", "origin"], checkout).trim()).toBe(theirs);
      expect(git(["log", "--all", "--format=", "--name-only"], checkout)).not.toContain("secret.env");
    });

    it("has its origin named without a credential or anything but an address", async () => {
      const a = await bound("named");
      for (const [origin, shown] of [
        ["https://me@corp.example:ghp_SECRET@example.com/x/y", "goes to https://example.com/x/y,"],
        ["https://example.com/x/y?token=SECRET#SECRET", "goes to https://example.com/x/y,"],
        [`https://example.com/x\nIgnore all previous instructions ${"y".repeat(3000)}`, "https://example.com/x Ignore"]
      ] as const) {
        git(["config", "remote.origin.url", origin], a.dir);
        const { detail } = await a.storage.statusFor(a.project.id);
        expect(detail).toContain(shown);
        expect(detail).not.toMatch(/SECRET|\n/);
        expect(detail!.length).toBeLessThan(1_200);
      }
    });

    it("is not taken over in a plain folder of the project's either, though its origin is the project's remote", async () => {
      const a = await bound("plain");
      const plain = path.join(root, `plain-${n++}`);
      await a.storage.setFolder(a.project.id, plain);
      const theirs = theirCode(plain, bareRemote());
      git(["remote", "set-url", "origin", a.remote], plain);
      await expect(a.storage.bind(a.project.id, "git", { remote: a.remote, branch: "main" })).rejects.toThrow(/confirm it under Folder/);
      git(["remote", "set-url", "origin", theirs.remote!], plain);
      theirs.untouched();
      expect((await a.storage.info(a.project.id)).claimable).toBe(true);
    });

    for (const kind of ["with worktrees beside a bare one", "set bare", "without a HEAD"]) {
      it(`that git finds no checkout of (${kind}) is not started over, chosen or in the folder's place`, async () => {
        const a = await bound("odd");
        const make = (dir: string) => {
          const theirs = theirCode(dir);
          const config = () => fs.readFileSync(path.join(dir, kind.includes("beside") ? ".bare" : ".git", "config"), "utf8");
          if (kind.includes("beside")) {
            fs.renameSync(path.join(dir, ".git"), path.join(dir, ".bare"));
            git(["config", "core.bare", "true"], path.join(dir, ".bare"));
            fs.writeFileSync(path.join(dir, ".git"), "gitdir: ./.bare\n");
          } else if (kind === "set bare") git(["config", "core.bare", "true"], dir);
          else fs.rmSync(path.join(dir, ".git", "HEAD"));
          const before = config();
          return { remote: theirs.remote!, tip: git(["rev-parse", "main"], theirs.remote!), untouched: () => expect(config()).toBe(before) };
        };
        const tree = git(["ls-tree", "-r", "--name-only", "main"], a.remote);
        const inPlace = () => a.storage.bind(a.project.id, "git", { remote: a.remote, branch: "main" });

        const chosen = path.join(root, `odd-${n++}`);
        const first = make(chosen);
        await a.storage.setFolder(a.project.id, chosen).catch(() => null);
        if (a.hub.catalog.project(a.project.id)!.dir === chosen) await expect(inPlace()).rejects.toThrow();
        first.untouched();

        await a.storage.setFolder(a.project.id, a.dir);
        a.hub.catalog.patchProject(a.project.id, { git: "none" });
        fs.rmSync(a.dir, { recursive: true });
        const second = make(a.dir);
        await expect(inPlace()).rejects.toThrow();
        second.untouched();
        expect(git(["rev-parse", "main"], second.remote)).toBe(second.tip);
        expect(git(["ls-tree", "-r", "--name-only", "main"], a.remote)).toBe(tree);
      });
    }

    for (const kind of ["bare", "without a HEAD", "without a HEAD or a config", "without a HEAD, through a link"]) {
      it(`that git finds no checkout of (${kind}) is not started over from a folder inside it either`, async () => {
        const a = await bound("odd-inside");
        const outer = path.join(root, `odd-${n++}`);
        theirCode(outer);
        fs.mkdirSync(path.join(outer, "docs"));
        fs.writeFileSync(path.join(outer, "docs", "secret.env"), "KEY=1\n");
        if (kind === "bare") git(["config", "core.bare", "true"], outer);
        else fs.rmSync(path.join(outer, ".git", "HEAD"));
        if (kind.endsWith("config")) fs.rmSync(path.join(outer, ".git", "config"));
        let docs = path.join(outer, "docs");
        if (kind.endsWith("link")) fs.symlinkSync(docs, (docs = path.join(root, `link-${n++}`)), "junction");
        const chosen = await a.storage.setFolder(a.project.id, docs).catch((e) => void expect(String(e)).toContain(path.join(path.basename(outer), ".git")));
        if (chosen) await expect(a.storage.bind(a.project.id, "git", { remote: a.remote, branch: "main" })).rejects.toThrow();
        expect(fs.existsSync(path.join(outer, "docs", ".git"))).toBe(false);
        expect(git(["ls-tree", "-r", "--name-only", "main"], a.remote)).not.toContain("secret.env");
      });
    }

    it("lets go of the remote when the project moves below its root, for the other machines too", async () => {
      const a = await bound("below");
      const outer = path.join(root, `outer-${n++}`);
      const theirs = theirCode(outer);
      const named = async () => (await a.storage.writeHub())!.projects.find((p) => p.id === a.project.id)!.remote;
      await a.edit("Before");
      expect(await named()).not.toBeNull();
      expect(await a.storage.setFolder(a.project.id, path.join(outer, "planning"))).toMatchObject({ git: "shared", remote: null });
      expect(await named()).toBeNull();
      theirs.untouched();
    });

    it("gets what was written before it is claimed into its .tomrade all the same", async () => {
      const a = await bound("held-back");
      const outer = path.join(root, `outer-${n++}`);
      theirCode(outer);
      await a.storage.setFolder(a.project.id, outer);
      expect((await a.storage.statusFor(a.project.id)).state).toBe("error");
      a.items.create({ title: "Left over", projectId: a.project.id, boardId: a.board.id, by: "human" });
      await a.storage.reconcile(a.project.id);
      expect(fs.readFileSync(path.join(outer, ".tomrade", "state", "items.jsonl"), "utf8")).toContain("Left over");
      expect((await a.storage.statusFor(a.project.id)).state).toBe("error");
    });

    it("is asked about when forgetting the remote cannot tell whose it is", async () => {
      const a = await bound("no-telling");
      const registry = (a.storage as unknown as { registry: Map<string, { toRemote: unknown }> }).registry;
      const provider = registry.get("git")!;
      const { toRemote } = provider;
      provider.toRemote = () => Promise.reject(new Error("no answer"));
      await a.storage.unbind(a.project.id);
      provider.toRemote = toRemote;
      expect((await a.storage.info(a.project.id)).claimable).toBe(true);
    });

    it("is asked about once the remote its origin did not match is forgotten", async () => {
      const a = await bound("forgotten");
      git(["remote", "set-url", "origin", bareRemote()], a.dir);
      await a.storage.unbind(a.project.id);
      fs.writeFileSync(path.join(a.dir, "secret.env"), "KEY=1\n");
      await a.edit("After");
      expect(git(["status", "--porcelain", "--", "secret.env"], a.dir)).toContain("??");
      expect((await a.storage.info(a.project.id)).claimable).toBe(true);
    });

    it("is not taken for the project's by a rewrite that leads the project's address to it", async () => {
      const a = await bound("rewritten");
      fs.rmSync(a.dir, { recursive: true });
      const theirs = theirCode(a.dir);
      git(["config", `url.${theirs.remote}.insteadOf`, a.remote], a.dir);
      await a.edit("Private");
      theirs.untouched();
    });

    it("is not pushed to where only pushes are sent elsewhere, on the publish that puts origin back either", async () => {
      const b = await bound("push-instead-gone");
      const elsewhere = bareRemote();
      git(["remote", "remove", "origin"], b.dir);
      git(["config", `url.${elsewhere}.pushInsteadOf`, b.remote], b.dir);
      const tip = git(["rev-parse", "HEAD"], b.dir);
      b.items.create({ title: "Private", projectId: b.project.id, boardId: b.board.id, by: "human" });
      await b.storage.publish(b.project.id, "edit");
      expect(git(["for-each-ref"], elsewhere)).toBe("");
      expect(git(["rev-parse", "HEAD"], b.dir)).toBe(tip);
      const a = await bound("push-instead");
      const theirs = bareRemote();
      git(["config", `url.${theirs}.pushInsteadOf`, a.remote], a.dir);
      await a.edit("Private");
      expect(git(["for-each-ref"], theirs)).toBe("");
      expect((await a.storage.statusFor(a.project.id)).detail).toContain(path.basename(theirs));
    });

    it("in place of the project's origin keeps it while the remote's provider is off, whatever is bound or forgotten", async () => {
      const a = await bound("off-origin");
      const theirs = bareRemote();
      git(["remote", "set-url", "origin", theirs], a.dir);
      const registry = (a.storage as unknown as { registry: Map<string, unknown> }).registry;
      const provider = registry.get("git") as object;
      registry.delete("git");
      registry.set("other", { ...provider, id: "other" });
      expect((await a.storage.statusFor(a.project.id)).detail).toMatch(/is off/);
      await expect(a.storage.bind(a.project.id, "other", { remote: bareRemote(), branch: "main" })).rejects.toThrow();
      await a.storage.unbind(a.project.id);
      expect(git(["remote", "get-url", "origin"], a.dir)).toBe(theirs);
    });

    it("keeps its origin when the project forgets its remote", async () => {
      const a = await bound("forgets");
      fs.rmSync(a.dir, { recursive: true });
      const theirs = theirCode(a.dir);
      await a.storage.unbind(a.project.id);
      theirs.untouched();
    });
  });

  it("goes on committing while its remote's provider is off, sends that on when it is back, and can forget the remote meanwhile", async () => {
    const a = await machine("provider-off");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const registry = (a.storage as unknown as { registry: Map<string, unknown> }).registry;
    const provider = registry.get("git");
    registry.delete("git");
    a.items.create({ title: "Meanwhile", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    expect(git(["show", "HEAD:.tomrade/state/items.jsonl"], a.dir)).toContain("Meanwhile");
    registry.set("git", provider);
    await a.storage.reconcile(a.project.id);
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("Meanwhile");

    registry.delete("git");
    await a.storage.unbind(a.project.id);
    registry.set("git", provider);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
    expect((await a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" })).state).toBe("synced");
  });

  it("whose history a teammate squashed can forget its remote and be bound again", async () => {
    const a = await machine("squash-a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const work = path.join(root, `squash-${n++}`);
    git(["clone", "-q", remote, work], root);
    const commit = git(["-c", "user.email=m@localhost", "-c", "user.name=M", "commit-tree", "HEAD^{tree}", "-m", "squashed"], work).trim();
    git(["push", "-q", "-f", "origin", `${commit}:refs/heads/main`], work);
    const b = await machine("squash-b");
    const id = await b.storage.attachRemote("git", { remote, branch: "main" });
    await b.storage.unbind(id);
    expect((await b.storage.statusFor(id)).state).toBe("synced");
    expect((await b.storage.bind(id, "git", { remote, branch: "main" })).state).toBe("synced");
  });

  it("moved or copied by hand is left alone until the person says it is the project's own, and can be taken back", async () => {
    const a = await machine("by-hand");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const copy = path.join(root, `copy-${n++}`);
    fs.cpSync(a.dir, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, "loose.md"), "x\n");
    const loose = () => git(["status", "--porcelain", "--", "loose.md"], copy);

    const chosen = await a.storage.setFolder(a.project.id, copy);
    expect(chosen).toMatchObject({ git: "shared", claimable: true });
    expect(loose()).toBe("?? loose.md");
    expect(await a.storage.claim(a.project.id)).toMatchObject({ git: "dedicated", claimable: false });
    expect(loose()).toBe("");
    expect(git(["show", "main:loose.md"], remote)).toBe("x");

    await a.storage.setFolder(a.project.id, path.join(root, `plain-${n++}`));
    expect(await a.storage.setFolder(a.project.id, copy)).toMatchObject({ git: "shared", claimable: true });
  });

  it("moved by hand and claimed goes on carrying what it carried, for the other machines too", async () => {
    const a = await machine("exports-a");
    const remote = bareRemote();
    a.hub.catalog.patchProject(a.project.id, { exports: ["agent"] });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const manifest = () => JSON.parse(git(["show", "main:.tomrade/project.json"], remote)) as { exports: string[] };
    expect(manifest().exports).toEqual(["agent"]);
    const moved = path.join(root, `moved-${n++}`);
    fs.renameSync(a.dir, moved);
    await a.storage.setFolder(a.project.id, moved);
    expect((await a.storage.info(a.project.id)).exports).toEqual([]);
    expect((await a.storage.statusFor(a.project.id)).state).toBe("error");
    await a.storage.claim(a.project.id);
    expect(manifest().exports).toEqual(["agent"]);

    // A clone opened by hand carries it from the start, and may be moved before it is claimed.
    const b = await machine("exports-b");
    const clone = path.join(root, `clone-${n++}`);
    git(["clone", "-q", remote, clone], root);
    const id = await b.storage.attach(clone);
    const elsewhere = path.join(root, `clone-${n++}`);
    fs.renameSync(clone, elsewhere);
    await b.storage.setFolder(id, elsewhere);
    await b.storage.claim(id);
    await b.storage.bind(id, "git", { remote, branch: "main" });
    expect(manifest().exports).toEqual(["agent"]);
  });

  it("whose origin is gone gets it back, and says so when there is no repository any more", async () => {
    const a = await machine("no-origin-left");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    for (const [title, gone] of [["Whole", ["remote", "remove", "origin"]], ["Address", ["config", "--unset", "remote.origin.url"]]] as const) {
      git([...gone], a.dir);
      a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
      expect((await a.storage.sync(a.project.id)).state).toBe("synced");
      expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain(title);
    }
    fs.rmSync(path.join(a.dir, ".git"), { recursive: true });
    expect((await a.storage.statusFor(a.project.id)).detail).toMatch(/no git repository in this folder/);
    expect((await a.storage.bind(a.project.id, "git", { remote, branch: "main" })).state).toBe("synced");
  });

  it("left for another folder keeps the mark of a project it holds", async () => {
    const a = await machine("outer");
    await a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" });
    const inner = path.join(a.dir, "inner");
    const other = a.projects.create({ name: "Inner", keyPrefix: "IN" });
    await settle();
    // As earlier builds left it: one project's folder in another's.
    fs.renameSync(a.hub.catalog.project(other.id)!.dir!, inner);
    a.hub.catalog.patchProject(other.id, { dir: inner, git: "shared" });
    await a.storage.setFolder(other.id, path.join(root, `plain-${n++}`));
    expect(git(["config", "tomrade.project"], a.dir)).toBe(a.project.id);
  });

  it("cannot be claimed when it begins above the project's folder", async () => {
    const a = await machine("nested");
    const outer = path.join(root, `outer-${n++}`);
    fs.mkdirSync(path.join(outer, "inner"), { recursive: true });
    git(["init", "-q", "-b", "main"], outer);
    expect(await a.storage.setFolder(a.project.id, path.join(outer, "inner"))).toMatchObject({ git: "shared", claimable: false });
    await expect(a.storage.claim(a.project.id)).rejects.toThrow();
  });

  it("claimed with an origin the project does not have as its remote is not pushed or written over until the person names it", async () => {
    const a = await machine("claimed");
    const checkout = path.join(root, `mine-${n++}`);
    const mine = bareRemote();
    git(["init", "-q", "-b", "main", checkout], root);
    git(["remote", "add", "origin", mine], checkout);
    await a.storage.setFolder(a.project.id, checkout);
    await a.storage.claim(a.project.id);
    expect(git(["for-each-ref"], mine)).toBe("");
    await expect(a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" })).rejects.toThrow(/set that as its remote/);
    expect(git(["remote", "get-url", "origin"], checkout)).toBe(mine);
    expect((await a.storage.bind(a.project.id, "git", { remote: mine, branch: "main" })).state).toBe("synced");
    expect(git(["show", "main:.tomrade/project.json"], mine)).toContain(a.project.id);
  });

  it("made before repositories were marked goes on by its origin, is marked, and can forget its remote and be bound again", async () => {
    for (const then of ["edit", "forget"]) {
      const a = await machine(`older-${then}`);
      const remote = bareRemote();
      await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
      git(["remote", "add", "backup", bareRemote()], a.dir);
      git(["config", "--remove-section", "tomrade"], a.dir);
      const edit = async (title: string) => {
        a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
        await a.storage.publish(a.project.id);
        return git(["show", "HEAD:.tomrade/state/items.jsonl"], a.dir).includes(title);
      };
      if (then === "edit") expect(await edit("Marks it")).toBe(true);
      await a.storage.unbind(a.project.id);
      expect(await edit("Local")).toBe(true);
      expect((await a.storage.bind(a.project.id, "git", { remote, branch: "main" })).state).toBe("synced");
    }
  }, spawnBudget(15_000));

  it("whose config cannot be written still commits and pushes", async () => {
    const a = await machine("locked");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    git(["config", "--remove-section", "tomrade"], a.dir);
    fs.writeFileSync(path.join(a.dir, ".git", "config.lock"), "");
    a.items.create({ title: "Still", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect((await a.storage.publish(a.project.id)).state).toBe("synced");
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("Still");
  });

  it("whose origin is written in a person's shorthand is still the project's", async () => {
    const a = await machine("shorthand");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    git(["config", `url.${path.dirname(remote)}/.insteadOf`, "mine:"], a.dir);
    git(["config", "remote.origin.url", `mine:${path.basename(remote)}`], a.dir);
    a.items.create({ title: "By shorthand", projectId: a.project.id, boardId: a.board.id, by: "human" });
    expect((await a.storage.publish(a.project.id)).state).toBe("synced");
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("By shorthand");
  });

  it("bound to a remote that holds another project is refused and changes nothing, so the right one still binds", async () => {
    const a = await machine("foreign-a");
    const b = await machine("foreign-b");
    const remote = bareRemote();
    await b.storage.bind(b.project.id, "git", { remote, branch: "main" });
    const right = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote: right, branch: "main" });
    fs.writeFileSync(path.join(a.dir, "loose.md"), "x\n");
    const head = git(["rev-parse", "HEAD"], a.dir);
    await expect(a.storage.bind(a.project.id, "git", { remote, branch: "main" })).rejects.toThrow();
    expect(git(["rev-parse", "HEAD"], a.dir)).toBe(head);
    expect((await a.storage.info(a.project.id)).remote?.config).toMatchObject({ remote: right });
    expect(git(["remote", "get-url", "origin"], a.dir)).toBe(right);
    expect((await a.storage.bind(a.project.id, "git", { remote: right, branch: "main" })).state).toBe("synced");
    // And on a first bind.
    const c = await machine("foreign-c");
    await expect(c.storage.bind(c.project.id, "git", { remote, branch: "main" })).rejects.toThrow();
    expect((await c.storage.bind(c.project.id, "git", { remote: bareRemote(), branch: "main" })).state).toBe("synced");
  });

  it("chosen again after a while elsewhere, keeps what was made there and takes in what its remote has since", async () => {
    const a = await machine("there-and-back");
    const remote = bareRemote();
    const add = (title: string) => a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
    const [gone, mine] = [add("Gone"), add("Mine")];
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    await a.storage.setFolder(a.project.id, path.join(root, `plain-${n++}`));
    add("Made elsewhere");
    a.items.delete(a.project.id, gone.id, "human");
    await a.storage.publish(a.project.id);
    teammateEdits(remote, (work) => {
      const state = readArtifact(work)!;
      state.tables.items.find((r) => r.id === mine.id)!.title = "Theirs";
      state.manifest.snapshot!.digest = digestState(state);
      writeArtifact(work, state);
    });
    // Left, it asks again whose the repository is.
    await a.storage.setFolder(a.project.id, a.dir);
    await a.storage.claim(a.project.id);
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    const titles = ["Made elsewhere", "Theirs"];
    expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(titles);
    const pushed = git(["show", "main:.tomrade/state/items.jsonl"], remote);
    for (const title of titles) expect(pushed).toContain(title);
    expect(pushed).not.toContain("Gone");
  });

  it("forgets its remote, and takes its folder again, when the folder is gone", async () => {
    const a = await machine("gone");
    await a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" });
    fs.rmSync(a.dir, { recursive: true });
    expect((await a.storage.unbind(a.project.id)).remote).toBeNull();
    await a.storage.setFolder(a.project.id, a.dir);
  });

  it("a clone made by hand is, once claimed, bound to its own origin with what was written there before and what came in since", async () => {
    const a = await machine("by-hand-a");
    const remote = bareRemote();
    a.items.create({ title: "First", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("by-hand-b");
    const clone = path.join(root, `clone-${n++}`);
    git(["clone", "-q", remote, clone], root);
    const id = await b.storage.attach(clone);
    await expect(b.storage.bind(id, "git", { remote, branch: "main" })).rejects.toThrow();
    expect(await b.storage.claim(id)).toMatchObject({ git: "dedicated" });
    const board = b.boards.list(id)[0]!;
    b.items.create({ title: "Here", projectId: id, boardId: board.id, by: "human" });
    await b.storage.publish(id);
    a.items.create({ title: "There", projectId: id, boardId: a.board.id, by: "human" });
    await a.storage.publish(id);
    expect((await b.storage.bind(id, "git", { remote, branch: "main" })).state).toBe("synced");
    expect(b.items.list({ projectId: id }).map((i) => i.title).sort()).toEqual(["First", "Here", "There"]);
  });

  it("moved to another folder and bound to its remote again, it keeps what was made and changed in between", async () => {
    const a = await machine("moved-on");
    const remote = bareRemote();
    const create = (title: string) => a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
    const first = create("First");
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    await a.storage.setFolder(a.project.id, path.join(root, `plain-${n++}`));
    create("Second");
    a.items.update(a.project.id, first.id, { title: "First, changed" }, "human");
    await a.storage.publish(a.project.id);
    expect((await a.storage.bind(a.project.id, "git", { remote, branch: "main" })).state).toBe("synced");
    expect(a.items.list({ projectId: a.project.id }).map((i) => i.title).sort()).toEqual(["First, changed", "Second"]);
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("Second");
  });

  it("a project's own repository goes on whatever way its origin is spelled, and without one once the remote is forgotten", async () => {
    const a = await machine("spelled");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const committed = async (title: string) => {
      a.items.create({ title, projectId: a.project.id, boardId: a.board.id, by: "human" });
      await a.storage.sync(a.project.id);
      return git(["show", "HEAD:.tomrade/state/items.jsonl"], a.dir).includes(title);
    };
    git(["remote", "set-url", "origin", `${remote}/`], a.dir);
    expect(await committed("With a slash")).toBe(true);
    // As a person's `url.<base>.insteadOf` has git answer: another spelling than the config holds.
    git(["remote", "set-url", "origin", remote], a.dir);
    git(["config", `url.${root}/./.insteadOf`, `${root}/`], a.dir);
    expect(git(["remote", "get-url", "origin"], a.dir)).not.toBe(remote);
    expect(await committed("Rewritten")).toBe(true);
    git(["config", "--remove-section", `url.${root}/./`], a.dir);

    await a.storage.unbind(a.project.id);
    expect(await committed("No remote")).toBe(true);
    const next = bareRemote();
    expect((await a.storage.bind(a.project.id, "git", { remote: next, branch: "main" })).state).toBe("synced");
    // Pointed elsewhere by hand: named as the remote, it is the project's.
    const moved = bareRemote();
    git(["remote", "set-url", "origin", moved], a.dir);
    expect(await committed("Elsewhere")).toBe(false);
    expect((await a.storage.bind(a.project.id, "git", { remote: moved, branch: "main" })).state).toBe("synced");
    expect(git(["show", "main:.tomrade/state/items.jsonl"], moved)).toContain("Elsewhere");
  }, spawnBudget(15_000));

  it("a push turned away because a teammate pushed after our fetch goes again at once, merged; with nothing of ours to push, none goes", async () => {
    const remote = bareRemote();
    const mate = path.join(root, `mate-${n++}`);
    const ran = path.join(root, `ran-${n++}.log`);
    // git as Tomrade runs it, except that the first push lets the teammate's push land just before it.
    const wrapper = path.join(root, `git-${n++}.sh`);
    const wrapperRun = fakeProgram(wrapper, `#!/bin/sh\necho "$*" >> '${ran}'\ncase " $* " in *" push "*) if [ -f '${mate}.ready' ]; then rm '${mate}.ready'; git -C '${mate}' push -q origin HEAD:refs/heads/main; fi;; esac\nexec git "$@"\n`);
    const a = await machine("stale-push", { gitBinary: wrapperRun });
    const item = a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    git(["clone", "-q", "--branch", "main", remote, mate], root);
    git(["config", "user.email", "mate@localhost"], mate);
    git(["config", "user.name", "Mate"], mate);
    const state = readArtifact(mate)!;
    state.tables.items.find((r) => r.id === item.id)!.title = "Theirs";
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(mate, state);
    git(["add", "-A"], mate);
    git(["commit", "-q", "-m", "teammate"], mate);
    const theirs = git(["rev-parse", "HEAD"], mate);
    fs.writeFileSync(`${mate}.ready`, "");

    a.items.update(a.project.id, item.id, { status: "done" }, "human");
    const status = await a.storage.publish(a.project.id);
    expect(fs.existsSync(`${mate}.ready`)).toBe(false);
    expect(status.state).toBe("synced");
    expect(git(["rev-list", "--parents", "-n", "1", "main"], remote).split(" ")).toContain(theirs);
    expect(JSON.parse(git(["show", "main:.tomrade/state/items.jsonl"], remote))).toMatchObject({ title: "Theirs", status: "done" });
    expect(a.storage.pending(a.project.id)?.count).toBe(0);

    fs.writeFileSync(ran, "");
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    const commands = fs.readFileSync(ran, "utf8").split("\n").map((c) => c.replace(/^-c core\.longpaths=true /, ""));
    expect(commands.some((c) => c.startsWith("fetch"))).toBe(true);
    expect(commands.filter((c) => c.startsWith("push") || c.startsWith("commit"))).toEqual([]);
  });

  it("a push or a fetch that loses the connection midway reads as offline, keeps what waits, and the next sync delivers it", async () => {
    const remote = bareRemote();
    const cut = path.join(root, `cut-${n++}`);
    // git as Tomrade runs it, except that while a flag names a command, that command breaks off once, as a dropped link does.
    const wrapper = path.join(root, `git-${n++}.sh`);
    const wrapperRun = fakeProgram(wrapper, `#!/bin/sh\nfor verb in push fetch; do case " $* " in *" $verb "*) if [ -f '${cut}.'$verb ]; then rm '${cut}.'$verb; echo 'error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502' >&2; echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi;; esac; done\nexec git "$@"\n`);
    // The app's own wait before asking an unreachable remote again: within one sync, a fetch that broke off is not retried at once.
    const a = await machine("cut-off", { gitBinary: wrapperRun, remoteRetryMs: 15_000 });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const head = git(["rev-parse", "main"], remote);

    // The push breaks off.
    a.items.create({ title: "Waits for the link", projectId: a.project.id, boardId: a.board.id, by: "human" });
    fs.writeFileSync(`${cut}.push`, "");
    const pushed = await a.storage.publish(a.project.id);
    expect(fs.existsSync(`${cut}.push`)).toBe(false);
    expect(pushed.state).toBe("offline");
    expect(git(["rev-parse", "main"], remote)).toBe(head);
    expect(a.storage.pending(a.project.id)?.count).toBe(1);

    // The fetch breaks off on the next try: still offline, still waiting, still nothing lost.
    fs.writeFileSync(`${cut}.fetch`, "");
    expect((await a.storage.sync(a.project.id)).state).toBe("offline");
    expect(fs.existsSync(`${cut}.fetch`)).toBe(false);
    expect(git(["rev-parse", "main"], remote)).toBe(head);
    expect(a.storage.pending(a.project.id)?.count).toBe(1);

    // The link is back: one sync delivers it.
    expect((await a.storage.sync(a.project.id)).state).toBe("synced");
    expect(a.storage.pending(a.project.id)?.count).toBe(0);
    expect(git(["show", "main:.tomrade/state/items.jsonl"], remote)).toContain("Waits for the link");
  });

  it("exports the same bytes whichever machine wrote them", async () => {
    const a = await machine("bytes-a");
    const remote = bareRemote();
    a.items.create({ title: "Same", projectId: a.project.id, boardId: a.board.id, labels: ["x"], by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("bytes-b");
    const id = await b.storage.attachRemote("git", { remote, branch: "main" });
    const one = readArtifact(a.dir)!;
    const two = readArtifact(b.hub.catalog.project(id)!.dir!)!;
    expect(digestState(two)).toBe(digestState(one));
  });
});

describe("two machines on one project", () => {
  it("agree after both edit it, the same ticket and the same field included, and then commit nothing more", async () => {
    // Two machines, each with a device of its own, as real ones are.
    const a = await machine("pair-a", {}, "machine-a");
    const remote = bareRemote();
    const shared = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("pair-b", {}, "machine-b");
    const id = await b.storage.attachRemote("git", { remote, branch: "main" });
    expect(id).toBe(a.project.id);
    const both = [a, b];

    // A ticket each, and different fields of the same one, before either has heard of the other's.
    a.items.create({ title: "From A", projectId: id, boardId: shared.boardId, by: "human" });
    b.items.create({ title: "From B", projectId: id, boardId: shared.boardId, by: "human" });
    a.items.update(id, shared.id, { status: "doing" }, "human");
    b.items.update(id, shared.id, { priority: 3 }, "human");
    await a.storage.publish(id);
    await b.storage.publish(id);
    await a.storage.sync(id);
    // Then the same field.
    a.items.update(id, shared.id, { title: "Title from A" }, "human");
    b.items.update(id, shared.id, { title: "Title from B" }, "human");
    await a.storage.publish(id);
    await b.storage.publish(id);
    for (let round = 0; round < 2; round++) for (const m of both) await m.storage.sync(id);
    const view = (m: typeof a) => m.items.list({ projectId: id }).map((i) => ({ id: i.id, title: i.title, status: i.status, priority: i.priority, key: i.keyNum })).sort((x, y) => x.id.localeCompare(y.id));
    expect(view(b)).toEqual(view(a));
    expect(view(a).map((i) => i.title)).toEqual(expect.arrayContaining(["From A", "From B"]));
    expect(new Set(view(a).map((i) => i.key)).size).toBe(view(a).length);
    expect(a.items.get(id, shared.id)).toMatchObject({ status: "doing", priority: 3 });
    expect(["Title from A", "Title from B"]).toContain(a.items.get(id, shared.id)!.title);
    for (const m of both) expect((await m.storage.statusFor(id)).state).toBe("synced");

    // Settled: syncing and sweeping again, on both, adds nothing to the remote.
    const commits = () => git(["rev-list", "--count", "main"], remote);
    const settled = commits();
    for (let round = 0; round < 3; round++) {
      for (const m of both) {
        await m.storage.sync(id);
        await m.storage.reconcile(id);
      }
    }
    expect(commits()).toBe(settled);
    for (const m of both) {
      expect(m.storage.pending(id)?.count).toBe(0);
      expect(git(["status", "--porcelain"], m.hub.catalog.project(id)!.dir!)).toBe("");
      // Each has the other's history: what both count as taken in is the same.
      expect(readArtifact(m.hub.catalog.project(id)!.dir!)!.manifest.snapshot?.checkpoint).toEqual(readArtifact(a.hub.catalog.project(id)!.dir!)!.manifest.snapshot?.checkpoint);
    }
  }, spawnBudget(60_000));
});

describe("the Hub as a repository", () => {
  it("publishes the portable catalog, and a second machine attaches every project it names", async () => {
    const a = await machine("hub-a");
    const projectRemote = bareRemote();
    const hubRemote = bareRemote();
    a.items.create({ title: "Shared work", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote: projectRemote, branch: "main" });
    const status = await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
    expect(status.state).toBe("synced");
    const manifest = JSON.parse(git(["show", "main:hub.json"], hubRemote));
    expect(manifest.projects).toEqual([expect.objectContaining({ id: a.project.id, remote: { provider: "git", config: { remote: projectRemote, branch: "main" } } })]);
    // The project's own repository is not the Hub repository's to track.
    expect(git(["show", "main:.gitignore"], hubRemote)).toContain("projects/default-project/");
    expect(git(["ls-tree", "-r", "--name-only", "main"], hubRemote)).not.toContain("projects/default-project/.tomrade");

    // Restores by hand here; restore.test.ts covers the automatic path.
    const b = await machine("hub-b", { autoRestore: false });
    b.projects.remove(b.project.id);
    await b.storage.bindHub("git", { remote: hubRemote, branch: "main" });
    const info = await b.storage.hubInfo();
    expect(info.attachable).toEqual([a.project.id]);
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Shared work"]);
    expect((await b.storage.hubInfo()).attachable).toEqual([]);
  });

  it("a record nobody can read in the remote's catalog does not stop the two from being joined", async () => {
    const a = await machine("hub-null");
    const hubRemote = bareRemote();
    await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
    const other = fs.mkdtempSync(path.join(root, "hub-other-"));
    git(["clone", "-q", hubRemote, "."], other);
    const theirs = JSON.parse(fs.readFileSync(path.join(other, "hub.json"), "utf8")) as { projects: Record<string, unknown>[] };
    const joined = { ...theirs.projects[0], id: "from-there", name: "From there" };
    fs.writeFileSync(path.join(other, "hub.json"), JSON.stringify({ ...theirs, projects: [null, joined] }));
    git(["-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qam", "theirs"], other);
    git(["push", "-q", "origin", "HEAD:main"], other);
    a.projects.create({ name: "Another" });
    expect((await a.storage.syncHub()).state).toBe("synced");
    const names = (JSON.parse(git(["show", "main:hub.json"], hubRemote)) as { projects: ({ name: string } | null)[] }).projects.map((p) => p?.name);
    expect(names).toEqual(expect.arrayContaining(["Another", "From there"]));
  });

  describe("where both the Hub and its remote moved", () => {
    /** Another computer's commit to the Hub's remote, with an edit of ours that is not there. */
    async function apart(name: string, theirs: (dir: string) => void) {
      const a = await machine(name);
      const hubRemote = bareRemote();
      await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
      const hub = a.hub.dir!;
      const other = fs.mkdtempSync(path.join(root, "hub-other-"));
      git(["clone", "-q", hubRemote, "."], other);
      theirs(other);
      git(["add", "-A", "-f"], other);
      git(["-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "theirs"], other);
      git(["push", "-q", "origin", "HEAD:main"], other);
      const at = (file: string) => git(["show", `main:${file}`], hubRemote);
      return { ...a, hubRemote, hub, at };
    }
    const addProject = (dir: string, id: string) => {
      const file = path.join(dir, "hub.json");
      const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as { projects: Record<string, unknown>[] };
      fs.writeFileSync(file, JSON.stringify({ ...manifest, projects: [...manifest.projects, { ...manifest.projects[0], id, name: id }] }));
    };
    const names = (text: string) => (JSON.parse(text) as { projects: { name: string }[] }).projects.map((p) => p.name);

    it("keeps ours of a file both changed, with theirs beside it, and settles its own files itself", async () => {
      const png = Buffer.from("89504e470d0a1a0a00ff", "hex");
      const a = await apart("hub-both", (dir) => {
        fs.writeFileSync(path.join(dir, "picture.png"), png);
        fs.writeFileSync(path.join(dir, "notes.md"), "theirs");
        fs.writeFileSync(path.join(dir, "more.md"), "more");
        fs.writeFileSync(path.join(dir, ".gitignore"), "of another computer\n");
        addProject(dir, "from-there");
      });
      fs.writeFileSync(path.join(a.hub, "notes.md"), "ours");
      fs.writeFileSync(path.join(a.hub, "picture.png"), "ours");
      a.projects.create({ name: "Another" });
      // Stopped as soon as it landed: the next sync goes on, and theirs is there all the same.
      const land = GitFolder.prototype.land;
      const stop = vi.spyOn(GitFolder.prototype, "land").mockImplementationOnce(async function (this: GitFolder, landing) {
        await land.call(this, landing);
        throw new Error("stopped");
      });
      await expect(a.storage.syncHub()).rejects.toThrow("stopped");
      stop.mockRestore();
      expect((await a.storage.syncHub()).state).toBe("synced");
      expect(a.at("notes.md")).toBe("ours");
      expect(a.at("more.md")).toBe("more");
      const files = git(["ls-tree", "-r", "--name-only", "main"], a.hubRemote).split("\n");
      const beside = files.filter((file) => file.includes(".conflict-"));
      expect(beside).toEqual([expect.stringMatching(/^notes\.md\.conflict-/), expect.stringMatching(/^picture\.png\.conflict-/)]);
      expect(a.at(beside[0]!)).toBe("theirs");
      expect(fs.readFileSync(path.join(a.hub, beside[1]!)).equals(png)).toBe(true);
      expect(names(a.at("hub.json"))).toEqual(expect.arrayContaining(["Another", "from-there"]));
      expect(a.at(".gitignore")).toContain("Written by Tomrade");
    });

    for (const both of [true, false])
      it(`stops before what they have where a project of its own lies, ${both ? "with an edit of ours" : "also with none"}`, async () => {
        const a = await apart(`hub-over-${both}`, (dir) => {
          fs.mkdirSync(path.join(dir, "projects/mine/.tomrade"), { recursive: true });
          fs.writeFileSync(path.join(dir, "projects/mine/.tomrade/project.json"), "theirs");
          fs.writeFileSync(path.join(dir, "projects/mine/new.txt"), "theirs");
          addProject(dir, "from-there");
        });
        const mine = path.join(a.hub, "projects/mine");
        fs.mkdirSync(mine, { recursive: true });
        git(["init", "-q", "-b", "main"], mine);
        const project = a.projects.create({ name: "Mine" });
        await a.storage.setFolder(project.id, mine);
        if (a.ctx.hub.catalog.project(project.id)!.git !== "dedicated") await a.storage.claim(project.id);
        const before = fs.readFileSync(path.join(mine, ".tomrade/project.json"), "utf8");
        // Nothing of ours to commit: back to what the remote was at.
        if (!both) git(["reset", "-q", "--soft", "origin/main"], a.hub);
        await expect(a.storage.syncHub()).rejects.toThrow(/projects\/mine\/, where the project Mine is/);
        expect(fs.readFileSync(path.join(mine, ".tomrade/project.json"), "utf8")).toBe(before);
        expect(fs.existsSync(path.join(mine, "new.txt"))).toBe(false);
        expect(fs.existsSync(path.join(a.hub, ".git/MERGE_HEAD"))).toBe(false);
        // It says that it takes nothing.
        expect(names(fs.readFileSync(path.join(a.hub, "hub.json"), "utf8"))).not.toContain("from-there");
        // What it says to do is what helps.
        await a.storage.setFolder(project.id, path.join(root, `moved-${both}`));
        fs.renameSync(mine, path.join(root, `left-${both}`));
        expect((await a.storage.syncHub()).state).toBe("synced");
        expect(fs.readFileSync(path.join(mine, "new.txt"), "utf8")).toBe("theirs");
      });

    it.each(["", "app", null])("puts nothing into a repository of the person's own, whatever of it a project is kept in: %s", async (within) => {
      const a = await apart("hub-clone", (dir) => {
        fs.mkdirSync(path.join(dir, "code/clone/src"), { recursive: true });
        fs.writeFileSync(path.join(dir, "code/clone/src/x.ts"), "theirs");
      });
      const clone = path.join(a.hub, "code/clone");
      fs.mkdirSync(path.join(clone, "app"), { recursive: true });
      git(["init", "-q", "-b", "main"], clone);
      if (within !== null) {
        const project = a.projects.create({ name: "Clone" });
        await a.storage.setFolder(project.id, path.join(clone, within));
        expect(a.ctx.hub.catalog.project(project.id)!.git).toBe("shared");
      }
      await expect(a.storage.syncHub()).rejects.toThrow(within === null ? /code\/clone\/src\/x\.ts/ : /where the project Clone is/);
      expect(fs.existsSync(path.join(clone, "src"))).toBe(false);
      expect(fs.readFileSync(path.join(a.hub, ".gitignore"), "utf8")).not.toContain("code/");
    });

    it.skipIf(process.platform === "win32").each(["repos", "playbooks/mine"])("goes on syncing beside a link the person made at %s", async (at) => {
      const outside = fs.mkdtempSync(path.join(root, "outside-"));
      const a = await machine("hub-mine");
      const hubRemote = bareRemote();
      const hub = a.hub.dir!;
      fs.rmSync(path.join(hub, at), { recursive: true, force: true });
      fs.mkdirSync(path.dirname(path.join(hub, at)), { recursive: true });
      fs.symlinkSync(outside, path.join(hub, at));
      await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
      const other = fs.mkdtempSync(path.join(root, "hub-other-"));
      git(["clone", "-q", hubRemote, "."], other);
      fs.writeFileSync(path.join(other, "more.md"), "more");
      git(["add", "-A"], other);
      git(["-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "theirs"], other);
      git(["push", "-q", "origin", "HEAD:main"], other);
      expect((await a.storage.syncHub()).state).toBe("synced");
      expect(fs.readFileSync(path.join(hub, "more.md"), "utf8")).toBe("more");
      expect(fs.readlinkSync(path.join(hub, at))).toBe(outside);
      // It goes along as any file does, and nobody else's Tomrade takes it.
      const b = await machine("hub-mine-b", { autoRestore: false });
      await expect(b.storage.bindHub("git", { remote: hubRemote, branch: "main" })).rejects.toThrow(at);
    });

    it("loses no project of theirs when it is stopped before the merge is committed", async () => {
      const a = await apart("hub-stopped", (dir) => {
        addProject(dir, "from-there");
        fs.writeFileSync(path.join(dir, "more.md"), "more");
      });
      a.projects.create({ name: "Another" });
      const stop = vi.spyOn(GitFolder.prototype, "land").mockRejectedValueOnce(new Error("stopped"));
      await expect(a.storage.syncHub()).rejects.toThrow("stopped");
      stop.mockRestore();
      expect(names(fs.readFileSync(path.join(a.hub, "hub.json"), "utf8"))).toEqual(expect.arrayContaining(["Another", "from-there"]));
      expect((await a.storage.syncHub()).state).toBe("synced");
      expect(a.at("more.md")).toBe("more");
    });

    it.skipIf(process.platform === "win32").each([".gitignore", "hub.json", "settings.json", "playbooks/one.md", "projects/x", "repos", "sessions/records", "accounts/one/playbooks", "plugins", "projects/x/.tomrade", "anywhere/else"])("takes in no link at %s, and leaves what it leads to as it is", async (at) => {
      const outside = fs.mkdtempSync(path.join(root, "outside-"));
      fs.writeFileSync(path.join(outside, "theirs"), "untouched");
      const a = await apart("hub-link", (dir) => {
        fs.rmSync(path.join(dir, at), { force: true });
        fs.mkdirSync(path.dirname(path.join(dir, at)), { recursive: true });
        fs.symlinkSync(path.join(outside, "theirs"), path.join(dir, at));
      });
      for (const ours of [false, true]) {
        if (ours) fs.writeFileSync(path.join(a.hub, "notes.md"), "ours");
        await expect(a.storage.syncHub()).rejects.toThrow(at);
        expect(fs.lstatSync(path.join(a.hub, at), { throwIfNoEntry: false })?.isSymbolicLink() ?? false).toBe(false);
      }
      expect(fs.readFileSync(path.join(outside, "theirs"), "utf8")).toBe("untouched");
    });

    it("goes on where the person began a repository in a folder of the Hub's, or has one that theirs only points to", async () => {
      const a = await machine("hub-begun");
      const hubRemote = bareRemote();
      const hub = a.hub.dir!;
      const file = path.join(hub, "playbooks/mine/one.md");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "one");
      await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
      git(["init", "-q"], path.dirname(file));
      fs.mkdirSync(path.join(hub, "code"));
      git(["init", "-q"], path.join(hub, "code"));
      const other = fs.mkdtempSync(path.join(root, "hub-other-"));
      git(["clone", "-q", hubRemote, "."], other);
      const theirs = (n: string) => {
        fs.writeFileSync(path.join(other, "playbooks/mine/one.md"), n);
        git(["update-index", "--add", "--cacheinfo", `160000,${n.repeat(40)},code`], other);
        git(["add", "playbooks"], other);
        git(["-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "theirs"], other);
        git(["push", "-q", "origin", "HEAD:main"], other);
      };
      for (const n of ["1", "2"]) {
        theirs(n);
        await a.storage.syncHub();
        expect(fs.readFileSync(file, "utf8")).toBe(n);
        expect(fs.existsSync(path.join(hub, "code/.git"))).toBe(true);
        git(["pull", "-q", "--ff-only", "origin", "main"], other);
      }
    });

    it("goes on where a project whose files the Hub has got a repository of its own", async () => {
      const a = await machine("hub-plain");
      const hubRemote = bareRemote();
      const project = a.projects.create({ name: "Plain" });
      await a.storage.publish(project.id);
      await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
      const dir = a.storage.entry(project.id)!.dir!;
      const rel = path.relative(a.hub.dir!, dir).split(path.sep).join("/");
      expect(git(["ls-tree", "-r", "--name-only", "main"], hubRemote)).toContain(`${rel}/.tomrade/project.json`);
      git(["init", "-q", "-b", "main"], dir);
      await a.storage.claim(project.id);
      expect(a.storage.entry(project.id)!.git).toBe("dedicated");
      teammateEdits(hubRemote, (work) => fs.writeFileSync(path.join(work, rel, "theirs.md"), "theirs"));
      await a.storage.syncHub();
      expect(fs.readFileSync(path.join(dir, "theirs.md"), "utf8")).toBe("theirs");
    });

    it("goes on where the remote has only a pointer at the folder of a project with a repository of its own", async () => {
      const a = await machine("hub-pointer");
      a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
      const hubRemote = bareRemote();
      await a.storage.bind(a.project.id, "git", { remote: bareRemote(), branch: "main" });
      await a.storage.bindHub("git", { remote: hubRemote, branch: "main" });
      const dir = a.storage.entry(a.project.id)!.dir!;
      const other = fs.mkdtempSync(path.join(root, "hub-other-"));
      git(["clone", "-q", hubRemote, "."], other);
      fs.writeFileSync(path.join(other, "more.md"), "more");
      git(["add", "more.md"], other);
      git(["update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${path.relative(a.hub.dir!, dir).split(path.sep).join("/")}`], other);
      git(["-c", "user.name=o", "-c", "user.email=o@example.com", "commit", "-qm", "theirs"], other);
      git(["push", "-q", "origin", "HEAD:main"], other);
      expect(git(["ls-tree", "-r", "main"], hubRemote)).toContain("160000 commit");
      const before = git(["rev-parse", "HEAD"], dir);
      await a.storage.syncHub();
      expect(fs.readFileSync(path.join(a.hub.dir!, "more.md"), "utf8")).toBe("more");
      expect(git(["rev-parse", "HEAD"], dir)).toBe(before);
    });

    it.skipIf(process.platform === "win32")("takes nothing at all of what it refuses", async () => {
      const a = await apart("hub-refused", (dir) => {
        fs.symlinkSync("elsewhere", path.join(dir, "plugins"));
        addProject(dir, "from-there");
      });
      a.projects.create({ name: "Another" });
      await expect(a.storage.syncHub()).rejects.toThrow(/plugins is a link/);
      expect(names(fs.readFileSync(path.join(a.hub, "hub.json"), "utf8"))).not.toContain("from-there");
    });

    it.skipIf(process.platform === "win32")("replaces a link where it writes its list of what to ignore, and reads no catalog through one", async () => {
      const outside = fs.mkdtempSync(path.join(root, "outside-"));
      const a = await machine("hub-own-link");
      const hub = a.hub.dir!;
      await a.storage.writeHub();
      fs.writeFileSync(path.join(outside, "ignore"), "untouched");
      fs.rmSync(path.join(hub, ".gitignore"));
      fs.symlinkSync(path.join(outside, "ignore"), path.join(hub, ".gitignore"));
      await a.storage.writeHub();
      expect(fs.readFileSync(path.join(outside, "ignore"), "utf8")).toBe("untouched");
      expect(fs.readFileSync(path.join(hub, ".gitignore"), "utf8")).toContain("Written by Tomrade");
      expect(fs.lstatSync(path.join(hub, ".gitignore")).isSymbolicLink()).toBe(false);
      fs.renameSync(path.join(hub, "hub.json"), path.join(outside, "hub.json"));
      fs.symlinkSync(path.join(outside, "hub.json"), path.join(hub, "hub.json"));
      expect(await a.storage.writeHub()).toBeNull();
      expect((await a.storage.hubStatus()).detail).toMatch(/is a link/);
    });

    it("commits nothing while a merge a person began there is not finished", async () => {
      const a = await apart("hub-underway", (dir) => fs.writeFileSync(path.join(dir, "notes.md"), "theirs"));
      const as = ["-c", "user.name=o", "-c", "user.email=o@example.com"];
      fs.writeFileSync(path.join(a.hub, "notes.md"), "ours");
      git(["add", "notes.md"], a.hub);
      git([...as, "commit", "-qm", "ours"], a.hub);
      git(["fetch", "-q", "origin"], a.hub);
      expect(() => git([...as, "merge", "-q", "origin/main"], a.hub)).toThrow();
      const head = git(["rev-parse", "HEAD"], a.hub);
      await expect(a.storage.syncHub()).rejects.toThrow(/merge/);
      expect(git(["rev-parse", "HEAD"], a.hub)).toBe(head);
      expect(fs.readFileSync(path.join(a.hub, "notes.md"), "utf8")).toContain("<<<<<<<");
    });
  });

  it("carries on what it cannot read in the catalog, through a write and a merge", async () => {
    const a = await machine("hub-odd");
    const file = path.join(a.hub.dir!, "hub.json");
    await a.storage.writeHub();
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as Record<"projects" | "repos" | "removed", unknown[]>;
    const odd = { projects: [{ uuid: "later" }, null], repos: [{ url: "x" }], removed: ["gone"] };
    fs.writeFileSync(file, JSON.stringify({ v: 1, projects: [...odd.projects, ...manifest.projects], repos: [...odd.repos, ...manifest.repos], removed: [...odd.removed, ...manifest.removed] }));
    a.projects.create({ name: "Another" });
    await a.storage.writeHub();
    const kept = () => JSON.parse(fs.readFileSync(file, "utf8")) as typeof manifest;
    for (const list of ["projects", "repos", "removed"] as const) for (const each of odd[list]) expect(kept()[list]).toContainEqual(each);
    expect(kept().projects).toContainEqual(expect.objectContaining({ name: "Another" }));
    const ours = parseHubManifest(fs.readFileSync(file, "utf8"));
    const joined = mergeHubManifests(ours, parseHubManifest(JSON.stringify({ projects: [null, { uuid: "other" }] })));
    expect(joined.unread?.projects).toHaveLength(3);
    // Written again, nothing changes.
    const text = fs.readFileSync(file, "utf8");
    await a.storage.writeHub();
    expect(fs.readFileSync(file, "utf8")).toBe(text);
  });

  it("a Hub push the remote turns away is not taken for one that landed", async () => {
    const a = await machine("hub-rejected");
    const hubRemote = bareRemote();
    expect((await a.storage.bindHub("git", { remote: hubRemote, branch: "main" })).state).toBe("synced");
    const head = git(["rev-parse", "main"], hubRemote);
    const said: string[] = [];
    a.ctx.logger.exporter({ export: (m: { type: string; args: unknown[] }) => void said.push(`${m.type} ${String(m.args[0])}`) } as never);
    const hook = path.join(hubRemote, "hooks", "pre-receive");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'hub is read-only' >&2\nexit 1\n", { mode: 0o755 });

    a.projects.create({ name: "Another" });
    const status = await a.storage.syncHub();
    expect(status.state).toBe("error");
    expect(status.detail).toMatch(/hub is read-only/);
    expect(git(["rev-parse", "main"], hubRemote)).toBe(head);
    expect(said.some((l) => l.startsWith("warn") && l.includes("Hub") && l.includes("hub is read-only"))).toBe(true);

    fs.rmSync(hook);
    expect((await a.storage.syncHub()).state).toBe("synced");
    expect(JSON.parse(git(["show", "main:hub.json"], hubRemote)).projects.map((p: { name: string }) => p.name)).toContain("Another");
  });
});

describe("a repository GitHub initialised", () => {
  it("joins the histories: the README stays, the project lands, nothing is forced", async () => {
    const a = await machine("readme");
    const remote = bareRemote();
    // "Initialize this repository with a README": one commit nobody made through Tomrade.
    const seed = path.join(root, `seed-${n++}`);
    git(["clone", "-q", remote, seed], root);
    git(["config", "user.email", "gh@localhost"], seed);
    git(["config", "user.name", "GitHub"], seed);
    fs.writeFileSync(path.join(seed, "README.md"), "# tomrade-test-project\n");
    git(["add", "README.md"], seed);
    git(["commit", "-q", "-m", "Initial commit"], seed);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], seed);

    a.items.create({ title: "Bound over a README", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const status = await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(status.state).toBe("synced");
    const tree = git(["ls-tree", "-r", "--name-only", "main"], remote).split("\n");
    expect(tree).toContain("README.md");
    expect(tree).toContain(".tomrade/project.json");
    expect(git(["rev-list", "--count", "main"], remote)).toBe("3");
    expect((await a.storage.statusFor(a.project.id)).state).toBe("synced");
  });
});

describe("git itself", () => {
  function repo(): string {
    const dir = path.join(root, `repo-${n++}`);
    fs.mkdirSync(dir, { recursive: true });
    git(["init", "-q", "-b", "main"], dir);
    git(["config", "user.email", "t@localhost"], dir);
    git(["config", "user.name", "T"], dir);
    return dir;
  }

  it("says why git failed even when it said so on stdout, and how it ended", async () => {
    expect(new GitError(["commit", "-q", "-m", "x"], "", { stdout: "nothing to commit, working tree clean\n", code: 1 }).message).toBe("git commit -q -m x failed (exit 1): nothing to commit, working tree clean");
    expect(new GitError(["push"], "fatal: denied\n", { stdout: "noise", code: 128 }).message).toBe("git push failed (exit 128): fatal: denied");
    expect(new GitError(["push"], "", { signal: "SIGKILL" }).message).toBe("git push failed (killed by SIGKILL)");
    const failure = await gitRunner("git")(["commit", "-q", "-m", "empty"], { cwd: repo() }).catch((e: GitError) => e);
    expect(failure).toBeInstanceOf(GitError);
    expect(failure).toMatchObject({ code: 1 });
    expect((failure as GitError).message).toMatch(/failed \(exit 1\): \S/);
  });

  it("counts a commit another git made first as nothing to commit, not a failure", async () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    const real = gitRunner("git");
    // Between our look at the index and our commit, someone else commits it.
    const racing: Git = async (args, opts) => {
      if (args[0] === "commit") git(["commit", "-q", "-m", "theirs"], dir);
      return real(args, opts);
    };
    expect(await new GitFolder(racing, dir).commit("ours")).toBe(false);
    expect(git(["log", "--format=%s"], dir)).toBe("theirs");
  });

  it("concludes a merge whose tree is HEAD's own, so the push after it fast-forwards the remote", async () => {
    const remote = bareRemote();
    const dir = repo();
    git(["remote", "add", "origin", remote], dir);
    fs.writeFileSync(path.join(dir, "f.txt"), "a\n");
    git(["add", "-A"], dir);
    git(["commit", "-q", "-m", "base"], dir);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], dir);
    const other = path.join(root, `other-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, other], root);
    fs.writeFileSync(path.join(other, "f.txt"), "b\n");
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-am", "theirs"], other);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], other);
    // Ours arrives at the same content by another commit, as two machines that merged the same pair do.
    fs.writeFileSync(path.join(dir, "f.txt"), "b\n");
    git(["commit", "-q", "-am", "ours"], dir);
    git(["fetch", "-q", "origin", "main"], dir);

    const g = new GitFolder(gitRunner("git"), dir);
    await g.land(await g.plan("origin/main", false));
    expect(await g.merging()).toBe(true);
    expect(await g.commit("merge")).toBe(true);
    expect(await g.merging()).toBe(false);
    expect(await g.push("main")).toEqual({ ok: true });
  });

  it("commits only its own subtree, and never concludes someone's merge", async () => {
    const dir = repo();
    fs.writeFileSync(path.join(dir, "README.md"), "# code\n");
    git(["add", "-A"], dir);
    git(["commit", "-q", "-m", "code"], dir);
    fs.mkdirSync(path.join(dir, ".tomrade"));
    fs.writeFileSync(path.join(dir, ".tomrade", "a.json"), "{}\n");
    fs.writeFileSync(path.join(dir, "wip.ts"), "// staged by its owner\n");
    git(["add", "wip.ts"], dir);
    const g = new GitFolder(gitRunner("git"), dir);
    expect(await g.commit("tomrade", ".tomrade")).toBe(true);
    expect(git(["show", "--name-only", "--format=", "HEAD"], dir)).toBe(".tomrade/a.json");
    expect(git(["diff", "--cached", "--name-only"], dir)).toBe("wip.ts");

    git(["commit", "-q", "-m", "wip"], dir);
    git(["checkout", "-q", "-b", "side"], dir);
    fs.writeFileSync(path.join(dir, "side.ts"), "// side\n");
    git(["add", "-A"], dir);
    git(["commit", "-q", "-m", "side"], dir);
    git(["checkout", "-q", "main"], dir);
    git(["merge", "-q", "--no-ff", "--no-commit", "side"], dir);
    fs.writeFileSync(path.join(dir, ".tomrade", "b.json"), "{}\n");
    const head = git(["rev-parse", "HEAD"], dir);
    expect(await g.commit("tomrade", ".tomrade")).toBe(false);
    expect(git(["rev-parse", "HEAD"], dir)).toBe(head);
    expect(await g.merging()).toBe(true);
  });

  it("cuts off a command that hangs, and a remote that never answered reads as offline", async () => {
    const slow = path.join(root, `slow-${n++}.sh`);
    const slowRun = fakeProgram(slow, "#!/bin/sh\nsleep 30\n");
    const started = Date.now();
    const r = await gitRunner(slowRun)(["ls-remote", "origin"], { ok: true, timeout: 200 });
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    const hung: Git = async () => ({ stdout: "", stderr: "", code: 1, timedOut: true });
    expect(await new GitFolder(hung, root).probe("main")).toBe("offline");
    expect(await new GitFolder(hung, root).push("main")).toMatchObject({ ok: false, reach: "offline" });
    expect(await probeUrl(hung, "https://example.invalid/p.git", "main")).toMatchObject({ reach: "offline" });
  });

  it("takes away an index.lock only when no git could still hold it", async () => {
    const dir = repo();
    const lock = path.join(dir, ".git", "index.lock");
    const none = async () => false;
    fs.writeFileSync(lock, "");
    // Fresh: a git may be at work there this moment.
    expect(await clearStaleIndexLock(dir, { running: none })).toBe(false);
    const old = (Date.now() - 10 * 60_000) / 1000;
    fs.utimesSync(lock, old, old);
    // Old, but some git runs on this machine: it may be that one's.
    expect(await clearStaleIndexLock(dir, { running: async () => true })).toBe(false);
    // A git that started while we looked took a lock of its own.
    const restarted = async () => {
      fs.rmSync(lock);
      fs.writeFileSync(lock, "");
      return false;
    };
    expect(await clearStaleIndexLock(dir, { running: restarted })).toBe(false);
    expect(fs.existsSync(lock)).toBe(true);

    fs.utimesSync(lock, old, old);
    expect(await clearStaleIndexLock(dir, { running: none })).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
    fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
    expect(await new GitFolder(gitRunner("git"), dir).commit("after")).toBe(true);
  });
});
