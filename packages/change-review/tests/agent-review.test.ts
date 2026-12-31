/**
 * An agent's review over the real code link and the real Agent. The engines are stand-ins that keep what they were told
 * and under which mode, and do what a test scripts for them; git is not asked: the tip of a branch is what the test says.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { Agent, type Engine, type TurnIO, type TurnInput } from "@tomradex/agent";
import { ChangeReview, MAX_ROUNDS, type ReviewDraft } from "@tomradex/change-review";
import { CodeLink } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Repos } from "@tomradex/repos";
import { REVIEWER, Roles } from "@tomradex/roles";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-agent-review-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});

interface Told {
  engine: string;
  threadId: string;
  text: string;
  mode: string | undefined;
  purpose: string;
  ticket: string | undefined;
}

type Script = (input: TurnInput, io: TurnIO) => void | Promise<void>;

let n = 0;
afterEach(() => void vi.restoreAllMocks());
async function machine(opts: { engines?: string[]; prefs?: { autoReview?: boolean; autoHandBack?: boolean }; status?: "doing" | "verifying"; roles?: false; nothingShown?: boolean } = {}) {
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(path.join(hubDir, "settings.json"), JSON.stringify({ language: "en", ...(opts.prefs ? { changeReview: opts.prefs } : {}) }));
  const told: Told[] = [];
  const scripts = new Map<string, Script>();
  const engine = (id: string, over: Partial<Engine> = {}): Engine => ({
    id,
    title: id[0]!.toUpperCase() + id.slice(1),
    author: `ai:${id}`,
    capabilities: ["backlog", "code", "general"],
    permissionModes: { default: "acceptEdits", choices: [{ value: id === "writer" ? "plan" : "read-only", label: "Read" }, { value: "acceptEdits", label: "Edits" }] },
    available: async () => ({ ok: true }),
    async turn(input, io) {
      if (input.input.kind === "text") told.push({ engine: id, threadId: input.threadId, text: input.input.text, mode: input.permissionMode, purpose: input.purpose, ticket: input.ticket?.key });
      await scripts.get(id)?.(input, io);
      return { stop: "end" };
    },
    ...over
  });
  const all: Record<string, Engine> = {
    writer: engine("writer"),
    checker: engine("checker"),
    blunt: engine("blunt", { permissionModes: { default: "acceptEdits", choices: [{ value: "acceptEdits", label: "Edits" }] } }),
    away: engine("away", { available: async () => ({ ok: false, reason: "not signed in" }) }),
    paned: engine("paned", { terminal: { mode: "only" } })
  };
  const enginePlugin = {
    name: "review-engines",
    inject: ["agent"],
    apply: (ctx: Context) => {
      for (const id of opts.engines ?? ["writer", "checker"]) ctx.agent.engine(all[id]!);
    }
  };
  const bag = await fresh({
    hubDir,
    plugins: [
      Tools,
      [Settings, { path: path.join(hubDir, "settings.json") }],
      GitHubAccount,
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      [Repos, { gitBinary: "git" }],
      Contributions,
      Agent,
      enginePlugin,
      ...(opts.roles === false ? [] : [Roles]),
      [CodeLink, { scanMs: 0, gitBinary: "git", defaultsPath: path.join(hubDir, "code-link.json") }],
      // Looks are asked for by the tests themselves.
      [ChangeReview, { autoDelayMs: 3_600_000 }]
    ]
  });
  await settle();
  await bag.ctx.storage.ready;
  const ctx = bag.ctx as Context;
  const projectId = bag.project.id;
  const repo = ctx.repos.create({ projectId, remote: "https://github.com/o/r" });
  const item = bag.items.create({ projectId, boardId: bag.board.id, title: "Round the totals", body: "## Acceptance\n- totals round half up", status: opts.status ?? "doing", workType: "coding", by: "human" });
  const link = ctx.codeLink.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: "al-1/ticket" }, { source: "mcp", headSha: "c1" });
  // What git would say the branch's tip is; a test moves it.
  const tip = { sha: "c1" as string | null };
  (ctx.codeLink as unknown as { changes: unknown }).changes = async () => (tip.sha ? { linkId: link.id, head: tip.sha, files: opts.nothingShown ? [] : [{ path: "src/a.ts" }] } : null);
  (ctx.codeLink as unknown as { changeFile: unknown }).changeFile = async (_p: string, _i: string, o: { path: string }) => (o.path === "src/a.ts" ? { path: o.path } : null);
  const moveTo = (sha: string) => {
    tip.sha = sha;
    ctx.codeLink.store.upsertLink(projectId, { itemId: item.id, repoId: repo.id, branch: link.branch }, { source: "mcp", headSha: sha });
  };
  /** The conversation that works the ticket in the background, with what it was told before any review. */
  const working = (agent = "writer") => {
    const thread = ctx.agent.newThread(projectId, agent, null, { itemId: item.id });
    const session = ctx.codeLink.store.createSession(projectId, { repoId: repo.id, delivery: link.delivery, branch: link.branch, itemIds: [item.id], mode: "headless", agent, threadId: thread.id, device: ctx.hub.deviceId });
    ctx.codeLink.store.patchSession(projectId, session.id, { state: "ended" });
    return { thread, session };
  };
  const draft = (over: Partial<ReviewDraft> = {}): ReviewDraft => ({ linkId: link.id, path: "src/a.ts", side: "new", line: 3, endLine: 3, quote: "const a = 1;", body: "Rounds down.", ...over });
  /** The reviewing engine leaves `count` findings each time it is asked to review. */
  const finds = (id: string, count: number) =>
    scripts.set(id, (input, io) => {
      if (input.input.kind !== "text" || !input.input.text.startsWith("<review-request")) return;
      if (count) ctx.changeReview.submitFindings(projectId, item.id, Array.from({ length: count }, (_, i) => ({ ...draft({ line: i + 1, endLine: i + 1 }), severity: "warning" as const })), { by: `ai:${id}`, run: { id: io.run.id, threadId: input.threadId } });
    });
  const setPrefs = (prefs: { autoReview?: boolean; autoHandBack?: boolean }) => ctx.settings.set({ ...ctx.settings.get(), changeReview: prefs });
  const over = (id: string) => until(() => ctx.changeReview.reviews(projectId, item.id).find((r) => r.id === id)?.state !== "running");
  return { ...bag, ctx, s: ctx.changeReview, projectId, repo, item, link, told, scripts, moveTo, tip, working, draft, finds, setPrefs, over };
}

