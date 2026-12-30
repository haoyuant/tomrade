import { fakeProgram } from "@tomradex/testkit";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Context } from "cordis";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createClaudeCodeEngine } from "../src/index.js";
import { Tools } from "@tomradex/tools";
import { Mcp } from "@tomradex/mcp";
import type { Engine, TurnInput, TurnIO } from "@tomradex/agent";

let dir: string;
let log: string;
let ctx: Context;
let engine: Engine;
let said: string[];

const logged = (): any[] => {
  const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line));
};
const turn = (text: string, io: Partial<TurnIO> = {}) => {
  const input: TurnInput = { threadId: "thread", projectId: "project", purpose: "backlog", cwd: dir, input: { kind: "text", text }, messages: [], cards: [], brief: null, pending: null,
    options: { command: path.join(dir, process.platform === "win32" ? "claude.cmd" : "claude"), model: "fixed-model" }, env: { TOMRADE_TEST_LOG: log } };
  return engine.turn(input, { emit: (block) => { if (block.type === "text") said.push(block.text); }, delta() {}, progress() {}, signal: new AbortController().signal, resume: "fake-claude-session",
    tools: { describe: () => [], execute: async () => ({}) }, llm: null, playbooks: { index: () => [], open: () => null }, workflows: { list: () => [] },
    run: { id: "run", threadId: "thread", projectId: "project", author: "ai:claude-code", ledger: { all: () => [], find: () => undefined }, waivers: new Set(), scratch: new Map() }, ...io });
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-sdk-notice-"));
  log = path.join(dir, "requests.jsonl");
  said = [];
  fakeProgram(path.join(dir, "claude"), `#!/bin/sh\nexec '${process.execPath}' '${path.resolve("packages/engine-claude-code/tests/fake-claude-notice.mjs")}' "$@"\n`);
  ctx = new Context();
  await ctx.plugin(Tools); await ctx.plugin(Mcp, { port: 0 });
  engine = createClaudeCodeEngine(ctx);
});
afterEach(async () => {
  engine.release?.({ projectId: "project", threadId: "thread" });
  await ctx.fiber.dispose();
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
});

it("goes on past the CLI's own turn on a cut-off background task to the answer to its message, asking the person and counting both", async () => {
  const requestPermission = vi.fn(async () => "Allow once");
  const result = await turn("ASK release it", { requestPermission });
  expect(result.stop, result.error).toBe("end");
  expect(said).toEqual(["released"]);
  expect(requestPermission).toHaveBeenCalledOnce();
  expect(logged()).toContainEqual({ permission: "allow" });
  expect(result.costUsd).toBeCloseTo(0.04);
  expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 6 });
  // the next message on the same process counts only itself
  const next = await turn("again");
  expect(next.metrics?.runtime).toBe("warm");
  expect(next.costUsd).toBeCloseTo(0.02);
}, 15_000);

const answered = () => logged().filter((line) => line.answering).length;

it.each(["SLOW_NOTICE", "LATE_NOTICE", "TWO_NOTICES", "a live session"])("stopped before its message is taken up (%s), leaves nothing to run unheard, and the next message is answered at once", async (when) => {
  const live = when === "a live session";
  if (live) {
    expect((await turn("GOES_ON test it", { goesOn: () => new Promise(() => {}) })).stop).toBe("end");
    await new Promise((resolve) => setTimeout(resolve, 250));
    said = [];
  }
  const before = answered();
  const abort = new AbortController();
  const running = turn(`${when} release it`, { signal: abort.signal });
  if (when === "LATE_NOTICE") await vi.waitFor(() => expect(logged().some((line) => line.type === "user")).toBe(true), { timeout: 10_000 });
  else if (live) await new Promise((resolve) => setTimeout(resolve, 50));
  else await vi.waitFor(() => expect(said).toEqual(["the tests were cut off"]), { timeout: 10_000 });
  abort.abort();
  expect((await running).stop).toBe("cancelled");
  const next = turn("again");
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect((await next).stop).toBe("end");
  expect(said.at(-1)).toBe("released");
  expect(answered()).toBe(before + 1);
  expect(logged().filter((line) => line.spawn)).toHaveLength(2);
}, 20_000);

it.each(["SLOW_NOTICE", "TWO_NOTICES", "a live session"])("takes messages sent mid-run only once its own message is being answered (%s)", async (when) => {
  if (when === "a live session") {
    await turn("GOES_ON test it", { goesOn: () => new Promise(() => {}) });
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  const before = answered();
  const at: number[] = [];
  const result = await turn(`${when} release it`, { steerTo: () => { at.push(answered()); } });
  expect(result.stop, result.error).toBe("end");
  expect(at).toEqual([before + 1]);
}, 15_000);
