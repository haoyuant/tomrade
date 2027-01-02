/**
 * A free conversation (no ticket) handed to a terminal cell and back: its warm runtime closed, its engine's CLI
 * resuming the same session in the folder the SDK runs use, nothing starting here meanwhile, and the next message
 * here resuming the session the CLI's hooks reported once it exited.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { Agent, type Engine } from "@tomradex/agent";
import { CodeLink, HANDOFF_PROMPT, handedPrompt } from "@tomradex/code-link";
import { Contributions } from "@tomradex/contributions";
import { agentWorkspace } from "@tomradex/engine-kit";
import GitHubAccount from "@tomradex/github";
import { Herdr } from "@tomradex/herdr";
import { Mcp } from "@tomradex/mcp";
import { Repos } from "@tomradex/repos";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { disposeFresh, FakeHerdr, fresh, herdrUnsupported, setBrief, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-handoff-"));
// The contexts first: Windows will not delete the database files they still hold.
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});

async function until(check: () => boolean, timeout = 5000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function machine() {
  const hubDir = path.join(root, "hub");
  fs.mkdirSync(hubDir, { recursive: true });
  const turns: { text: string; resume: string | undefined; cwd: string | undefined }[] = [];
  const released: { projectId: string; threadId: string }[] = [];
  let holding = false;
  let letGo = () => {};
  const cli: Engine = {
    id: "fake-cli",
    title: "Fake CLI",
    author: "ai:fake-cli",
    capabilities: ["backlog", "code"],
    available: async () => ({ ok: true }),
    async turn(input, io) {
      const text = input.input.kind === "text" ? input.input.text : "";
      turns.push({ text, resume: io.resume, cwd: input.cwd });
      if (text === "hold") await new Promise<void>((resolve) => { letGo = resolve; holding = true; io.signal.addEventListener("abort", () => resolve(), { once: true }); });
      io.emit({ type: "text", text: "ok" });
      return { stop: "end", resume: io.resume ?? "cli-1" };
    },
    release: (thread) => void released.push(thread)
  };
  // an agent that runs only inside Tomrade: nothing to resume in a terminal
  const inside: Engine = { id: "inside", title: "Inside", author: "ai:inside", capabilities: ["backlog", "code"], terminal: { mode: "none" }, available: async () => ({ ok: true }), async turn() { return { stop: "end" }; } };
  const enginePlugin = { name: "fake-cli-engine", inject: ["agent"], apply: (ctx: Context) => { ctx.agent.engine(cli); ctx.agent.engine(inside); } };
  const bag = await fresh({
    hubDir,
    plugins: [
      Tools, [Settings, { path: path.join(hubDir, "settings.json") }], GitHubAccount,
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      Repos, Contributions, Agent, enginePlugin,
      [CodeLink, { scanMs: 0, defaultsPath: path.join(hubDir, "code-link.json") }]
    ]
  });
  await settle();
  await bag.ctx.storage.ready;
  await setBrief(bag.ctx, bag.project.id, "Test project: the brief is written.");
  bag.ctx.codeLink.pulls = async () => null;
  await bag.ctx.plugin(Mcp, { port: 0 });
  const fake = new FakeHerdr();
  await bag.ctx.plugin(Herdr, { reconnectMs: 30, socket: fake.socket, bin: fake.bin });
  await settle();
  return { ...bag, codeLink: bag.ctx.codeLink, agent: bag.ctx.agent, turns, released, fake, held: () => holding, letGo: () => letGo() };
}

it.skipIf(herdrUnsupported)("takes a free conversation to a terminal cell in the folder its runs use, keeps a second process off its session, and brings it back once the CLI exited", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, agent, turns, released, fake } = await machine();
  try {
    // an agent that runs only inside Tomrade has no way to a terminal; a conversation that never ran has nothing to resume
    const inside = agent.newThread(project.id, "inside", null, { title: "Inside only" });
    expect(codeLink.handoffOf(project.id, inside.id)).toEqual({ where: "here", toTerminal: { ok: false, reason: "builtin" }, terminal: null });
    const thread = agent.newThread(project.id, "fake-cli", null, { title: "Dedupe chat" });
    expect(codeLink.handoffOf(project.id, thread.id)).toEqual({ where: "here", toTerminal: { ok: false, reason: "noSession" }, terminal: null });
    expect(await codeLink.toTerminal(project.id, thread.id)).toEqual({ ok: false, message: "Nothing to resume yet: say something here first, so Fake CLI opens a session." });
    const first = agent.send(project.id, thread.id, { kind: "text", text: "hi" });
    await until(() => agent.store.run(project.id, first.runId)?.status === "done");
    expect(agent.store.external(project.id, thread.id)).toEqual({ "fake-cli": "cli-1" });
    // to the terminal: the runtime here closed first, then the CLI in the thread's own folder, resuming its session with Tomrade's hooks
    const moved = await codeLink.toTerminal(project.id, thread.id);
    expect(moved).toMatchObject({ ok: true, launched: true, pane: "w1:p1" });
    expect(new Set(released.map((one) => JSON.stringify(one)))).toEqual(new Set([JSON.stringify({ projectId: project.id, threadId: thread.id })]));
    const sessionId = moved.ok ? moved.sessionId : "";
    const folder = agentWorkspace(project.id, thread.id);
    expect(codeLink.store.session(project.id, sessionId)).toMatchObject({ mode: "terminal", threadId: thread.id, itemIds: [], agent: "fake-cli", externalId: "cli-1", title: "Dedupe chat", cwd: folder, herdrPane: "w1:p1", state: "running" });
    expect(fake.of("workspace.create")).toEqual([{ cwd: folder, label: project.name, focus: false }]);
    const dir = codeLink.sessionDir(sessionId);
    const script = fs.readFileSync(path.join(dir, "run.command"), "utf8");
    expect(script).toContain("--resume cli-1");
    expect(script).toContain("--mcp-config");
    expect(fs.readFileSync(path.join(dir, "prompt.md"), "utf8")).toBe(HANDOFF_PROMPT);
    // the conversation left the panel's list for the bar's, and says where it went and what changes there
    expect(agent.store.thread(project.id, thread.id)).toMatchObject({ surface: "code" });
    expect(agent.store.threads(project.id).map((th) => th.id)).not.toContain(thread.id);
    const notes = () => agent.store.messages(project.id, thread.id).flatMap((m) => (m.block.type === "note" ? [m.block.text] : []));
    expect(notes().at(-1)).toBe("Moved to a terminal cell (pane w1:p1): Fake CLI resumes this session there. Tomrade's approval cards and permission settings do not apply in the terminal — the CLI asks there itself.");
    expect(codeLink.handoffOf(project.id, thread.id)).toEqual({ where: "terminal", toTerminal: { ok: false, reason: "running" }, terminal: { sessionId, live: true, pane: "w1:p1", agent: "fake-cli" } });
    // one process on the session: nothing starts here, and it cannot come back while the CLI runs
    expect(() => agent.send(project.id, thread.id, { kind: "text", text: "more" })).toThrow("This conversation goes on with Fake CLI in a terminal (pane w1:p1); bring it back to the conversation first.");
    expect(agent.activeRuns()).toEqual([]);
    expect(await codeLink.backToPanel(project.id, thread.id)).toEqual({ ok: false, message: "Fake CLI still runs this conversation in the terminal (pane w1:p1). Wait for it to exit there, or close it." });
    expect(await codeLink.toTerminal(project.id, thread.id)).toEqual({ ok: false, message: "This conversation is already in a terminal." });

    // the CLI ran as its hooks say, and exited
    codeLink.sessions.event(project.id, sessionId, { hook_event_name: "SessionStart", session_id: "cli-2", cwd: folder });
    codeLink.sessions.event(project.id, sessionId, { hook_event_name: "SessionEnd" });
    expect(codeLink.handoffOf(project.id, thread.id)).toMatchObject({ where: "terminal", terminal: { sessionId, live: false } });
    expect(await codeLink.backToPanel(project.id, thread.id)).toMatchObject({ ok: true, sessionId });
    expect(agent.store.thread(project.id, thread.id)).toMatchObject({ surface: "assistant" });
    expect(agent.store.threads(project.id).map((th) => th.id)).toContain(thread.id);
    expect(agent.store.external(project.id, thread.id)).toEqual({ "fake-cli": "cli-2" });
    expect(notes().at(-1)).toBe("Back in the conversation: the next message goes on through Fake CLI with the same session.");
    expect(codeLink.handoffOf(project.id, thread.id)).toEqual({ where: "here", toTerminal: { ok: true }, terminal: null });
    expect(await codeLink.backToPanel(project.id, thread.id)).toEqual({ ok: false, message: "This conversation is not in a terminal." });
    // an app start keeps terminal conversations in the bar only while their session lives: one brought back stays back
    ctx.emit("db/opened", project.id);
    expect(agent.store.thread(project.id, thread.id)).toMatchObject({ surface: "assistant" });
    // the next message here resumes the session the CLI ran as, through the SDK, in the same folder
    const next = agent.send(project.id, thread.id, { kind: "text", text: "and now" });
    await until(() => agent.store.run(project.id, next.runId)?.status === "done");
    expect(turns.at(-1)).toEqual({ text: "and now", resume: "cli-2", cwd: undefined });
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported)("lets a built-in assistant's conversation claim a ticket for the code it turns to, and hands it to a CLI agent in a terminal cell with what it came to", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, agent, fake } = await machine();
  try {
    const thread = agent.newThread(project.id, "inside", null, { title: "Dedupe script" });
    const said = agent.send(project.id, thread.id, { kind: "text", text: "write a dedupe script" });
    await until(() => agent.store.run(project.id, said.runId)?.status === "done");
    // claimed: a new ticket named after the conversation, on it from here, marked by a note where its code starts
    const claimed = await codeLink.claimThread(project.id, thread.id);
    expect(claimed).toMatchObject({ ok: true, branch: null });
    const item = claimed.ok ? ctx.items.get(project.id, claimed.itemId)! : null;
    expect(item).toMatchObject({ title: "Dedupe script", status: "doing", workType: "coding" });
    expect(agent.store.thread(project.id, thread.id)).toMatchObject({ itemId: item!.id });
    const note = agent.store.messages(project.id, thread.id).at(-1)!.block;
    expect(note).toEqual({ type: "note", text: `Claimed ${item!.key}: the code from here is written for it.`, claimed: item!.key });
    // claiming again keeps the ticket it is on
    expect(await codeLink.claimThread(project.id, thread.id)).toMatchObject({ ok: true, itemId: item!.id });
    expect(ctx.items.list({ projectId: project.id }).length).toBe(1);
    // a conversation writing in the background for another claims nothing itself
    const child = agent.newThread(project.id, "inside", null, { title: "child", parentId: thread.id });
    expect(await codeLink.claimThread(project.id, child.id)).toEqual({ ok: false, message: "Only a conversation of the assistant panel claims a ticket this way." });

    // to a CLI agent: not one that runs only inside Tomrade; a CLI starts afresh in the thread's folder with the recap
    expect(await codeLink.toCli(project.id, thread.id, "inside")).toEqual({ ok: false, message: "Inside runs only inside Tomrade, so a terminal cannot take this conversation up." });
    const recap = handedPrompt("Dedupe script", "");
    expect(agent.store.mayWake(project.id, thread.id)).toBe(true);
    const handing = codeLink.toCli(project.id, thread.id, "fake-cli");
    // nothing starts here while it moves
    expect(() => agent.send(project.id, thread.id, { kind: "text", text: "woken" })).toThrow();
    const handed = await handing;
    expect(handed).toMatchObject({ ok: true, launched: true });
    const sessionId = handed.ok ? handed.sessionId : "";
    expect(codeLink.store.session(project.id, sessionId)).toMatchObject({ mode: "terminal", threadId: thread.id, agent: "fake-cli", externalId: null, state: "running" });
    expect(agent.store.thread(project.id, thread.id)).toMatchObject({ engine: "fake-cli", surface: "code", itemId: item!.id });
    const dir = codeLink.sessionDir(sessionId);
    expect(fs.readFileSync(path.join(dir, "run.command"), "utf8")).not.toContain("--resume");
    const prompt = fs.readFileSync(path.join(dir, "prompt.md"), "utf8");
    expect(prompt.startsWith(recap.split("\n")[0]!)).toBe(true);
    expect(prompt).toContain("User: write a dedupe script");
    expect(agent.store.messages(project.id, thread.id).at(-1)!.block).toMatchObject({ type: "note", text: expect.stringMatching(/^Handed to Fake CLI in a terminal cell \(pane w1:p\d+\), with what this conversation came to/) });
    // its session ended in the terminal: a wake-up does not start the work again here
    expect(await codeLink.stopSession(project.id, sessionId)).toBe(true);
    expect(agent.store.mayWake(project.id, thread.id)).toBe(false);
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported)("takes an ended session on no ticket up again in the background, as the same session, and only once", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, fake } = await machine();
  try {
    const cwd = path.join(root, "loose");
    fs.mkdirSync(cwd, { recursive: true });
    const session = codeLink.store.createSession(project.id, { repoId: "", branch: "", itemIds: [], mode: "terminal", agent: "fake-cli", threadId: null, device: "here", externalId: "cli-9" });
    codeLink.store.patchSession(project.id, session.id, { cwd, title: "Loose chat", state: "ended", endedAt: Date.now() });
    const resumed = await codeLink.resumeSession(project.id, session.id);
    expect(resumed).toMatchObject({ ok: true, sessionId: session.id, launched: true });
    expect(codeLink.store.session(project.id, session.id)).toMatchObject({ state: "running", endedAt: null, externalId: "cli-9" });
    expect(fs.readFileSync(path.join(codeLink.sessionDir(session.id), "run.command"), "utf8")).toContain("--resume cli-9");
    // running again: a second process on the same session is refused
    expect(await codeLink.resumeSession(project.id, session.id)).toMatchObject({ ok: false });
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported)("starts a coding agent on the person's own words with no ticket: a terminal session in the project's folder, the words its first prompt", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, fake } = await machine();
  try {
    expect(await codeLink.startLoose(project.id, { engine: "fake-cli", prompt: "  " })).toMatchObject({ ok: false, gate: "prompt" });
    // an agent that runs only inside Tomrade has no terminal to start in
    expect(await codeLink.startLoose(project.id, { engine: "inside", prompt: "Tidy up" })).toMatchObject({ ok: false, gate: "engine" });
    const started = await codeLink.startLoose(project.id, { engine: "fake-cli", prompt: "Tidy the release notes\nand the changelog" });
    expect(started).toMatchObject({ ok: true, launched: true, threadId: null, mode: "terminal", engine: "fake-cli", branch: "" });
    const sessionId = started.ok ? started.sessionId : "";
    // no repository on this machine: the home folder
    expect(codeLink.store.session(project.id, sessionId)).toMatchObject({ mode: "terminal", threadId: null, itemIds: [], agent: "fake-cli", title: "Tidy the release notes", cwd: os.homedir(), prompted: true, state: "running" });
    expect(codeLink.store.session(project.id, sessionId)?.herdrPane).toBe(started.ok ? started.pane : null);
    const dir = codeLink.sessionDir(sessionId);
    expect(fs.readFileSync(path.join(dir, "prompt.md"), "utf8")).toMatch(/^Tidy the release notes\nand the changelog\n\nLanguage: /);
    const script = fs.readFileSync(path.join(dir, "run.command"), "utf8");
    expect(script).toContain("--mcp-config");
    expect(script).not.toContain("--resume");
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported)("ends a terminal session and cuts its link when its conversation is deleted, so nothing lists a thread that is gone", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, agent, fake } = await machine();
  try {
    const thread = agent.newThread(project.id, "fake-cli", null, { title: "Doomed chat" });
    const sent = agent.send(project.id, thread.id, { kind: "text", text: "hi" });
    await until(() => agent.store.run(project.id, sent.runId)?.status === "done");
    const moved = await codeLink.toTerminal(project.id, thread.id);
    const sessionId = moved.ok ? moved.sessionId : "";
    expect(codeLink.store.session(project.id, sessionId)).toMatchObject({ threadId: thread.id, state: "running" });
    codeLink.store.readOutside(project.id, [thread.id]);
    expect(agent.deleteThread(project.id, thread.id)).toBe(true);
    expect(codeLink.store.session(project.id, sessionId)).toMatchObject({ threadId: null, state: "ended" });
    // Its agent may come up yet, and goes on from what an outsider said there.
    expect(codeLink.store.hasReadOutside(project.id, [sessionId])).toBe(true);
  } finally {
    // a session an older version left behind: its conversation is gone, the link stays until the project opens
    const old = agent.newThread(project.id, "fake-cli", null, { title: "Old chat" });
    const left = codeLink.store.createSession(project.id, { repoId: "", branch: "", itemIds: [], mode: "terminal", agent: "fake-cli", threadId: old.id, device: "d" });
    agent.store.deleteThread(project.id, old.id);
    expect(codeLink.store.session(project.id, left.id)).toMatchObject({ threadId: old.id });
    ctx.emit("db/opened", project.id);
    expect(codeLink.store.session(project.id, left.id)).toMatchObject({ threadId: null, state: "ended" });
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported).each([
  ["it", { all: false, byHand: false }],
  ["those it went on from and it", { all: true, byHand: false }],
  ["it, resumed there by hand,", { all: false, byHand: true }]
])("knows a terminal's agent by what its conversation went on from, before and after %s is deleted", { timeout: 30_000 }, async (_what, { all, byHand }) => {
  const { ctx, project, codeLink, agent, fake } = await machine();
  try {
    for (const [heard, state] of [["outside", "held"], ["maybe", "held"], [null, "kept"]] as const) {
      const first = agent.newThread(project.id, "fake-cli");
      if (heard === "outside") agent.store.recordInput(project.id, `given:${first.id}`, first.id, "", "r", { kind: "person", others: "true" });
      if (heard === "maybe") codeLink.store.mayHaveReadOutside(project.id, [first.id]);
      const between = agent.newThread(project.id, "fake-cli", null, { parentId: first.id });
      const last = agent.newThread(project.id, "fake-cli", null, { parentId: between.id });
      const sent = agent.send(project.id, last.id, { kind: "text", text: "hi" });
      await until(() => agent.store.run(project.id, sent.runId)?.status === "done");
      const resume = `cli-${heard}`;
      agent.store.setExternal(project.id, last.id, "fake-cli", resume);
      const moved = await codeLink.toTerminal(project.id, last.id);
      if (byHand && moved.ok) codeLink.store.patchSession(project.id, moved.sessionId, { threadId: null });
      const words = { outside: ["alpha beaver", "copper dune"], maybe: ["ember fjord", "glacier harbour"], none: ["indigo jungle", "kelp lantern"] }[heard ?? "none"];
      const leave = async () =>
        (await ctx.memory.remember({ kind: "lesson", projectId: project.id, input: { title: words[0]!, body: words.shift()!, from: "found" } }, { by: "ai:mcp", via: "remember", connection: resume, identity: { conversation: resume } })).state;
      const before = await leave();
      for (const one of all ? [between, first, last] : [last]) agent.deleteThread(project.id, one.id);
      expect([heard, before, await leave()]).toEqual([heard, state, state]);
    }
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it("leaves a doubt and no more on a deleted conversation whose ticket is not there to look at", async () => {
  const { ctx, project, codeLink, agent, fake } = await machine();
  try {
    ctx.provide("inbox", { fromOutside: () => false, markOutside: () => {} } as never);
    const [plain, gone] = [agent.newThread(project.id, "fake-cli"), agent.newThread(project.id, "fake-cli")];
    vi.spyOn(codeLink.store, "claimedBy").mockImplementation((_projectId, id) => (id === gone.id ? [{ projectId: project.id, itemId: "no longer there" }] : []));
    for (const { id } of [plain, gone]) agent.deleteThread(project.id, id);
    const known = (id: string) => [codeLink.store.hasReadOutside(project.id, [id]), codeLink.store.inDoubt(project.id, [id])];
    expect([known(plain.id), known(gone.id)]).toEqual([[false, false], [false, true]]);
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

for (const failure of ["none", "timeout", "launch", "throw"] as const) {
  it(`transfers a running conversation once, recovering from ${failure}`, { timeout: 30_000 }, async () => {
    const { ctx, project, codeLink, agent, fake, held, letGo, released } = await machine();
    try {
      const thread = agent.newThread(project.id, "fake-cli", null, { title: "Running transfer" });
      const first = agent.send(project.id, thread.id, { kind: "text", text: "hi" });
      await until(() => agent.store.run(project.id, first.runId)?.status === "done");
      const second = agent.send(project.id, thread.id, { kind: "text", text: "hold" });
      await until(held);
      expect(codeLink.handoffOf(project.id, thread.id).toTerminal).toEqual({ ok: true });
      const cancel = vi.spyOn(agent, "cancel").mockReturnValue(true);
      const originalLaunch = codeLink.herdr.launch.bind(codeLink.herdr);
      const launch = vi.spyOn(codeLink.herdr, "launch").mockImplementation(async (...args) => {
        expect(agent.activeRuns()).toEqual([]);
        expect(() => agent.send(project.id, thread.id, { kind: "text", text: "race after stopping" })).toThrow("moving to a terminal");
        return originalLaunch(...args);
      });
      if (failure === "launch") launch.mockResolvedValue({ launched: false, script: "" });
      if (failure === "throw") launch.mockRejectedValue(new Error("test launch failure"));
      const moving = codeLink.toTerminal(project.id, thread.id);
      const duplicate = codeLink.toTerminal(project.id, thread.id);
      await until(() => cancel.mock.calls.length === 1);
      expect(() => agent.send(project.id, thread.id, { kind: "text", text: "race" })).toThrow();
      expect(released).toEqual([]);
      expect(launch).not.toHaveBeenCalled();
      if (failure === "timeout") {
        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 16_000);
      } else letGo();
      const result = await moving;
      expect(await duplicate).toEqual(result);
      if (failure === "none") {
        expect(result).toMatchObject({ ok: true, launched: true });
        expect(launch).toHaveBeenCalledTimes(1);
        expect(agent.activeRuns()).toEqual([]);
        expect(codeLink.store.sessions(project.id, { threadId: thread.id }).filter((s) => s.mode === "terminal")).toHaveLength(1);
        expect(agent.store.external(project.id, thread.id)).toEqual({ "fake-cli": "cli-1" });
      } else {
        expect(result).toMatchObject({ ok: false });
        expect(agent.store.thread(project.id, thread.id)?.surface).toBe("assistant");
        expect(codeLink.store.sessions(project.id, { threadId: thread.id }).filter((s) => s.mode === "terminal" && s.state !== "ended")).toEqual([]);
        if (failure === "timeout") {
          expect(launch).not.toHaveBeenCalled();
          expect(released).toEqual([]);
        }
        vi.restoreAllMocks();
        letGo();
        await until(() => !agent.activeRuns().length);
        expect(await codeLink.toTerminal(project.id, thread.id)).toMatchObject({ ok: true, launched: true });
      }
    } finally {
      vi.restoreAllMocks();
      letGo();
      await until(() => !agent.activeRuns().length);
      fake.close();
      await ctx.fiber.dispose();
    }
  });
}

it("cancels the real active turn before releasing its runtime and resuming in a terminal", async () => {
  const { ctx, project, codeLink, agent, fake, held, released } = await machine();
  try {
    const thread = agent.newThread(project.id, "fake-cli", null);
    agent.store.setExternal(project.id, thread.id, "fake-cli", "cli-1");
    const run = agent.send(project.id, thread.id, { kind: "text", text: "hold" });
    await until(held);
    expect(await codeLink.toTerminal(project.id, thread.id)).toMatchObject({ ok: true, launched: true });
    expect(agent.store.run(project.id, run.runId)?.status).toBe("cancelled");
    expect(new Set(released.map((one) => JSON.stringify(one)))).toEqual(new Set([JSON.stringify({ projectId: project.id, threadId: thread.id })]));
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});

it.skipIf(herdrUnsupported)("starts no agent in a terminal where git no longer works, taken up again or on the person's words", { timeout: 30_000 }, async () => {
  const { ctx, project, codeLink, fake } = await machine();
  try {
    const git = (args: string[], cwd: string) => execFileSync("git", ["-c", "user.email=dev@localhost", "-c", "user.name=Dev", ...args], { cwd });
    const around = path.join(root, "notes");
    const checkout = path.join(around, "app");
    fs.mkdirSync(checkout, { recursive: true });
    git(["init", "-q"], around);
    git(["init", "-q"], checkout);
    git(["commit", "-q", "--allow-empty", "-m", "first"], checkout);
    await ctx.repos.addFromFolder(project.id, checkout);
    const session = codeLink.store.createSession(project.id, { repoId: "", branch: "", itemIds: [], mode: "terminal", agent: "fake-cli", threadId: null, device: "here", externalId: "cli-9" });
    codeLink.store.patchSession(project.id, session.id, { cwd: checkout, state: "ended", endedAt: Date.now() });
    fs.renameSync(path.join(checkout, ".git"), path.join(root, "kept.git"));
    const refused = { ok: false, gate: "workdir", message: expect.stringContaining(checkout) };
    expect(await codeLink.resumeSession(project.id, session.id)).toMatchObject(refused);
    expect(await codeLink.startLoose(project.id, { engine: "fake-cli", prompt: "Tidy up" })).toMatchObject(refused);
    // A checkout may hold the only copy of its commits: nothing tells the person to delete what is left.
    expect(await codeLink.resumeSession(project.id, session.id)).toMatchObject({ message: expect.stringMatching(/^(?!.*worktree repair).*Do not delete what is left/) });
    expect(codeLink.store.session(project.id, session.id)?.state).toBe("ended");
    expect(codeLink.store.sessions(project.id, {})).toHaveLength(1);
    expect([...fake.of("workspace.create"), ...fake.of("tab.create")]).toEqual([]);

    fs.renameSync(path.join(root, "kept.git"), path.join(checkout, ".git"));
    // A worktree the person made in the checkout, the session in a folder of it.
    const worktree = path.join(checkout, ".claude", "worktrees", "a");
    git(["worktree", "add", "-q", "-b", "a", worktree], checkout);
    fs.mkdirSync(path.join(worktree, "src"));
    fs.rmSync(path.join(worktree, ".git"));
    codeLink.store.patchSession(project.id, session.id, { cwd: path.join(worktree, "src") });
    const lost = await codeLink.resumeSession(project.id, session.id);
    expect(lost).toMatchObject({ ok: false, gate: "workdir", message: expect.stringContaining(`${path.join("worktrees", "a")}, its .git`) });
    expect(lost.ok ? "" : lost.message).toContain("git worktree repair");
    expect([...fake.of("workspace.create"), ...fake.of("tab.create")]).toEqual([]);

    git(["worktree", "repair"], checkout);
    expect(await codeLink.resumeSession(project.id, session.id)).toMatchObject({ ok: true });
  } finally {
    fake.close();
    await ctx.fiber.dispose();
  }
});
