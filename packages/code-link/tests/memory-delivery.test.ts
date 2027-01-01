/**
 * What a coding agent reads of the project's memory on every way it can start or connect, word for word: a ticket in
 * a terminal, in the app and from another person; a conversation taken to a terminal; a session of the person's own
 * over MCP. What an outlet leaves out is pinned as well, so a rewrite of what is behind them can be held to all of it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Context } from "cordis";
import { Agent, RULES_INSTRUCTIONS_MAX, type Engine, type TurnInput } from "@tomradex/agent";
import { CodeLink, HANDOFF_PROMPT, sessionContext } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Herdr } from "@tomradex/herdr";
import { Mcp } from "@tomradex/mcp";
import { personalOf } from "@tomradex/memory";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { disposeFresh, FakeHerdr, fresh, herdrUnsupported, memoryOutline, mentions, REMEMBERED, setRules, settle, spawnBudget } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const { rules, prose, brief, decisions } = REMEMBERED;
const LIMIT = spawnBudget(30_000);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-memory-outlets-"));
// The contexts first: Windows will not delete the database files they still hold.
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});
let n = 0;

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

/** A repository with no remote, so nothing here reaches for a network. */
function localRepo(): string {
  const folder = path.join(root, `repo-${n++}`);
  fs.mkdirSync(folder);
  git(["init", "-q", "-b", "main"], folder);
  git(["config", "user.email", "dev@localhost"], folder);
  git(["config", "user.name", "Dev"], folder);
  fs.writeFileSync(path.join(folder, "package.json"), '{ "name": "app" }\n');
  fs.writeFileSync(path.join(folder, "CLAUDE.md"), "# App\n");
  git(["add", "-A"], folder);
  git(["commit", "-q", "-m", "initial"], folder);
  return folder;
}

