import { fakeProgram, fresh, settle } from "@tomradex/testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Context } from "cordis";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import engineClaudeCode from "../src/index.js";
import { ClaudeRuntime } from "../src/sdk.js";
import { Tools } from "@tomradex/tools";
import { Mcp } from "@tomradex/mcp";
import { RuntimePool } from "@tomradex/engine-kit";
import { Settings } from "@tomradex/settings";
import { Agent, type TurnInput, type TurnIO, type TurnResult } from "@tomradex/agent";

const IDLE = 250;
let dir: string;
let log: string;
let ctx: Context;
let pool: RuntimePool<ClaudeRuntime>;
let runtime: ClaudeRuntime;
let said: string[];

const logged = (): any[] => {
  const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
};
const turn = (text: string, io: Partial<TurnIO> = {}, more: Partial<TurnInput> = {}): Promise<TurnResult> => {
  const input: TurnInput = { threadId: "thread", projectId: "project", purpose: "backlog", cwd: dir, input: { kind: "text", text }, messages: [], cards: [], brief: null, pending: null,
    options: { command: path.join(dir, process.platform === "win32" ? "claude.cmd" : "claude"), model: "fixed-model" }, env: { TOMRADE_TEST_LOG: log }, ...more };
  return pool.run("thread", "same", () => (runtime = new ClaudeRuntime(ctx, input)), input, { emit: (block) => { if (block.type === "text") said.push(block.text); }, delta() {}, progress() {}, signal: new AbortController().signal, resume: runtime?.session,
    tools: { describe: () => [], execute: async () => ({}) }, llm: null, playbooks: { index: () => [], open: () => null }, workflows: { list: () => [] },
    run: { id: "run", threadId: "thread", projectId: "project", author: "ai:claude-code", ledger: { all: () => [], find: () => undefined }, waivers: new Set(), scratch: new Map() }, ...io });
};
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-sdk-goes-on-"));
  log = path.join(dir, "requests.jsonl");
  said = [];
  fakeProgram(path.join(dir, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${path.resolve("packages/engine-claude-code/tests/fake-claude-goes-on.mjs")}' "$@"\n`);
  ctx = new Context();
  await ctx.plugin(Tools); await ctx.plugin(Mcp, { port: 0 });
  pool = new RuntimePool(3, IDLE);
  runtime = undefined!;
});
afterEach(async () => {
  pool.close();
  await ctx.fiber.dispose();
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
});

it("outlives the idle time with a command in the background, and its own turn after it is a run whose tools wait to be heard", async () => {
  const requestPermission = vi.fn(async () => "Allow once");
  let heard: Promise<TurnResult> | undefined;
  const goesOn = vi.fn(async () => {
    // the app takes a moment to open the run
    await pause(200);
    heard = turn("", { requestPermission }, { onward: true });
    return true;
  });
  expect((await turn(`IN_${IDLE * 3} test it`, { goesOn })).costUsd).toBeCloseTo(0.02);
  await pause(IDLE * 2);
  expect(runtime.alive).toBe(true);
  await vi.waitFor(() => expect(heard).toBeDefined(), { timeout: 5000 });
  const result = await heard!;
  expect(goesOn).toHaveBeenCalledExactlyOnceWith({ what: 'Background command "make test" completed (exit code 0)', still: expect.any(Function), from: ["run"] });
  expect(result).toMatchObject({ stop: "end", metrics: { runtime: "warm" } });
  expect(result.costUsd).toBeCloseTo(0.02);
  expect(said).toEqual(["waiting", "uploaded"]);
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(logged()).toContainEqual({ permission: "allow" });
  expect(logged().filter((line) => line.type === "user")).toHaveLength(1);
  // the work is over: it is idle like any other
  await vi.waitFor(() => expect(runtime.alive).toBe(false), { timeout: 3000 });
}, 15_000);

