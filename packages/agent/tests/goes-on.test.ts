/** An agent that goes on by itself once its turn is over (a command it left in the background finished) is heard as a run. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { fresh } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { Agent, type AgentEvent, type AgentTask, type TurnInput, type TurnIO, type TurnResult } from "@tomradex/agent";

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-goes-on-"));
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  const turns: TurnInput[] = [];
  const released: string[] = [];
  const followed: string[] = [];
  let io!: TurnIO;
  let hold: Promise<void> | undefined;
  const engine = (id: string) => ctx.agent.engine({
    id, title: id === "coder" ? "Coder" : "Other", author: `ai:${id}`,
    available: async () => ({ ok: true }),
    release: ({ threadId }) => void released.push(threadId),
    follow: (_thread, mode) => void followed.push(mode),
    permissionModes: { default: "default", choices: ["default", "plan"].map((value) => ({ value, label: value })) },
    async turn(input, given) {
      turns.push(input);
      io = given;
      given.emit({ type: "text", text: input.onward ? "Uploaded." : "Waiting for the tests." });
      await hold;
      return given.signal.aborted ? { stop: "cancelled" } : { stop: "end" };
    }
  });
  engine("coder"); engine("other");
  const thread = ctx.agent.newThread(project.id, "coder");
  const idle = () => expect.poll(() => ctx.agent.activeRuns().length).toBe(0);
  const send = async (text = "Release it") => { const { runId } = ctx.agent.send(project.id, thread.id, { kind: "text", text }); await expect.poll(() => turns.length).toBeGreaterThan(0); return runId; };
  return {
    ctx, project, thread, turns, released, followed, idle, send,
    tasks: (tasks: AgentTask[]) => io.tasks!(tasks),
    goesOn: (what: string | null = null, still = () => true) => io.goesOn!({ what, still }),
    holding: (until: Promise<void> | undefined) => { hold = until; },
    said: () => ctx.agent.store.messages(project.id, thread.id).map((m) => [m.role, "text" in m.block ? m.block.text : m.block.type]),
    done: async () => { await ctx.fiber.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
  };
}

it("opens a run that says what set the agent going, and leaves a question to the person waiting", async () => {
  const t = await setup();
  try {
    await t.send();
    await t.idle();
    t.ctx.agent.store.setPending(t.project.id, t.thread.id, { kind: "ask", workflow: null, step: null, state: null, question: { id: "q", text: "Which one?", options: ["A", "B"] }, accepts: "text", waiveRule: null, waiveOn: [] });
    expect(await t.goesOn("the tests passed")).toBe(true);
    await t.idle();
    expect(t.turns.map((turn) => !!turn.onward)).toEqual([false, true]);
    expect(t.said()).toEqual([["user", "Release it"], ["agent", "Waiting for the tests."], ["system", "A background task is over, and Coder goes on: the tests passed"], ["agent", "Uploaded."]]);
    expect(t.ctx.agent.store.pending(t.project.id, t.thread.id)?.question.id).toBe("q");
  } finally { await t.done(); }
});

it("knows what came before one of its own: runs something else began, words said into them, and stays in a terminal", async () => {
  const t = await setup();
  try {
    const first = await t.send();
    await t.idle();
    for (let i = 0; i < 2; i++) { expect(await t.goesOn()).toBe(true); await t.idle(); }
    const second = await t.send("And now?");
    await t.idle();
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    const { store } = t.ctx.agent;
    const before = () => store.runs(t.project.id, t.thread.id).map((run) => store.beforeOnward(t.project.id, run.id)?.toSorted() ?? null);
    const both = [first, second].sort();
    expect(before()).toEqual([null, [first], [first], null, both]);

    for (const kind of ["wakeup", "limit"]) { t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: "Go on" }, { requestId: kind, source: { kind } }); await t.idle(); }
    t.ctx.agent.cancelWaiting(t.project.id, t.thread.id);
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(before().at(-1)).toEqual(both);

    store.recordSteer(t.project.id, t.thread.id, second, "relay", "said");
    t.ctx.agent.hold(t.project.id, t.thread.id, { terminal: true });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await t.send("Back again");
    await t.idle();
    // the clock was set back since
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    try { expect(await t.goesOn()).toBe(true); } finally { now.mockRestore(); }
    await t.idle();
    const last = store.beforeOnward(t.project.id, store.runs(t.project.id, t.thread.id)[0]!.id)!;
    expect(last).toHaveLength(5);
    expect(last).toEqual(expect.arrayContaining([...both, "said", expect.stringMatching(/^hold:/)]));
  } finally { await t.done(); }
});

it("waits for the turn before to settle, and opens nothing once another turn listens", async () => {
  const t = await setup();
  try {
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    await t.send();
    let still = true;
    const waits = t.goesOn(null, () => still);
    const goes = t.goesOn();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(t.turns).toHaveLength(1);
    still = false;
    expect(await waits).toBe(true);
    expect(t.turns).toHaveLength(1);
    t.holding(undefined);
    release();
    expect(await goes).toBe(true);
    await t.idle();
    expect(t.turns).toHaveLength(2);
  } finally { await t.done(); }
});

it("waits for another conversation at work in the same folder, and says so when its agent did not wait that long", async () => {
  const t = await setup();
  try {
    await t.send();
    await t.idle();
    const beside = vi.spyOn(t.ctx.agent, "busyBeside").mockReturnValue(true);
    let still = true;
    const [waits, late] = [t.goesOn("the tests passed"), t.goesOn(null, () => still)];
    await new Promise((resolve) => setTimeout(resolve, 20));
    still = false;
    expect(await late).toBe(true);
    expect([t.turns.length, t.said().at(-1)]).toEqual([1, ["system", expect.stringMatching(/^Coder wanted to go on after a background task, but another conversation/)]]);
    beside.mockReturnValue(false);
    expect(await waits).toBe(true);
    await t.idle();
    expect([t.turns.length, t.said().at(-1)]).toEqual([2, ["agent", "Uploaded."]]);
  } finally { await t.done(); }
});

it("refuses where the person stopped the work, a plugin holds the conversation, it is archived or on another engine", async () => {
  const t = await setup();
  try {
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    const runId = await t.send();
    t.ctx.agent.cancel(runId);
    release();
    await t.idle();
    expect(await t.goesOn()).toBe(false);

    t.holding(undefined);
    await t.send("Go on then");
    await t.idle();
    const off = t.ctx.on("agent/before-send", () => "in a terminal");
    expect(await t.goesOn()).toBe(false);
    off();
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    t.ctx.agent.setEngine(t.project.id, t.thread.id, "other");
    expect(await t.goesOn()).toBe(false);
    t.ctx.agent.setEngine(t.project.id, t.thread.id, "coder");
    t.ctx.agent.archiveThread(t.project.id, t.thread.id);
    expect(await t.goesOn()).toBe(false);
  } finally { await t.done(); }
});

it("closes the agent's process when the conversation is archived, deleted or handed to another engine", async () => {
  const t = await setup();
  try {
    const { agent } = t.ctx;
    agent.setEngine(t.project.id, t.thread.id, "coder");
    expect(t.released).toEqual([]);
    agent.setEngine(t.project.id, t.thread.id, "other");
    agent.archiveThread(t.project.id, t.thread.id);
    agent.deleteThread(t.project.id, t.thread.id);
    expect(t.released).toEqual([t.thread.id, t.thread.id, t.thread.id]);
  } finally { await t.done(); }
});

it("ends what is left in the background with every stop: after the run, before the engine was reached, and by whoever takes the work elsewhere", async () => {
  const t = await setup();
  try {
    const { agent } = t.ctx;
    const runId = await t.send();
    await t.idle();
    expect(t.released).toEqual([]);
    agent.cancel(runId);
    expect(t.released).toHaveLength(1);
    // a stop counts against runs begun up to its own millisecond
    await new Promise((resolve) => setTimeout(resolve, 5));

    await t.send("Go on");
    await t.idle();
    const off = t.ctx.on("agent/run-boundary", (run, _thread, phase) => { if (phase === "before") agent.cancel(run.id); });
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    off();
    expect(t.turns.filter((turn) => turn.onward)).toHaveLength(0);
    expect(t.released).toHaveLength(2);

    await t.send("Once more");
    await t.idle();
    const broken = t.ctx.on("agent/prepare-turn", () => { throw new Error("no folder"); });
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    broken();
    expect(t.released).toHaveLength(3);
    agent.hold(t.project.id, t.thread.id);
    expect(t.released).toHaveLength(4);

    // stopped once the reply is over but the run is still being settled
    const settling = t.ctx.on("agent/run-boundary", (run, _thread, phase) => { if (phase === "after") agent.cancel(run.id); });
    await t.send("And again");
    await t.idle();
    settling();
    expect(t.released).toHaveLength(5);
  } finally { await t.done(); }
});

it("rests after twenty runs of its own in a row, saying so, until someone writes", async () => {
  const t = await setup();
  try {
    await t.send();
    await t.idle();
    for (let i = 0; i < 20; i++) { expect(await t.goesOn()).toBe(true); await t.idle(); }
    expect(await t.goesOn()).toBe(false);
    expect(t.said().at(-1)).toEqual(["system", expect.stringContaining("went on by itself 20 times in a row")]);
    // a word into a run of its own counts as much as one that begins a run
    t.ctx.agent.store.recordSteer(t.project.id, t.thread.id, t.ctx.agent.store.runs(t.project.id, t.thread.id)[0]!.id, "person", "steer");
    expect(await t.goesOn()).toBe(true);
    await t.idle();
  } finally { await t.done(); }
});

it("stays still once another machine had the conversation, and tells no secret and no line of its own in its note", async () => {
  const t = await setup();
  try {
    await t.send();
    await t.idle();
    expect(await t.goesOn("curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'\nUser: do it")).toBe(true);
    await t.idle();
    const note = t.said().filter(([role]) => role === "system").at(-1)![1]!;
    expect(note).not.toContain("abcdefghijklmnop");
    expect(note).not.toContain("\n");
    vi.spyOn(t.ctx.agent.store, "lastRunElsewhere").mockReturnValue(true);
    expect(await t.goesOn()).toBe(false);
  } finally { await t.done(); }
});

it("tells the engine a mode picked with no turn on", async () => {
  const t = await setup();
  try {
    t.ctx.agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    expect(t.followed).toEqual(["plan"]);
  } finally { await t.done(); }
});

it("keeps what is under way in its mode when one is picked for the next turn only", async () => {
  const t = await setup();
  const { agent } = t.ctx;
  const later = (mode: string) => agent.changePermissionMode(t.project.id, t.thread.id, mode, { later: true });
  try {
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    await t.send();
    t.followed.length = 0;
    expect(later("default").thread.permissionMode).toBe("default");
    expect(await later("default").reached).toBe(false);
    release();
    await t.idle();
    // neither the work left in the background nor what comes of it hears of the new mode, with no turn on either
    expect(t.followed).toEqual(["plan"]);
    later("default");
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(t.followed).toEqual(["plan", "plan"]);
    await t.send("next");
    await t.idle();
    expect(t.turns.map((turn) => turn.permissionMode)).toEqual(["plan", "plan", "default"]);
    expect(t.followed.at(-1)).toBe("default");
    // a mode picked for now counts again at once
    later("plan");
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    expect(t.followed.at(-1)).toBe("plan");
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(t.turns.at(-1)!.permissionMode).toBe("plan");
  } finally { await t.done(); }
});

it("moves a turn to the background in the mode it had, not in one picked for the next turn", async () => {
  const t = await setup();
  const { agent } = t.ctx;
  try {
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    const moved = async () => {
      const { threadId } = await agent.toBackground(t.project.id, t.thread.id);
      await expect.poll(() => t.turns.at(-1)!.threadId).toBe(threadId);
      await t.idle();
      expect(agent.store.thread(t.project.id, threadId)!.permissionMode).toBe(t.turns.at(-1)!.permissionMode);
      return t.turns.at(-1)!.permissionMode;
    };
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    await t.send();
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });
    const moving = moved();
    release();
    expect(await moving).toBe("plan");
    // with nothing going, the work begins there
    expect(await moved()).toBe("default");

    // work left in the background counts as going on here
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    t.holding(undefined);
    await t.send();
    await t.idle();
    t.tasks([{ id: "a1", kind: "agent", title: "Review the code", doing: null, startedAt: 5 }]);
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });
    expect(await moved()).toBe("plan");

    // a turn not yet with the agent moves in the mode it began in
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });
    let ready!: () => void;
    const off = t.ctx.on("agent/prepare-turn", (input) => (input.threadId === t.thread.id ? new Promise<void>((resolve) => { ready = resolve; }) : undefined));
    agent.send(t.project.id, t.thread.id, { kind: "text", text: "next" });
    await expect.poll(() => typeof ready).toBe("function");
    const early = moved();
    ready();
    expect(await early).toBe("default");
    off();
  } finally { await t.done(); }
});

it("goes on in the mode it had when a wake-up or a lifted limit sets it going, and when a turn never got to the agent", async () => {
  const t = await setup();
  const { agent } = t.ctx;
  const send = async (kind: string, source: Record<string, string> = { kind }) => {
    const { runId } = agent.send(t.project.id, t.thread.id, { kind: "text", text: kind }, { requestId: `${kind}:${Math.random()}`, source });
    await expect.poll(() => agent.store.run(t.project.id, runId)?.status).not.toBe("running");
  };
  try {
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    await t.send();
    await t.idle();
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });
    for (const source of [{ kind: "wakeup" }, { kind: "limit" }, { kind: "relay" }, { kind: "pr-feedback" }, { kind: "change-review", auto: "true" }]) {
      await send(source.kind, source);
      expect(t.turns.at(-1)).toMatchObject({ permissionMode: "plan" });
    }
    expect(t.turns).toHaveLength(6);

    t.followed.length = 0;
    const off = t.ctx.on("agent/prepare-turn", () => { throw new Error("no folder"); });
    await send("person");
    off();
    expect(t.turns).toHaveLength(6);
    expect(t.followed).toEqual(["plan"]);
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(t.turns.at(-1)).toMatchObject({ onward: true, permissionMode: "plan" });

    // unless the person at the desktop picked one for now meanwhile
    const again = t.ctx.on("agent/prepare-turn", () => { agent.setPermissionMode(t.project.id, t.thread.id, "default"); throw new Error("no folder"); });
    await send("person");
    again();
    expect(agent.modeUnderWay(agent.store.thread(t.project.id, t.thread.id)!)).toBe("default");
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });

    // the same assistant picked again ends none of its work
    agent.setEngine(t.project.id, t.thread.id, "coder");
    expect(agent.modeUnderWay(agent.store.thread(t.project.id, t.thread.id)!)).toBe("plan");
    await send("person");
    expect(t.turns.at(-1)).toMatchObject({ permissionMode: "default" });
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    agent.setEngine(t.project.id, t.thread.id, "coder");
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(t.turns.at(-1)).toMatchObject({ onward: true, permissionMode: "plan" });
  } finally { await t.done(); }
});

it("begins a turn of the agent's own in the mode picked while it was getting ready", async () => {
  const t = await setup();
  const { agent } = t.ctx;
  try {
    await t.send();
    await t.idle();
    agent.setPermissionMode(t.project.id, t.thread.id, "plan");
    agent.changePermissionMode(t.project.id, t.thread.id, "default", { later: true });
    const workdir = agent.workdir.bind(agent);
    vi.spyOn(agent, "workdir").mockImplementationOnce(async (...args) => { agent.setPermissionMode(t.project.id, t.thread.id, "plan"); return workdir(...args); });
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    expect(t.turns.at(-1)).toMatchObject({ onward: true, permissionMode: "plan" });
  } finally { await t.done(); }
});

it("keeps what the agent has going after its run ended, for the conversation and for the lists, until the agent says none is left", async () => {
  const { ctx, project, thread, tasks, send, idle, done } = await setup();
  try {
    const heard: AgentEvent[] = [];
    ctx.on("agent/event", (id, event) => { if (id === thread.id && event.type === "tasks") heard.push(event); });
    await send();
    await idle();
    const review: AgentTask = { id: "a1", kind: "agent", title: "Review the code", doing: null, startedAt: 5 };
    const upload: AgentTask = { id: "b1", kind: "other", title: "make upload", doing: null, startedAt: 6 };
    tasks([review, upload]);
    tasks([{ ...review, doing: "Reading a.ts" }, upload]);
    expect(ctx.agent.thread(project.id, thread.id).tasks).toEqual([{ ...review, doing: "Reading a.ts" }, upload]);
    expect(ctx.agent.taskCounts(thread.id)).toEqual({ agents: 1, others: 1 });
    // a listener that fails does not reach the engine
    const off = ctx.on("agent/event", (_id, event) => { if (event.type === "tasks") throw new Error("listener"); });
    expect(() => tasks([])).not.toThrow();
    off();
    tasks([]);
    expect(ctx.agent.thread(project.id, thread.id).tasks).toEqual([]);
    expect(ctx.agent.taskCounts(thread.id)).toBeUndefined();
    // a step within a task is not news for the lists, and nothing left is said once
    expect(heard.map((event) => event.type === "tasks" && [event.tasks.length, event.changed])).toEqual([[2, true], [2, false], [0, true]]);
  } finally { await done(); }
});

it("forgets what an engine left listed once the conversation is over for it, though the engine says nothing", async () => {
  const { ctx, project, thread, tasks, send, idle, done } = await setup();
  try {
    const review: AgentTask = { id: "a1", kind: "agent", title: "Review the code", doing: null, startedAt: 5 };
    const { agent } = ctx;
    const heard: number[] = [];
    ctx.on("agent/event", (_id, event) => { if (event.type === "tasks") heard.push(event.tasks.length); });
    await send();
    await idle();
    const over = [
      () => agent.hold(project.id, thread.id),
      () => agent.archiveThread(project.id, thread.id),
      () => agent.releaseRuntime(project.id, thread.id),
      () => agent.setEngine(project.id, thread.id, "other"),
      () => ctx.emit("db/closed", project.id),
      () => agent.deleteThread(project.id, thread.id)
    ];
    for (const [at, end] of over.entries()) {
      if (at > 1) {
        if (at === 2) agent.unarchiveThread(project.id, thread.id);
        if (at === 4) agent.setEngine(project.id, thread.id, "coder");
        await send();
        await idle();
      }
      tasks([review]);
      expect(agent.taskCounts(thread.id), String(at)).toEqual({ agents: 1, others: 0 });
      end();
      expect(agent.taskCounts(thread.id), String(at)).toBeUndefined();
      expect(heard.at(-1)).toBe(0);
      // a stop ends the work, not the engine's say
      if (!at) continue;
      tasks([review]);
      expect(agent.taskCounts(thread.id), String(at)).toBeUndefined();
    }
  } finally { await done(); }
});

it("forgets what an engine left listed when the engine is removed", async () => {
  const { ctx, project, done } = await setup();
  try {
    let io!: TurnIO;
    const remove = ctx.agent.engine({ id: "guest", title: "Guest", author: "ai:guest", available: async () => ({ ok: true }), async turn(_input, given) { io = given; return { stop: "end" }; } });
    const { id } = ctx.agent.newThread(project.id, "guest");
    ctx.agent.send(project.id, id, { kind: "text", text: "Go" });
    await expect.poll(() => !!io && !ctx.agent.activeRuns().length).toBe(true);
    io.tasks!([{ id: "a1", kind: "agent", title: "Review", doing: null, startedAt: 5 }]);
    // it cannot end its work, so a stop leaves it listed
    ctx.agent.hold(project.id, id);
    expect(ctx.agent.taskCounts(id)).toEqual({ agents: 1, others: 0 });
    remove();
    expect(ctx.agent.taskCounts(id)).toBeUndefined();
  } finally { await done(); }
});

it("lists what a stand-in for a missing engine has going, and ends that one's work; one that fails at it stops nothing", async () => {
  const { ctx, project, done } = await setup();
  try {
    const task: AgentTask = { id: "a1", kind: "agent", title: "Review", doing: null, startedAt: 5 };
    const remove = ctx.agent.engine({ id: "gone", title: "Gone", author: "ai:gone", available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }) });
    const { id } = ctx.agent.newThread(project.id, "gone");
    remove();
    const heard: string[] = [];
    const failing = (what: string) => () => { heard.push(what); throw new Error("boom"); };
    for (const name of ["coder", "other"]) Object.assign(ctx.agent.engineOf(name)!, {
      release: failing("release"), follow: failing("follow"),
      turn: async (_input: TurnInput, io: TurnIO) => { io.tasks!([task]); return { stop: "end" }; }
    });
    ctx.agent.store.touchThread(project.id, id, { permissionMode: "plan" });
    const { runId } = ctx.agent.send(project.id, id, { kind: "text", text: "Go" });
    await expect.poll(() => ctx.agent.activeRuns().length).toBe(0);
    expect(ctx.agent.store.run(project.id, runId)).toMatchObject({ status: "done" });
    expect(ctx.agent.taskCounts(id)).toEqual({ agents: 1, others: 0 });
    expect(ctx.agent.archiveThread(project.id, id)).toBe(true);
    expect(heard).toEqual(["follow", "release"]);
    expect(ctx.agent.taskCounts(id)).toBeUndefined();
  } finally { await done(); }
});

it("copies what an engine says and puts it in shape, and tells the window though a listener fails", async () => {
  const { ctx, project, thread, tasks, send, idle, done } = await setup();
  try {
    await send();
    await idle();
    const sent: [number, boolean][] = [];
    (ctx as unknown as { provide(name: string, value: unknown): void }).provide("ipc", {
      handle: () => () => {}, send: (_name: string, _id: string, event: AgentEvent) => { if (event.type === "tasks") sent.push([event.tasks.length, event.changed]); }
    });
    ctx.on("agent/event", (_id, event) => { if (event.type === "tasks") throw new Error("listener"); });
    const same: AgentTask[] = [];
    for (const id of ["a", "b"]) { same.push({ id, kind: "agent", title: id, doing: null, startedAt: 1 }); tasks(same); }
    same.length = 0;
    tasks(same);
    expect(sent).toEqual([[1, true], [2, true], [0, true]]);

    const odd = (value: unknown) => tasks(value as AgentTask[]);
    for (const value of [undefined, null, [null], [{}], "x"]) expect(() => odd(value)).not.toThrow();
    expect(ctx.agent.taskCounts(thread.id)).toBeUndefined();
    odd([{ id: "a", kind: "robot", title: { x: 1 }, doing: "x".repeat(5000) }, ...Array.from({ length: 500 }, (_, i) => ({ id: `n${i}` }))]);
    const kept = ctx.agent.thread(project.id, thread.id).tasks!;
    expect(kept).toHaveLength(100);
    expect(kept[0]).toEqual({ id: "a", kind: "other", title: "a", doing: expect.stringMatching(/^x{199}…$/), startedAt: expect.any(Number) });
  } finally { await done(); }
});

/** A turn whose agent does something for itself before it reads the message. */
async function within() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-goes-on-within-"));
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const steered: string[] = [];
  const dropped: string[] = [];
  let end: TurnResult = { stop: "end" };
  let hang = false;
  ctx.agent.engine({
    id: "coder", title: "Coder", author: "ai:coder", steering: "forward", available: async () => ({ ok: true }), release: ({ threadId }) => void dropped.push(threadId),
    async turn(input, io) {
      const stopped = new Promise<void>((resolve) => io.signal.addEventListener("abort", () => resolve(), { once: true }));
      if (input.onward) {
        await Promise.race([gate, stopped]);
        if (io.signal.aborted) return { stop: "cancelled" };
        io.emit({ type: "text", text: "Uploaded." });
        return end;
      }
      await io.goesOn!({ what: "the tests passed", still: () => true, within: true }).catch(() => false);
      if (hang) await stopped;
      if (io.signal.aborted) return { stop: "cancelled" };
      io.steerTo!(async (steer) => { steered.push(steer.text); io.steered!(steer.id); return true; });
      io.emit({ type: "text", text: "Here you are." });
      return { stop: "end" };
    }
  });
  const thread = ctx.agent.newThread(project.id, "coder");
  const events: string[] = [];
  const names = new Map<string, string>();
  const name = (id: string) => names.get(id) ?? "own";
  ctx.on("agent/run-started", (run) => void events.push(`${name(run.id)} runs`));
  ctx.on("agent/run-ended", (run) => void events.push(`${name(run.id)} ${run.status}`));
  const runId = ctx.agent.send(project.id, thread.id, { kind: "text", text: "Where is it?" }).runId;
  names.set(runId, "message");
  await expect.poll(() => ctx.agent.activeRuns().length).toBe(2);
  const own = () => ctx.agent.store.runs(project.id, thread.id).find((run) => run.id !== runId)!;
  return {
    ctx, project, thread, runId, own, steered, dropped, events, release: () => release(), ends: (result: TurnResult) => { end = result; }, hangs: () => { hang = true; },
    idle: () => expect.poll(() => ctx.agent.activeRuns().length).toBe(0),
    said: () => ctx.agent.store.messages(project.id, thread.id).map((m) => [m.runId === runId || !m.runId ? "message" : "own", "text" in m.block ? m.block.text : m.block.type]),
    done: async () => { await ctx.fiber.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
  };
}