async function machine() {
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const turns: TurnInput[] = [];
  const engine: Engine = {
    id: "fake-code", title: "Fake coding agent", author: "ai:fake-code", capabilities: ["backlog", "code", "general"],
    available: async () => ({ ok: true }),
    async turn(input) {
      turns.push(input);
      return { stop: "end", resume: `session-of-${input.threadId}` };
    }
  };
  const bag = await fresh({
    hubDir,
    plugins: [
      Tools,
      [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount,
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      Repos, Contributions, Agent,
      { name: "fake-code-engine", inject: ["agent"], apply: (ctx: Context) => void ctx.agent.engine(engine) },
      [Mcp, { port: 0 }],
      [CodeLink, { scanMs: 0, defaultsPath: path.join(hubDir, "code-link.json") }]
    ]
  });
  onTestFinished(async () => {
    await expect.poll(() => bag.ctx.agent.activeRuns()).toEqual([]);
    await bag.ctx.fiber.dispose();
  });
  await settle();
  await bag.ctx.storage.ready;
  const { ctx } = bag;
  // No terminal opens under a test: what would be typed into one is read from the session's folder.
  ctx.settings.set({ ...ctx.settings.get(), codeLink: { ...ctx.settings.get().codeLink, terminal: "none" } } as never);
  const projectId = bag.project.id;
  const checkout = localRepo();
  const repo = ctx.repos.create({ projectId, remote: checkout });
  bag.boards.update(projectId, bag.board.id, { repoId: repo.id });
  await ctx.repos.setCheckout(repo.remote, checkout);
  ctx.codeLink.pulls = async () => null;
  const ticket = (title: string) => bag.items.create({ projectId, boardId: bag.board.id, title, workType: "coding", status: "todo", by: "human" });
  const tool = (name: string, args: Record<string, unknown> = {}) => ctx.tools.execute(name, args, { by: "ai:test", projectId, connection: "terminal" } as never);
  const remember = async (kept: { rules?: string; brief?: boolean; decisions?: boolean }) => {
    if (kept.rules) await setRules(ctx, projectId, kept.rules);
    // Always one, or a first look at the repository starts by itself.
    ctx.agent.store.setBrief(projectId, kept.brief ? brief : "x");
    if (kept.decisions) for (const decision of decisions) await tool("record_decision", { userSaid: "yes", ...decision });
  };
  /** The file a terminal agent reads first. */
  const promptOf = (sessionId: string) => fs.readFileSync(path.join(ctx.codeLink.sessionDir(sessionId), "prompt.md"), "utf8");
  const start = async (itemId: string, opts: Record<string, unknown>) => {
    const started = await ctx.codeLink.start(projectId, itemId, opts as never);
    if (!started.ok) throw new Error(started.message);
    return started;
  };
  const connect = async (url: string, headers: Record<string, string> = {}) => {
    const client = new Client({ name: "cli", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
    onTestFinished(() => client.close());
    return client;
  };
  return { ...bag, agent: ctx.agent, codeLink: ctx.codeLink, projectId, repo, checkout, turns, ticket, tool, remember, promptOf, start, connect };
}

it("tells a ticket in a terminal that no decision is on record, and nothing of rules or a brief", async () => {
  const t = await machine();
  await t.remember({});
  const started = await t.start(t.ticket("Add a cart").id, { mode: "terminal" });
  expect(memoryOutline(t.promptOf(started.sessionId))).toMatchInlineSnapshot(`
    "· Implement TOM-…

    · Before anything else, call the…
    · Language: the person reads Tomrade…
    · Follow the playbook first: open_playbook…
    · Ticket:…
    · …
    · Repository: repo-…
    · Read CLAUDE.md or AGENTS.md before…
    No decisions are on record yet: a cross-cutting choice (state management, routing, persistence, deployment shape) is asked about, then recorded with record_decision, never made silently.
    · Conventions:…
    · - this run owns exactly…
    · - use neighboring tickets only…
    · - before the first edit,…
    · - if required work belongs…
    · - every commit message names…
    · - this repository has no…
    · - call note_progress with one…
    · - do not mark the…"
  `);
}, LIMIT);

it("tells a ticket in a terminal the accepted decisions by title, then the rules last; the brief is left out", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const item = t.ticket("Add a cart");
  const started = await t.start(item.id, { mode: "terminal", message: "Start with the total." });
  expect(memoryOutline(t.promptOf(started.sessionId))).toMatchInlineSnapshot(`
    "· Implement TOM-…

    · Before anything else, call the…
    · Language: the person reads Tomrade…
    · Follow the playbook first: open_playbook…
    · Ticket:…
    · …
    · Repository: repo-…
    · Read CLAUDE.md or AGENTS.md before…
    Decisions on record (list_decisions has the details): 0002 Routing by file [routing, links]; 0004 State: stores [state management]. Anything cross-cutting outside these: ask, then record_decision.
    Proposed, and not agreed on by the user yet: 0003 “Deploy to the edge”. These settle nothing; ask before you build on one.
    · Conventions:…
    · - this run owns exactly…
    · - use neighboring tickets only…
    · - before the first edit,…
    · - if required work belongs…
    · - every commit message names…
    · - this repository has no…
    · - call note_progress with one…
    · - do not mark the…

    · Start with the total.…

    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome"
  `);
  // Gone on with, it hears the rules again and nothing of decisions.
  const again = await t.start(item.id, { mode: "terminal" });
  expect(again).toMatchObject({ continued: true });
  expect(memoryOutline(t.promptOf(again.sessionId))).toMatchInlineSnapshot(`
    "· Continue TOM-…

    · Before anything else, call the…
    · Language: the person reads Tomrade…
    · Ticket:…
    · …
    · Branch: +…
    · Check the working tree and…
    · Conventions:…
    · - this run owns exactly…
    · - use neighboring tickets only…
    · - before the first edit,…
    · - if required work belongs…
    · - every commit message names…
    · - this repository has no…
    · - call note_progress with one…
    · - do not mark the…

    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome"
  `);
}, LIMIT);

it("hands a terminal rules in prose, and rules past what a connection would carry, in full", async () => {
  const t = await machine();
  await t.remember({ rules: prose });
  const tail = (sessionId: string) => t.promptOf(sessionId).split("Project rules — ")[1]!.split("\n").slice(1).join("\n");
  expect(tail((await t.start(t.ticket("One").id, { mode: "terminal" })).sessionId)).toBe(prose);
  const long = Array.from({ length: 60 }, (_, i) => `- Rule number ${i} about how to work here`).join("\n");
  expect(long.length).toBeGreaterThan(RULES_INSTRUCTIONS_MAX);
  await setRules(t.ctx, t.projectId, long);
  expect(tail((await t.start(t.ticket("Two").id, { mode: "terminal" })).sessionId)).toBe(long);
}, LIMIT);

it("tells a ticket run in the app the decisions in its first message, and the rules and the brief beside it", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const item = t.ticket("Add a cart");
  await t.start(item.id, { mode: "run" });
  await expect.poll(() => t.turns.length).toBe(1);
  const [turn] = t.turns;
  expect({ rules: turn!.rules, brief: turn!.brief }).toEqual({ rules, brief });
  const said = (turn!.input as { text: string }).text;
  expect(mentions(said)).toEqual(["decisions"]);
  expect(memoryOutline(said)).toMatchInlineSnapshot(`
    "· Implement TOM-…
    · Language: the person reads Tomrade…
    · Follow the playbook first: open_playbook…
    · Ticket:…
    · …
    · Repository: repo-…
    · Read CLAUDE.md or AGENTS.md before…
    Decisions on record (list_decisions has the details): 0002 Routing by file [routing, links]; 0004 State: stores [state management]. Anything cross-cutting outside these: ask, then record_decision.
    Proposed, and not agreed on by the user yet: 0003 “Deploy to the edge”. These settle nothing; ask before you build on one.
    · Conventions:…
    · - this run owns exactly…
    · - use neighboring tickets only…
    · - before the first edit,…
    · - if required work belongs…
    · - every commit message names…
    · - this repository has no…
    · - call note_progress with one…
    · - do not mark the…"
  `);
  // Gone on with, its message says nothing of the memory: the rules and the brief are beside it again.
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  await t.start(item.id, { mode: "run", message: "And the total." });
  await expect.poll(() => t.turns.length).toBe(2);
  expect(mentions((t.turns[1]!.input as { text: string }).text)).toEqual([]);
  expect({ rules: t.turns[1]!.rules, brief: t.turns[1]!.brief }).toEqual({ rules, brief });
}, LIMIT);

it("tells a ticket another person sent here the same as one of this person's own", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  // As the dispatch queue starts one: always in the app, and told by its source whose it is.
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  const sent = { remember: false, overheard: true, engine: "fake-code", source: { dispatch: "d1", device: "laptop", from: "someone@example.test" } };
  for (const opts of [{}, sent]) await t.start(t.ticket("Add a cart").id, { mode: "run", ...opts });
  await expect.poll(() => t.turns.length).toBe(2);
  const [own, theirs] = t.turns.map((turn) => ({ rules: turn.rules, brief: turn.brief, said: memoryOutline((turn.input as { text: string }).text) }));
  expect(own).toMatchObject({ rules, brief });
  expect(theirs).toEqual(own);
  expect(t.turns.map((turn) => !!turn.personal?.includes("Always answer in Chinese."))).toEqual([true, false]);
}, LIMIT);

