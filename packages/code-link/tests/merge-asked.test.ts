/** A merge asked for before the work was in, which nobody watches: it waits on the pull request's checks, with a stand-in gh. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent } from "@tomradex/agent";
import { CodeLink, type MergeCard } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { FakeGh, disposeFresh, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-asked-"));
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

const RUNNING = [{ status: "IN_PROGRESS" }];
const GREEN = [{ status: "COMPLETED", conclusion: "SUCCESS" }];
const RED = [{ status: "COMPLETED", conclusion: "FAILURE" }];
const pr = (statusCheckRollup: object[], headRefOid = "aaa") => gh.answer("pr view", { stdout: JSON.stringify({ headRefOid, statusCheckRollup }) });
const count = (verb: string) => gh.calls.filter((c) => c[0] === "pr" && c[1] === verb).length;
const merged = () => gh.calls.filter((c) => c[0] === "pr" && c[1] === "merge").map((c) => c.at(-1));

/** A ticket a conversation asked for, still at work on its pull request; `deliver` hands it over. */
async function working(opts: { autoMerge?: boolean; lookMs?: number; device?: string } = {}) {
  const dir = path.join(root, `m-${n++}`);
  const checkout = path.join(dir, "checkout");
  fs.mkdirSync(checkout, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: checkout });
  fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ language: "en" }));
  const bag = await fresh({
    hubDir: dir,
    plugins: [Tools, [Settings, { path: path.join(dir, "settings.json") }], GitHubAccount, [Storage, { watch: false, reconcileMs: 0 }], [Repos, { gitBinary: "git" }], Contributions, Agent, [CodeLink, { scanMs: 0, sweepMs: 0, worktreeSweepMs: 0, gitBinary: "git", linkAgents: false, mergeLookMs: opts.lookMs ?? 30, defaultsPath: path.join(dir, "code-link.json") }]]
  });
  await settle();
  await bag.ctx.storage.ready;
  const { codeLink, agent, hub } = bag.ctx;
  const projectId = bag.project.id;
  agent.engine({ id: "chatty", title: "Chatty", author: "ai:chatty", capabilities: ["general"], available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }) });
  const repo = bag.ctx.repos.create({ projectId, remote: "https://github.com/acme/app.git" });
  bag.boards.update(projectId, bag.board.id, { repoId: repo.id });
  codeLink.setRepoPolicy(projectId, repo.id, { mergePolicy: "ask" });
  vi.spyOn(bag.ctx.repos, "checkout").mockReturnValue({ checkout } as never);
  vi.spyOn(codeLink, "rescan").mockResolvedValue(undefined as never);
  const item = bag.items.create({ projectId, boardId: bag.board.id, title: "Cart badge", workType: "coding", status: "doing", by: "human" });
  const link = codeLink.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: "tom-1/cart" }, { headSha: "aaa", prUrl: PR, prNumber: 7, prState: "open", lastSeenAt: Date.now() });
  const thread = agent.newThread(projectId, "chatty");
  const session = codeLink.store.createSession(projectId, { repoId: repo.id, delivery: link.delivery, branch: link.branch, itemIds: [item.id], mode: "headless", agent: "chatty", threadId: null, requestedBy: thread.id, autoMerge: opts.autoMerge ?? true, device: opts.device ?? hub.deviceId });
  codeLink.store.patchSession(projectId, session.id, { state: "ended" });
  const status = (to: "doing" | "verifying" | "done") => void bag.items.update(projectId, item.id, { status: to }, "human");
  const card = () => agent.store.cards(projectId, thread.id).find((c) => c.schema === "merge")?.data as MergeCard | undefined;
  /** The ticket started once more, in a session of its own. */
  let started = Date.now();
  const again = (over: { autoMerge: boolean; state: "ended" | "running"; mode?: "terminal" }) => {
    vi.spyOn(Date, "now").mockReturnValueOnce((started += 1_000));
    const { id } = codeLink.store.createSession(projectId, { repoId: repo.id, delivery: link.delivery, branch: link.branch, itemIds: [item.id], mode: over.mode ?? "headless", agent: "chatty", threadId: null, requestedBy: thread.id, autoMerge: over.autoMerge, device: hub.deviceId });
    codeLink.store.patchSession(projectId, id, { state: over.state });
    return id;
  };
  return { again, ctx: bag.ctx, codeLink, projectId, itemId: item.id, key: item.key, thread, status, deliver: () => status("verifying"), card };
}

