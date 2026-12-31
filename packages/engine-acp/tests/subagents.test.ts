import { expect, it } from "vitest";
import { Subagents } from "../src/subagents.js";

type Json = Record<string, any>;
const titles = (s: Subagents) => s.list().map((one) => one.title);

// As OpenCode 1.19.4 sends them.
it("lists OpenCode's subagents from the call that names one until it ends", () => {
  const s = new Subagents();
  const input = (description: string) => ({ description, prompt: "Run it", subagent_type: "general" });
  expect(s.read({ sessionUpdate: "tool_call", toolCallId: "a", title: "task", kind: "think", status: "pending", rawInput: {} })).toBe(false);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "a", title: "Review the code", kind: "think", status: "in_progress", rawInput: input("Review the code") })).toBe(true);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "a", title: "Review the code", kind: "think", status: "in_progress", rawInput: input("Review the code") })).toBe(false);
  s.read({ sessionUpdate: "tool_call_update", toolCallId: "b", title: "Check the docs", kind: "think", status: "in_progress", rawInput: input("Check the docs") });
  expect(s.list()).toMatchObject([{ id: "a", kind: "agent", title: "Review the code", doing: null }, { id: "b", title: "Check the docs" }]);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "a", title: "Review the code", status: "completed" })).toBe(true);
  expect(titles(s)).toEqual(["Check the docs"]);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" })).toBe(true);
  expect(s.list()).toEqual([]);
});

// As CodeBuddy 2.187.0 sends them.
const buddy = (id: string, more: Json, meta: Json = {}) => ({ sessionUpdate: "tool_call", toolCallId: id, title: "general-purpose", status: "pending", ...more,
  _meta: { "codebuddy.ai/toolName": "Agent", ...Object.fromEntries(Object.entries(meta).map(([key, value]) => [`codebuddy.ai/${key}`, value])) } });
const team = (...members: Json[]) => ({ sessionUpdate: "session_info_update", _meta: { "codebuddy.ai/teamUpdate": { type: "member_status_change", members } } });

it("lists a subagent CodeBuddy waits for, with what it does", () => {
  const s = new Subagents();
  expect(s.read(buddy("a", { title: "Agent", status: "in_progress", rawInput: {} }))).toBe(false);
  expect(s.read(buddy("a", { rawInput: { description: "Review the code" } }, { isSubagent: true, isBackground: false }))).toBe(true);
  expect(s.read(buddy("c", { title: "`sleep 8`", rawInput: { command: "sleep 8", description: "Run sleep 8" } }, { toolName: "Bash", parentToolCallId: "a" }))).toBe(true);
  expect(s.list()).toMatchObject([{ id: "a", title: "Review the code", doing: "Run sleep 8" }]);
  s.read({ ...buddy("c", {}, { parentToolCallId: "a" }), sessionUpdate: "tool_call_update", title: undefined, status: "completed" });
  expect(titles(s)).toEqual(["Review the code"]);
  expect(s.read({ ...buddy("a", {}), sessionUpdate: "tool_call_update", status: "completed" })).toBe(true);
  expect(s.list()).toEqual([]);
});

it("keeps one CodeBuddy left in the background until its team says it is done, though its call ended at once", () => {
  const s = new Subagents();
  s.read(buddy("a", { rawInput: { description: "Review the code", run_in_background: true } }, { isSubagent: true, isBackground: true }));
  s.read(buddy("b", { rawInput: { description: "Check the docs", run_in_background: true } }, { isSubagent: true, isBackground: true }));
  expect(s.read(team())).toBe(false);
  s.read(team({ status: "running", parentToolCallId: "a" }, { status: "running", parentToolCallId: "b" }));
  for (const id of ["a", "b"]) s.read({ ...buddy(id, {}), sessionUpdate: "tool_call_update", status: "completed" });
  expect(titles(s)).toEqual(["Review the code", "Check the docs"]);
  expect(s.read(team({ status: "completed", parentToolCallId: "a" }, { status: "running", parentToolCallId: "b" }))).toBe(true);
  expect(titles(s)).toEqual(["Check the docs"]);
  expect(s.read(team())).toBe(true);
  expect(s.list()).toEqual([]);
});