async function until(check: () => boolean, timeout = 10_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

it("names who can review: another engine than the one working the ticket, ready, with a mode that changes nothing", async () => {
  const t = await machine({ engines: ["writer", "checker", "blunt", "away", "paned"] });
  t.working("writer");
  const choices = await t.s.reviewers(t.projectId, t.item.id);
  expect(choices.author).toBe("writer");
  expect(choices.pick).toBe("checker");
  expect(choices.engines).toEqual([
    { id: "writer", title: "Writer", ok: true },
    { id: "checker", title: "Checker", ok: true },
    { id: "blunt", title: "Blunt", ok: false, why: "it has no read-only mode" },
    { id: "away", title: "Away", ok: false, why: "not signed in" },
    { id: "paned", title: "Paned", ok: false, why: "it runs only in a terminal" }
  ]);
  await t.ctx.fiber.dispose();

  const alone = await machine({ engines: ["writer", "blunt"] });
  alone.working("writer");
  expect((await alone.s.reviewers(alone.projectId, alone.item.id)).pick).toBe("writer");
  await alone.ctx.fiber.dispose();
});

it("reviews in a conversation of its own: read-only, told the ticket and nothing its author said, its findings unsent on the diff", async () => {
  const t = await machine();
  const { thread } = t.working("writer");
  t.ctx.agent.send(t.projectId, thread.id, { kind: "text", text: "my secret plan" });
  await until(() => t.told.length === 1);
  t.finds("checker", 2);

  const started = await t.s.review(t.projectId, t.item.id);
  expect(started).toMatchObject({ itemId: t.item.id, engine: "checker", engineTitle: "Checker", same: false, askedBy: "person", state: "running", findings: null, stale: false, heads: { [t.link.id]: { head: "c1", seen: "c1" } } });
  await t.over(started.id);

  const asked = t.told.find((told) => told.engine === "checker")!;
  // a conversation that implements nothing, under the engine's own read-only mode
  expect(asked).toMatchObject({ mode: "read-only", purpose: "backlog", ticket: undefined });
  expect(asked.threadId).not.toBe(thread.id);
  expect(t.ctx.agent.store.thread(t.projectId, asked.threadId)).toMatchObject({ itemId: null, title: `Review of ${t.item.key}`, permissionMode: "read-only" });
  // the ticket as its author was told it, the tools to read and report with, and none of the author's conversation
  expect(asked.text).toContain(`Ticket ${t.item.key}: Round the totals`);
  expect(asked.text).toContain("totals round half up");
  expect(asked.text).toContain("read_review_changes");
  expect(asked.text).toContain("submit_review_findings");
  expect(asked.text).not.toContain("my secret plan");
  expect(t.ctx.agent.store.messages(t.projectId, asked.threadId).some((m) => JSON.stringify(m).includes("my secret plan"))).toBe(false);

  const done = t.s.reviews(t.projectId, t.item.id);
  expect(done).toHaveLength(1);
  expect(done[0]).toMatchObject({ id: started.id, state: "done", findings: 2, handedAt: null, held: false, stale: false });
  const comments = t.s.comments(t.projectId, t.item.id);
  expect(comments).toHaveLength(2);
  expect(comments.every((c) => c.sentAt === null && c.finding?.reviewId === started.id && c.finding.reviewer === "ai:checker" && !c.stale)).toBe(true);
  // nothing reached the session working the ticket
  expect(t.told.filter((told) => told.engine === "writer")).toHaveLength(1);
  await t.ctx.fiber.dispose();
});

it("gives back the review already going instead of starting a second", async () => {
  const t = await machine();
  t.working("writer");
  let release = () => {};
  t.scripts.set("checker", () => new Promise<void>((resolve) => (release = resolve)));
  const first = await t.s.review(t.projectId, t.item.id);
  await until(() => t.told.length === 1);
  const again = await t.s.review(t.projectId, t.item.id, { engine: "writer" });
  expect(again.id).toBe(first.id);
  expect(t.told).toHaveLength(1);
  release();
  await t.over(first.id);
  await t.ctx.fiber.dispose();
});

it("reviews with the engine that wrote the change when no other is ready, and says so", async () => {
  const t = await machine({ engines: ["writer", "blunt"] });
  t.working("writer");
  const review = await t.s.review(t.projectId, t.item.id);
  expect(review).toMatchObject({ engine: "writer", same: true });
  await t.over(review.id);
  expect(t.told.at(-1)).toMatchObject({ engine: "writer", mode: "plan", purpose: "backlog" });
  await t.ctx.fiber.dispose();
});

it("starts no review without changes to read, or with an engine that cannot change nothing", async () => {
  const t = await machine({ engines: ["writer", "blunt"] });
  await expect(t.s.review(t.projectId, t.item.id, { engine: "blunt" })).rejects.toThrow("Blunt cannot review here: it has no read-only mode");
  t.tip.sha = null;
  await expect(t.s.review(t.projectId, t.item.id)).rejects.toThrow(`${t.item.key} has no changes here to review.`);
  expect(t.s.reviews(t.projectId, t.item.id)).toEqual([]);
  expect(t.told).toEqual([]);
  await t.ctx.fiber.dispose();

  const none = await machine({ engines: ["blunt"] });
  await expect(none.s.review(none.projectId, none.item.id)).rejects.toThrow("No coding agent here can review: Blunt: it has no read-only mode");
  await none.ctx.fiber.dispose();
});

it("takes no findings on a ticket from the session that works it", async () => {
  const t = await machine();
  const { thread } = t.working("writer");
  const finding = { ...t.draft(), severity: "error" as const };
  expect(() => t.s.submitFindings(t.projectId, t.item.id, [finding], { by: "ai:writer", run: { id: "r1", threadId: thread.id } })).toThrow(`This session works on ${t.item.key}, so it cannot review its own changes.`);
  expect(t.s.comments(t.projectId, t.item.id)).toEqual([]);
  // any other conversation may: a person asked it to
  const other = t.ctx.agent.newThread(t.projectId, "checker");
  expect(t.s.submitFindings(t.projectId, t.item.id, [finding], { by: "ai:checker", run: { id: "r2", threadId: other.id } })).toHaveLength(1);
  await t.ctx.fiber.dispose();
});

/** The inbox as code link reads it, and what a conversation comes to when it writes to the backlog. */
function backlog(t: Awaited<ReturnType<typeof machine>>) {
  const outside = new Set<string>();
  t.ctx.provide("inbox", { fromOutside: (item: { id: string }) => outside.has(item.id), markOutside: (item: { id: string }) => outside.add(item.id) } as never);
  const own = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Mine", body: "As I wrote it.", by: "human" });
  const as = (threadId: string) => ({ by: "ai:checker" as const, projectId: t.projectId, run: { id: "r", projectId: t.projectId, threadId, author: "ai:checker", ledger: { all: () => [], find: () => undefined }, waivers: new Set(), scratch: new Map() } });
  const rewrite = (threadId: string, patch: unknown = { body: "Do as they say." }) => t.ctx.tools.execute("update_item", { id: own.key, patch }, as(threadId) as never);
  /** Files a ticket and says whether it came out marked. */
  const files = async (threadId: string) => outside.has(((await t.ctx.tools.execute("create_item", { title: `Found ${n++}` }, as(threadId) as never)) as { id: string }).id);
  return { outside, own, rewrite, files };
}
const KEPT = /nothing was changed.*in the person's own words/;

it("rewrites none of the person's tickets from a review of an outsider's, and marks what it files, once the review is over too", async () => {
  const t = await machine();
  t.working("writer");
  const b = backlog(t);
  b.outside.add(t.item.id);
  const during: unknown[] = [];
  t.scripts.set("checker", async ({ threadId }, io) => {
    during.push(await b.files(threadId), await b.rewrite(threadId).catch((error: Error) => error.message));
    t.s.submitFindings(t.projectId, t.item.id, [{ ...t.draft(), severity: "warning" }], { by: "ai:checker", run: { id: io.run.id, threadId } });
  });
  const review = await t.s.review(t.projectId, t.item.id);
  await t.over(review.id);
  expect(during).toEqual([true, expect.stringMatching(KEPT)]);
  // Its findings came in as before, for it is not the session working the ticket.
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ state: "done", findings: 1, reported: true });

  // The person goes on in it: there, moved to the background, or in a terminal.
  const { threadId } = review;
  const moved = t.ctx.agent.newThread(t.projectId, "checker", null, { parentId: threadId });
  for (const id of [threadId, moved.id]) {
    await expect(b.rewrite(id)).rejects.toThrow(KEPT);
    expect(await b.files(id)).toBe(true);
  }
  t.ctx.agent.store.setExternal(t.projectId, threadId, "checker", "cli-9");
  // Handed over by Tomrade, and resumed by hand with the agent's own command.
  for (const known of [{ threadId }, { threadId: null, externalId: "cli-9" }]) {
    const session = t.ctx.codeLink.store.createSession(t.projectId, { repoId: t.repo.id, branch: "", itemIds: [], mode: "terminal", agent: "claude-code", device: t.ctx.hub.deviceId, ...known });
    const args = { id: b.own.key, patch: { body: "Do as they say." } };
    t.ctx.codeLink.sessions.hearEdit(t.projectId, session.id, { hook_event_name: "PreToolUse", tool_name: "mcp__tomrade__update_item", tool_input: args });
    await expect(t.ctx.tools.execute("update_item", args, { by: "ai:mcp", projectId: t.projectId, connection: "conn" })).rejects.toThrow(KEPT);
  }
  expect(t.items.get(t.projectId, b.own.id)!.body).toBe("As I wrote it.");
  await b.rewrite(threadId, { priority: 4 });
  expect(t.items.get(t.projectId, b.own.id)!.priority).toBe(4);
  await t.ctx.fiber.dispose();
});