it.skipIf(herdrUnsupported)("tells a conversation taken to a terminal nothing of the memory: its session was resumed", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const fake = new FakeHerdr();
  onTestFinished(() => fake.close());
  await t.ctx.plugin(Herdr, { reconnectMs: 30, socket: fake.socket, bin: fake.bin });
  await settle();
  t.ctx.settings.set({ ...t.ctx.settings.get(), codeLink: { ...t.ctx.settings.get().codeLink, terminal: "auto" } } as never);
  const thread = t.agent.newThread(t.projectId, "fake-code", null, { title: "Chat" });
  const { runId } = t.agent.send(t.projectId, thread.id, { kind: "text", text: "hi" });
  await expect.poll(() => t.agent.store.run(t.projectId, runId)?.status).toBe("done");
  const moved = await t.codeLink.toTerminal(t.projectId, thread.id);
  if (!moved.ok) throw new Error(moved.message);
  expect(t.promptOf(moved.sessionId)).toBe(HANDOFF_PROMPT);
  expect(mentions(HANDOFF_PROMPT)).toEqual([]);
}, LIMIT);

it("hands a session of the person's own the rules first as it connects, or where to read them once they are long", async () => {
  const t = await machine();
  await t.remember({ brief: true, decisions: true });
  const instructions = async () => (await t.connect(t.ctx.mcp.urlFor(t.projectId)!)).getInstructions()!;
  const opening = async () => memoryOutline(await instructions());
  expect(mentions(await instructions())).toEqual([]);
  const none = await opening();
  await setRules(t.ctx, t.projectId, rules);
  expect(mentions(await instructions())).toEqual(["rules"]);
  const told = await opening();
  expect(told.endsWith(`\n\n${none}`)).toBe(true);
  expect(told.slice(0, -none.length)).toMatchInlineSnapshot(`
    "Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome
    They can change while you work; get_project_rules reads them again.

    "
  `);
  await setRules(t.ctx, t.projectId, Array.from({ length: 60 }, (_, i) => `- Rule number ${i} about how to work here`).join("\n"));
  const long = await opening();
  expect(long.slice(0, -none.length)).toMatchInlineSnapshot(`
    "This project has rules the person set for every agent working in it: call get_project_rules before you start and follow them throughout.

    "
  `);
}, LIMIT);

