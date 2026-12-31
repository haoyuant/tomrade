import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { AgentTask } from "@tomradex/agent";
import type { ThreadRow } from "@tomradex/code-sessions";
import { statusOf } from "../src/code-sessions/lists";
import { TaskList } from "../src/components/workspace/agent-panel/TaskList";
import { interpolate, message } from "../src/lib/dicts";

vi.mock("~/lib/i18n", () => ({ useI18n: () => ({ t: (key: string, vars?: Record<string, string | number>) => interpolate(message("zh", key), vars) }) }));

const task = (id: string, over: Partial<AgentTask> = {}): AgentTask => ({ id, kind: "agent", title: `task ${id}`, doing: null, startedAt: Date.now() - 65_000, ...over });
const shown = (tasks: AgentTask[], running: boolean) => renderToStaticMarkup(createElement(TaskList, { tasks, running })).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

it("says which subagents the conversation waits for, what each does and for how long, and that it goes on by itself", () => {
  expect(shown([task("a", { doing: "Reading a.ts" }), task("b"), task("c", { kind: "other", title: "make test" })], false))
    .toBe("在等子 agent · 2 task a Reading a.ts 1分05秒 task b 1分05秒 后台运行中 · 1 make test 1分05秒 有结果后它会自己接着做。");
  expect(shown([task("a")], true)).toBe("子 agent 在工作 · 1 task a 1分05秒");
  // it may leave a command going for good, so nothing says a result is awaited
  expect(shown([task("c", { kind: "other", title: "pnpm dev" })], false)).toBe("后台运行中 · 1 pnpm dev 1分05秒");
  expect(shown([], false)).toBe("");
});

it("lists the first few of many and counts the rest", () => {
  expect(shown(Array.from({ length: 6 }, (_, i) => task(String(i))), true)).toMatch(/· 6 .*task 3 \S+ 还有 2 个$/);
});

it("reads as running in the Terminal window's bar while a subagent works, not for a command left running", () => {
  const thread = (tasks?: ThreadRow["tasks"]): ThreadRow => ({ id: "th", title: "Ask", engine: "claude-code", engineName: null, itemId: null, key: null, ticketTitle: null, parentId: null, running: false, tasks, ticketDone: false, wait: null, createdAt: 1, updatedAt: 1 });
  const of = (tasks?: ThreadRow["tasks"]) => statusOf({ kind: "thread", id: "th", thread: thread(tasks), session: null });
  expect([of({ agents: 1, others: 0 }), of({ agents: 0, others: 1 }), of()]).toEqual(["run", "idle", "idle"]);
});