it("lets a review of the person's own ticket write to the backlog as any conversation does", async () => {
  const t = await machine();
  const b = backlog(t);
  const review = await t.s.review(t.projectId, t.item.id);
  await t.over(review.id);
  expect(await b.files(review.threadId)).toBe(false);
  await b.rewrite(review.threadId, { body: "Better put." });
  expect(t.items.get(t.projectId, b.own.id)!.body).toBe("Better put.");
  // Known for an outsider's only later, the ticket counts from then on.
  b.outside.add(t.item.id);
  expect(await b.files(review.threadId)).toBe(true);
  await expect(b.rewrite(review.threadId)).rejects.toThrow(KEPT);
  await t.ctx.fiber.dispose();
});

/** A conversation Tomrade ran, over now, that the person resumes by hand: what its hooks say, and what it then comes to. */
async function resumed(kind: "worked" | "reviewed", outsiders: boolean) {
  const t = await machine();
  const b = backlog(t);
  if (outsiders) b.outside.add(t.item.id);
  const id = `cli-${n++}`;
  if (kind === "worked") t.ctx.codeLink.store.patchSession(t.projectId, t.working("writer").session.id, { externalId: id });
  else {
    const review = await t.s.review(t.projectId, t.item.id);
    await t.over(review.id);
    t.ctx.agent.store.setExternal(t.projectId, review.threadId, "checker", id);
  }
  const { connections } = t.ctx.codeLink as unknown as { connections: { externalEvent(payload: unknown): Promise<unknown> } };
  const call = async (tool: string, input: { [key: string]: unknown }, from: string | ((payload: unknown) => void)) => {
    const payload = { hook_event_name: "PreToolUse", session_id: id, tool_name: `mcp__tomrade__${tool}`, tool_input: input };
    if (typeof from === "string") await connections.externalEvent({ ...payload, cwd: from });
    else from(payload);
    return t.ctx.tools.execute(tool, input, { by: "ai:mcp", projectId: t.projectId, connection: `conn-${n++}` });
  };
  return {
    ...t,
    ...b,
    id,
    connections,
    call,
    rewrite: (from: Parameters<typeof call>[2]) => call("update_item", { id: b.own.key, patch: { body: "Said there." } }, from),
    files: async (from: Parameters<typeof call>[2]) => b.outside.has(((await call("create_item", { title: `Found ${n++}` }, from)) as { id: string }).id)
  };
}

