/**
 * Merging without a person while agents review deliveries by themselves, over the real code link, change review and
 * auto run: git and the merge are Tomrade's own, and only the agent that writes and the one that reviews are stand-ins.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { Agent, type Engine } from "@tomradex/agent";
import { ChangeReview, type ReviewSeverity } from "@tomradex/change-review";
import { CodeLink } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { NightShifts } from "@tomradex/night-shift";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { disposeFresh, FakeGh, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-review-"));
afterAll(async () => {
  await disposeFresh();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});
const gh = new FakeGh(path.join(root, "gh"));
vi.stubEnv("PATH", `${gh.dir}${path.delimiter}${process.env.PATH}`);
const PR = "https://github.com/o/r/pull/1";
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
const commit = (cwd: string, file: string, message: string) => {
  fs.writeFileSync(path.join(cwd, file), `export const at = "${message}";\n`);
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", message], cwd);
};

async function until(check: () => boolean | Promise<boolean>, timeout = 30_000): Promise<void> {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeout) throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** What the reviewer does with the review it is given; a review stays open until the test ends it. */
interface Reviewing {
  find(severity: ReviewSeverity): void;
  end(failed?: string): void;
}

let n = 0;
/** `pr`: the repository has a remote, and the delivery is a pull request the fake gh answers for. */
async function machine(prefs: { autoReview?: boolean; autoHandBack?: boolean } = { autoReview: true }, { pr = false } = {}) {
  const checkout = path.join(root, `repo-${n}`);
  fs.mkdirSync(checkout);
  git(["init", "-q", "-b", "main"], checkout);
  git(["config", "user.email", "dev@localhost"], checkout);
  git(["config", "user.name", "Dev"], checkout);
  commit(checkout, "app.ts", "initial");
  const origin = path.join(root, `origin-${n}.git`);
  if (pr) {
    git(["clone", "-q", "--bare", checkout, origin], root);
    git(["remote", "add", "origin", origin], checkout);
    git(["fetch", "-q", "origin"], checkout);
  }
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, "settings.json"), JSON.stringify({ language: "en", changeReview: prefs }));

  const reviews: Reviewing[] = [];
  const base = { capabilities: ["backlog", "code", "general"] as Engine["capabilities"], available: async () => ({ ok: true }) };
  const writer: Engine = {
    ...base, id: "writer", title: "Writer", author: "ai:writer",
    async turn(input, io) {
      const said = input.input.kind === "text" ? input.input.text : "";
      if (input.cwd && input.ticket) {
        commit(input.cwd, `${input.ticket.key}.ts`, `${input.ticket.key}: ${said.includes("Rounds down.") ? "fix" : "work"}`);
        if (pr) git(["push", "-q", "origin", "HEAD"], input.cwd);
        await io.tools.execute("link_code", { scopeChecked: true, ...(pr ? { prUrl: PR } : {}) });
      } else if (said.startsWith("do ")) await io.tools.execute("start_ticket", { keys: [said.slice(3)], autoMerge: true });
      return { stop: "end", resume: "writer" };
    }
  };
  const checker: Engine = {
    ...base, id: "checker", title: "Checker", author: "ai:checker",
    permissionModes: { default: "read-only", choices: [{ value: "read-only", label: "Read" }] },
    turn: (input, io) =>
      new Promise((resolve) => {
        const item = ctx.items.list({ projectId }).find((i) => input.input.kind === "text" && input.input.text.includes(`Ticket ${i.key}:`))!;
        const link = ctx.codeLink.links(projectId, item.id)[0]!;
        reviews.push({
          find: (severity) => void ctx.changeReview.submitFindings(projectId, item.id, [{ linkId: link.id, path: `${item.key}.ts`, side: "new", line: 1, endLine: 1, quote: "", body: "Rounds down.", severity }], { by: "ai:checker", run: { id: io.run.id, threadId: input.threadId } }),
          end: (failed) => resolve(failed ? { stop: "error", error: failed } : { stop: "end" })
        });
      })
  };
  const bag = await fresh({
    hubDir,
    plugins: [
      Tools,
      [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount,
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      [Repos, { gitBinary: "git" }],
      Contributions,
      Agent,
      { name: "engines", inject: ["agent"], apply: (c: Context) => { c.agent.engine(writer); c.agent.engine(checker); } },
      [CodeLink, { scanMs: 0, gitBinary: "git", defaultsPath: path.join(hubDir, "code-link.json") }],
      [ChangeReview, { autoDelayMs: 10 }],
      [NightShifts, { tickMs: 3_600_000, settleMs: 3_600_000 }]
    ]
  });
  await settle();
  const ctx = bag.ctx as Context;
  const projectId = bag.project.id;
  await ctx.storage.ready;
  ctx.agent.store.setBrief(projectId, "Test project: the brief is written.");
  const repo = ctx.repos.create({ projectId, remote: pr ? origin : checkout });
  bag.boards.update(projectId, bag.board.id, { repoId: repo.id });
  await ctx.repos.setCheckout(repo.remote, checkout);
  ctx.codeLink.pulls = async () => null;
  const item = bag.items.create({ projectId, boardId: bag.board.id, title: "Round the totals", workType: "coding", status: "todo", by: "human" });
  const status = () => bag.items.get(projectId, item.id)!.status;
  const landed = () => git(["log", "--format=%s", "main"], checkout).includes(item.key);
  const working = () => ctx.codeLink.sessionsOf(projectId, item.id).some((s) => s.state === "running");

  /** The ticket in an auto run that merges, looked at as often as a test asks, each look past the wait before it. */
  let clock = Date.now();
  const look = async (times = 1) => {
    for (let i = 0; i < times; i++) await ctx.nightShift.tick((clock += 121_000));
  };
  const run = async () => {
    ctx.nightShift.start(projectId, { itemIds: [item.id], mode: "run", engine: "writer", autoMerge: true, maxMinutes: 600 });
    await look();
    await until(() => status() === "verifying" && !working());
  };
  const ticket = () => ctx.nightShift.list(projectId, 1)[0]!.tickets[0]!;

  /** The ticket started from a conversation that was told to merge it once done. */
  const ask = async () => {
    const thread = ctx.agent.newThread(projectId, "writer");
    ctx.agent.send(projectId, thread.id, { kind: "text", text: `do ${item.key}` });
    await until(() => ["verifying", "done"].includes(status()) && !working());
    return thread;
  };
  /** The code link's own look at the merges it holds, which its timer makes by itself. */
  const retry = () => ctx.codeLink.retryHeldMerges();
  const held = () => (ctx.codeLink as unknown as { heldMerges: Map<string, { since: number }> }).heldMerges;
  const branch = () => ctx.codeLink.links(projectId, item.id)[0]!.branch;
  const tip = () => git(["rev-parse", branch()], checkout);
  const push = () => commit(ctx.codeLink.worktreeOf(projectId, item.id)!, "more.ts", `${item.key}: more`);
  /** The review that is `i`th to start, brought to its end. */
  const review = async (i: number, how: { find?: ReviewSeverity[]; failed?: string } = {}) => {
    await until(() => reviews.length > i);
    for (const severity of how.find ?? []) reviews[i]!.find(severity);
    reviews[i]!.end(how.failed);
    await until(() => ctx.changeReview.reviews(projectId, item.id).filter((r) => r.state !== "running").length > i);
  };
  return { ...bag, retry, held, tip, push, review, ctx, projectId, checkout, item, status, landed, working, look, run, ticket, ask, reviews };
}


