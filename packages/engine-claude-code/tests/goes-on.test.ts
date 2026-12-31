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
import { Agent, type AgentTask, type TurnInput, type TurnIO, type TurnResult } from "@tomradex/agent";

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
  expect(goesOn).toHaveBeenCalledExactlyOnceWith({ what: 'Background command "make test" completed (exit code 0)', still: expect.any(Function) });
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

it("tells of its subagents and background commands while they work, with what each does, and of none once they or the process end", async () => {
  const told: AgentTask[][] = [];
  const tasks = (list: AgentTask[]) => { told.push(list); };
  const seen = () => told.map((list) => list.map((task) => `${task.kind}:${task.title}${task.doing ? ` (${task.doing})` : ""}`));
  // one it waits for within its turn, whose own command is not listed
  await turn("AWAITED", { tasks });
  expect(seen()).toEqual([["agent:Review the code"], ["agent:Review the code (Running the tests)"], []]);

  told.length = 0;
  await turn("HANDED_OUT", { tasks });
  // its turn is over and they go on: a watcher and a teammate are not listed
  expect(seen().at(-1)).toEqual(["other:make test", "agent:Check the docs"]);
  expect(told.at(-1)![1]!.startedAt).toBe(1234);
  await vi.waitFor(() => expect(seen().at(-1)).toEqual(["other:make test", "agent:Check the docs (Reading README.md)"]), { timeout: 3000 });
  expect(runtime.alive).toBe(true);
  pool.evict("thread");
  expect(told.at(-1)).toEqual([]);
  const ended = told.length;
  await pause(100);
  expect(told).toHaveLength(ended);
}, 15_000);

it("lists a subagent's own command only once the subagent is not listed, and takes messages that leave words out", async () => {
  const told: AgentTask[][] = [];
  expect((await turn("NESTED", { tasks: (list: AgentTask[]) => { told.push(list); } })).stop).toBe("end");
  expect(told[0]!.map((task) => [task.id, task.title])).toEqual([["a2", ""]]);
  await vi.waitFor(() => expect(told.at(-1)!.map((task) => task.id)).toEqual(["b1"]), { timeout: 3000 });
}, 15_000);

it("does not list the background command of a subagent its turn waits for until that one ends", async () => {
  const told: string[][] = [];
  await turn("AWAITED LEAVES", { tasks: (list: AgentTask[]) => { told.push(list.map((task) => task.id)); } });
  expect(told).toEqual([["a1"], ["a1"], ["a1"], ["b1"]]);
}, 15_000);

it("takes a subagent its turn waited for as gone when the turn is stopped", async () => {
  const told: AgentTask[][] = [];
  const stop = new AbortController();
  const tasks = (list: AgentTask[]) => { told.push(list); if (list.length) stop.abort(); };
  expect((await turn("AWAITED HANGS", { tasks, signal: stop.signal })).stop).toBe("cancelled");
  expect(told.at(0)).toHaveLength(1);
  expect(told.at(-1)).toEqual([]);
}, 15_000);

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