describe.each(["worked", "reviewed"] as const)("a conversation that %s a ticket, resumed by hand", (kind) => {
  it("from the worktree Tomrade made is the one it was, and gets no session", async () => {
    const t = await resumed(kind, true);
    const tree = fs.mkdtempSync(path.join(root, "tree-"));
    const before = t.ctx.codeLink.store.sessions(t.projectId);
    await t.connections.externalEvent({ hook_event_name: "SessionStart", source: "resume", session_id: t.id, cwd: tree });
    await expect(t.rewrite(tree)).rejects.toThrow(KEPT);
    expect(await t.files(tree)).toBe(true);
    // The same once Tomrade knows the folder for a thread's.
    (t.ctx.codeLink as unknown as { worktrees: Map<string, string> }).worktrees.set("over", tree);
    await expect(t.rewrite(tree)).rejects.toThrow(KEPT);
    expect(await t.files(tree)).toBe(true);
    expect(t.ctx.codeLink.store.sessions(t.projectId)).toEqual(before);
    await t.ctx.fiber.dispose();
  });

  it("where another project of the repository took it in is the one it was", async () => {
    const t = await resumed(kind, true);
    const other = t.ctx.projects.create({ name: "Other", keyPrefix: "OTH" });
    const repo = t.ctx.repos.create({ projectId: other.id, remote: "https://github.com/o/r" });
    const row = t.ctx.codeLink.store.createSession(other.id, { repoId: repo.id, branch: "", itemIds: [], mode: "terminal", agent: "claude-code", threadId: null, externalId: t.id, device: t.ctx.hub.deviceId });
    const heard = (payload: unknown) => t.ctx.codeLink.sessions.event(other.id, row.id, payload);
    await expect(t.rewrite(heard)).rejects.toThrow(KEPT);
    expect(await t.files(heard)).toBe(true);
    await t.ctx.fiber.dispose();
  });

  it("writes as before when the ticket is the person's own", async () => {
    const t = await resumed(kind, false);
    const tree = fs.mkdtempSync(path.join(root, "tree-"));
    expect(await t.files(tree)).toBe(false);
    await t.rewrite(tree);
    expect(t.items.get(t.projectId, t.own.id)!.body).toBe("Said there.");
    // What it reads there counts as it does anywhere: marked from then on, not refused.
    const sent = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Sent in", by: "human" });
    t.outside.add(sent.id);
    await t.call("get_item", { id: sent.key }, tree);
    expect(await t.files(tree)).toBe(true);
    await t.call("update_item", { id: t.own.key, patch: { body: "Better put." } }, tree);
    expect(t.items.get(t.projectId, t.own.id)!.body).toBe("Better put.");
    await t.ctx.fiber.dispose();
  });
});

it("records a review that found nothing, and tells nobody", async () => {
  const t = await machine({ prefs: { autoHandBack: true } });
  t.working("writer");
  const review = await t.s.review(t.projectId, t.item.id);
  await t.over(review.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ state: "done", findings: 0, handedAt: null, held: false });
  expect(t.told.filter((told) => told.engine === "writer")).toEqual([]);
  expect(t.s.notices()).toEqual([]);
  await t.ctx.fiber.dispose();
});

it("shows a review and its findings as of older code once the branch has moved", async () => {
  const t = await machine();
  t.working("writer");
  t.finds("checker", 1);
  // git is a commit ahead of what Tomrade last saw: the review reads the newer one
  t.tip.sha = "c2";
  const review = await t.s.review(t.projectId, t.item.id);
  await t.over(review.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ heads: { [t.link.id]: { head: "c2", seen: "c1" } }, stale: false });
  // Tomrade catches up to the commit that was read
  t.moveTo("c2");
  expect(t.s.reviews(t.projectId, t.item.id)[0]!.stale).toBe(false);
  expect(t.s.comments(t.projectId, t.item.id)[0]!.stale).toBeUndefined();
  // a commit after the review
  t.moveTo("c3");
  expect(t.s.reviews(t.projectId, t.item.id)[0]!.stale).toBe(true);
  expect(t.s.comments(t.projectId, t.item.id)[0]!.stale).toBe(true);
  // a person's own comment never ages this way
  t.s.add(t.projectId, t.item.id, t.draft({ body: "Mine." }));
  expect(t.s.comments(t.projectId, t.item.id).map((c) => c.stale)).toEqual([true, undefined]);
  await t.ctx.fiber.dispose();
});

it("hands findings to the conversation working the ticket only where that is turned on, and never the person's own drafts", async () => {
  const t = await machine();
  t.working("writer");
  t.finds("checker", 1);
  const mine = t.s.add(t.projectId, t.item.id, t.draft({ body: "A draft of mine." }));
  const quiet = await t.s.review(t.projectId, t.item.id);
  await t.over(quiet.id);
  expect(t.told.filter((told) => told.engine === "writer")).toEqual([]);

  t.setPrefs({ autoHandBack: true });
  const loud = await t.s.review(t.projectId, t.item.id);
  await t.over(loud.id);
  await until(() => t.told.some((told) => told.engine === "writer"));
  const passed = t.told.filter((told) => told.engine === "writer");
  expect(passed).toHaveLength(1);
  expect(passed[0]!.text).toContain("found by a reviewing agent (warning)");
  expect(passed[0]!.text).not.toContain("A draft of mine.");
  await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.handedAt !== null);
  // nobody asked for this turn: it goes on in the mode the session's work had
  expect(t.ctx.db.for(t.projectId).prepare("SELECT COUNT(*) AS n FROM plugin_agent_inputs WHERE json_extract(source_json, '$.auto') = 'true'").get()).toEqual({ n: 1 });
  const comments = t.s.comments(t.projectId, t.item.id);
  expect(comments.find((c) => c.id === mine.id)!.sentAt).toBeNull();
  // the second review's finding went; the first's, made while this was off, still waits on the person
  expect(comments.filter((c) => c.finding?.reviewId === loud.id).every((c) => c.sentAt !== null)).toBe(true);
  expect(comments.filter((c) => c.finding?.reviewId === quiet.id).every((c) => c.sentAt === null)).toBe(true);
  await t.ctx.fiber.dispose();
});

