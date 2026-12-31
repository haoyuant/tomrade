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
import { CodeLink, HANDOFF_PROMPT } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import GitHubAccount from "@tomradex/github";
import { Herdr } from "@tomradex/herdr";
import { Mcp } from "@tomradex/mcp";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { FakeHerdr, REMEMBERED, disposeFresh, fresh, herdrUnsupported, memoryOutline, settle, spawnBudget } from "@tomradex/testkit";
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
      return { stop: "end", resume: "session-1" };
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
  const tool = (name: string, args: Record<string, unknown> = {}) => ctx.tools.execute(name, args, { by: "ai:test", projectId } as never);
  const remember = async (kept: { rules?: string; brief?: boolean; decisions?: boolean }) => {
    if (kept.rules) ctx.agent.setRules(projectId, kept.rules);
    // Always one, or a first look at the repository starts by itself.
    ctx.agent.store.setBrief(projectId, kept.brief ? brief : "x");
    if (kept.decisions) for (const decision of decisions) await tool("record_decision", { ...decision });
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
  return { ...bag, agent: ctx.agent, codeLink: ctx.codeLink, projectId, checkout, turns, ticket, tool, remember, promptOf, start, connect };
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
  t.agent.setRules(t.projectId, long);
  expect(tail((await t.start(t.ticket("Two").id, { mode: "terminal" })).sessionId)).toBe(long);
}, LIMIT);

it("tells a ticket run in the app the decisions in its first message, and the rules and the brief beside it", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  await t.start(t.ticket("Add a cart").id, { mode: "run" });
  await expect.poll(() => t.turns.length).toBe(1);
  const [turn] = t.turns;
  expect({ rules: turn!.rules, brief: turn!.brief }).toEqual({ rules, brief });
  const said = (turn!.input as { text: string }).text;
  expect(said).not.toContain("Project rules");
  expect(memoryOutline(said).split("\n").filter((line) => !line.startsWith("·") && line)).toMatchInlineSnapshot(`
    [
      "Decisions on record (list_decisions has the details): 0002 Routing by file [routing, links]; 0004 State: stores [state management]. Anything cross-cutting outside these: ask, then record_decision.",
    ]
  `);
}, LIMIT);

it("tells a ticket another person sent here the same as one of this person's own", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const own = await t.start(t.ticket("Add a cart").id, { mode: "terminal" });
  const sent = await t.start(t.ticket("Add a cart").id, { mode: "terminal", requestedBy: "someone@example.test" });
  expect(memoryOutline(t.promptOf(sent.sessionId))).toBe(memoryOutline(t.promptOf(own.sessionId)));
  await t.start(t.ticket("Add a till").id, { mode: "run", requestedBy: "someone@example.test" });
  await expect.poll(() => t.turns.length).toBe(1);
  expect({ rules: t.turns[0]!.rules, brief: t.turns[0]!.brief }).toEqual({ rules, brief });
}, LIMIT);

it.skipIf(herdrUnsupported)("tells a conversation taken to a terminal nothing of the memory: its session was resumed", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
  const fake = new FakeHerdr();
  await t.ctx.plugin(Herdr, { reconnectMs: 30, socket: fake.socket, bin: fake.bin });
  await settle();
  t.ctx.settings.set({ ...t.ctx.settings.get(), codeLink: { ...t.ctx.settings.get().codeLink, terminal: "auto" } } as never);
  const thread = t.agent.newThread(t.projectId, "fake-code", null, { title: "Chat" });
  const { runId } = t.agent.send(t.projectId, thread.id, { kind: "text", text: "hi" });
  await expect.poll(() => t.agent.store.run(t.projectId, runId)?.status).toBe("done");
  const moved = await t.codeLink.toTerminal(t.projectId, thread.id);
  if (!moved.ok) throw new Error(moved.message);
  expect(t.promptOf(moved.sessionId)).toBe(HANDOFF_PROMPT);
  expect(memoryOutline(HANDOFF_PROMPT)).toMatch(/^·/);
  fake.close();
}, LIMIT);

it("hands a session of the person's own the rules first as it connects, or where to read them once they are long", async () => {
  const t = await machine();
  await t.remember({ brief: true, decisions: true });
  const opening = async () => memoryOutline((await t.connect(t.ctx.mcp.urlFor(t.projectId)!)).getInstructions()!);
  const none = await opening();
  expect(none.split("\n").filter((line) => line && !line.startsWith("·"))).toEqual([]);
  t.agent.setRules(t.projectId, rules);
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
  t.agent.setRules(t.projectId, Array.from({ length: 60 }, (_, i) => `- Rule number ${i} about how to work here`).join("\n"));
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
  expect(memoryOutline(unbound).split("\n").filter((line) => line && !line.startsWith("·"))).toEqual([]);
  const started = await t.start(t.ticket("Add a cart").id, { mode: "terminal" });
  const config = JSON.parse(fs.readFileSync(path.join(t.codeLink.sessionDir(started.sessionId), "mcp.json"), "utf8")) as { mcpServers: { tomrade: { url: string; headers: Record<string, string> } } };
  const { url, headers } = config.mcpServers.tomrade;
  expect((await t.connect(url, headers)).getInstructions()).toBeUndefined();
}, LIMIT);

it("tells a session of the person's own nothing of the memory in its opening hook, nor as it claims a ticket", async () => {
  const t = await machine();
  await t.remember({ rules, brief: true, decisions: true });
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
  for (const text of [heard, JSON.stringify(result)]) for (const kept of ["Never touch billing", "small bakeries", "State: stores"]) expect(text).not.toContain(kept);
  const read = await client.callTool({ name: "get_project_rules", arguments: {} });
  expect(JSON.parse((read.content as { text: string }[])[0]!.text)).toEqual({ rules });
}, LIMIT);

it("records decisions as numbered notes, and lists them with where each stands", async () => {
  const t = await machine();
  const dated = (value: unknown) => JSON.parse(JSON.stringify(value).replace(/\d{4}-\d\d-\d\d/g, "<day>")) as unknown;
  expect(await t.tool("list_decisions")).toEqual({ decisions: [] });
  const written = [];
  for (const decision of decisions) written.push((await t.tool("record_decision", { ...decision })) as { path: string });
  const dir = path.join(t.ctx.storage.artifactDirFor(t.projectId)!, "docs", "decisions");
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
  const note = (name: string) => fs.readFileSync(path.join(dir, name), "utf8").replace(/\d{4}-\d\d-\d\d/g, "<day>");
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
  expect(note("0001-state-signals.md").split("\n").slice(0, 6)).toMatchInlineSnapshot(`
    [
      "---",
      "title: "State: signals"",
      "status: superseded",
      "date: <day>",
      "areas: ["state management"]",
      "---",
    ]
  `);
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