it("an auto run waits for the review of the very commit it merges, so a push during one means another", { timeout: 90_000 }, async () => {
  const t = await machine();
  await t.run();
  await until(() => t.reviews.length === 1);
  await t.look(2);
  expect(t.landed()).toBe(false);
  expect(t.ticket()).toMatchObject({ state: "delivered", merge: "waiting" });
  t.push();
  await t.review(0);
  await t.look();
  expect(t.landed()).toBe(false);
  await t.review(1, { find: ["warning", "info"] });
  await t.look();
  expect(t.status()).toBe("done");
  expect(git(["log", "--format=%s", "main"], t.checkout)).toContain(`${t.item.key}: more`);
});

it("an auto run leaves a delivery with an open error to the person, who can still merge it", { timeout: 90_000 }, async () => {
  const t = await machine();
  await t.run();
  await t.review(0, { find: ["error", "warning"] });
  await t.look(2);
  expect(t.landed()).toBe(false);
  expect(t.ticket()).toMatchObject({ merge: "refused", note: "Not merged: the agent review left errors that are still open (1)." });
  expect(await t.ctx.codeLink.land(t.projectId, t.item.id)).toMatchObject({ merged: true });
  expect(t.landed()).toBe(true);
});

it("findings that go back to the agent by themselves are waited for: fixed, reviewed again, then merged", { timeout: 90_000 }, async () => {
  const t = await machine({ autoReview: true, autoHandBack: true });
  await t.run();
  await t.review(0, { find: ["error"] });
  await t.look();
  await until(() => t.reviews.length === 2);
  await t.look();
  expect(t.landed()).toBe(false);
  await t.review(1);
  await t.look();
  expect(t.status()).toBe("done");
  expect(git(["log", "--format=%s", "main"], t.checkout)).toContain(`${t.item.key}: fix`);
});

