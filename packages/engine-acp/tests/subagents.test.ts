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