// Read in the agents' own code (Cursor CLI 2026.10.22, Gemini CLI 0.65.0), not recorded from a real run.
it("lists the subagents of Cursor and Gemini CLI from the tool each has for them until the call ends", () => {
  const s = new Subagents((id) => id.split("__")[1] ? id.split("__")[0] : undefined);
  const start = (toolCallId: string, more: Json) => s.read({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", kind: "other", ...more });
  expect(start("c", { title: "Task: Check the docs", status: "pending", rawInput: { _toolName: "task", prompt: "Read", description: "Check the docs" } })).toBe(true);
  expect(start("invoke_agent__call_1", { title: "Generalist Agent", content: [], kind: "think" })).toBe(true);
  expect(titles(s)).toEqual(["Check the docs", "Generalist Agent"]);
  expect(start("read_file__call_2", { title: "a.txt" })).toBe(false);
  expect(start("d", { title: "Update todos", rawInput: { _toolName: "updateTodos", todos: [] } })).toBe(false);
  expect(start("e", { title: "delegate_task: Review the code", content: [] })).toBe(false);
  for (const id of ["c", "invoke_agent__call_1"]) expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" })).toBe(true);
  expect(s.list()).toEqual([]);
});

it("takes no other call for a subagent, and drops one whose start failed", () => {
  const s = new Subagents();
  for (const call of [{ title: "task", kind: "think", rawInput: { description: "Plan it" } }, { title: "Agent", rawInput: { prompt: "x" } }, { title: "bash", rawInput: { command: "ls", description: "List" } }])
    expect(s.read({ sessionUpdate: "tool_call", toolCallId: call.title, status: "in_progress", ...call })).toBe(false);
  s.read(buddy("a", { rawInput: { description: "Review" } }, { isSubagent: true, isBackground: true }));
  expect(s.read({ ...buddy("a", {}), sessionUpdate: "tool_call_update", status: "failed" })).toBe(true);
  s.read(buddy("b", { rawInput: { description: "Review" } }, { isSubagent: true }));
  expect(s.clear()).toBe(true);
  expect(s.clear()).toBe(false);
});

// As Antigravity's ACP server (agy_acp_server.par) sends them: one call for both, which ends at once, and no word of when they are done.
it("keeps those Antigravity started for the rest of the turn, unless they were not let start", () => {
  const s = new Subagents();
  const both = [{ Model: "inherit", Prompt: "Run it", Role: "Review login", TypeName: "self" }, { Prompt: "Run it", TypeName: "self" }];
  const ask = (toolCallId: string) => s.read({ sessionUpdate: "tool_call", toolCallId, title: "Run invoke_subagent?", kind: "other", status: "pending", rawInput: { Subagents: both } });
  const start = (toolCallId: string, sessionUpdate = "tool_call_update") => s.read({ sessionUpdate, toolCallId, title: "Running invoke_subagent", kind: "other", status: "in_progress", rawInput: {} });
  // not at work while the person is asked
  expect([ask("a"), s.list().length]).toEqual([false, 0]);
  expect(start("a")).toBe(true);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: "Parallel subagent launch" })).toBe(false);
  s.read({ sessionUpdate: "tool_call", toolCallId: "x", title: "sleep 12; echo one", kind: "execute", status: "pending", rawInput: { CommandLine: "sleep 12; echo one" } });
  expect(s.list()).toMatchObject([{ id: "a/0", title: "Review login", doing: null }, { id: "a/1", title: "subagent" }]);
  ask("n");
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "n", status: "failed" })).toBe(false);
  expect([ask("b"), start("b"), s.list().length]).toEqual([false, true, 4]);
  expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed" })).toBe(true);
  expect(s.list().map((one) => one.id)).toEqual(["a/0", "a/1"]);
  expect(s.clear()).toBe(true);
  // allowed for good, the call does not say whom it starts
  expect(start("c", "tool_call")).toBe(true);
  expect(titles(s)).toEqual(["subagent"]);
  expect(s.read({ sessionUpdate: "tool_call", toolCallId: "g", title: "grep invoke_subagent src", kind: "execute", status: "in_progress", rawInput: {} })).toBe(false);
});

it("takes a message out of shape for no news", () => {
  const s = new Subagents();
  const odd = { toString: null };
  for (const update of [
    { _meta: { "codebuddy.ai/teamUpdate": { members: [null] } } },
    { sessionUpdate: "tool_call", toolCallId: "a", title: odd, rawInput: { Subagents: [null] } },
    { sessionUpdate: "tool_call", toolCallId: "b", title: odd, rawInput: null, _meta: null },
    { sessionUpdate: "tool_call", toolCallId: 5 }
  ]) expect(s.read(update)).toBe(false);
  expect(s.list()).toEqual([]);
});
