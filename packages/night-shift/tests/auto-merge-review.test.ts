/**
 * Merging without a person while agents review deliveries by themselves, over the real code link, change review and
 * auto run: git and the merge are Tomrade's own, and only the agent that writes and the one that reviews are stand-ins.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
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
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-merge-review-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
const commit = (cwd: string, file: string, message: string) => {
  fs.writeFileSync(path.join(cwd, file), `export const at = "${message}";\n`);
  git(["add", "-A"], cwd);
  git(["commit", "-q", "-m", message], cwd);
};

async function until(check: () => boolean | Promise<boolean>, timeout = 15_000): Promise<void> {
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
async function machine(prefs: { autoReview?: boolean; autoHandBack?: boolean } = { autoReview: true }) {
  const checkout = path.join(root, `repo-${n}`);
  fs.mkdirSync(checkout);
  git(["init", "-q", "-b", "main"], checkout);
  git(["config", "user.email", "dev@localhost"], checkout);
  git(["config", "user.name", "Dev"], checkout);
  commit(checkout, "app.ts", "initial");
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
        await io.tools.execute("link_code", { scopeChecked: true });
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
  const repo = ctx.repos.create({ projectId, remote: checkout });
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
  return { ...bag, ctx, projectId, checkout, item, status, landed, working, look, run, ticket, ask, reviews };
}

const beat = () => new Promise((resolve) => setTimeout(resolve, 300));

it("an auto run does not merge a delivery whose review is still going", { timeout: 60_000 }, async () => {
  const t = await machine();
  await t.run();
  await until(() => t.reviews.length === 1);
  await t.look(2);
  expect(t.landed()).toBe(false);
  expect(t.status()).toBe("verifying");
});

it("an auto run does not merge a delivery whose review found an error", { timeout: 60_000 }, async () => {
  const t = await machine();
  await t.run();
  await until(() => t.reviews.length === 1);
  t.reviews[0]!.find("error");
  t.reviews[0]!.end();
  await until(() => t.ctx.changeReview.reviews(t.projectId, t.item.id)[0]?.state === "done");
  await t.look(2);
  expect(t.landed()).toBe(false);
});

it("a ticket a conversation asked to have merged is not merged while its review is still going", { timeout: 60_000 }, async () => {
  const t = await machine();
  await t.ask();
  await beat();
  expect(t.landed()).toBe(false);
  expect(t.status()).toBe("verifying");
});