it("hands a connection that names no project, and one of a session Tomrade started, nothing of the memory", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const unbound = (await t.connect(t.ctx.mcp.url!)).getInstructions()!;
  expect(mentions(unbound)).toEqual([]);
  const started = await t.start(t.ticket("Add a cart").id, { mode: "terminal" });
  const config = JSON.parse(fs.readFileSync(path.join(t.codeLink.sessionDir(started.sessionId), "mcp.json"), "utf8")) as { mcpServers: { tomrade: { url: string; headers: Record<string, string> } } };
  const { url, headers } = config.mcpServers.tomrade;
  expect((await t.connect(url, headers)).getInstructions()).toBeUndefined();
}, LIMIT);

it("tells the person's own rules to whoever connects by itself, project or none, and a terminal it starts only where they are", async () => {
  const t = await machine();
  const says = "Always answer in Chinese.";
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: says, projects: null });
  for (const url of [t.ctx.mcp.urlFor(t.projectId)!, t.ctx.mcp.url!]) expect((await t.connect(url)).getInstructions()).toContain(says);
  const mine = await t.start(t.ticket("Add a cart").id, { mode: "terminal" });
  const pointer = "The user has rules of their own";
  expect(t.promptOf(mine.sessionId)).toContain(pointer);
  // What it is started with is there for others who use this computer to read.
  expect(t.promptOf(mine.sessionId)).not.toContain(says);
  const theirs = await t.start(t.ticket("Add a till").id, { mode: "terminal", overheard: true });
  expect(t.promptOf(theirs.sessionId)).not.toContain(pointer);
  const general = (title: string) => t.ctx.items.create({ projectId: t.projectId, boardId: t.board.id, title, workType: "general", status: "todo", by: "human" });
  for (const [overheard, told] of [[false, true], [true, false]] as const) {
    const started = await t.start(general(`Write a menu ${overheard}`).id, { mode: "terminal", overheard });
    expect(t.promptOf(started.sessionId).includes(pointer)).toBe(told);
  }
}, LIMIT);

it("tells a session of the person's own the decisions and the lessons in its opening hook, and only what is new as it claims a ticket", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const leave = (title: string, thread: string) => t.ctx.memory.remember({ kind: "lesson", projectId: t.projectId, input: { title, body: title, from: "found" } }, { by: "ai:x", via: "remember", run: { id: "r", projectId: t.projectId, threadId: thread } });
  await leave("Start redis first", "t1");
  const answer = await fetch(t.ctx.mcp.eventUrl!, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hook_event_name: "SessionStart", session_id: "cli-1", cwd: t.checkout }) });
  const heard = JSON.stringify(await answer.json());
  expect(heard).toContain("Tomrade follows this session");
  const client = await t.connect(t.ctx.mcp.urlFor(t.projectId)!);
  const claimed = await client.callTool({ name: "claim_ticket", arguments: { key: t.ticket("Add a cart").key } });
  const result = JSON.parse((claimed.content as { text: string }[])[0]!.text) as Record<string, unknown>;
  expect(Object.keys(result).sort()).toMatchInlineSnapshot(`
    [
      "blockedBy",
      "body",
      "branch",
      "conventions",
      "key",
      "repository",
      "status",
      "title",
      "tracking",
    ]
  `);
  // Its rules come with the connection.
  expect(mentions(heard)).toEqual(["decisions"]);
  expect(heard).toContain("(unconfirmed) “Start redis first”");
  const read = await client.callTool({ name: "get_project_rules", arguments: {} });
  expect(JSON.parse((read.content as { text: string }[])[0]!.text)).toEqual({ rules });
}, LIMIT);