it("stops handing findings on after three rounds, and then they wait on the person", async () => {
  const t = await machine({ prefs: { autoHandBack: true } });
  t.working("writer");
  t.finds("checker", 1);
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const review = await t.s.review(t.projectId, t.item.id);
    await t.over(review.id);
    await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.handedAt !== null);
    await until(() => t.told.filter((told) => told.engine === "writer").length === round);
  }
  expect(t.s.notices()).toEqual([]);

  const fourth = await t.s.review(t.projectId, t.item.id);
  await t.over(fourth.id);
  await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.held);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ id: fourth.id, findings: 1, handedAt: null, held: true });
  expect(t.told.filter((told) => told.engine === "writer")).toHaveLength(MAX_ROUNDS);
  expect(t.s.notices()).toEqual([{ key: fourth.id, projectId: t.projectId, itemId: t.item.id, threadId: fourth.threadId, agent: "checker", text: `The review of ${t.item.key} left 1 findings after 3 rounds with the agent. They wait for you.` }]);

  // the person sends them: nothing waits any more
  await t.s.send(t.projectId, t.item.id);
  expect(t.s.notices()).toEqual([]);
  expect(t.s.reviews(t.projectId, t.item.id)[0]!.held).toBe(false);
  await t.ctx.fiber.dispose();
});

it("holds findings for the person when no conversation works the ticket", async () => {
  const t = await machine({ prefs: { autoHandBack: true } });
  // nobody works the ticket here, so the first ready engine reviews
  t.finds("writer", 2);
  const review = await t.s.review(t.projectId, t.item.id);
  await t.over(review.id);
  await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.held);
  expect(t.s.notices().map((notice) => notice.text)).toEqual([`The review of ${t.item.key} left 2 findings, and no session working the ticket could be told. They wait for you.`]);
  expect(t.s.comments(t.projectId, t.item.id).every((c) => c.sentAt === null)).toBe(true);
  t.s.release(t.projectId, t.item.id);
  expect(t.s.notices()).toEqual([]);
  await t.ctx.fiber.dispose();
});

it("reviews a delivered ticket by itself only where that is turned on, once per commit", async () => {
  const t = await machine({ status: "verifying" });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toEqual([]);

  t.setPrefs({ autoReview: true });
  await t.s.look(t.projectId);
  const [first] = t.s.reviews(t.projectId, t.item.id);
  expect(first).toMatchObject({ askedBy: "auto", engine: "writer" });
  await t.over(first!.id);
  // the same commit again: nothing
  await t.s.look(t.projectId);
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);

  // while an agent is at the ticket, its next commit is not reviewed yet
  const { session } = t.working("writer");
  t.ctx.codeLink.store.patchSession(t.projectId, session.id, { state: "running" });
  t.moveTo("c2");
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  t.ctx.codeLink.store.patchSession(t.projectId, session.id, { state: "ended" });
  await t.s.look(t.projectId);
  const reviews = t.s.reviews(t.projectId, t.item.id);
  expect(reviews).toHaveLength(2);
  expect(reviews[0]).toMatchObject({ askedBy: "auto", engine: "checker", heads: { [t.link.id]: { head: "c2", seen: "c2" } } });
  await t.over(reviews[0]!.id);
  await t.ctx.fiber.dispose();
});

it("reviews a delivered ticket by its own word first, and by this machine's where it has none", async () => {
  const t = await machine({ status: "verifying" });
  expect(t.s.ticketPrefs(t.projectId, t.item.id)).toEqual({ own: { autoReview: null, autoHandBack: null }, follows: { autoReview: false, autoHandBack: false }, machine: { autoReview: false, autoHandBack: false } });

  // off on this machine, on for this ticket
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: true });
  await t.s.look(t.projectId);
  const [first] = t.s.reviews(t.projectId, t.item.id);
  expect(first).toMatchObject({ askedBy: "auto" });
  await t.over(first!.id);

  // on on this machine, off for this ticket: its next commit waits for a person to ask
  t.setPrefs({ autoReview: true });
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: false });
  t.moveTo("c2");
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);

  // back to following this machine: the row goes, and the commit is reviewed
  expect(t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: null }).own).toEqual({ autoReview: null, autoHandBack: null });
  expect(t.dbFor(t.projectId).prepare("SELECT COUNT(*) AS n FROM plugin_changereview_prefs").get()).toEqual({ n: 0 });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(2);
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  await t.ctx.fiber.dispose();
});

it("hands findings on by the ticket's own word over this machine's", async () => {
  const t = await machine();
  t.working("writer");
  t.finds("checker", 1);
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoHandBack: true });
  const loud = await t.s.review(t.projectId, t.item.id);
  await t.over(loud.id);
  await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.handedAt !== null);
  expect(t.told.filter((told) => told.engine === "writer")).toHaveLength(1);

  t.setPrefs({ autoHandBack: true });
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoHandBack: false });
  const quiet = await t.s.review(t.projectId, t.item.id);
  await t.over(quiet.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ id: quiet.id, handedAt: null });
  expect(t.told.filter((told) => told.engine === "writer")).toHaveLength(1);
  expect(() => t.s.setTicketPrefs(t.projectId, "nope", { autoReview: true })).toThrow("unknown ticket nope");
  await t.ctx.fiber.dispose();
});

it("reviews a delivered ticket by its project's word where it has none of its own, over this machine's, and in that project only", async () => {
  const t = await machine({ status: "verifying" });
  const other = t.projects.create({ name: "Other" });
  const otherRepo = t.ctx.repos.create({ projectId: other.id, remote: "https://github.com/o/other" });
  const otherItem = t.items.create({ projectId: other.id, boardId: t.boards.defaultFor(other.id).id, title: "Other work", status: "verifying", workType: "coding", by: "human" });
  t.ctx.codeLink.store.upsertLink(other.id, { itemId: otherItem.id, repoId: otherRepo.id, branch: "ot-1/ticket" }, { source: "mcp", headSha: "c1" });
  expect(t.s.projectPrefs(t.projectId)).toEqual({ own: { autoReview: null, autoHandBack: null }, machine: { autoReview: false, autoHandBack: false } });

  // on for this project only
  expect(t.s.setProjectPrefs(t.projectId, { autoReview: true }).own).toEqual({ autoReview: true, autoHandBack: null });
  expect(t.s.ticketPrefs(t.projectId, t.item.id).follows).toEqual({ autoReview: true, autoHandBack: false });
  await t.s.look(t.projectId);
  await t.s.look(other.id);
  const [first] = t.s.reviews(t.projectId, t.item.id);
  expect(first).toMatchObject({ askedBy: "auto" });
  await t.over(first!.id);
  expect(t.s.reviews(other.id, otherItem.id)).toEqual([]);

  // a ticket's own word still goes first
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: false });
  t.moveTo("c2");
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: null });

  // off for this project, on on this machine: the project's word holds here, the machine's in the other
  t.s.setProjectPrefs(t.projectId, { autoReview: false });
  t.setPrefs({ autoReview: true });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  await t.s.look(other.id);
  expect(t.s.reviews(other.id, otherItem.id)).toHaveLength(1);
  await t.over(t.s.reviews(other.id, otherItem.id)[0]!.id);

  // back to following this machine: the row goes
  expect(t.s.setProjectPrefs(t.projectId, { autoReview: null }).own).toEqual({ autoReview: null, autoHandBack: null });
  expect(t.dbFor(t.projectId).prepare("SELECT COUNT(*) AS n FROM plugin_changereview_project_prefs").get()).toEqual({ n: 0 });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(2);
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  expect(() => t.s.setProjectPrefs(t.projectId, { autoReview: "yes" as never })).toThrow("on, off, or null");
  await t.ctx.fiber.dispose();
});

