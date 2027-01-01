/** What Tomrade does itself is seen by a scan that began after it, whatever scan was under way. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "@tomradex/agent";
import { BOOTSTRAP_LABEL, CodeLink } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { disposeFresh, FakeGh, fresh, setBrief, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-rescan-"));
const gh = new FakeGh(path.join(root, "gh"));
const PR = "https://github.com/acme/app/pull/7";
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
let n = 0;

beforeEach(() => {
  vi.stubEnv("PATH", `${gh.dir}${path.delimiter}${process.env.PATH}`);
  gh.reset();
});
afterEach(() => void vi.unstubAllEnvs());
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});

const commit = (cwd: string, file: string, message: string) => {
  fs.writeFileSync(path.join(cwd, file), "{}\n");
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", message], cwd);
};

/** A project on a repository of its own: `files` committed on main and pushed, or nothing yet. */
async function machine(opts: { files?: string[]; origin?: boolean } = {}) {
  const dir = path.join(root, `m-${n++}`);
  const [remote, checkout, hubDir] = ["remote.git", "checkout", "hub"].map((name) => path.join(dir, name)) as [string, string, string];
  for (const d of [remote, checkout, hubDir]) fs.mkdirSync(d, { recursive: true });
  git(["init", "-q", "--bare", "-b", "main", "."], remote);
  git(["init", "-q", "-b", "main"], checkout);
  git(["config", "user.email", "dev@localhost"], checkout);
  git(["config", "user.name", "Dev"], checkout);
  if (opts.origin !== false) git(["remote", "add", "origin", remote], checkout);
  for (const file of opts.files ?? []) commit(checkout, file, `add ${file}`);
  if (opts.files?.length && opts.origin !== false) git(["push", "-q", "-u", "origin", "main"], checkout);
  const bag = await fresh({
    hubDir,
    plugins: [Tools, [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount, [Storage, { watch: false, reconcileMs: 0 }], [Repos, { gitBinary: "git" }], Contributions, Agent, [CodeLink, { scanMs: 0, gitBinary: "git", defaultsPath: path.join(hubDir, "code-link.json") }]]
  });
  await settle();
  await bag.ctx.storage.ready;
  const { codeLink } = bag.ctx;
  codeLink.pulls = async () => null;
  await setBrief(bag.ctx, bag.project.id, "Test project: the brief is written.");
  const repo = bag.ctx.repos.create({ projectId: bag.project.id, remote });
  bag.boards.update(bag.project.id, bag.board.id, { repoId: repo.id });
  await bag.ctx.repos.setCheckout(remote, checkout);
  const scans = (codeLink as unknown as { scans: { inFlight: Map<string, Promise<unknown>>; doScan(projectId: string): Promise<unknown> } }).scans;
  /** Until no scan is under way; one that waited for another begins a moment after it ends. */
  const quiet = async () => {
    await settle();
    while (scans.inFlight.size) {
      await Promise.allSettled(scans.inFlight.values());
      await settle();
    }
  };
  await quiet();
  const ticket = (title: string) => bag.items.create({ projectId: bag.project.id, boardId: bag.board.id, title, workType: "coding", status: "todo", by: "human" });

  /** A scan that has read everything and is not over yet; `finish` ends it once somebody asked for a scan. */
  const underway = async () => {
    const doScan = scans.doScan.bind(scans);
    let end = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    let read = () => {};
    const hasRead = new Promise<void>((resolve) => (read = resolve));
    scans.doScan = async (projectId) => {
      scans.doScan = doScan;
      const summary = await doScan(projectId);
      read();
      await ended;
      return summary;
    };
    void codeLink.scan(bag.project.id);
    await hasRead;
    const asked = vi.spyOn(scans.inFlight, "get");
    return {
      finish: async () => {
        await expect.poll(() => asked.mock.calls.length).toBeGreaterThan(0);
        end();
      }
    };
  };
  return { ...bag, codeLink, repo, remote, checkout, ticket, underway, quiet, scans };
}

describe("a scan under way when Tomrade changes something", () => {
  it("does not hide a pull request merged here", async () => {
    const t = await machine({ files: ["package.json"] });
    const item = t.ticket("Cart badge");
    const branch = `tom-${item.keyNum}/cart`;
    git(["checkout", "-q", "-b", branch], t.checkout);
    commit(t.checkout, "cart.ts", `${item.key}: cart`);
    git(["push", "-q", "origin", branch], t.checkout);
    const head = git(["rev-parse", "HEAD"], t.checkout);
    git(["checkout", "-q", "main"], t.checkout);
    t.codeLink.store.upsertLink(t.project.id, { itemId: item.id, repoId: t.repo.id, branch }, { headSha: head, prUrl: PR, prNumber: 7, prState: "open", lastSeenAt: Date.now() });
    const session = t.codeLink.store.createSession(t.project.id, { repoId: t.repo.id, branch, itemIds: [item.id], mode: "terminal", agent: "claude-code", threadId: null, device: "here" });
    t.codeLink.store.patchSession(t.project.id, session.id, { state: "error", blocked: "merge" });
    gh.answer("repo view", { stdout: JSON.stringify({ squashMergeAllowed: true }) });
    gh.answer("pr view", { stdout: JSON.stringify({ headRefOid: head, statusCheckRollup: [] }) });
    gh.answer("pr merge", { stdout: "" });

    // Done is left to the person: a delivery still open is what takes the merge commit in.
    t.codeLink.setRepoPolicy(t.project.id, t.repo.id, { autoDone: false });
    const { finish } = await t.underway();
    // What GitHub does on the merge.
    git(["merge", "-q", "--squash", branch], t.checkout);
    git(["commit", "-q", "-m", "Tidy up"], t.checkout);
    git(["push", "-q", "origin", "main"], t.checkout);
    const squash = git(["rev-parse", "HEAD"], t.checkout);
    t.codeLink.pulls = async () => ({ merged: true, state: "closed", mergeSha: squash, base: "main" });
    expect(await t.codeLink.land(t.project.id, item.id)).toMatchObject({ merged: true });
    await finish();
    await t.quiet();
    expect(t.codeLink.links(t.project.id, item.id)[0]).toMatchObject({ prState: "merged", mergedSha: squash });
    expect(t.codeLink.store.session(t.project.id, session.id)).toMatchObject({ state: "idle", blocked: null });
  });

  it("does not hide a first push that made the default branch", async () => {
    const t = await machine();
    const item = t.ticket("Set it up");
    const branch = `tom-${item.keyNum}/setup`;
    git(["checkout", "-q", "-b", branch], t.checkout);
    commit(t.checkout, "package.json", `${item.key}: scaffold`);
    t.codeLink.store.upsertLink(t.project.id, { itemId: item.id, repoId: t.repo.id, branch }, { lastSeenAt: Date.now() });
    vi.spyOn((t.codeLink as unknown as { landing: { worktreeOf(): string } }).landing, "worktreeOf").mockReturnValue(t.checkout);
    const { finish } = await t.underway();
    expect(await t.codeLink.openPr(t.project.id, item.id)).toMatchObject({ pushed: true, message: expect.stringContaining("became it") });
    await finish();
    await t.quiet();
    expect(t.ctx.items.get(t.project.id, item.id)!.status).toBe("done");
    expect(t.codeLink.repoState(t.project.id, t.repo.id)!.readiness).toBe("scaffolded");
  });

  it("does not hide a branch linked by hand, nor one made into a ticket", async () => {
    const t = await machine({ files: ["package.json"] });
    for (const branch of ["hotfix/odd", "hotfix/other"]) {
      git(["checkout", "-q", "-b", branch, "main"], t.checkout);
      commit(t.checkout, `${path.basename(branch)}.ts`, "work");
    }
    const linked = t.ticket("Odd name");
    let pass = await t.underway();
    t.codeLink.linkBranch(t.project.id, linked.id, t.repo.id, "hotfix/odd");
    await pass.finish();
    await t.quiet();
    expect.soft(t.codeLink.links(t.project.id, linked.id)[0]).toMatchObject({ ahead: 1 });
    expect.soft(t.ctx.items.get(t.project.id, linked.id)!.status).toBe("doing");

    pass = await t.underway();
    const adopted = t.codeLink.adoptBranch(t.project.id, t.repo.id, "hotfix/other");
    await pass.finish();
    await t.quiet();
    expect.soft(t.codeLink.links(t.project.id, adopted.id)[0]).toMatchObject({ ahead: 1 });
    expect.soft(t.ctx.items.get(t.project.id, adopted.id)!.status).toBe("doing");
  });

  it("does not have a start take a repository filled since for an empty one", async () => {
    const t = await machine({ origin: false });
    const feature = t.ticket("First feature");
    const { finish } = await t.underway();
    commit(t.checkout, "package.json", "scaffold");
    const starting = t.codeLink.start(t.project.id, feature.id, { mode: "run" });
    await finish();
    const started = await starting;
    expect(started).not.toMatchObject({ gate: "readiness" });
    expect(t.ctx.items.list({ projectId: t.project.id }).filter((i) => i.labels.includes(BOOTSTRAP_LABEL))).toEqual([]);
  });

  it("does not have a start refused for a remote that answers again", async () => {
    const t = await machine({ files: ["package.json"] });
    git(["update-ref", "-d", "refs/remotes/origin/main"], t.checkout);
    git(["checkout", "-q", "--orphan", "empty"], t.checkout);
    git(["branch", "-q", "-D", "main"], t.checkout);
    fs.renameSync(t.remote, `${t.remote}.away`);
    await t.codeLink.scan(t.project.id);
    expect(t.codeLink.repoState(t.project.id, t.repo.id)!.readiness).toBe("unknown");
    const { finish } = await t.underway();
    fs.renameSync(`${t.remote}.away`, t.remote);
    const starting = t.codeLink.start(t.project.id, t.ticket("Feature").id, { mode: "run" });
    await finish();
    expect(await starting).not.toMatchObject({ gate: "remote" });
  });

  it("does not answer a person's rescan with what it read before", async () => {
    const t = await machine({ files: ["package.json"] });
    const item = t.ticket("In a terminal");
    const { finish } = await t.underway();
    git(["checkout", "-q", "-b", `tom-${item.keyNum}/terminal`], t.checkout);
    commit(t.checkout, "work.ts", `${item.key}: work`);
    const rescanned = t.ctx.contributions.run("code-link.rescan", { projectId: t.project.id });
    await finish();
    await rescanned;
    expect(t.ctx.items.get(t.project.id, item.id)!.status).toBe("doing");
  });

  it("is followed by one more scan however many ask, and with none under way by one alone", async () => {
    const t = await machine({ files: ["package.json"] });
    git(["branch", "hotfix/odd", "main"], t.checkout);
    const [a, b] = [t.ticket("One"), t.ticket("Two")];
    const { finish } = await t.underway();
    const passes = vi.spyOn(t.scans, "doScan");
    for (const item of [a, b]) t.codeLink.linkBranch(t.project.id, item.id, t.repo.id, "hotfix/odd");
    await finish();
    await t.quiet();
    expect(passes).toHaveBeenCalledTimes(1);
    t.codeLink.linkBranch(t.project.id, a.id, t.repo.id, "hotfix/odd");
    await t.quiet();
    expect(passes).toHaveBeenCalledTimes(2);
  });
});
