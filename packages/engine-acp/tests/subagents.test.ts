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

// Read in the agents' own code (Cursor CLI 2026.10.22, Gemini CLI 0.65.0, Hermes's acp_adapter), not recorded from a real run.
it("lists the subagents of Cursor, Gemini CLI and Hermes from the tool each has for them until the call ends", () => {
  const s = new Subagents("main", (id) => id.split("__")[1] ? id.split("__")[0] : undefined);
  const start = (toolCallId: string, more: Json) => s.read({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", kind: "other", ...more });
  expect(start("c", { title: "Task: Check the docs", status: "pending", rawInput: { _toolName: "task", prompt: "Read", description: "Check the docs" } })).toBe(true);
  expect(start("invoke_agent__call_1", { title: "Generalist Agent", content: [], kind: "think" })).toBe(true);
  expect(start("tc-1", { title: "delegate_task: Review the code", content: [] })).toBe(true);
  expect(titles(s)).toEqual(["Check the docs", "Generalist Agent", "Review the code"]);
  expect(start("read_file__call_2", { title: "a.txt" })).toBe(false);
  expect(start("d", { title: "Update todos", rawInput: { _toolName: "updateTodos", todos: [] } })).toBe(false);
  expect(start("tc-2", { title: "terminal: grep delegate_task: x" })).toBe(false);
  for (const id of ["c", "invoke_agent__call_1", "tc-1"]) expect(s.read({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" })).toBe(true);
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

// As Antigravity 1.6.6 sends them.
const MAIN = "0ca8971c-0b80-460e-9df4-a31a1adc5074";
const X = "d65c2851-4ad9-44f9-89e8-9e98853ec01a";
const Y = "6c01d0bf-90eb-428f-8d66-946b6c9bd902";
const invoke = (id: string, Role: string, status: string) => ({ sessionUpdate: "tool_call_update", toolCallId: id, name: "invoke_subagent", title: "Run invoke_subagent", kind: "other", status, rawInput: { Role, Prompt: "Run it", TypeName: "self" } });
const runs = (child: string, toolSummary: string) => ({ sessionUpdate: "tool_call", toolCallId: `${child}:call_1`, name: "run_command", title: "sleep 8", kind: "execute", status: "pending", rawInput: { CommandLine: "sleep 8", toolSummary } });
const tells = (child: string, Recipient = MAIN, status = "completed") => ({ sessionUpdate: "tool_call_update", toolCallId: `${child}:call_2`, name: "send_message", title: "Run send_message", status, rawInput: { Message: "ok", Recipient } });

it("keeps the one Antigravity started until it reports to the conversation, and again if it goes on after", () => {
  const s = new Subagents(MAIN);
  for (const status of ["in_progress", "pending", "in_progress", "completed"]) s.read(invoke("a", "Review the code", status));
  expect(s.list()).toMatchObject([{ id: "a", title: "Review the code", doing: null }]);
  expect(s.read(runs(X, "Sleep and echo"))).toBe(true);
  expect(s.list()).toMatchObject([{ title: "Review the code", doing: "Sleep and echo" }]);
  expect([s.read(tells(X, Y)), s.read(tells(X, MAIN, "pending"))]).toEqual([false, false]);
  expect(s.read(tells(X))).toBe(true);
  expect(s.list()).toEqual([]);
  expect(s.read(runs(X, "Sleep and echo"))).toBe(true);
  expect(titles(s)).toEqual(["Review the code"]);
  expect(s.read(tells(X))).toBe(true);
  // one started later is its own
  s.read(invoke("b", "Check the docs", "completed"));
  s.read(invoke("c", "Check the docs", "in_progress"));
  expect(titles(s)).toEqual(["Check the docs"]);
});

it("names none of several Antigravity started at once, and keeps them until as many have reported", () => {
  const s = new Subagents(MAIN);
  for (const [id, role] of [["a", "Review the code"], ["b", "Check the docs"]] as const) for (const status of ["in_progress", "completed"]) s.read(invoke(id, role, status));
  expect([s.read(runs(X, "one")), s.read(runs(Y, "two")), s.read(tells(X))]).toEqual([false, false, false]);
  expect(s.list()).toMatchObject([{ title: "Review the code", doing: null }, { title: "Check the docs", doing: null }]);
  expect(s.read(tells(Y))).toBe(true);
  expect(s.list()).toEqual([]);
  // a word more from one of them does not end another started since
  s.read(invoke("c", "Fix it", "in_progress"));
  expect([s.read(runs(X, "more")), s.read(tells(X))]).toEqual([false, false]);
  expect(titles(s)).toEqual(["Fix it"]);
});