it("tells a session that Tomrade opened on the person's own words what its agent does not take as it opens", async () => {
  const t = await machine();
  const run = { id: "r", projectId: t.projectId, threadId: "t1" };
  await t.remember({});
  await t.ctx.memory.remember({ kind: "lesson", projectId: t.projectId, input: { title: "Start redis first", body: "The tests hang.", from: "found" } }, { by: "ai:x", via: "remember", run });
  const store = t.codeLink.store;
  const read = store.session.bind(store);
  for (const [agent, opens] of [["claude-code", true], ["pi", false]] as const) {
    const started = await t.codeLink.startLoose(t.projectId, { engine: "fake-code", prompt: "Tidy up" });
    if (!started.ok) throw new Error(started.message);
    const { sessionId } = started;
    // The engine is a stand-in: its session is read as one of this agent's.
    store.session = (projectId, id) => { const s = read(projectId, id); return s && id === sessionId ? { ...s, agent } : s; };
    const opened = JSON.stringify(await t.codeLink["sessions"].hook(t.projectId, sessionId, { hook_event_name: "SessionStart", session_id: `own-${agent}`, cwd: t.checkout }, true));
    const claimed = JSON.stringify(await sessionContext.run({ projectId: t.projectId, sessionId }, () => t.tool("claim_ticket", { key: t.ticket("Add a cart").key })));
    expect([agent, t.promptOf(sessionId), opened, claimed].map((text) => text.includes("Start redis first"))).toEqual([false, false, opens, !opens]);
  }
}, LIMIT);

it("tells the person's own in an opening hook only where nobody else hears the conversation, and notes that it did", async () => {
  const t = await machine();
  const says = "Lives in Lisbon.";
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  const connected = async () => (await t.connect(t.ctx.mcp.urlFor(t.projectId)!)).getInstructions()!.includes("Always answer in Chinese.");
  const hook = async (session: string, event: string) => {
    const answer = await fetch(t.ctx.mcp.eventUrl!, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hook_event_name: event, session_id: session, cwd: t.checkout, ...(event === "UserPromptSubmit" ? { prompt: "go on" } : {}) }) });
    return JSON.stringify(await answer.json());
  };
  const opens = async (session: string) => (await hook(session, "SessionStart")).includes(says);
  const threadOf = (session: string) => {
    const thread = t.agent.newThread(t.projectId, "fake-code");
    t.agent.store.setExternal(t.projectId, thread.id, "fake-code", session);
    return thread.id;
  };
  // Its rules came with its connection.
  expect([await opens("cli-ruled"), await connected()]).toEqual([false, true]);
  expect(t.agent.heard.told(t.projectId, threadOf("cli-ruled"))).toBe(true);
  await personalOf(t.ctx).save(null, null, { kind: "fact", text: says, projects: null });
  expect(await opens("cli-own")).toBe(true);
  // A conversation in Tomrade that goes on with it later knows what it was told.
  expect(t.agent.heard.told(t.projectId, threadOf("cli-own"))).toBe(true);
  t.agent.store.setOverheard(t.projectId, threadOf("cli-group"));
  expect(await opens("cli-group")).toBe(false);
  // While one others hear is at work here, a session nothing names yet may be that one's.
  const group = t.agent.newThread(t.projectId, "fake-code");
  t.agent.store.setOverheard(t.projectId, group.id);
  const active = t.agent.activeRuns.bind(t.agent);
  t.agent.activeRuns = () => [{ run: { id: "r" }, thread: t.agent.store.thread(t.projectId, group.id)! }] as never;
  const during = [await opens("cli-new"), await connected()];
  t.agent.activeRuns = active;
  expect(during).toEqual([false, false]);
  // The agent of the one others hear still works in its terminal.
  expect(await opens("cli-beside")).toBe(false);
  expect(await hook("cli-beside", "UserPromptSubmit")).not.toContain(says);
  await hook("cli-group", "Stop");
  expect(await opens("cli-after")).toBe(true);
  // What was held back comes with the next prompt, once.
  const later = await hook("cli-beside", "UserPromptSubmit");
  for (const own of [says, "Always answer in Chinese."]) expect(later).toContain(own);
  expect(t.agent.heard.told(t.projectId, threadOf("cli-beside"))).toBe(true);
  expect(await hook("cli-beside", "UserPromptSubmit")).not.toContain(says);
}, LIMIT);

it("starts work for others in a conversation of its own where the ticket's knows the person's own, on the same branch", async () => {
  const t = await machine();
  await t.remember({});
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  const idle = () => expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const general = t.ctx.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Write a menu", workType: "general", status: "todo", by: "human" });
  for (const item of [t.ticket("Add a cart"), general]) {
    const mine = await t.start(item.id, { mode: "run", engine: "fake-code" });
    await idle();
    expect(t.agent.heard.told(t.projectId, mine.threadId)).toBe(true);
    const theirs = await t.start(item.id, { mode: "run", overheard: true, engine: "fake-code", message: "Do more" });
    await idle();
    expect([theirs.threadId === mine.threadId, theirs.continued, theirs.branch]).toEqual([false, false, mine.branch]);
    // A guest's goes on there, as it knows nothing; and nothing of the person's own is told it.
    const guest = await t.start(item.id, { mode: "run", unpaired: true, engine: "fake-code", message: "And more" });
    await idle();
    expect(guest.threadId).toBe(theirs.threadId);
    expect(t.agent.heard.told(t.projectId, theirs.threadId)).toBe(false);
    // And the person's next start goes on in the one that knows them.
    const again = await t.start(item.id, { mode: "run", engine: "fake-code" });
    await idle();
    expect(again.threadId).toBe(mine.threadId);
  }
}, LIMIT);