it("shows in the conversation, as a run of its own, a turn that begins the moment the one before ends", async () => {
  const settingsPath = path.join(dir, "settings.json");
  const bin = fakeProgram(path.join(dir, "claude-app"), `#!/bin/sh\nTOMRADE_TEST_LOG='${log}' exec '${process.execPath}' '${path.resolve("packages/engine-claude-code/tests/fake-claude-goes-on.mjs")}' "$@"\n`);
  fs.writeFileSync(settingsPath, JSON.stringify({ agent: { defaultEngine: "claude-code", engines: { "claude-code": { command: bin } } } }));
  const { ctx: app, project } = await fresh({ plugins: [Tools, [Settings, { path: settingsPath }], Agent, [Mcp, { port: 0 }], engineClaudeCode] });
  await settle();
  try {
    const thread = app.agent.newThread(project.id, "claude-code");
    app.agent.send(project.id, thread.id, { kind: "text", text: "AT_ONCE release it" });
    const talk = () => app.agent.store.messages(project.id, thread.id).map((m) => ("text" in m.block ? m.block.text : m.block.type));
    await expect.poll(talk, { timeout: 8000 }).toEqual(["AT_ONCE release it", "waiting", expect.stringContaining("Claude Code goes on"), "uploaded"]);
    await expect.poll(() => app.agent.activeRuns()).toEqual([]);
    app.agent.send(project.id, thread.id, { kind: "text", text: "and now?" });
    await expect.poll(() => talk().at(-1), { timeout: 8000 }).toBe("waiting");
    expect(logged().filter((line) => line.spawn)).toHaveLength(1);
  } finally { await app.fiber.dispose(); }
}, 20_000);

it("ends when nothing may run in the conversation, and leaves the turn to the person's message when that comes first", async () => {
  await turn("IN_50", { goesOn: async () => false });
  await vi.waitFor(() => expect(runtime.alive).toBe(false), { timeout: 3000 });
  expect(said).toEqual(["waiting"]);

  runtime = undefined!;
  let still: (() => boolean) | undefined;
  await turn("IN_50", { goesOn: async (about) => { still = about.still; await vi.waitFor(() => expect(about.still()).toBe(false), { timeout: 5000 }); return true; } });
  await vi.waitFor(() => expect(still?.()).toBe(true), { timeout: 3000 });
  said = [];
  const result = await turn("and then?", { requestPermission: async () => "Allow once" });
  expect(result.stop, result.error).toBe("end");
  expect(said).toEqual(["uploaded", "waiting"]);
}, 15_000);

it("is idle with only a watcher left, and a stop ends what runs in the background", async () => {
  await turn("WATCHER");
  await vi.waitFor(() => expect(runtime.alive).toBe(false), { timeout: 3000 });

  runtime = undefined!;
  await turn("SERVER");
  await pause(IDLE * 2);
  expect(runtime.alive).toBe(true);
  const stop = new AbortController();
  expect((await turn("again", { signal: stop.signal, emit: () => stop.abort() })).stop).toBe("cancelled");
  expect(runtime.alive).toBe(false);
}, 15_000);

it("keeps a second turn of its own for a run of its own when both came before anyone listened", async () => {
  const runs: Promise<TurnResult>[] = [];
  const goesOn: TurnIO["goesOn"] = async () => {
    await pause(250);
    while (runs.length && runtime.busy) await pause(10);
    runs.push(turn("", { goesOn }, { onward: true, permissionMode: "acceptEdits" }));
    return true;
  };
  await turn("IN_30 NO_TOOL TWICE", { goesOn }, { permissionMode: "default" });
  await vi.waitFor(() => expect(runs).toHaveLength(2), { timeout: 5000 });
  for (const result of await Promise.all(runs)) expect(result.stop, result.error).toBe("end");
  expect(said).toEqual(["waiting", "uploaded", "uploaded"]);
}, 15_000);

it("is not taken for idle between the end of its last task and the turn about it", async () => {
  pool = new RuntimePool(0, IDLE);
  const goesOn = vi.fn(async () => false);
  await turn("IN_30 GAP NO_TOOL", { goesOn });
  await vi.waitFor(() => expect(goesOn).toHaveBeenCalledOnce(), { timeout: 3000 });
}, 15_000);

it("follows a permission mode picked between turns, ends for one it cannot take, and never answers under a mode left behind", async () => {
  await turn("SERVER", {}, { permissionMode: "default" });
  const first = runtime;
  pool.follow("thread", "plan");
  await vi.waitFor(() => expect(logged()).toContainEqual({ mode: "plan" }), { timeout: 3000 });
  expect(first.alive).toBe(true);
  // the pool still knows it by the mode it was opened with
  await turn("SERVER", {}, { permissionMode: "default" });
  expect(first.alive).toBe(false);
  expect(runtime).not.toBe(first);
  pool.follow("thread", "local");
  expect(runtime.alive).toBe(false);
}, 15_000);

it("ends when its turn is stopped before it is heard", async () => {
  await turn("IN_30", { goesOn: () => new Promise(() => {}) });
  await pause(200);
  const stop = new AbortController();
  stop.abort();
  expect((await turn("", { signal: stop.signal }, { onward: true })).stop).toBe("cancelled");
  expect(runtime.alive).toBe(false);
}, 15_000);

