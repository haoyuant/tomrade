/** Merging a pull request names the commit it is for: the real landing over a repository here, with a stand-in gh. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeLink } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { FakeGh, disposeFresh, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-head-"));
const gh = new FakeGh(path.join(root, "gh"));
const PR = "https://github.com/acme/app/pull/7";
let n = 0;

beforeEach(() => {
  vi.stubEnv("PATH", `${gh.dir}${path.delimiter}${process.env.PATH}`);
  gh.reset();
  gh.answer("repo view", { stdout: JSON.stringify({ squashMergeAllowed: true }) });
  gh.answer("pr merge", { stdout: "" });
});
afterEach(() => void vi.unstubAllEnvs());
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});

const headIs = (sha: string) => gh.answer("pr view", { stdout: JSON.stringify({ headRefOid: sha, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }) });
const merges = () => gh.calls.filter((c) => c[0] === "pr" && c[1] === "merge");
const forCommit = (sha: string) => ["pr", "merge", PR, "--squash", "--match-head-commit", sha];

/** A delivered ticket whose pull request Tomrade last saw at `seen`. */
async function delivered(seen: string | null) {
  const dir = path.join(root, `m-${n++}`);
  const checkout = path.join(dir, "checkout");
  fs.mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  const bag = await fresh({
    hubDir: dir,
    plugins: [Tools, [Settings, { path: path.join(dir, "settings.json") }], GitHubAccount, [Storage, { watch: false, reconcileMs: 0 }], [Repos, { gitBinary: "git" }], Contributions, [CodeLink, { scanMs: 0, gitBinary: "git", defaultsPath: path.join(dir, "code-link.json") }]]
  });
  await settle();
  await bag.ctx.storage.ready;
  const { codeLink } = bag.ctx;
  const projectId = bag.project.id;
  const repo = bag.ctx.repos.create({ projectId, remote: "https://github.com/acme/app.git" });
  bag.boards.update(projectId, bag.board.id, { repoId: repo.id });
  vi.spyOn(bag.ctx.repos, "checkout").mockReturnValue({ checkout } as never);
  vi.spyOn(codeLink, "scan").mockResolvedValue(undefined as never);
  const item = bag.items.create({ projectId, boardId: bag.board.id, title: "Cart badge", workType: "coding", status: "verifying", by: "human" });
  codeLink.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: "tom-1/cart" }, { headSha: seen, prUrl: PR, prNumber: 7, prState: "open", lastSeenAt: Date.now() });
  return { codeLink, projectId, itemId: item.id };
}

describe.skipIf(process.platform === "win32")("merging a pull request", () => {
  it("merges the commit Tomrade last saw, by name", async () => {
    const t = await delivered("aaa");
    headIs("aaa");
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("aaa")]);
  });

  it("holds a person's merge back once when commits came in since, then merges those", async () => {
    const t = await delivered("aaa");
    headIs("bbb");
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "moved" });
    expect(merges()).toEqual([]);
    expect(t.codeLink.mergeNotices()).toHaveLength(1);
    // Moved once more: what the person was told of is not what is there now.
    headIs("ccc");
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "moved" });
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("ccc")]);
  });

  it("merges what was just handed over when the person asked for that beforehand", async () => {
    const t = await delivered("aaa");
    headIs("bbb");
    expect(await t.codeLink.land(t.projectId, t.itemId, { handedOver: true })).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("bbb")]);
  });

  it("merges only the commit whose checks were read, and says so when GitHub finds another", async () => {
    const t = await delivered("aaa");
    headIs("bbb");
    const standing = await t.codeLink.prStanding(t.projectId, t.itemId);
    expect(standing).toEqual({ checks: "passed", head: "bbb" });
    gh.answer("pr merge", { stderr: "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)" } as never);
    expect(await t.codeLink.merge(t.projectId, t.itemId, { head: standing.head })).toMatchObject({ merged: false, cause: "moved" });
    expect(merges()).toEqual([forCommit("bbb")]);
  });

  it("merges nothing when the pull request's commit cannot be read", async () => {
    const t = await delivered("aaa");
    gh.answer("pr view", { stderr: "HTTP 502" } as never);
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "refused" });
    expect(await t.codeLink.prStanding(t.projectId, t.itemId)).toEqual({ checks: "unknown", head: null });
    gh.answer("pr view", { stdout: "{}" });
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "refused" });
    expect(merges()).toEqual([]);
  });
});
