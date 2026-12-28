/**
 * A repository's identity is shared through the project; its checkout is this
 * machine's alone and must be a checkout of that very repository. Agents run in
 * a worktree of it, never in the user's working copy unless asked.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { InUseError } from "@tomradex/domain";
import { Repos, CheckoutUnsetError, RepoPathOutsideError, normalizeRemote, sameRepository } from "@tomradex/repos";
import { Storage } from "@tomradex/storage";
import { fresh, settle } from "@tomradex/testkit";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-repos-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
/** A bare remote with one commit on main, and a user's checkout of it. */
function codeRepo(): { remote: string; checkout: string } {
  const remote = path.join(root, `remote-${n++}.git`);
  fs.mkdirSync(remote, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], remote);
  const checkout = path.join(root, `checkout-${n++}`);
  fs.mkdirSync(checkout, { recursive: true });
  git(["init", "-q", "-b", "main"], checkout);
  git(["remote", "add", "origin", remote], checkout);
  git(["config", "user.email", "dev@localhost"], checkout);
  git(["config", "user.name", "Dev"], checkout);
  fs.mkdirSync(path.join(checkout, "packages", "ui"), { recursive: true });
  fs.writeFileSync(path.join(checkout, "packages", "ui", "index.ts"), "export {};\n");
  git(["add", "-A"], checkout);
  git(["commit", "-q", "-m", "code"], checkout);
  git(["push", "-q", "-u", "origin", "HEAD:refs/heads/main"], checkout);
  return { remote, checkout };
}

async function machine() {
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, plugins: [[Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }], Repos] });
  await settle();
  await bag.ctx.storage.ready;
  return { ...bag, repos: bag.ctx.repos, hubDir };
}