it("holds a tool of its second turn until that turn's own run listens", async () => {
  let calls = 0;
  const goesOn: TurnIO["goesOn"] = async () => {
    // the second run is never opened
    if (++calls > 1) return new Promise(() => {});
    await pause(250);
    void turn("", { goesOn }, { onward: true });
    return true;
  };
  await turn("IN_30 NO_TOOL TWICE THEN_TOOL", { goesOn });
  await vi.waitFor(() => expect(calls).toBe(2), { timeout: 5000 });
  await pause(200);
  expect(logged()).not.toContainEqual({ hook: true });
}, 15_000);

describe("the runs whose work it may go on about", () => {
  let from: (string[] | undefined)[];
  let now: number;
  const run = (id: string): Partial<TurnIO> => ({ run: { id } as TurnIO["run"], goesOn: async (about) => {
    from.push(about.from?.toSorted());
    const own = `own-${from.length}`;
    void (async () => { while (runtime.busy) await pause(5); if (about.still()) await turn("", run(own), { onward: true }); })();
    return true;
  } });
  /** What each turn the CLI began by itself since was said to come from. */
  const origins = async (n: number) => {
    await vi.waitFor(() => expect(from).toHaveLength(n), { timeout: 5000 });
    await pause(60);
    await vi.waitFor(() => expect(runtime.busy).toBe(false));
    return from;
  };
  const silence = () => { now += 60_000; };

  beforeEach(() => {
    from = []; now = 0;
    pool = new RuntimePool(3, 5000);
    const real = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => real() + now);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it("are the one that began it, for each of two that end together", async () => {
    await turn("TASK_a_40 TASK_b_40", run("group"));
    expect(await origins(2)).toEqual([["group"], ["group"]]);
  });

  it("count work of another run while that runs, and until the CLI has surely said all about it", async () => {
    await turn("TASK_server", run("desktop"));
    await turn("TASK_a_40", run("group"));
    expect(await origins(1)).toEqual([["desktop", "group"]]);
    await turn("OVER_server", run("group"));
    await turn("TASK_b_40", run("group"));
    expect((await origins(2))[1]).toEqual(["desktop", "group"]);
    silence();
    await turn("TASK_c_40", run("group"));
    expect((await origins(3))[2]).toEqual(["group"]);
  });

  it("drop what was read within a turn once silence follows, also when the next word comes with no turn between", async () => {
    await turn("TASK_x", run("desktop"));
    await turn("OVER_x", run("desktop"));
    silence();
    await turn("TASK_y TASK_z_150", run("group"));
    await turn("OVER_y", run("desktop"));
    silence();
    expect(await origins(1)).toEqual([["group"]]);
  });

  it("include a watcher that speaks while it runs, whatever ended before", async () => {
    await turn("TASK_watch EVENT_150", run("desktop"));
    await turn("TASK_quick", run("group"));
    await turn("OVER_quick", run("group"));
    expect(await origins(1)).toEqual([["desktop", "group"]]);
  });

  it("include those of work that was under way and may have begun the task", async () => {
    await turn("TASK_helper", run("desktop"));
    await turn("TASK_nested", run("group"));
    await turn("OVER_helper", run("desktop"));
    silence();
    await turn("EVENT_40", run("group"));
    expect(await origins(1)).toEqual([["desktop", "group"]]);
    await turn("OVER_nested", run("group"));
    silence();
    await turn("TASK_later EVENT_40", run("group"));
    expect((await origins(2))[1]).toEqual(["group"]);
  });

  it.each(["TASK_mate", "TASK_feed", "SCHEDULE"])("include what wakes the CLI without keeping the process alive: %s", async (what) => {
    await turn(what, run("desktop"));
    silence();
    await turn("TASK_a EVENT_40", run("group"));
    expect(await origins(1)).toEqual([["desktop", "group"]]);
  });

  it("are not hidden by the CLI's own housekeeping, nor by a schedule of the same chat", async () => {
    await turn("TASK_a UPKEEP EVENT_40", run("group"));
    expect(await origins(1)).toEqual([["group"]]);
    await turn("OVER_a SCHEDULE EVENT_40", run("group"));
    expect((await origins(2))[1]).toEqual(["group"]);
  });

  it("are not named for a task of an earlier process, nor for a turn nothing explains", async () => {
    await turn("RESTORED TASK_a EVENT_40", run("group"));
    expect(await origins(1)).toEqual([undefined]);
    runtime.close();
    runtime = undefined!;
    await turn("EVENT_40", run("group"));
    expect((await origins(2))[1]).toBeUndefined();
  });
});