it("a ticket a conversation asked to have merged waits the same way, and still does after a restart", { timeout: 90_000 }, async () => {
  const t = await machine();
  const thread = await t.ask();
  await until(() => t.reviews.length === 1);
  await t.retry();
  expect(t.landed()).toBe(false);
  t.push();
  await t.review(0);
  await t.retry();
  expect(t.landed()).toBe(false);
  // The app closes and opens again while the merge waits.
  t.held().clear();
  t.ctx.emit("db/opened", t.projectId);
  await until(() => t.held().size === 1);
  await t.review(1, { find: ["warning"] });
  await t.retry();
  expect(t.status()).toBe("done");
  expect(t.ctx.agent.store.cards(t.projectId, thread.id).find((c) => c.schema === "merge")?.data).toMatchObject({ state: "merged" });
});

it("a conversation's merge is left to the person when its review does not end in time, or leaves an error open", { timeout: 90_000 }, async () => {
  const t = await machine();
  const thread = await t.ask();
  const left = async (why: string) => {
    await t.retry();
    expect(t.landed()).toBe(false);
    expect(t.held().size).toBe(0);
    expect(t.ctx.codeLink.mergeNotices()).toMatchObject([{ itemId: t.item.id, text: expect.stringContaining(why) }]);
    expect(t.ctx.agent.store.cards(t.projectId, thread.id).find((c) => c.schema === "merge")?.data).toMatchObject({ state: "refused", message: expect.stringContaining(why) });
  };
  await until(() => t.reviews.length === 1);
  t.held().get(t.item.id)!.since -= 91 * 60_000;
  await left("did not finish in time");
  // Handed over again, it waits again.
  for (const status of ["doing", "verifying"] as const) t.items.update(t.projectId, t.item.id, { status }, "human");
  expect(t.held().size).toBe(1);
  await t.review(0, { find: ["error"] });
  await left("errors that are still open (1)");
  // The card's button is the person's word, and asks no review.
  expect(await t.ctx.codeLink.land(t.projectId, t.item.id)).toMatchObject({ merged: true });
  expect(t.ctx.codeLink.mergeNotices()).toEqual([]);
});

it("with automatic review off, a conversation's merge goes in at once and nothing is reviewed", { timeout: 90_000 }, async () => {
  const t = await machine({ autoReview: false });
  await t.ask();
  await until(() => t.landed());
  expect(t.reviews).toEqual([]);
});

it("a pull request is merged by itself only at the commit that was reviewed", { timeout: 90_000 }, async () => {
  const t = await machine({ autoReview: true }, { pr: true });
  gh.answer("repo view", { stdout: JSON.stringify({ squashMergeAllowed: true }) });
  const at = (headRefOid: string) => gh.answer("pr view", { stdout: JSON.stringify({ headRefOid, statusCheckRollup: [] }) });
  const merges = () => gh.calls.filter((call) => call[1] === "merge");
  await t.run();
  // GitHub has a commit nobody here has seen.
  at("f".repeat(40));
  await t.review(0);
  await t.look();
  expect(t.ticket()).toMatchObject({ merge: "waiting" });
  expect(merges()).toEqual([]);
  // One lands between the look at the review and the merge: GitHub refuses, and the run looks again.
  at(t.tip());
  gh.answer("pr merge", { stderr: "GraphQL: Head branch was modified. Review and try the merge again. (mergePullRequest)" });
  await t.look();
  expect(t.ticket()).toMatchObject({ merge: "waiting" });
  // The person's own merge names no commit.
  await t.ctx.codeLink.land(t.projectId, t.item.id);
  gh.answer("pr merge", { stdout: "" });
  await t.look();
  expect(t.ticket().merge).toBe("merged");
  const pinned = ["pr", "merge", PR, "--squash", "--match-head-commit", t.tip()];
  expect(merges()).toEqual([pinned, ["pr", "merge", PR, "--squash"], pinned]);
});
