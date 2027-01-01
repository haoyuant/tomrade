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
/** Until gh was asked this often for the pull request, and the answer is in. */
const reads = async (count: number) => {
  await expect.poll(() => gh.calls.filter((c) => c[0] === "pr" && c[1] === "view").length).toBeGreaterThanOrEqual(count);
  await settle();
};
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
  vi.spyOn(codeLink, "rescan").mockResolvedValue(undefined as never);
  const item = bag.items.create({ projectId, boardId: bag.board.id, title: "Cart badge", workType: "coding", status: "verifying", by: "human" });
  const link = codeLink.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: "tom-1/cart" }, { headSha: seen, prUrl: PR, prNumber: 7, prState: "open", lastSeenAt: Date.now() });
  return { ctx: bag.ctx, codeLink, projectId, itemId: item.id, key: item.key, scanned: (sha: string) => codeLink.store.patchLink(projectId, link.id, { headSha: sha }) };
}

describe.skipIf(process.platform === "win32")("merging a pull request", () => {
  it("merges the commit last scanned when none was handed over here, by name", async () => {
    const t = await delivered("aaa");
    headIs("aaa");
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("aaa")]);
  });

  it("holds a person's merge to the commit handed over, whatever was scanned before or since", async () => {
    const t = await delivered("aaa");
    headIs("bbb");
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, { by: "ai:mcp", projectId: t.projectId });
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("bbb")]);

    const u = await delivered("aaa");
    await u.ctx.tools.execute("link_code", { key: u.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, { by: "ai:mcp", projectId: u.projectId });
    await expect.poll(() => gh.calls.filter((c) => c[0] === "pr" && c[1] === "view").length).toBeGreaterThanOrEqual(3);
    headIs("ccc");
    // A scan saw the newer commit; nobody looked at it.
    u.scanned("ccc");
    expect(await u.codeLink.land(u.projectId, u.itemId)).toMatchObject({ merged: false, cause: "moved", message: expect.stringContaining("ccc") });
    headIs("ddd");
    u.scanned("ddd");
    expect(await u.codeLink.land(u.projectId, u.itemId)).toMatchObject({ merged: false, cause: "moved" });
    expect(merges()).toHaveLength(1);
  });

  it("takes a second hand-over's commit when the session only says it is done again", async () => {
    const t = await delivered("aaa");
    headIs("aaa");
    const by = { by: "ai:mcp" as const, projectId: t.projectId };
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, by);
    await reads(1);
    headIs("bbb");
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", scopeChecked: true }, by);
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("bbb")]);
  });

  /** Hand-overs whose reads answer when the test says. */
  async function slowReads() {
    const t = await delivered("old");
    const answers: ((sha: string) => void)[] = [];
    const landing = (t.codeLink as unknown as { landing: { headOf(): Promise<string>; offering: Map<string, unknown> } }).landing;
    vi.spyOn(landing, "headOf").mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
    const asked = (count: number) => expect.poll(() => answers.length).toBe(count);
    const handOver = async (count: number) => {
      await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, { by: "ai:mcp", projectId: t.projectId });
      await asked(count);
    };
    return { ...t, landing, answers, asked, handOver };
  }

  it("is for the later of two hand-overs, though the earlier one is read last", async () => {
    const t = await slowReads();
    await t.handOver(1);
    await t.handOver(2);
    t.answers[1]!("bbb");
    await settle();
    t.answers[0]!("aaa");
    await settle();
    const merging = t.codeLink.land(t.projectId, t.itemId);
    await t.asked(3);
    t.answers[2]!("bbb");
    expect(await merging).toMatchObject({ merged: true });
  });

  it("waits for a hand-over that comes in while it waits for an earlier one", async () => {
    const t = await slowReads();
    await t.handOver(1);
    const waiting = vi.spyOn(t.landing.offering, "get");
    const merging = t.codeLink.land(t.projectId, t.itemId);
    await expect.poll(() => waiting.mock.calls.length).toBe(1);
    await t.handOver(2);
    t.answers[0]!("aaa");
    await settle();
    // Only the two hand-overs have been read: the merge has not gone on without the second.
    expect(t.answers).toHaveLength(2);
    t.answers[1]!("bbb");
    await t.asked(3);
    t.answers[2]!("bbb");
    expect(await merging).toMatchObject({ merged: true });
    expect(merges()).toEqual([forCommit("bbb")]);
  });

  it("does not take attaching a branch for a hand-over", async () => {
    const t = await delivered("aaa");
    headIs("aaa");
    const by = { by: "ai:mcp" as const, projectId: t.projectId };
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, by);
    await reads(1);
    headIs("bbb");
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart" }, by);
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "moved" });
  });

  it("keeps the commit of one pull request when the ticket hands over another", async () => {
    const t = await delivered("aaa");
    headIs("aaa");
    const by = { by: "ai:mcp" as const, projectId: t.projectId };
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: PR, scopeChecked: true }, by);
    await reads(1);
    const site = t.ctx.repos.create({ projectId: t.projectId, remote: "https://github.com/acme/site.git" });
    t.ctx.boards.create({ projectId: t.projectId, name: "Site", repoId: site.id } as never);
    headIs("bbb");
    t.scanned("bbb");
    await t.ctx.tools.execute("link_code", { key: t.key, branch: "tom-1/cart", prUrl: "https://github.com/acme/site/pull/3", scopeChecked: true }, by);
    await reads(2);
    expect(t.codeLink.links(t.projectId, t.itemId).filter((l) => l.prUrl)).toHaveLength(2);
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "moved" });
    expect(merges()).toEqual([]);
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

  it("merges only the commit whose checks were read, and tells a newer one from any refusal", async () => {
    const t = await delivered("aaa");
    headIs("bbb");
    const standing = await t.codeLink.prStanding(t.projectId, t.itemId);
    expect(standing).toEqual({ checks: "passed", head: "bbb", early: true });
    gh.answer("pr merge", { stderr: "X Pull request acme/app#7 is not mergeable: the base branch policy prohibits the merge." } as never);
    expect(await t.codeLink.merge(t.projectId, t.itemId, { head: standing.head })).toMatchObject({ merged: false, cause: "conflict" });
    headIs("ccc");
    expect(await t.codeLink.merge(t.projectId, t.itemId, { head: standing.head })).toMatchObject({ merged: false, cause: "moved" });
    expect(merges()).toEqual([forCommit("bbb"), forCommit("bbb")]);
  });

  it("merges nothing when the pull request's commit cannot be read", async () => {
    const t = await delivered("aaa");
    gh.answer("pr view", { stderr: "HTTP 502" } as never);
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "refused" });
    expect(await t.codeLink.prStanding(t.projectId, t.itemId)).toEqual({ checks: "unknown", head: null, unread: true });
    gh.answer("pr view", { stderr: "HTTP 401: Bad credentials (https://api.github.com/graphql)" } as never);
    expect(await t.codeLink.prStanding(t.projectId, t.itemId)).toEqual({ checks: "unknown", head: null });
    gh.answer("pr view", { stderr: "HTTP 502" } as never);
    expect(await t.codeLink.merge(t.projectId, t.itemId, { head: null })).toMatchObject({ merged: false, cause: "refused" });
    gh.answer("pr view", { stdout: "{}" });
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: false, cause: "refused" });
    expect(merges()).toEqual([]);
  });
});