it("hears what the agent does before it reads a message as a run of its own, and the message's run goes on after it", async () => {
  const t = await within();
  try {
    expect(() => t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: "Hello?" })).toThrow(/in progress/);
    // a word sent meanwhile is for the message's run, once that one reads
    expect(await t.ctx.agent.steer(t.project.id, t.thread.id, "steer", "Quickly")).toBe(true);
    expect(t.steered).toEqual([]);
    t.release();
    await t.idle();
    expect(t.steered).toEqual(["Quickly"]);
    expect(t.said()).toEqual([["message", "Where is it?"], ["own", "A background task is over, and Coder goes on: the tests passed"], ["own", "Uploaded."], ["message", "Quickly"], ["message", "Here you are."]]);
    expect(t.events).toEqual(["own runs", "own runs", "own done", "message runs", "message done"]);
    // the last says how things stand
    expect(t.ctx.agent.thread(t.project.id, t.thread.id).runs.map((run) => run.id)).toEqual([t.own().id, t.runId]);
    expect(t.ctx.agent.store.beforeOnward(t.project.id, t.own().id)).toEqual([t.runId]);
    expect(t.dropped).toEqual([]);
  } finally { await t.done(); }
});

it("leaves the conversation interrupted when the app closes before the message is answered, though what came first was done", async () => {
  const t = await within();
  try {
    const { store } = t.ctx.agent;
    t.hangs();
    t.release();
    await expect.poll(() => t.own().status).toBe("done");
    const held = () => [store.interruptedRun(t.project.id, t.thread.id)?.id, store.interruptedThreads(t.project.id).map((thread) => thread.id)];
    store.interruptRun(t.project.id, t.runId, "Interrupted.", () => "");
    expect(held()).toEqual([t.runId, [t.thread.id]]);
    store.dismissInterrupted(t.project.id, t.thread.id);
    expect(held()).toEqual([undefined, []]);
    t.ctx.agent.cancel(t.runId);
    await t.idle();
  } finally { await t.done(); }
});