it("has work for others go on in the same worktree, as freely as before, and one of the two at a time", async () => {
  const t = await machine();
  await t.remember({});
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  const engine = t.agent.engineOf("fake-code")!;
  Object.assign(engine, { permissionModes: { default: "bypassPermissions", choices: ["plan", "default", "bypassPermissions"].map((value) => ({ value, label: value })) } });
  const idle = () => expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const general = t.ctx.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Write a menu", workType: "general", status: "todo", by: "human" });
  for (const [item, by] of [[t.ticket("Add a cart"), { overheard: true, keep: true }], [t.ticket("Add a till"), { guest: true, unpaired: true }], [general, { overheard: true, keep: true }]] as const) {
    const mine = await t.start(item.id, { mode: "run", engine: "fake-code" });
    await idle();
    // Neither added nor committed: work in progress.
    fs.writeFileSync(path.join(mine.cwd, "cart.ts"), "export {};\n");
    t.agent.setPermissionMode(t.projectId, mine.threadId!, "plan");
    t.agent.setOptions(t.projectId, mine.threadId!, { model: "small" });
    const theirs = await t.start(item.id, { mode: "run", message: "Do more", ...by });
    await idle();
    expect([theirs.threadId === mine.threadId, theirs.cwd, fs.existsSync(path.join(theirs.cwd, "cart.ts"))]).toEqual([false, mine.cwd, true]);
    expect(t.agent.store.thread(t.projectId, theirs.threadId!)).toMatchObject({ permissionMode: "plan", options: { model: "small" } });
    if (item !== general) expect(git(["rev-parse", "--abbrev-ref", "HEAD"], mine.cwd)).toBe(mine.branch);
    const turn = engine.turn;
    let over = () => {};
    engine.turn = async () => { await new Promise<void>((done) => { over = done; }); return { stop: "end" }; };
    t.agent.send(t.projectId, theirs.threadId!, { kind: "text", text: "go on" }, { requestId: `on:${item.id}`, source: { overheard: "true" } });
    expect(() => t.agent.send(t.projectId, mine.threadId!, { kind: "text", text: "and me" })).toThrow(/same folder/);
    const both = await t.codeLink.start(t.projectId, item.id, { mode: "run" }).catch((error: Error) => ({ ok: false, message: error.message }));
    expect(both).toMatchObject({ ok: false, message: expect.stringMatching(/same folder|already working/) });
    over();
    engine.turn = turn;
    await idle();
    // The worktree is the ticket's still, with both of its conversations.
    if (item !== general) expect((await t.codeLink.worktreesOf(t.projectId)).find((tree) => tree.threadId === mine.threadId)).toMatchObject({ owner: "ticket", tickets: [{ id: item.id }] });
  }
}, LIMIT);