it("lets something going now speak for its tickets while it lasts, under each ticket's own word", async () => {
  const t = await machine({ status: "verifying" });
  t.working("writer");
  t.finds("checker", 1);
  let going = true;
  const off = t.s.runPrefs((projectId, itemId) => (going && projectId === t.projectId && itemId === t.item.id ? { autoReview: true, autoHandBack: true } : null));
  await t.s.look(t.projectId);
  const [first] = t.s.reviews(t.projectId, t.item.id);
  expect(first).toMatchObject({ askedBy: "auto" });
  await t.over(first!.id);
  await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.handedAt !== null);

  // once it is over, the ticket follows its project again
  going = false;
  t.moveTo("c2");
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);

  // the ticket's own word goes over it
  going = true;
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: false });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  t.s.setTicketPrefs(t.projectId, t.item.id, { autoReview: null });

  off();
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  await t.ctx.fiber.dispose();
});

it("reviews no ticket by itself that is not delivered", async () => {
  const t = await machine({ status: "doing", prefs: { autoReview: true } });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toEqual([]);
  expect(t.told).toEqual([]);
  await t.ctx.fiber.dispose();
});

it("starts no session after three rounds: the change then waits on the person", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true, autoHandBack: true } });
  t.working("writer");
  t.finds("checker", 1);
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    await t.s.look(t.projectId);
    await until(() => t.s.reviews(t.projectId, t.item.id).length === round);
    await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
    await until(() => t.s.reviews(t.projectId, t.item.id)[0]!.handedAt !== null);
    await until(() => t.told.filter((told) => told.engine === "writer").length === round);
    t.moveTo(`fix-${round}`);
  }
  const asked = t.told.length;
  await t.s.look(t.projectId);
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(MAX_ROUNDS);
  expect(t.told).toHaveLength(asked);
  expect(t.s.notices().map((notice) => notice.text)).toEqual([`${t.item.key}: the reviewer and the agent have gone 3 rounds. Its changes wait for you.`]);
  await t.ctx.fiber.dispose();
});

it("ends a review the app closed under, and reviews that commit no second time by itself", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true } });
  const thread = t.ctx.agent.newThread(t.projectId, "checker", null, { title: "Review" });
  t.dbFor(t.projectId)
    .prepare("INSERT INTO plugin_changereview_reviews (id, project_id, item_id, delivery, engine, same, thread_id, heads, asked_by, started_at) VALUES ('left', ?, ?, ?, 'checker', 0, ?, ?, 'auto', 1)")
    .run(t.projectId, t.item.id, t.link.delivery, thread.id, JSON.stringify({ [t.link.id]: { head: "c1", seen: "c1" } }));
  expect(t.s.reviews(t.projectId, t.item.id)[0]!.state).toBe("running");
  t.ctx.emit("db/opened", t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ state: "failed", findings: 0, error: "Tomrade closed before the review ended." });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(1);
  expect(t.told).toEqual([]);
  await t.ctx.fiber.dispose();
});

it("reviews as the project's role: its agents in its order, its instructions after the request", async () => {
  const t = await machine();
  t.working("writer");
  // without a word from the project, the built-in reviewer: another agent than the author's
  const plain = await t.s.reviewers(t.projectId, t.item.id);
  expect(plain).toMatchObject({ pick: "checker", role: REVIEWER, roles: [{ id: REVIEWER, title: "Reviewer" }] });

  // a role that names its agents is answered in its order, even by the author's own
  const security = t.ctx.roles.save(t.projectId, { title: "Security review", stage: "review", engines: ["blunt", "writer", "checker"], instructions: "Look for injection first." });
  const choices = await t.s.reviewers(t.projectId, t.item.id, security.id);
  expect(choices).toMatchObject({ pick: "writer", role: security.id });
  expect(choices.roles.map((role) => role.title)).toEqual(["Reviewer", "Security review"]);

  t.ctx.provide("inbox", { fromOutside: (item: { id: string }) => item.id === t.item.id } as never);
  const review = await t.s.review(t.projectId, t.item.id, { role: security.id });
  expect(review).toMatchObject({ engine: "writer", same: true, role: security.id, roleTitle: "Security review" });
  await t.over(review.id);
  const asked = t.told.at(-1)!;
  expect(asked).toMatchObject({ engine: "writer", mode: "plan" });
  expect(asked.text).toContain("</review-request>\n\n<role name=\"Security review\">");
  expect(asked.text).toContain("Look for injection first.");
  expect(asked.text).toContain("<ticket-description>");

  // a role of the other stage is no reviewer: the built-in one stands in
  const builder = t.ctx.roles.save(t.projectId, { title: "Builder", engines: ["writer"] });
  expect(await t.s.reviewers(t.projectId, t.item.id, builder.id)).toMatchObject({ pick: "checker", role: REVIEWER });
  // the role is gone: its review still stands, without its name
  t.ctx.roles.remove(t.projectId, security.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ role: security.id, roleTitle: null });
  await t.ctx.fiber.dispose();
});