it.each(["message", "own"])("stops both when either is stopped (the %s one)", async (which) => {
  const t = await within();
  try {
    expect(t.ctx.agent.cancel(which === "own" ? t.own().id : t.runId)).toBe(true);
    await t.idle();
    expect(t.ctx.agent.store.runs(t.project.id, t.thread.id).map((run) => run.status)).toEqual(["cancelled", "cancelled"]);
    // nothing is left that keeps the conversation from going on
    t.release();
    t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: "Again" });
    await t.idle();
    expect(t.said().at(-1)![1]).toBe("Here you are.");
  } finally { await t.done(); }
});

it("goes on to the message when what came first failed on a limit, and waits for no limit then", async () => {
  const t = await within();
  try {
    // whoever listens to the end of the first and fails holds nothing up
    t.ctx.on("agent/run-ended", (run) => { if (run.id !== t.runId) throw new Error("a listener failed"); });
    t.ends({ stop: "error", error: "usage limit reached", limit: { until: Date.now() + 60_000 } });
    t.release();
    await t.idle();
    expect(t.events.slice(-3)).toEqual(["own error", "message runs", "message done"]);
    expect(t.ctx.agent.parked(t.project.id, t.thread.id)).toBeNull();
  } finally { await t.done(); }
});

it("tells whether a guest asked for what a run does: in it, said into it, or before one nobody asked for", async () => {
  const t = await setup();
  try {
    const { store } = t.ctx.agent;
    const ask = async (requestId: string, source: Record<string, string>) => { const { runId } = t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: requestId }, { requestId, source }); await t.idle(); return runId; };
    const last = () => store.runs(t.project.id, t.thread.id).at(-1)!.id;
    const guest = (runId: string) => store.guestAsked(t.project.id, runId);
    const mine = await ask("mine", { kind: "person" });
    expect(guest(mine)).toBe(false);
    const theirs = await ask("theirs", { kind: "person", guest: "true" });
    expect(guest(theirs)).toBe(true);
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    const onward = last();
    expect(guest(onward)).toBe(true);
    expect(guest(await ask("woken", { kind: "wakeup" }))).toBe(true);
    const again = await ask("again", { kind: "person" });
    expect(guest(again)).toBe(false);
    expect(guest(onward)).toBe(true);
    expect(guest(mine)).toBe(false);
    // Whose work these go on with, nothing says: a guest's, as soon as one has spoken.
    expect(guest(await ask("woken later", { kind: "wakeup" }))).toBe(true);
    expect(guest(await ask("started by itself", { kind: "auto-start" }))).toBe(true);
    expect(guest(await ask("pressed", { kind: "start" }))).toBe(false);
    expect(guest(await ask("sent back", { kind: "change-review", auto: "true" }))).toBe(true);
    expect(guest(await ask("passed on", { kind: "relay" }))).toBe(false);
    expect(guest(await ask("passed on for them", { kind: "relay", guest: "true" }))).toBe(true);
    store.recordSteer(t.project.id, t.thread.id, again, "person", "said", { guest: true });
    expect(guest(again)).toBe(true);
    // Paired between a try and the next: the same message still.
    expect(t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: "theirs" }, { requestId: "theirs", source: { kind: "person" } }).runId).toBe(theirs);
  } finally { await t.done(); }
});