describe.skipIf(process.platform === "win32")("a merge asked for beforehand", () => {
  it("waits while checks run, saying so on the card, and merges that commit once they pass", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    await expect.poll(() => count("view")).toBeGreaterThan(3);
    expect(merged()).toEqual([]);
    expect(t.codeLink.mergeNotices()).toEqual([]);
    expect(await t.codeLink.openPrChecks(t.projectId, t.itemId)).toBe("pending");
    pr(GREEN);
    await expect.poll(() => t.card()?.state).toBe("merged");
    expect(merged()).toEqual(["aaa"]);
    const looked = count("view");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(count("view")).toBe(looked);
  });

  it("does not take the first check to pass for all of them", async () => {
    const t = await working({ lookMs: 400 });
    pr(GREEN);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    pr([...GREEN, ...RED]);
    await expect.poll(() => t.card()?.state, { timeout: 5_000 }).toBe("refused");
    expect(merged()).toEqual([]);
  });

  it("ends when the ticket is started again without the wish, and the card asks instead", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    t.again({ autoMerge: false, state: "ended" });
    pr(GREEN);
    await expect.poll(() => t.card()?.state).toBe("offered");
    expect(merged()).toEqual([]);
  });

  it("holds while an agent is back at work on the ticket", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    const session = t.again({ autoMerge: true, state: "running" });
    pr(GREEN);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(merged()).toEqual([]);
    t.codeLink.store.patchSession(t.projectId, session, { state: "ended" });
    await expect.poll(() => t.card()?.state).toBe("merged");
  });

  it("holds while a terminal agent back at work asks for a permission, not while one only waits for a word", async () => {
    const t = await working();
    const session = t.again({ autoMerge: true, state: "running" });
    t.codeLink.store.patchSession(t.projectId, session, { state: "waiting", ask: { kind: "permission", tool: "Bash", action: "run", detail: "git push" } });
    expect(t.codeLink.atWork(t.projectId, t.itemId)).toBe(true);
    t.codeLink.store.patchSession(t.projectId, session, { ask: { kind: "question", tool: null, action: null, detail: "Anything else?" } });
    expect(t.codeLink.atWork(t.projectId, t.itemId)).toBe(false);
  });

  it("does not wait for ever on a permission nobody answers", async () => {
    const t = await working({ lookMs: 5 });
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    const session = t.again({ autoMerge: true, state: "running" });
    t.codeLink.store.patchSession(t.projectId, session, { state: "waiting", ask: { kind: "permission", tool: "Bash", action: "run", detail: "git push" } });
    pr(GREEN);
    await expect.poll(() => t.card(), { timeout: 10_000 }).toMatchObject({ state: "refused", message: "its agent has been waiting on a permission for an hour and a half." });
    expect(merged()).toEqual([]);
  });

  it("says it is merged though a pull request before it was closed", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    const link = t.codeLink.links(t.projectId, t.itemId)[0]!;
    t.codeLink.store.upsertLink(t.projectId, { itemId: t.itemId, repoId: link.repoId, branch: "tom-1/first-try" }, { headSha: "old", prUrl: "https://github.com/acme/app/pull/6", prNumber: 6, prState: "closed" });
    t.codeLink.store.patchLink(t.projectId, link.id, { prState: "merged" });
    t.status("done");
    await expect.poll(() => t.card()?.state).toBe("merged");
  });

  it("says it is merged when the person merged it on GitHub meanwhile", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    t.codeLink.store.patchLink(t.projectId, t.codeLink.links(t.projectId, t.itemId)[0]!.id, { prState: "merged" });
    await expect.poll(() => t.card()?.state).toBe("merged");
    expect(t.codeLink.mergeNotices()).toEqual([]);
    expect(merged()).toEqual([]);
  });

  it("does not come back with a conflict once a later start took the wish away", async () => {
    const t = await working();
    t.again({ autoMerge: false, state: "ended" });
    const start = vi.spyOn(t.codeLink, "startTickets").mockResolvedValue([{ itemId: t.itemId, key: t.key, title: "", ok: true }]);
    await t.codeLink.resolveMerge(t.projectId, t.itemId, null);
    expect(start.mock.calls[0]![1]).not.toHaveProperty("autoMerge");
    t.again({ autoMerge: true, state: "ended" });
    await t.codeLink.resolveMerge(t.projectId, t.itemId, null);
    expect(start.mock.calls[1]![1]).toMatchObject({ autoMerge: true });
  });

  it("says what is missing where the checks cannot be asked for at all", async () => {
    const t = await working();
    pr(GREEN);
    vi.spyOn(t.ctx.repos, "checkout").mockReturnValue({ checkout: null } as never);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("refused");
    expect(t.card()).toMatchObject({ cause: "no-checkout", message: expect.stringContaining("no checkout") });
  });

  it("is not made on red checks: the card says why, and it waits on the person", async () => {
    const t = await working();
    pr(RED);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("refused");
    expect(t.card()).toMatchObject({ cause: "checks", message: "its checks failed on GitHub." });
    expect(t.codeLink.mergeNotices()).toMatchObject([{ itemId: t.itemId, threadId: t.thread.id, text: `${t.key} was not merged: its checks failed on GitHub.` }]);
    expect(merged()).toEqual([]);
  });

  it("is the person's when gh cannot say how the checks stand, and looked at again when GitHub is only away", async () => {
    const t = await working();
    gh.answer("pr view", "offline");
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    gh.answer("pr view", "signed-out");
    await expect.poll(() => t.card()?.state).toBe("refused");
    expect(t.card()).toMatchObject({ cause: "checks", message: "its checks on GitHub could not be read." });
    expect(merged()).toEqual([]);
  });

  it("looks again at a new commit without checks, and still merges where none ever run", async () => {
    const t = await working({ lookMs: 400 });
    pr([]);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    expect(merged()).toEqual([]);
    expect(await t.codeLink.prStanding(t.projectId, t.itemId)).toEqual({ checks: "none", head: "aaa", early: true });
    await expect.poll(() => t.card()?.state, { timeout: 5_000 }).toBe("merged");
    expect(merged()).toEqual(["aaa"]);
  });

  it("does not take checks that show up late for none", async () => {
    const t = await working({ lookMs: 400 });
    pr([]);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    pr(RED);
    await expect.poll(() => t.card()?.state, { timeout: 5_000 }).toBe("refused");
    expect(merged()).toEqual([]);
  });

  it("starts over for a newer commit, whose checks have not been read", async () => {
    const t = await working();
    pr(GREEN);
    const merge = vi.spyOn((t.codeLink as unknown as { landing: { merge(): Promise<object> } }).landing, "merge").mockResolvedValueOnce({ merged: false, sha: null, message: "newer", cause: "moved" });
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("merged");
    expect(merge).toHaveBeenCalledTimes(2);
    expect(t.codeLink.mergeNotices()).toEqual([]);
  });

  it("ends when the ticket goes back to work, and the next hand-over waits anew", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    t.status("doing");
    await expect.poll(() => t.card()?.state).toBe("offered");
    pr(GREEN);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(merged()).toEqual([]);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("merged");
    expect(merged()).toEqual(["aaa"]);
  });

  it("gives way to the person, who may merge without waiting", async () => {
    const t = await working();
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    expect(await t.codeLink.land(t.projectId, t.itemId)).toMatchObject({ merged: true });
    expect(t.card()?.state).toBe("merged");
    const looked = count("view");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(count("view")).toBe(looked);
    expect(merged()).toEqual(["aaa"]);
  });

  it("only offers the merge when nobody asked for it, whatever the checks", async () => {
    const t = await working({ autoMerge: false });
    pr(GREEN);
    t.deliver();
    await settle();
    expect(t.card()?.state).toBe("offered");
    expect(merged()).toEqual([]);
    expect(await t.codeLink.openPrChecks(t.projectId, t.itemId)).toBe("passed");
    pr(RED);
    expect(await t.codeLink.openPrChecks(t.projectId, t.itemId)).toBe("failed");
  });

  /** The app closed while a merge waited: its card still says so, and no timer is left. */
  const restarted = async (t: Awaited<ReturnType<typeof working>>) => {
    pr(RUNNING);
    t.deliver();
    await expect.poll(() => t.card()?.state).toBe("waiting");
    const asked = (t.codeLink as unknown as { asked: Map<string, { timer?: NodeJS.Timeout }> }).asked;
    await expect.poll(() => !!asked.get(t.itemId)?.timer).toBe(true);
    clearTimeout(asked.get(t.itemId)!.timer);
    asked.clear();
    pr(GREEN);
    t.ctx.emit("db/opened", t.projectId);
  };

  it("goes on waiting after a restart", async () => {
    const t = await working();
    await restarted(t);
    await expect.poll(() => t.card()?.state).toBe("merged");
    expect(merged()).toEqual(["aaa"]);
  });

  it("holds after a restart too while an agent in a terminal is at work", async () => {
    const t = await working();
    const session = t.again({ autoMerge: true, state: "running", mode: "terminal" });
    await restarted(t);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(merged()).toEqual([]);
    t.codeLink.store.patchSession(t.projectId, session, { state: "ended" });
    await expect.poll(() => t.card()?.state).toBe("merged");
  });

  it("is not taken up by another machine's Tomrade", async () => {
    const t = await working({ device: "elsewhere" });
    pr(GREEN);
    t.deliver();
    t.ctx.emit("db/opened", t.projectId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(merged()).toEqual([]);
    expect(t.card()?.state).toBe("offered");
  });
});