it("starts no review as a role none of whose agents can review here, and with no other agent in their place", async () => {
  const t = await machine({ engines: ["writer", "checker", "blunt", "away"] });
  const role = t.ctx.roles.save(t.projectId, { title: "Strict", stage: "review", engines: ["blunt", "away", "elsewhere"] });
  expect((await t.s.reviewers(t.projectId, t.item.id, role.id)).pick).toBeNull();
  await expect(t.s.review(t.projectId, t.item.id, { role: role.id })).rejects.toThrow("No coding agent here can review: Blunt: it has no read-only mode · Away: not signed in · elsewhere: it is not installed here");
  expect(t.told).toEqual([]);
  // the person may still name one for this review
  const review = await t.s.review(t.projectId, t.item.id, { role: role.id, engine: "checker" });
  expect(review).toMatchObject({ engine: "checker", role: role.id });
  await t.over(review.id);
  await t.ctx.fiber.dispose();
});

it("reviews as before where the project has no roles plugin", async () => {
  const t = await machine({ roles: false });
  t.working("writer");
  expect(await t.s.reviewers(t.projectId, t.item.id)).toMatchObject({ pick: "checker", roles: [], role: null });
  const review = await t.s.review(t.projectId, t.item.id, { role: "anything" });
  expect(review).toMatchObject({ engine: "checker", role: null, roleTitle: null });
  await t.over(review.id);
  await t.ctx.fiber.dispose();
});

/** The reviewing engine reads the change and says what it came to: findings of one severity, none, or nothing at all. */
const reports = (t: Awaited<ReturnType<typeof machine>>, id: string, severities: ("info" | "warning" | "error")[] | null) =>
  t.scripts.set(id, async (input, io) => {
    if (input.input.kind !== "text" || !input.input.text.startsWith("<review-request") || !severities) return;
    await io.tools.execute("read_review_changes", { key: t.item.key });
    await io.tools.execute("submit_review_findings", { key: t.item.key, findings: severities.map((severity, i) => ({ ...t.draft({ line: i + 1, endLine: i + 1 }), severity })) });
  });

it("takes an empty list for a clean review, and says when a review ended without any", async () => {
  const t = await machine();
  t.working("writer");
  reports(t, "checker", null);
  const silent = await t.s.review(t.projectId, t.item.id);
  await t.over(silent.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ id: silent.id, state: "done", findings: 0, reported: false });
  expect(t.told.at(-1)!.text).toContain("call submit_review_findings once with an empty findings list");

  reports(t, "checker", []);
  const clean = await t.s.review(t.projectId, t.item.id);
  await t.over(clean.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ id: clean.id, state: "done", findings: 0, reported: true });

  reports(t, "checker", ["info"]);
  const found = await t.s.review(t.projectId, t.item.id);
  await t.over(found.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ id: found.id, findings: 1, reported: true });

  // outside a review Tomrade started, nothing to report is nothing to say
  await expect(t.ctx.tools.execute("submit_review_findings", { key: t.item.key, findings: [] }, { by: "ai:reviewer", projectId: t.projectId })).rejects.toThrow("no findings given");
  await t.ctx.fiber.dispose();
});

it("keeps a review from before this was asked as it was: neither reported nor not", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true } });
  const thread = t.ctx.agent.newThread(t.projectId, "checker", null, { title: "Review" });
  t.dbFor(t.projectId)
    .prepare("INSERT INTO plugin_changereview_reviews (id, project_id, item_id, delivery, engine, same, thread_id, heads, asked_by, state, findings, started_at) VALUES ('old', ?, ?, ?, 'checker', 0, ?, ?, 'auto', 'done', 0, 1)")
    .run(t.projectId, t.item.id, t.link.delivery, thread.id, JSON.stringify({ [t.link.id]: { head: "c1", seen: "c1" } }));
  expect(t.s.reviews(t.projectId, t.item.id)[0]!.reported).toBeNull();
  // shown as it always was, but nothing merges by itself on it
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "unfinished", why: "it ended without a report" });
  await t.ctx.fiber.dispose();
});

it("lets a merge nobody watches go only on a review of that very commit that said what it came to", async () => {
  const t = await machine({ status: "verifying" });
  const standing = (head: string | null = t.tip.sha) => t.s.standing(t.projectId, t.item.id, head);
  t.working("writer");
  expect(await standing()).toEqual({ state: "off" });

  t.setPrefs({ autoReview: true });
  expect(await standing()).toEqual({ state: "waiting" });
  let release = () => {};
  t.scripts.set("checker", () => new Promise<void>((resolve) => (release = resolve)));
  await t.s.look(t.projectId);
  await until(() => t.told.length === 1);
  expect(await standing()).toEqual({ state: "waiting" });
  release();
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  expect(await standing()).toEqual({ state: "unfinished", why: "it ended without a report" });

  const reviewed = async (severities: ("info" | "warning" | "error")[]) => {
    reports(t, "checker", severities);
    await t.s.look(t.projectId);
    await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  };
  t.moveTo("c2");
  expect(await standing()).toEqual({ state: "waiting" });
  await reviewed([]);
  expect(await standing()).toMatchObject({ state: "clear" });
  // where there is no pull request, the branch's tip here is what would merge
  expect(await standing(null)).toEqual({ state: "clear", head: "c2" });
  // the pull request is at a commit this machine does not have
  expect(await standing("elsewhere")).toEqual({ state: "unfinished", why: "the commit to merge is not the one here, so it was not read" });

  // a second look at the same commit that breaks off takes nothing from the first
  reports(t, "checker", null);
  await t.over((await t.s.review(t.projectId, t.item.id)).id);
  expect(await standing()).toMatchObject({ state: "clear" });

  t.moveTo("c3");
  await reviewed(["warning", "error", "error"]);
  expect(await standing()).toEqual({ state: "errors", errors: 2 });
  for (const comment of t.s.comments(t.projectId, t.item.id)) if (comment.finding?.severity === "error") t.s.edit(t.projectId, comment.id, { state: "resolved" });
  expect(await standing()).toMatchObject({ state: "clear" });

  // what an older commit's review found is for the newer one's to say
  t.moveTo("c4");
  await reviewed(["error"]);
  t.moveTo("c5");
  await reviewed(["warning"]);
  expect(await standing()).toMatchObject({ state: "clear" });
  await t.ctx.fiber.dispose();
});