describe("a message that comes while the CLI works on something of its own", () => {
  /** A turn begun by a message, and each turn the CLI has for itself first, with what each said and was asked. */
  const both = async (text: string, own: Partial<TurnIO> = {}) => {
    const heard: { what: string | null; said: string[]; result: TurnResult }[] = [];
    const mine: string[] = [];
    const tools = (name: string) => ({ describe: () => [], execute: async () => name });
    const called: unknown[] = [];
    const call = async () => { called.push(await (ctx.mcp as unknown as { bindings: Map<string, { execute(name: string, args: unknown): Promise<unknown> }> }).bindings.get(runtime.token)!.execute("any", {})); };
    const result = await turn(text, {
      emit: (block) => { if (block.type === "text") mine.push(block.text); void call(); }, tools: tools("message"),
      requestPermission: async () => { throw new Error("asked in the wrong run"); },
      goesOn: async ({ what, within }) => {
        expect(within).toBe(true);
        const said: string[] = [];
        // the app takes a moment to open the run, and to close it
        await pause(50);
        const result = await turn("", { emit: (block) => { if (block.type === "text") said.push(block.text); void call(); }, tools: tools("own"), requestPermission: async () => "Allow once", ...own }, { onward: true });
        await pause(100);
        heard.push({ what, said, result });
        return true;
      }
    });
    return { result, mine, heard, called };
  };
  const what = 'Background command "make test" completed (exit code 0)';

  it.each([
    ["was begun and kept", "IN_30", 200, 1], ["comes next", "IN_30 GAP", 100, 1], ["comes twice", "IN_30 NO_TOOL TWICE", 250, 2], ["comes twice, not begun yet", "IN_30 GAP NO_TOOL TWICE", 100, 2]
  ])("is answered after that, each in a run of its own (its turn %s)", async (_when, first, after, times) => {
    await turn(first, { goesOn: () => new Promise(() => {}) });
    await pause(after);
    const { result, mine, heard, called } = await both("and then?");
    expect(result, result.error).toMatchObject({ stop: "end", metrics: { runtime: "warm" } });
    expect(mine).toEqual(["waiting"]);
    expect(heard.map((own) => own.said)).toEqual(Array(times).fill(["uploaded"]));
    expect(heard[0]!.what).toBe(what);
    for (const own of heard) expect(own.result).toMatchObject({ stop: "end", costUsd: expect.closeTo(0.02) });
    expect(result.costUsd).toBeCloseTo(0.02);
    expect(called).toEqual([...Array(times).fill("own"), "message"]);
    expect(logged().filter((line) => line.spawn)).toHaveLength(1);
    expect(logged().filter((line) => line.type === "user").at(-1)).toMatchObject({ priority: "later" });
    // the process goes on as any other
    expect((await turn("again")).metrics?.runtime).toBe("warm");
  }, 15_000);

  it("ends when the CLI answered it along with that after all", async () => {
    await turn("IN_30 GAP NO_TOOL MERGES", { goesOn: () => new Promise(() => {}) });
    await pause(100);
    const { result, mine, heard } = await both("and then?");
    expect(result.stop, result.error).toBe("end");
    expect(heard[0]!.said).toEqual(["uploaded"]);
    expect(mine).toEqual([]);
  }, 15_000);

  it("is answered after that by a CLI that does not name what it answers, and is not waited for when that answered it", async () => {
    await turn("IN_30 GAP NO_TOOL PLAIN", { goesOn: () => new Promise(() => {}) });
    await pause(100);
    const { result, mine, heard } = await both("and then?");
    expect(result.stop, result.error).toBe("end");
    expect([heard.map((own) => own.said), mine]).toEqual([[["uploaded"]], ["waiting"]]);

    await turn("IN_30 GAP NO_TOOL PLAIN MERGES", { goesOn: () => new Promise(() => {}) });
    (runtime as unknown as { patience: number }).patience = 200;
    await pause(100);
    const merged = await both("and then?");
    expect(merged.result.stop, merged.result.error).toBe("end");
    expect([merged.heard.map((own) => own.said), merged.mine]).toEqual([[["uploaded"]], []]);
  }, 15_000);

  it.each(["", "PLAIN"])("keeps its answer whole when a task ends in the middle of it (%s)", async (how) => {
    const goesOn = vi.fn(async () => false);
    const words: string[] = [];
    const result = await turn(`ENDS_MEANWHILE ${how}`, { goesOn, emit: (block) => { if (block.type === "text") words.push(block.text); } });
    expect(result.stop, result.error).toBe("end");
    expect(words).toEqual(["one moment", "waiting"]);
    expect(goesOn).not.toHaveBeenCalled();
  }, 15_000);

  it("goes unanswered, and nothing of that shows in its run, when no run may hear it or the message is stopped", async () => {
    await turn("IN_30 NO_TOOL", { goesOn: () => new Promise(() => {}) });
    await pause(200);
    said = [];
    expect((await turn("and then?", { goesOn: async () => false })).stop).toBe("error");
    expect(runtime.alive).toBe(false);

    runtime = undefined!;
    await turn("IN_30 GAP NO_TOOL", { goesOn: () => new Promise(() => {}) });
    await pause(100);
    said = [];
    const stop = new AbortController();
    const result = await turn("and then?", { signal: stop.signal, goesOn: async () => { stop.abort(); return (await turn("", { signal: stop.signal }, { onward: true })).stop === "cancelled"; } });
    expect(result.stop).toBe("cancelled");
    expect(said).toEqual([]);
    await vi.waitFor(() => expect(runtime.alive).toBe(false), { timeout: 5000 });
  }, 20_000);

  it("is still answered when the run of that is stopped by itself", async () => {
    await turn("IN_30 GAP NO_TOOL", { goesOn: () => new Promise(() => {}) });
    await pause(100);
    const stop = new AbortController();
    const { result, mine, heard } = await both("and then?", { signal: stop.signal, emit: () => stop.abort() });
    expect(heard[0]!.result.stop).toBe("cancelled");
    expect(result.stop, result.error).toBe("end");
    expect(mine).toEqual(["waiting"]);
  }, 15_000);
});
