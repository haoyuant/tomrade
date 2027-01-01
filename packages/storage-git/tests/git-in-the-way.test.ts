/**
 * Links, folders and repositories a teammate pushed, or has where the files are: nothing outside is written, and nothing of theirs is lost.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { GitTooOldError } from "@tomradex/git";
import { GitFolder } from "@tomradex/storage";
import { bareRemote, foldsCase, git, machine, next, root, teammateEdits } from "./git-kit.js";

describe.skipIf(process.platform === "win32")("a link a teammate pushed", { timeout: spawnBudget(30_000) }, () => {
  const shared = async (label: string) => {
    const a = await machine(label);
    const remote = bareRemote();
    a.items.create({ title: "Mine", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const outside = path.join(root, `outside-${next()}`);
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
      const real = path.join(root, `aside-${next()}`);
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
    const work = path.join(root, `entry-${next()}`);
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
    const work = path.join(root, `over-work-${next()}`);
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
    fs.renameSync(path.join(a.dir, "files"), path.join(root, `aside-${next()}`));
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
    const work = path.join(root, `seed-work-${next()}`);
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