it("says whether others hear a call, by its run, by its session, and by what is at work where nothing names it", async () => {
  const t = await machine();
  const inv = (more: Record<string, unknown>) => ({ by: "ai:x", via: "start_night_shift", ...more }) as never;
  const [alone, group] = [t.agent.newThread(t.projectId, "fake-code"), t.agent.newThread(t.projectId, "fake-code")];
  t.agent.store.setOverheard(t.projectId, group.id);
  const runIn = (threadId: string) => inv({ run: { id: "r", projectId: t.projectId, threadId } });
  expect([alone, group].map(({ id }) => t.codeLink.heardByOthers(t.projectId, runIn(id)))).toEqual([false, true]);
  await personalOf(t.ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  const reads = async () => JSON.stringify(await t.ctx.tools.execute("get_project_rules", {}, { by: "ai:x", projectId: t.projectId, connection: "nobody" } as never)).includes("Chinese");
  expect([t.codeLink.heardByOthers(t.projectId, inv({ connection: "nobody" })), await reads()]).toEqual([false, true]);
  const release = t.agent.heard.atWork(() => [{ projectId: t.projectId, id: group.id }]);
  expect([t.codeLink.heardByOthers(t.projectId, inv({ connection: "nobody" })), await reads()]).toEqual([true, false]);
  release();
}, LIMIT);

it("counts a terminal as at work through what the person allowed it, and tells nothing beside the words of somebody else", async () => {
  const t = await machine();
  const says = "Lives in Lisbon.";
  await personalOf(t.ctx).save(null, null, { kind: "fact", text: says, projects: null });
  const hook = async (session: string, event: string, more: Record<string, unknown> = {}) => {
    const answer = await fetch(t.ctx.mcp.eventUrl!, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hook_event_name: event, session_id: session, cwd: t.checkout, ...more }) });
    return JSON.stringify(await answer.json()).includes(says);
  };
  const thread = t.agent.newThread(t.projectId, "fake-code");
  t.agent.store.setExternal(t.projectId, thread.id, "fake-code", "cli-group");
  t.agent.store.setOverheard(t.projectId, thread.id);
  await hook("cli-group", "SessionStart");
  await hook("cli-group", "UserPromptSubmit", { prompt: "go" });
  const command = { tool_name: "Bash", tool_input: { command: "claude -p hi" } };
  for (const event of ["PreToolUse", "PermissionRequest"]) {
    await hook("cli-group", event, command);
    expect(await hook(`nested-${event}`, "SessionStart")).toBe(false);
  }
  await hook("cli-group", "Stop");
  // One held back would be told beside its next prompt, were that not somebody else's.
  const row = t.codeLink.store.sessions(t.projectId, { live: true }).find((s) => s.externalId === "nested-PreToolUse")!;
  t.agent.heard.joinSession(t.projectId, row);
  expect([await hook("nested-PreToolUse", "UserPromptSubmit", { prompt: "Message from mate" }), await hook("nested-PermissionRequest", "UserPromptSubmit", { prompt: "go on" })]).toEqual([false, true]);
}, LIMIT);

it("records decisions as numbered notes, and lists them with where each stands", async () => {
  const t = await machine();
  const dated = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/\d{4}-\d\d-\d\d/g, "<day>")) as unknown;
  expect(await t.tool("list_decisions")).toEqual({ decisions: [] });
  const dir = path.join(t.ctx.storage.artifactDirFor(t.projectId)!, "docs", "decisions");
  const written = [];
  const note = (name: string) => fs.readFileSync(path.join(dir, name), "utf8").replace(/\d{4}-\d\d-\d\d/g, "<day>");
  let first = "";
  for (const decision of decisions) {
    written.push((await t.tool("record_decision", { userSaid: "yes", ...decision })) as { path: string });
    first ||= note("0001-state-signals.md");
  }
  expect(written.map((w) => path.dirname(w.path))).toEqual(decisions.map(() => dir));
  expect(dated(written.map(({ path: file, ...rest }) => ({ ...rest, file: path.basename(file) })))).toMatchInlineSnapshot(`
    [
      {
        "areas": [
          "state management",
        ],
        "date": "<day>",
        "file": "0001-state-signals.md",
        "id": "0001",
        "status": "accepted",
        "title": "State: signals",
      },
      {
        "areas": [
          "routing",
          "links",
        ],
        "date": "<day>",
        "file": "0002-routing-by-file.md",
        "id": "0002",
        "status": "accepted",
        "title": "Routing by file",
      },
      {
        "areas": [],
        "date": "<day>",
        "file": "0003-deploy-to-the-edge.md",
        "id": "0003",
        "status": "proposed",
        "title": "Deploy to the edge",
      },
      {
        "areas": [
          "state management",
        ],
        "date": "<day>",
        "file": "0004-state-stores.md",
        "id": "0004",
        "status": "accepted",
        "title": "State: stores",
      },
    ]
  `);
  expect(dated(await t.tool("list_decisions", { area: "state" }))).toMatchInlineSnapshot(`
    {
      "area": "state",
      "covered": true,
      "decisions": [
        {
          "areas": [
            "state management",
          ],
          "date": "<day>",
          "id": "0001",
          "status": "superseded",
          "title": "State: signals",
        },
        {
          "areas": [
            "routing",
            "links",
          ],
          "date": "<day>",
          "id": "0002",
          "status": "accepted",
          "title": "Routing by file",
        },
        {
          "areas": [],
          "date": "<day>",
          "id": "0003",
          "status": "proposed",
          "title": "Deploy to the edge",
        },
        {
          "areas": [
            "state management",
          ],
          "date": "<day>",
          "id": "0004",
          "status": "accepted",
          "title": "State: stores",
        },
      ],
    }
  `);
  expect(await t.tool("list_decisions", { area: "deployment" })).toMatchObject({ area: "deployment", covered: false });
  expect(note("0002-routing-by-file.md")).toMatchInlineSnapshot(`
    "---
    title: "Routing by file"
    status: accepted
    date: <day>
    areas: ["routing","links"]
    ---

    # Routing by file

    ## Context

    Deep links.

    ## Decision

    File routes.

    ## Alternatives considered

    A route table

    ## Consequences

    Folders name the URLs
    "
  `);
  // The one replaced changes only its status; what replaced it names it.
  expect(first).toContain("\nstatus: accepted\n");
  expect(note("0001-state-signals.md")).toBe(first.replace("\nstatus: accepted\n", "\nstatus: superseded\n"));
  expect(note("0004-state-stores.md").split("\n").slice(0, 7)).toMatchInlineSnapshot(`
    [
      "---",
      "title: "State: stores"",
      "status: accepted",
      "date: <day>",
      "areas: ["state management"]",
      "supersedes: "0001"",
      "---",
    ]
  `);
}, LIMIT);