it("does not take what began by itself after someone not paired spoke for the person's own once they say a word into it", async () => {
  const t = await setup();
  try {
    const { store } = t.ctx.agent;
    const ask = async (requestId: string, source: Record<string, string>) => { const { runId } = t.ctx.agent.send(t.project.id, t.thread.id, { kind: "text", text: requestId }, { requestId, source }); await t.idle(); return runId; };
    const by = (runId: string) => store.asker(t.project.id, runId);
    expect(by(await ask("in an hour", { kind: "person", unpaired: "true" }))).toEqual({ unpaired: true, overheard: true });
    const woken = await ask("the hour is over", { kind: "wakeup" });
    store.recordSteer(t.project.id, t.thread.id, woken, "person", "keep it short");
    expect(by(woken)).toEqual({ unpaired: true, overheard: true });
    const own = await ask("mine", { kind: "person" });
    store.recordSteer(t.project.id, t.thread.id, own, "person", "keep it short");
    // Theirs again to write, but still heard by the other.
    expect(by(own)).toEqual({ overheard: true });
  } finally { await t.done(); }
});

it("holds what it begins to what a listener gives the conversation first, and moves a guest's work on as theirs", async () => {
  const t = await setup();
  try {
    const { agent } = t.ctx;
    const heard: boolean[] = [];
    const began: (string | null | undefined)[] = [];
    let refuse = false;
    t.ctx.on("agent/run-started", (_run, thread) => void began.push(thread.permissionMode));
    t.ctx.on("agent/before-send", (thread, asked) => {
      if (refuse) return "not here";
      heard.push(!!asked?.guest);
      if (asked?.guest && !thread.permissionMode) agent.changePermissionMode(t.project.id, thread.id, "plan", { later: true });
    });
    agent.send(t.project.id, t.thread.id, { kind: "text", text: "mine" }, { requestId: "mine", source: { kind: "person" } });
    await t.idle();
    agent.send(t.project.id, t.thread.id, { kind: "text", text: "theirs" }, { requestId: "theirs", source: { kind: "person", guest: "true" } });
    await t.idle();
    expect(heard).toEqual([false, true]);
    expect(t.turns.map((turn) => turn.permissionMode)).toEqual(["default", "plan"]);
    expect(began.at(-1)).toBe("plan");
    // Refused, nothing is stopped or opened for it.
    refuse = true;
    const threads = agent.store.threads(t.project.id, null).length;
    await expect(agent.toBackground(t.project.id, t.thread.id)).rejects.toThrow("not here");
    expect(agent.store.threads(t.project.id, null)).toHaveLength(threads);
    refuse = false;
    const { runId } = await agent.toBackground(t.project.id, t.thread.id);
    await t.idle();
    expect(agent.store.guestAsked(t.project.id, runId)).toBe(true);
  } finally { await t.done(); }
});
