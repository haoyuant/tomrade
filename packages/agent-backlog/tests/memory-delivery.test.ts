/** What the planners' own model calls are told of the project: its brief, first and under one heading; never its rules or its decisions. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { expect, it, onTestFinished } from "vitest";
import { Agent } from "@tomradex/agent";
import backlog from "@tomradex/agent-backlog";
import engineLoop from "@tomradex/engine-loop";
import engineScripted from "@tomradex/engine-scripted";
import { FakeChatModel, fakeChat, type FakeTurn } from "@tomradex/llm";
import { Settings } from "@tomradex/settings";
import { REMEMBERED, fresh, memoryOutline, mentions, settle, writeDecisions } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

/** Plays `turns` of the assistant and records what each worker call is told. */
async function boot(turns: FakeTurn[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-memory-planners-"));
  writeDecisions(dir);
  const told: string[] = [];
  const whole: string[] = [];
  const model = fakeChat(new FakeChatModel(turns), (system, user) => {
    told.push(user);
    whole.push(`${system}\n${user}`);
    return system.includes("dependencies between backlog tickets") ? { add: [], remove: [] } : { epics: [{ title: "Cart", features: [{ title: "Add to cart" }] }], missing: [], duplicates: [], related: [] };
  });
  const storage = { name: "fake-storage", apply: (ctx: Context) => void ctx.provide("storage", { artifactDirFor: () => dir }) };
  const f = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json") }], storage, model, Agent, engineLoop, engineScripted, backlog] });
  await settle();
  onTestFinished(async () => {
    // Beside the brief nothing of the memory is told, in either part of any call.
    expect(whole.length).toBeGreaterThan(0);
    for (const text of whole) expect(mentions(text).filter((kind) => kind !== "brief")).toEqual([]);
    await f.ctx.fiber.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { agent } = f.ctx;
  const projectId = f.project.id;
  agent.setRules(projectId, REMEMBERED.rules);
  const say = async (input: Parameters<typeof agent.send>[2], threadId = agent.newThread(projectId).id) => {
    const { runId } = agent.send(projectId, threadId, input);
    await expect.poll(() => agent.store.run(projectId, runId)?.status).not.toBe("running");
  };
  return { ...f, agent, projectId, told, say };
}

/** What was told ahead of the ticket or requirement at hand. */
const ahead = (user: string, until: string) => memoryOutline(user.slice(0, user.indexOf(until)));

const KNOWN = `PROJECT (what the code already is and does):\n${REMEMBERED.brief}\n\n`;
const UNKNOWN = "PROJECT: no brief is recorded yet — nothing is known about what the code already does, so assume no capability is missing.\n\n";

it("tells find_gaps the brief, or that there is none", async () => {
  const t = await boot([]);
  const gaps = () => t.ctx.tools.execute("find_gaps", { requirement: "Sell bread" }, { by: "ai:test", projectId: t.projectId } as never);
  await gaps();
  t.agent.setBrief(t.projectId, REMEMBERED.brief);
  await gaps();
  expect(t.told.map((user) => ahead(user, "REQUIREMENT:"))).toEqual([UNKNOWN, KNOWN]);
});

const plans = (told: string[]) => told.filter((user) => user.includes("REQUIREMENT:")).map((user) => ahead(user, "REQUIREMENT:"));

it("tells the plan the brief", async () => {
  const t = await boot([{ toolCalls: [{ name: "plan_and_apply", args: { requirement: "Sell bread", rootTitle: "Bread" } }] }]);
  t.agent.setBrief(t.projectId, REMEMBERED.brief);
  await t.say({ kind: "text", text: "plan it" });
  expect(plans(t.told)).toEqual([KNOWN]);
});

it("tells the plan the brief when the intake's fixed questions lead to it", async () => {
  const t = await boot([]);
  t.agent.setBrief(t.projectId, REMEMBERED.brief);
  const thread = t.agent.newThread(t.projectId, "scripted");
  await t.say({ kind: "text", text: "Sell bread online" }, thread.id);
  // The workflow from the menu, an answer to each question it asks, then its last: whether to plan now.
  const picks = ["Requirement intake (fixed questions)", "Go"];
  for (let i = 0; i < 10; i++) {
    const { pending } = t.agent.thread(t.projectId, thread.id);
    if (!pending) break;
    await t.say({ kind: "answer", questionId: pending.question.id, value: picks.find((pick) => pending.question.options?.includes(pick)) ?? "An order is placed" }, thread.id);
  }
  expect(plans(t.told)).toEqual([KNOWN]);
});

it("tells the dependency review the brief", async () => {
  const t = await boot([{ toolCalls: [{ name: "review_dependencies", args: {} }] }, { text: "Checked." }]);
  t.agent.setBrief(t.projectId, REMEMBERED.brief);
  t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Anything", by: "human" });
  await t.say({ kind: "text", text: "check the order" });
  expect(t.told.map((user) => ahead(user, "CHANGES:"))).toEqual([KNOWN]);
});