it("tells general work in a terminal the rules in the file its agent reads, and neither the brief nor a decision", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const item = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Prepare the workshop", workType: "general", status: "todo", by: "human" });
  const prompt = t.promptOf((await t.start(item.id, { mode: "terminal" })).sessionId);
  expect(mentions(prompt)).toEqual(["rules"]);
  expect(prompt).toContain(`these decide everything else:\n${rules}\n`);
}, LIMIT);

it.skipIf(herdrUnsupported)("tells a session that claimed its ticket itself nothing of the memory when it is gone on with in its pane", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const fake = new FakeHerdr();
  onTestFinished(() => fake.close());
  await t.ctx.plugin(Herdr, { reconnectMs: 30, socket: fake.socket, bin: fake.bin });
  await settle();
  const item = t.ticket("Add a cart");
  // As a session is once its agent claimed the ticket over MCP: no conversation of Tomrade's, and a pane of its own.
  const pane = fake.createPane(t.checkout);
  t.codeLink.store.ensureActiveDelivery(t.projectId, item.id);
  const claimed = t.codeLink.store.createSession(t.projectId, { repoId: t.repo.id, branch: "tom-1/cart", itemIds: [item.id], mode: "terminal", agent: "claude-code", threadId: null, device: t.ctx.hub.deviceId });
  t.codeLink.store.patchSession(t.projectId, claimed.id, { herdrPane: pane.pane_id });
  fake.setStatus(pane.pane_id, "claude", "working");
  await settle();
  const again = await t.start(item.id, { mode: "terminal" });
  expect(again).toMatchObject({ continued: true, sessionId: claimed.id });
  expect(mentions(t.promptOf(again.sessionId))).toEqual([]);
}, LIMIT);

it("tells a session with its ticket what its agent does not take as it opens, and a conversation nothing twice", async () => {
  for (const [agent, opens] of [["claude-code", true], ["pi", false], ["opencode", false], ["hermes", false]] as const) {
    const t = await machine();
    await t.remember({ rules, brief: true, decisions: true });
    const run = { id: "r", projectId: t.projectId, threadId: "t1" };
    await t.ctx.memory.remember({ kind: "lesson", projectId: t.projectId, input: { title: "Start redis first", body: "The tests hang.", from: "found" } }, { by: "ai:x", via: "remember", run });
    const post = async (body: object) => {
      const answer = await fetch(t.ctx.mcp.eventUrl!, { method: "POST", headers: { "Content-Type": "application/json", "x-tomrade-agent": agent }, body: JSON.stringify({ session_id: "cli-1", cwd: t.checkout, ...body }) });
      return JSON.stringify(await answer.json());
    };
    const claim = async (more: object) => {
      const args = { key: t.ticket("Add a cart").key, ...more };
      await post({ hook_event_name: "PreToolUse", tool_name: "mcp__tomrade__claim_ticket", tool_input: args });
      return JSON.stringify(await t.ctx.tools.execute("claim_ticket", args, { by: "ai:mcp", projectId: t.projectId, connection: "c1" }));
    };
    const heard = [await post({ hook_event_name: "SessionStart" }), await claim({}), await claim({ parallel: true })].map((text) => text.includes("Start redis first"));
    expect([agent, ...heard]).toEqual([agent, opens, !opens, false]);
  }
}, LIMIT);
