import { expect, it } from "vitest";
import { CodexSubagents } from "../src/subagents.js";

type Json = Record<string, any>;
// Shaped by the protocol of codex-cli 0.167.1 (`codex app-server generate-ts`), not recorded from a real run.
const item = (threadId: string, value: Json, method = "item/started") => [method, { threadId, turnId: "t", item: value }] as const;
const call = (tool: string, agentsStates: Json, prompt: string | null = null) =>
  item("main", { type: "collabAgentToolCall", id: "c", tool, status: "completed", senderThreadId: "main", receiverThreadIds: Object.keys(agentsStates), prompt, agentsStates }, "item/completed");
const titles = (s: CodexSubagents) => s.list().map((one) => one.title);

it("lists the agents Codex spawned until their states say they are done", () => {
  const s = new CodexSubagents("main");
  expect(s.read(...call("spawnAgent", { a: { status: "pendingInit", message: null } }, "Review the code"))).toBe(true);
  expect(s.read(...call("spawnAgent", { b: { status: "running", message: null } }, "Check the docs"))).toBe(true);
  expect(titles(s)).toEqual(["Review the code", "Check the docs"]);
  expect(s.read(...call("wait", { a: { status: "completed", message: "ok" }, b: { status: "running", message: null } }))).toBe(true);
  expect(titles(s)).toEqual(["Check the docs"]);
  expect(s.read(...call("closeAgent", { b: { status: "errored", message: "x" } }))).toBe(true);
  expect(s.list()).toEqual([]);
});

it("follows an agent's own thread: what it does, its end, and another task given to it", () => {
  const s = new CodexSubagents("main");
  expect(s.read("thread/started", { thread: { id: "a", parentThreadId: "main", agentNickname: "Ada", agentRole: null } })).toBe(true);
  expect(s.read(...item("a", { type: "commandExecution", id: "x", command: "sleep 8", status: "inProgress" }))).toBe(true);
  expect(s.list()).toMatchObject([{ id: "a", kind: "agent", title: "Ada" }]);
  expect(s.list()[0].doing).toContain("sleep 8");
  expect(s.read("turn/completed", { threadId: "a", turn: { id: "t", status: "completed" } })).toBe(true);
  expect(s.read("thread/status/changed", { threadId: "a", status: { type: "idle" } })).toBe(false);
  expect(s.read("thread/status/changed", { threadId: "a", status: { type: "active", activeFlags: [] } })).toBe(true);
  expect(s.list()).toMatchObject([{ title: "Ada", doing: null }]);
  expect(s.read("thread/closed", { threadId: "a" })).toBe(true);
});

it("reads an agent's activity, also one an agent started itself", () => {
  const s = new CodexSubagents("main");
  s.read(...item("main", { type: "subAgentActivity", id: "1", kind: "started", agentThreadId: "a", agentPath: "/root/review" }));
  s.read(...item("a", { type: "subAgentActivity", id: "2", kind: "started", agentThreadId: "b", agentPath: "/root/review/docs" }));
  expect(titles(s)).toEqual(["review", "docs"]);
  s.read(...item("main", { type: "subAgentActivity", id: "3", kind: "interrupted", agentThreadId: "a", agentPath: "/root/review" }));
  expect(titles(s)).toEqual(["docs"]);
  // the turn ended without it; what it does in a later turn lists it again
  expect(s.clear()).toBe(true);
  expect(s.list()).toEqual([]);
  s.read(...item("b", { type: "commandExecution", id: "x", command: "sleep 8", status: "inProgress" }));
  expect(titles(s)).toEqual(["docs"]);
});

it("hears no other thread, nor the conversation's own turns", () => {
  const s = new CodexSubagents("main");
  expect(s.read("thread/started", { thread: { id: "main", parentThreadId: null } })).toBe(false);
  expect(s.read("thread/started", { thread: { id: "z", parentThreadId: "elsewhere" } })).toBe(false);
  expect(s.read("turn/started", { threadId: "z", turn: { id: "t" } })).toBe(false);
  expect(s.read("turn/started", { threadId: "main", turn: { id: "t" } })).toBe(false);
  expect(s.list()).toEqual([]);
});

it("does not list one that was closed while it worked, one only sent a message, or one reopened with nothing to do", () => {
  const s = new CodexSubagents("main");
  s.read(...call("spawnAgent", { a: { status: "running", message: null } }, "Review the code"));
  // Codex says here how it was before it was closed
  expect(s.read(...call("closeAgent", { a: { status: "running", message: null } }))).toBe(true);
  expect(s.read(...call("closeAgent", { a: { status: "running", message: null } }))).toBe(false);
  expect(s.read(...call("resumeAgent", { a: { status: "pendingInit", message: null } }))).toBe(false);
  expect(s.read(...item("main", { type: "subAgentActivity", id: "1", kind: "interacted", agentThreadId: "a", agentPath: "/root/review" }))).toBe(false);
  expect(s.list()).toEqual([]);
  expect(s.read("turn/started", { threadId: "a", turn: { id: "t" } })).toBe(true);
  expect(titles(s)).toEqual(["Review the code"]);
});

it("takes a message out of shape for no news", () => {
  const s = new CodexSubagents("main");
  s.read("thread/started", { thread: { id: "a", parentThreadId: "main" } });
  const odd = { toString: null };
  expect(s.read(...item("main", { type: "collabAgentToolCall", tool: "wait", receiverThreadIds: 5 }))).toBe(false);
  expect(s.read(...item("main", { type: "subAgentActivity", kind: "started", agentThreadId: "b", agentPath: odd }))).toBe(false);
  expect(s.read(...item("a", { type: "fileChange", changes: [null] }))).toBe(false);
  expect(s.list()).toHaveLength(1);
});

it("lists one of an earlier process that a message set to work, whichever Codex says first", () => {
  const woken = item("main", { type: "subAgentActivity", id: "1", kind: "interacted", agentThreadId: "a", agentPath: "/root/review" });
  const s = new CodexSubagents("main");
  expect(s.read("turn/started", { threadId: "a", turn: { id: "t" } })).toBe(false);
  expect(s.read(...woken)).toBe(true);
  expect(titles(s)).toEqual(["review"]);
  expect(s.read("turn/completed", { threadId: "a", turn: { id: "t" } })).toBe(true);
  expect(s.read(...woken)).toBe(false);
  const later = new CodexSubagents("main");
  expect([later.read(...woken), later.read("turn/started", { threadId: "a", turn: { id: "t" } })]).toEqual([false, true]);
  expect(titles(later)).toEqual(["review"]);
});