describe("repositories", () => {
  it("normalises a remote so two spellings are one repository", () => {
    expect(normalizeRemote("https://x-access-token:secret@github.com/acme/app.git/")).toBe("https://github.com/acme/app");
    expect(normalizeRemote("git@github.com:acme/app.git")).toBe("git@github.com:acme/app");
  });

  it("knows one repository under SSH, HTTPS and an SSH alias", async () => {
    const aliases: Record<string, string> = { "github.com-work": "ssh.github.com" };
    const resolve = async (host: string) => aliases[host] ?? host;
    const https = "https://github.com/acme/app";
    for (const spelling of ["git@github.com:acme/app.git", "ssh://git@github.com:22/acme/app.git", "ssh://git@ssh.github.com:443/Acme/App", "git@github.com-work:acme/app.git"]) {
      expect(await sameRepository(spelling, https, resolve)).toBe(true);
    }
    expect(await sameRepository("git@github.com:acme/other.git", https, resolve)).toBe(false);
    expect(await sameRepository("git@gitlab.com:acme/app.git", https, resolve)).toBe(false);
    expect(await sameRepository("https://gitlab.com/acme/app", https, resolve)).toBe(false);
    expect(await sameRepository("git@unknown-alias:acme/app.git", https, resolve)).toBe(false);
    expect(await sameRepository("/srv/git/app.git", "/srv/git/app", resolve)).toBe(true);
    expect(await sameRepository("/srv/git/app", "/srv/other/app", resolve)).toBe(false);
  });

  it("is a project row: created once per remote, named after it, refused while a workstream stands for it", async () => {
    const { repos, boards, project, board } = await machine();
    const repo = repos.create({ projectId: project.id, remote: "git@github.com:acme/app.git" });
    expect(repo.name).toBe("app");
    expect(repo.defaultBranch).toBe("main");
    expect(repos.create({ projectId: project.id, remote: "git@github.com:acme/app" }).id).toBe(repo.id);
    expect(repos.list(project.id)).toHaveLength(1);
    const linked = boards.update(project.id, board.id, { repoId: repo.id, repoPath: "packages/ui" });
    expect(linked.repoId).toBe(repo.id);
    expect(linked.repoPath).toBe("packages/ui");
    expect(() => repos.remove(project.id, repo.id)).toThrow(InUseError);
    boards.update(project.id, board.id, { repoId: null, repoPath: "" });
    repos.remove(project.id, repo.id);
    expect(repos.list(project.id)).toEqual([]);
  });

  it("travels with the project's folder", async () => {
    const { ctx, repos, project, boards, board } = await machine();
    const repo = repos.create({ projectId: project.id, remote: "git@github.com:acme/app.git" });
    boards.update(project.id, board.id, { repoId: repo.id });
    await ctx.storage.publish(project.id);
    const dir = ctx.hub.catalog.project(project.id)!.dir!;
    expect(fs.readFileSync(path.join(dir, ".tomrade", "state", "repos.jsonl"), "utf8")).toMatch(/acme\/app/);
    expect(fs.readFileSync(path.join(dir, ".tomrade", "state", "boards.jsonl"), "utf8")).toMatch(new RegExp(`"repo_id":"${repo.id}"`));
  });

  it("accepts only a checkout of the same repository, and remembers it per machine", async () => {
    const { repos, hub } = await machine();
    const a = codeRepo();
    const b = codeRepo();
    const view = await repos.setCheckout(a.remote, a.checkout);
    expect(view.checkout).toBe(a.checkout);
    await expect(repos.setCheckout(a.remote, b.checkout)).rejects.toThrow(/is a checkout of/);
    await expect(repos.setCheckout(a.remote, path.join(root, "nowhere"))).rejects.toThrow(/does not exist/);
    expect(hub.catalog.repo(normalizeRemote(a.remote))?.checkout).toBe(a.checkout);
    repos.clearCheckout(a.remote);
    expect(repos.checkout(a.remote).checkout).toBeNull();
  });

  it("takes a checkout whose origin spells the repository differently, and says whose checkout a wrong one is", async () => {
    const { repos } = await machine();
    const checkout = path.join(root, `named-anything-${n++}`);
    fs.mkdirSync(checkout);
    git(["init", "-q", "-b", "main"], checkout);
    git(["remote", "add", "origin", "git@github.com:Acme/App.git"], checkout);
    const selected = await repos.selectCheckout("https://github.com/acme/app", checkout);
    expect(selected).toEqual({ state: "ready", view: { remote: "https://github.com/acme/app", checkout, runInCheckout: false, pullDefault: true } });

    const other = await repos.selectCheckout("https://github.com/acme/web", checkout);
    expect(other).toEqual({ state: "clone", remote: "https://github.com/acme/web", parent: checkout, dir: path.join(checkout, "web"), origin: "git@github.com:Acme/App" });
    await expect(repos.setCheckout("https://github.com/acme/web", checkout)).rejects.toThrow(/is a checkout of git@github.com:Acme\/App, not of/);
  });

  it("requires an explicit parent-folder selection and clones into a repository-named child", async () => {
    const { repos } = await machine();
    const code = codeRepo();
    const parent = path.join(root, `chosen-${n++}`);
    fs.mkdirSync(parent);
    fs.writeFileSync(path.join(parent, "keep.txt"), "keep");
    const target = path.join(parent, path.basename(code.remote, ".git"));

    expect(await repos.selectCheckout(code.remote, parent)).toEqual({ state: "clone", remote: normalizeRemote(code.remote), parent, dir: target });
    expect(repos.checkout(code.remote).checkout).toBeNull();

    const view = await repos.cloneInto(code.remote, "main", parent);
    expect(view.checkout).toBe(target);
    expect(fs.existsSync(path.join(target, "packages", "ui", "index.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(parent, "keep.txt"), "utf8")).toBe("keep");

    const conflictParent = path.join(root, `conflict-${n++}`);
    const conflictTarget = path.join(conflictParent, path.basename(code.remote, ".git"));
    fs.mkdirSync(conflictTarget, { recursive: true });
    fs.writeFileSync(path.join(conflictTarget, "keep.txt"), "keep");
    await expect(repos.selectCheckout(code.remote, conflictParent)).rejects.toThrow(/already exists and is not empty/);
    await expect(repos.cloneInto(code.remote, "main", conflictParent)).rejects.toThrow(/already exists and is not empty/);
    expect(fs.readFileSync(path.join(conflictTarget, "keep.txt"), "utf8")).toBe("keep");
  });

  it("runs a thread in a worktree of the checkout, or in the checkout itself when asked; refuses without one", async () => {
    const { repos, boards, project, board, hubDir } = await machine();
    const code = codeRepo();
    const repo = repos.create({ projectId: project.id, remote: code.remote });
    boards.update(project.id, board.id, { repoId: repo.id, repoPath: "packages/ui" });
    await expect(repos.workdirFor(project.id, board.id, "t1")).rejects.toThrow(CheckoutUnsetError);

    await repos.setCheckout(code.remote, code.checkout);
    const view = (await repos.workdirFor(project.id, board.id, "t1"))!;
    expect(view.worktree).toBe(path.join(hubDir, "worktrees", "remote-" + path.basename(code.remote, ".git").split("-")[1], "t1").replace(/remote-\d+/, path.basename(view.worktree!.split(path.sep).slice(-2)[0])));
    expect(view.cwd).toBe(path.join(view.worktree!, "packages", "ui"));
    expect(fs.existsSync(path.join(view.cwd, "index.ts"))).toBe(true);
    expect(git(["rev-parse", "HEAD"], view.worktree!)).toBe(git(["rev-parse", "main"], code.checkout));
    // The user's checkout is untouched apart from the worktree registration.
    expect(git(["status", "--porcelain"], code.checkout)).toBe("");
    // Asking again reuses the worktree.
    expect((await repos.workdirFor(project.id, board.id, "t1"))!.worktree).toBe(view.worktree);

    repos.setRunInCheckout(code.remote, true);
    const direct = (await repos.workdirFor(project.id, board.id, "t2"))!;
    expect(direct.worktree).toBeNull();
    expect(direct.cwd).toBe(path.join(code.checkout, "packages", "ui"));

    // Removing it is git's own check: uncommitted work keeps it, what git ignores goes with it.
    fs.writeFileSync(path.join(view.worktree!, "scratch.txt"), "half done\n");
    expect(await repos.removeWorktree(code.checkout, view.worktree!)).toMatch(/modified or untracked/);
    expect(fs.existsSync(view.worktree!)).toBe(true);
    fs.rmSync(path.join(view.worktree!, "scratch.txt"));
    fs.mkdirSync(path.join(view.worktree!, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(view.worktree!, "node_modules", "dep", "index.js"), "");
    fs.appendFileSync(path.join(code.checkout, ".git", "info", "exclude"), "node_modules/\n");
    expect(await repos.removeWorktree(code.checkout, view.worktree!)).toBeNull();
    expect(fs.existsSync(view.worktree!)).toBe(false);
    // Never a folder outside the Hub's worktrees: the person's checkout stays.
    expect(await repos.removeWorktree(code.checkout, code.checkout)).toMatch(/not a worktree Tomrade made/);
    expect(fs.existsSync(code.checkout)).toBe(true);
  });

  it("reads the workstream's folder as a folder in the repository, however it was spelled", async () => {
    const { repos, boards, project, board } = await machine();
    const code = codeRepo();
    const repo = repos.create({ projectId: project.id, remote: code.remote });
    await repos.setCheckout(code.remote, code.checkout);
    repos.setRunInCheckout(code.remote, true);

    // A Windows spelling of a sub-folder is stored and read with forward slashes.
    expect(boards.update(project.id, board.id, { repoId: repo.id, repoPath: "packages\\ui\\" }).repoPath).toBe("packages/ui");
    expect((await repos.workdirFor(project.id, board.id, "t1"))!.cwd).toBe(path.join(code.checkout, "packages", "ui"));

    // The checkout's own path, as a Windows user pasted it, is the repository root; a folder under it is that folder.
    boards.update(project.id, board.id, { repoPath: code.checkout });
    expect((await repos.workdirFor(project.id, board.id, "t1"))!.cwd).toBe(code.checkout);
    boards.update(project.id, board.id, { repoPath: path.join(code.checkout, "packages", "ui") });
    expect((await repos.workdirFor(project.id, board.id, "t1"))!.cwd).toBe(path.join(code.checkout, "packages", "ui"));

    // A place on this machine outside the checkout is refused with the fix, not joined under the Hub.
    boards.update(project.id, board.id, { repoPath: "D:\\codexApp\\goods-list" });
    await expect(repos.workdirFor(project.id, board.id, "t1")).rejects.toThrow(RepoPathOutsideError);
    repos.setRunInCheckout(code.remote, false);
    await expect(repos.workdirFor(project.id, board.id, "t1")).rejects.toThrow(/not inside the checkout/);

    // A folder the checkout lacks is named, with where it was looked for.
    repos.setRunInCheckout(code.remote, true);
    boards.update(project.id, board.id, { repoPath: "apps/web" });
    await expect(repos.workdirFor(project.id, board.id, "t1")).rejects.toThrow(/folder apps\/web does not exist in/);
  });

  it("adds the repository in a chosen folder by its origin, reusing a row that spells it differently", async () => {
    const { repos, project, hub } = await machine();
    const known = repos.create({ projectId: project.id, remote: "https://github.com/acme/app" });
    const folder = path.join(root, `cloned-${n++}`);
    fs.mkdirSync(folder);
    git(["init", "-q", "-b", "main"], folder);
    git(["remote", "add", "origin", "git@github.com:Acme/App.git"], folder);
    const added = await repos.addFromFolder(project.id, folder);
    expect(added).toMatchObject({ local: false, existing: true, repo: { id: known.id }, view: { remote: "https://github.com/acme/app", checkout: folder } });
    expect(repos.list(project.id)).toHaveLength(1);

    const code = codeRepo();
    const fresh = await repos.addFromFolder(project.id, code.checkout);
    expect(fresh).toMatchObject({ local: false, existing: false, repo: { remote: normalizeRemote(code.remote), name: path.basename(code.remote, ".git"), defaultBranch: "main" } });
    expect(hub.catalog.repo(normalizeRemote(code.remote))?.checkout).toBe(code.checkout);
  });

  it("adds a folder chosen with other capitals than on disk, and still refuses one inside a repository", async (test) => {
    const { repos, project } = await machine();
    const { checkout } = codeRepo();
    const respelled = path.join(path.dirname(checkout), path.basename(checkout).toUpperCase());
    test.skip(!fs.existsSync(respelled), "this disk tells capitals apart");
    expect((await repos.addFromFolder(project.id, respelled)).view.problem).toBeUndefined();
    fs.mkdirSync(path.join(checkout, "deeper"));
    await expect(repos.addFromFolder(project.id, path.join(respelled, "deeper"))).rejects.toThrow(/is inside the repository/);
  });

  it("adds a local repository once however its folder is spelled, and looks for no path another machine wrote", async () => {
    const { repos, project } = await machine();
    const elsewhere = path.join(root, `elsewhere-${n++}`);
    repos.create({ projectId: project.id, remote: elsewhere });
    const folder = path.join(root, `local-once-${n++}`);
    fs.mkdirSync(folder);
    const added = await repos.addFromFolder(project.id, folder);
    const link = path.join(root, `link-${n++}`);
    fs.symlinkSync(folder, link, "junction");
    const respelled = path.join(root, path.basename(folder).toUpperCase());
    const looked = vi.spyOn(fs.realpathSync, "native");
    for (const spelling of [folder, link, ...(fs.existsSync(respelled) ? [respelled] : [])]) {
      expect(await repos.addFromFolder(project.id, spelling)).toMatchObject({ existing: true, repo: { id: added.repo.id } });
    }
    expect(looked.mock.calls.length).toBeGreaterThan(0);
    expect(looked.mock.calls.flat()).not.toContain(elsewhere);
    looked.mockRestore();
  });

  it("adds a folder with no remote as a local repository, and takes the origin it gains later", async () => {
    const { repos, boards, project, board } = await machine();
    const folder = path.join(root, `local-app-${n++}`);
    fs.mkdirSync(folder);
    git(["init", "-q", "-b", "trunk"], folder);
    git(["config", "user.email", "dev@localhost"], folder);
    git(["config", "user.name", "Dev"], folder);
    fs.writeFileSync(path.join(folder, "app.ts"), "export {};\n");
    git(["add", "-A"], folder);
    git(["commit", "-q", "-m", "app"], folder);

    const added = await repos.addFromFolder(project.id, folder);
    expect(added).toMatchObject({ local: true, existing: false, repo: { remote: folder, name: path.basename(folder), defaultBranch: "trunk" }, view: { checkout: folder } });
    expect((await repos.addFromFolder(project.id, folder)).existing).toBe(true);
    expect(repos.list(project.id)).toHaveLength(1);

    // The user's checkout is on a side branch: a thread still starts from the trunk.
    git(["checkout", "-q", "-b", "side"], folder);
    fs.writeFileSync(path.join(folder, "side.ts"), "export {};\n");
    git(["add", "-A"], folder);
    git(["commit", "-q", "-m", "side"], folder);
    boards.update(project.id, board.id, { repoId: added.repo.id });
    const view = (await repos.workdirFor(project.id, board.id, "t1", { branch: "TOM-1/local" }))!;
    expect(git(["rev-parse", "HEAD"], view.worktree!)).toBe(git(["rev-parse", "trunk"], folder));

    const bare = path.join(root, `published-${n++}.git`);
    fs.mkdirSync(bare);
    git(["init", "--bare", "-q", "."], bare);
    expect(await repos.adoptOrigins(project.id)).toEqual([]);
    git(["remote", "add", "origin", bare], folder);
    const [adopted] = await repos.adoptOrigins(project.id);
    expect(adopted).toMatchObject({ id: added.repo.id, remote: normalizeRemote(bare) });
    expect(repos.checkout(bare).checkout).toBe(folder);
    expect(await repos.adoptOrigins(project.id)).toEqual([]);
  });

  it("takes no origin from the repository around a folder that lost its .git, and names that folder", async () => {
    const { repos, project, board, boards } = await machine();
    const around = codeRepo();
    const folder = path.join(around.checkout, "local");
    fs.mkdirSync(folder);
    git(["init", "-q", "-b", "main"], folder);
    git(["config", "user.email", "dev@localhost"], folder);
    git(["config", "user.name", "Dev"], folder);
    fs.writeFileSync(path.join(folder, "a.ts"), "export {};\n");
    const { repo } = await repos.addFromFolder(project.id, folder);
    boards.update(project.id, board.id, { repoId: repo.id });
    expect(repos.checkout(repo.remote).problem).toBeUndefined();
    fs.rmSync(path.join(folder, ".git"), { recursive: true });
    for (const damaged of [() => {}, () => fs.mkdirSync(path.join(folder, ".git"))]) {
      damaged();
      expect(repos.checkout(repo.remote).problem).toBe("not-git");
      expect(await repos.checkoutAstray(repo.remote)).toBe(true);
      expect(await repos.adoptOrigins(project.id)).toEqual([]);
      await expect(repos.workdirFor(project.id, board.id, "t1")).rejects.toThrow(`${folder}, has no working .git`);
    }
    expect(repos.get(project.id, repo.id)!.remote).toBe(repo.remote);
  });

  it("names the worktree or checkout a folder lies in once git no longer works there, and nothing else", async () => {
    const { repos, project, board, boards } = await machine();
    const around = codeRepo();
    // The person's own notes, never pushed anywhere: the repository around has no origin to compare.
    git(["remote", "remove", "origin"], around.checkout);
    const code = codeRepo();
    const checkout = path.join(around.checkout, "app");
    fs.renameSync(code.checkout, checkout);
    const { repo } = await repos.addFromFolder(project.id, checkout);
    boards.update(project.id, board.id, { repoId: repo.id });
    const { worktree } = (await repos.workdirFor(project.id, board.id, "t1"))!;
    const own = path.join(checkout, "vendor");
    fs.mkdirSync(own);
    git(["init", "-q"], own);
    const inside = [worktree!, path.join(worktree!, "packages", "ui"), checkout, path.join(checkout, "packages")];
    for (const dir of [...inside, own, around.checkout, root]) expect(await repos.brokenFolder(dir), dir).toBeNull();

    const lostWorktree = { dir: worktree, kind: "worktree" };
    const lostCheckout = { dir: checkout, kind: "checkout" };
    fs.rmSync(path.join(worktree!, ".git"));
    expect(await Promise.all(inside.map((dir) => repos.brokenFolder(dir)))).toEqual([lostWorktree, lostWorktree, null, null]);
    fs.renameSync(path.join(checkout, ".git"), path.join(root, `lost-${n++}`));
    expect(await Promise.all(inside.map((dir) => repos.brokenFolder(dir)))).toEqual([lostWorktree, lostWorktree, lostCheckout, lostCheckout]);
    for (const dir of [own, around.checkout, root]) expect(await repos.brokenFolder(dir), dir).toBeNull();
    // What is gone starts nothing, so nothing is said to be broken there.
    for (const dir of [checkout, path.dirname(worktree!)].map((folder) => path.join(fs.realpathSync(folder), "gone"))) expect(await repos.brokenFolder(dir), dir).toBeNull();

    // The repository's worktrees moved to another disk, a link left in their place: found under either name.
    const disk = path.join(around.checkout, "disk");
    fs.renameSync(path.dirname(worktree!), disk);
    fs.symlinkSync(disk, path.dirname(worktree!), "junction");
    for (const dir of [worktree!, path.join(disk, "t1")]) expect(await repos.brokenFolder(dir), dir).toEqual(lostWorktree);

    // Folded into the repository around and taken out of the project: the person's folder like any other.
    boards.update(project.id, board.id, { repoId: null });
    repos.remove(project.id, repo.id);
    expect(await repos.brokenFolder(checkout)).toBeNull();
  }, 30_000);

  it("names a worktree made outside the Hub once git no longer works there, and leaves the healthy folders around it alone", async () => {
    const { repos, project } = await machine();
    const around = codeRepo();
    const code = codeRepo();
    await repos.addFromFolder(project.id, code.checkout);
    const checkout = fs.realpathSync(code.checkout);
    const inOwn = path.join(checkout, ".claude", "worktrees", "a");
    const inOther = path.join(fs.realpathSync(around.checkout), "b");
    const healthy = path.join(checkout, ".claude", "worktrees", "c");
    for (const [dir, branch] of [[inOwn, "a"], [inOther, "b"], [healthy, "c"]] as const) git(["worktree", "add", "-q", "-b", branch, dir], checkout);
    // Healthy ones inside a worktree that is about to break: another worktree, and a repository of its own.
    const nested = path.join(inOwn, "nested");
    git(["worktree", "add", "-q", "-b", "nested", nested], checkout);
    const own = path.join(inOwn, "vendor");
    fs.mkdirSync(own);
    git(["init", "-q"], own);
    const fine = [checkout, path.join(checkout, "packages"), healthy, path.join(healthy, "packages", "ui"), nested, own, around.checkout, root];
    for (const dir of [...fine, inOwn, inOther]) expect(await repos.brokenFolder(dir), dir).toBeNull();

    for (const worktree of [inOwn, inOther]) {
      const file = path.join(worktree, ".git");
      const damage: [string, () => void][] = [["missing", () => {}], ["an empty folder", () => fs.mkdirSync(file)], ["a link to nowhere", () => fs.symlinkSync(path.join(root, "nowhere"), file, "junction")]];
      for (const [how, damaged] of damage) {
        fs.rmSync(file, { recursive: true, force: true });
        damaged();
        for (const dir of [worktree, path.join(worktree, "packages", "ui")]) expect(await repos.brokenFolder(dir), `${dir}: ${how}`).toEqual({ dir: worktree, kind: "worktree" });
      }
    }
    for (const dir of fine) expect(await repos.brokenFolder(dir), dir).toBeNull();

    // The one inside a healthy worktree is named, not the healthy one.
    fs.rmSync(path.join(inOwn, ".git"), { recursive: true, force: true });
    git(["worktree", "repair"], checkout);
    fs.rmSync(path.join(nested, ".git"));
    expect(await repos.brokenFolder(nested)).toEqual({ dir: nested, kind: "worktree" });
    expect(await repos.brokenFolder(inOwn)).toBeNull();

    for (const worktree of [inOwn, inOther]) fs.rmSync(path.join(worktree, ".git"), { recursive: true, force: true });
    git(["worktree", "repair"], checkout);
    for (const dir of [inOwn, inOther]) expect(await repos.brokenFolder(dir), dir).toBeNull();
  }, 30_000);

  it("tells a worktree made inside one of Tomrade's from the one it is in, whichever is lost", async () => {
    const { repos, project, board, boards } = await machine();
    const code = codeRepo();
    const { repo } = await repos.addFromFolder(project.id, code.checkout);
    boards.update(project.id, board.id, { repoId: repo.id });
    const outer = fs.realpathSync((await repos.workdirFor(project.id, board.id, "t1"))!.worktree!);
    const inner = path.join(outer, ".claude", "worktrees", "x");
    git(["worktree", "add", "-q", "-b", "x", inner], outer);
    const deep = (dir: string) => [dir, path.join(dir, "packages", "ui")];
    for (const dir of [...deep(outer), ...deep(inner)]) expect(await repos.brokenFolder(dir), dir).toBeNull();

    fs.rmSync(path.join(inner, ".git"));
    for (const dir of deep(outer)) expect(await repos.brokenFolder(dir), dir).toBeNull();
    for (const dir of deep(inner)) expect(await repos.brokenFolder(dir), dir).toEqual({ dir: inner, kind: "worktree" });

    git(["worktree", "repair"], code.checkout);
    fs.rmSync(path.join(outer, ".git"));
    for (const dir of deep(inner)) expect(await repos.brokenFolder(dir), dir).toBeNull();
    for (const dir of deep(outer)) expect(fs.realpathSync((await repos.brokenFolder(dir))!.dir), dir).toBe(outer);

    // A lost one in the healthy one in the lost one.
    const innermost = path.join(inner, "y");
    git(["worktree", "add", "-q", "-b", "y", innermost], inner);
    expect(await repos.brokenFolder(innermost)).toBeNull();
    fs.rmSync(path.join(innermost, ".git"));
    expect(await repos.brokenFolder(innermost)).toEqual({ dir: innermost, kind: "worktree" });

    // Moved elsewhere, as the message says, it is a folder like any other, though git still has the old place on record.
    const moved = path.join(root, `moved-${n++}`);
    fs.renameSync(innermost, moved);
    expect(await repos.brokenFolder(moved)).toBeNull();
  }, 30_000);

  it.skipIf(!fs.existsSync(root.toUpperCase()))("knows a worktree under another spelling of its path, healthy or lost", async () => {
    const { repos, project } = await machine();
    const code = codeRepo();
    await repos.addFromFolder(project.id, code.checkout);
    const made = path.join(code.checkout, "Trees", "a");
    fs.mkdirSync(path.dirname(made));
    const typed = path.join(code.checkout, "trees", "a");
    git(["worktree", "add", "-q", "-b", "a", typed], code.checkout);
    for (const dir of [made, typed]) expect(await repos.brokenFolder(dir), dir).toBeNull();
    fs.rmSync(path.join(made, ".git"));
    for (const dir of [made, typed]) expect(await repos.brokenFolder(dir), dir).toMatchObject({ kind: "worktree" });
  });

  it("tells a lost worktree inside its own repository from a folder of that repository", async () => {
    const { repos } = await machine();
    const code = codeRepo();
    const dev = path.join(code.checkout, "dev");
    git(["worktree", "add", "-q", "-b", "dev", dev], code.checkout);
    await repos.setCheckout(code.remote, path.join(code.checkout, "packages"));
    expect(await repos.checkoutAstray(code.remote)).toBe(false);
    await repos.setCheckout(code.remote, dev);
    expect(await repos.checkoutAstray(code.remote)).toBe(false);
    fs.rmSync(path.join(dev, ".git"));
    expect(await repos.checkoutAstray(code.remote)).toBe(true);
  });

  it("initialises git in a plain folder and commits what is there, keeping dependency folders out", async () => {
    const { repos, boards, project, board } = await machine();
    const plain = path.join(root, `plain-${n++}`);
    fs.mkdirSync(path.join(plain, "node_modules", "left-pad"), { recursive: true });
    fs.writeFileSync(path.join(plain, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
    fs.writeFileSync(path.join(plain, "package.json"), '{ "name": "shop" }\n');
    fs.writeFileSync(path.join(plain, "index.ts"), "export {};\n");

    const added = await repos.addFromFolder(project.id, plain);
    expect(added).toMatchObject({ local: true, existing: false, initialised: true, committed: 2, repo: { remote: plain, name: path.basename(plain), defaultBranch: "main" } });
    expect(git(["rev-list", "--count", "main"], plain)).toBe("1");
    expect(git(["ls-files"], plain).split("\n").sort()).toEqual(["index.ts", "package.json"]);
    expect(git(["status", "--porcelain"], plain)).toBe("");
    expect(fs.existsSync(path.join(plain, ".gitignore"))).toBe(false);

    // The repository stands: a ticket's worktree starts from that first commit.
    boards.update(project.id, board.id, { repoId: added.repo.id });
    const view = (await repos.workdirFor(project.id, board.id, "t-plain", { branch: "TOM-1/first" }))!;
    expect(fs.existsSync(path.join(view.cwd!, "package.json"))).toBe(true);
    expect((await repos.addFromFolder(project.id, plain))).toMatchObject({ existing: true, initialised: false, committed: 0 });

    const empty = path.join(root, `empty-${n++}`);
    fs.mkdirSync(empty);
    expect(await repos.addFromFolder(project.id, empty)).toMatchObject({ local: true, initialised: true, committed: 0 });
    expect(git(["rev-parse", "--is-inside-work-tree"], empty)).toBe("true");
  });

  it("gives a repository with no commit its first one from the working tree, as its .gitignore says", async () => {
    const { repos, project } = await machine();
    const folder = path.join(root, `unborn-${n++}`);
    fs.mkdirSync(folder);
    git(["init", "-q", "-b", "trunk"], folder);
    fs.writeFileSync(path.join(folder, ".gitignore"), "dist/\n");
    fs.mkdirSync(path.join(folder, "dist"));
    fs.writeFileSync(path.join(folder, "dist", "bundle.js"), "");
    fs.mkdirSync(path.join(folder, "node_modules"));
    fs.writeFileSync(path.join(folder, "node_modules", "x.js"), "");
    fs.writeFileSync(path.join(folder, "pyproject.toml"), "[project]\nname = 'shop'\n");

    const added = await repos.addFromFolder(project.id, folder);
    expect(added).toMatchObject({ local: true, initialised: false, committed: 3, repo: { defaultBranch: "trunk" } });
    expect(git(["ls-files"], folder).split("\n").sort()).toEqual([".gitignore", "node_modules/x.js", "pyproject.toml"]);
    expect(git(["log", "-1", "--format=%s", "trunk"], folder)).toBe(`Import ${path.basename(folder)} into Tomrade`);
  });

  it("refuses a folder that is not a repository root, and offers no clone of a local repository it cannot reach", async () => {
    const { repos, project } = await machine();
    const plain = path.join(root, `plain-${n++}`);
    fs.mkdirSync(plain);
    await expect(repos.addFromFolder(project.id, path.join(root, "nowhere"))).rejects.toThrow(/not an existing folder/);
    const code = codeRepo();
    await expect(repos.addFromFolder(project.id, path.join(code.checkout, "packages"))).rejects.toThrow(/is inside the repository at/);
    expect(repos.list(project.id)).toHaveLength(0);

    const elsewhere = "/Users/someone-else/code/app";
    await expect(repos.selectCheckout(elsewhere, plain)).rejects.toThrow(/has no remote to clone from/);
    const copy = path.join(root, `copy-${n++}`);
    fs.mkdirSync(copy);
    git(["init", "-q", "-b", "main"], copy);
    expect(await repos.selectCheckout(elsewhere, copy)).toEqual({ state: "ready", view: { remote: elsewhere, checkout: copy, runInCheckout: false, pullDefault: true } });
  });
});