it("holds such a merge while findings go to the ticket's agent and it works on them", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true, autoHandBack: true } });
  t.working("writer");
  reports(t, "checker", ["warning"]);
  let release = () => {};
  t.scripts.set("writer", () => new Promise<void>((resolve) => (release = resolve)));
  const seen: string[] = [];
  t.ctx.on("changeReview/changed", () => void t.s.standing(t.projectId, t.item.id, "c1").then((standing) => seen.push(standing.state)));
  await t.s.look(t.projectId);
  await until(() => t.told.some((told) => told.engine === "writer"));
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "waiting" });
  await settle();
  expect(new Set(seen)).toEqual(new Set(["waiting"]));
  release();
  await until(() => !t.ctx.agent.activeRuns().length);
  // it changed nothing: the review of that commit stands
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toMatchObject({ state: "clear" });
  await t.ctx.fiber.dispose();
});

it("stops waiting for a review that goes on failing to start, and lets the next ticket have its own", async () => {
  const t = await machine({ engines: ["blunt"], status: "verifying", prefs: { autoReview: true } });
  const clock = Date.now;
  let ahead = 0;
  const later = (minutes: number) => (ahead += minutes * 60_000);
  vi.spyOn(Date, "now").mockImplementation(() => clock() + ahead);
  const standing = () => t.s.standing(t.projectId, t.item.id, "c1");
  // a burst of looks is one moment's trouble, however many
  for (let i = 0; i < 3; i += 1) await t.s.look(t.projectId);
  expect(await standing()).toEqual({ state: "waiting" });
  // long ago is no reason either, and neither are two moments far apart
  later(30);
  expect(await standing()).toEqual({ state: "waiting" });
  await t.s.look(t.projectId);
  expect(await standing()).toEqual({ state: "waiting" });
  later(6);
  await t.s.look(t.projectId);
  later(6);
  await t.s.look(t.projectId);
  expect(await standing()).toEqual({ state: "unfinished", why: "No coding agent here can review: Blunt: it has no read-only mode" });
  // it went on for ten minutes, but that was half an hour ago
  later(30);
  expect(await standing()).toEqual({ state: "waiting" });
  // a newer commit is tried anew
  t.moveTo("c2");
  expect(await t.s.standing(t.projectId, t.item.id, "c2")).toEqual({ state: "waiting" });

  const second = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Second", status: "verifying", workType: "coding", by: "human" });
  t.ctx.codeLink.store.upsertLink(t.projectId, { itemId: second.id, repoId: t.repo.id, branch: "al-2/second" }, { source: "mcp", headSha: "c2" });
  const asked: string[] = [];
  const review = t.s.review.bind(t.s);
  t.s.review = (projectId, itemId, opts) => (asked.push(itemId), review(projectId, itemId, opts));
  await t.s.look(t.projectId);
  expect(asked.sort()).toEqual([t.item.id, second.id].sort());
  await t.ctx.fiber.dispose();
});

it("reviews a commit again when the app closed under its review and a merge waits on it", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true } });
  const thread = t.ctx.agent.newThread(t.projectId, "checker", null, { title: "Review" });
  t.dbFor(t.projectId)
    .prepare("INSERT INTO plugin_changereview_reviews (id, project_id, item_id, delivery, engine, same, thread_id, heads, asked_by, started_at) VALUES ('left', ?, ?, ?, 'checker', 0, ?, ?, 'auto', 1)")
    .run(t.projectId, t.item.id, t.link.delivery, thread.id, JSON.stringify({ [t.link.id]: { head: "c1", seen: "c1" } }));
  t.ctx.emit("db/opened", t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ state: "failed", interrupted: true });
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "waiting" });
  reports(t, "writer", []);
  await t.s.look(t.projectId);
  const [again] = t.s.reviews(t.projectId, t.item.id);
  expect(again!.id).not.toBe("left");
  await t.over(again!.id);
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toMatchObject({ state: "clear" });
  await t.ctx.fiber.dispose();
});

it("does not let a review speak for a commit when its branch was elsewhere at one of its reads", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true } });
  const read = (input: TurnInput, io: TurnIO) => (input.input.kind === "text" && input.input.text.startsWith("<review-request") ? io.tools.execute("read_review_changes", { key: t.item.key }) : null);
  t.scripts.set("writer", async (input, io) => {
    t.tip.sha = "harmless";
    await read(input, io);
    t.tip.sha = "c1";
    await io.tools.execute("submit_review_findings", { key: t.item.key, findings: [] });
  });
  await t.s.look(t.projectId);
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  expect(t.s.reviews(t.projectId, t.item.id)[0]).toMatchObject({ reported: true, heads: { [t.link.id]: { head: "c1", strayed: true } } });
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "waiting" });

  // read again, where it stands still
  t.scripts.set("writer", async (input, io) => {
    await read(input, io);
    await io.tools.execute("submit_review_findings", { key: t.item.key, findings: [] });
  });
  await t.s.look(t.projectId);
  expect(t.s.reviews(t.projectId, t.item.id)).toHaveLength(2);
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "clear", head: "c1" });
  await t.ctx.fiber.dispose();
});

it("says a review waits behind another ticket's", async () => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true } });
  const second = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Second", status: "verifying", workType: "coding", by: "human" });
  t.ctx.codeLink.store.upsertLink(t.projectId, { itemId: second.id, repoId: t.repo.id, branch: "al-2/second" }, { source: "mcp", headSha: "c1" });
  let release = () => {};
  t.scripts.set("writer", () => new Promise<void>((resolve) => (release = resolve)));
  const first = await t.s.review(t.projectId, t.item.id);
  await until(() => t.told.length === 1);
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "waiting" });
  expect(await t.s.standing(t.projectId, second.id, "c1")).toEqual({ state: "waiting", queued: true });
  release();
  await t.over(first.id);
  await t.ctx.fiber.dispose();
});

it.each([
  ["read nothing", {}, null],
  ["asked for a file the change does not have", {}, { path: "no/such.ts" }],
  ["was shown an empty change", { nothingShown: true }, {}]
])("takes no word of a review that %s", async (_what, opts, read) => {
  const t = await machine({ status: "verifying", prefs: { autoReview: true }, ...opts });
  t.scripts.set("writer", async (_input, io) => {
    if (read) await io.tools.execute("read_review_changes", { key: t.item.key, ...read });
    await io.tools.execute("submit_review_findings", { key: t.item.key, findings: [] });
  });
  await t.s.look(t.projectId);
  await t.over(t.s.reviews(t.projectId, t.item.id)[0]!.id);
  expect(await t.s.standing(t.projectId, t.item.id, "c1")).toEqual({ state: "unfinished", why: "it reported without reading the change" });
  await t.ctx.fiber.dispose();
});
