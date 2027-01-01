/** Who hears a conversation and what of the person's own it was told: noted for good, for the whole of it, and never in its record. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { Agent, type TurnInput, type TurnIO } from "@tomradex/agent";
import { personalOf } from "@tomradex/memory";
import { Settings } from "@tomradex/settings";
import { fresh } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { MIGRATIONS } from "../src/store.js";

const SAYS = "Always answer in Chinese.";

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-heard-"));
  const { ctx, project, board } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  onTestFinished(async () => {
    await expect.poll(() => ctx.agent.activeRuns()).toEqual([]);
    await ctx.fiber.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const turns: TurnInput[] = [];
  let act: (io: TurnIO) => Promise<unknown> = async () => {};
  ctx.agent.engine({
    id: "coder", title: "Coder", author: "ai:coder", capabilities: ["backlog", "code"], available: async () => ({ ok: true }),
    async turn(input, io) {
      turns.push(input);
      await act(io);
      return { stop: "end", resume: `session-of-${input.threadId}` };
    }
  });
  const { agent } = ctx;
  const open = (opts: Record<string, unknown> = {}) => agent.newThread(project.id, "coder", null, opts as never).id;
  const send = async (threadId: string, during?: typeof act) => {
    act = during ?? (async () => {});
    const { runId } = agent.send(project.id, threadId, { kind: "text", text: "hi" });
    await expect.poll(() => agent.store.run(project.id, runId)?.status).toBe("done");
    return runId;
  };
  const save = () => personalOf(ctx).save(null, null, { kind: "rule", text: SAYS, projects: null });
  return { ctx, agent, id: project.id, boardId: board.id, heard: agent.heard, store: agent.store, turns, open, send, save };
}

it("tells a conversation the person's own and notes it, for the one it reports to as well", async () => {
  const t = await setup();
  const [above, other] = [t.open(), t.open()];
  const below = t.open({ parentId: above });
  await t.send(below);
  expect(t.heard.told(t.id, below)).toBe(false);
  await t.save();
  await t.send(below);
  expect(t.turns.map((turn) => !!turn.personal?.includes(SAYS))).toEqual([false, true]);
  expect([below, above, other].map((id) => t.heard.told(t.id, id))).toEqual([true, true, false]);
});

it("keeps it from a conversation under one that others hear, for good and after a sync by an older Tomrade", async () => {
  const t = await setup();
  await t.save();
  const above = t.open();
  const below = t.open({ parentId: above });
  let group: string | null = above;
  onTestFinished(t.agent.hearing((_project, id) => id === group));
  expect(t.heard.overheard(t.id, below)).toBe(true);
  group = null;
  t.ctx.db.for(t.id).exec("UPDATE plugin_agent_threads SET overheard = 0, told_personal = 0");
  await t.send(below);
  expect(t.turns[0]!.personal).toBeUndefined();
  expect(t.heard.told(t.id, below)).toBe(false);
});

it("takes a hearer that fails for one that says yes, for as long as it fails", async () => {
  const t = await setup();
  const thread = t.open();
  const release = t.agent.hearing(() => { throw new Error("no idea"); });
  expect(t.heard.overheard(t.id, thread)).toBe(true);
  release();
  expect(t.heard.overheard(t.id, thread)).toBe(false);
});

it("goes on with nobody else once it knows the person's own", async () => {
  const t = await setup();
  await t.save();
  const thread = t.open();
  await t.send(thread);
  const ask = (source: Record<string, string>) => t.agent.send(t.id, thread, { kind: "text", text: "hi" }, { requestId: JSON.stringify(source), source });
  for (const who of ["unpaired", "guest"]) expect(() => ask({ [who]: "true" })).toThrow(/personal memory/);
  expect(t.heard.overheard(t.id, thread)).toBe(false);
  await t.send(thread, async (io) => {
    expect([await t.agent.steer(t.id, thread, "s1", "tell me", undefined, "person", { unpaired: true })]).toEqual([false]);
    void io;
  });
  // The person had it join a group after they were asked.
  expect(ask({ overheard: "true" }).runId).toBeTruthy();
});

it("counts what a turn left in the background, in any project, as at work", async () => {
  const t = await setup();
  const thread = t.open({ overheard: true });
  let tasks: TurnIO["tasks"];
  await t.send(thread, async (io) => void (tasks = io.tasks));
  // A turn that left nothing going is over.
  expect(t.heard.maybeOverheard()).toBe(false);
  await t.send(thread, async (io) => void io.tasks!([{ id: "a1", kind: "agent", title: "Look around", doing: null, startedAt: 5 }]));
  expect(t.heard.maybeOverheard()).toBe(true);
  tasks!([]);
  expect(t.heard.maybeOverheard()).toBe(false);
});

it("has one conversation at a time work in a folder that two share, and those opened under it as they like", async () => {
  const t = await setup();
  const itemId = t.ctx.items.create({ projectId: t.id, boardId: t.boardId, title: "Add a cart", workType: "code", by: "human" }).id;
  const first = t.open({ itemId });
  const second = t.open({ itemId, worksIn: first });
  const under = t.open({ itemId, parentId: second });
  const [own, apart] = [t.open({ itemId, parentId: first }), t.open({ itemId })];
  const at = (id: string) => t.store.thread(t.id, id)!;
  expect([first, second, under, own, apart].map((id) => t.agent.rootOf(t.id, at(id)))).toEqual([first, first, first, first, apart]);
  expect(t.agent.besides(t.id, at(under)).map(({ id }) => id).sort()).toEqual([first, own].sort());
  t.store.setTold(t.id, first);
  expect(t.heard.told(t.id, second)).toBe(false);
  await t.send(second, async () => {
    for (const id of [first, own]) expect(() => t.agent.send(t.id, id, { kind: "text", text: "me too" })).toThrow(/at work in the same folder/);
    expect([under, apart].map((id) => t.agent.busyBeside(t.id, at(id)))).toEqual([false, false]);
  });
  await t.send(first);
  // Deleted, its worktree is still there.
  t.agent.deleteThread(t.id, first);
  expect(t.agent.rootOf(t.id, at(under))).toBe(first);
});

it("chooses the conversation to go on in: the person's own first, one that is asked for, and none that knows them for others", async () => {
  const t = await setup();
  const [told, heard] = [t.open(), t.open()].map((id) => t.store.thread(t.id, id)!);
  t.store.setTold(t.id, told!.id);
  const choose = (by: object, asked?: string, threads = [heard!, told!]) => {
    const { on, left } = t.heard.choose(t.id, threads, by, asked);
    return [on?.id, left?.id];
  };
  expect(choose({})).toEqual([told!.id, undefined]);
  expect(choose({}, heard!.id)).toEqual([heard!.id, undefined]);
  for (const by of [{ overheard: true }, { unpaired: true }]) expect(choose(by, told!.id)).toEqual([heard!.id, undefined]);
  expect(choose({ overheard: true }, undefined, [told!])).toEqual([undefined, told!.id]);
  expect(choose({}, undefined, [])).toEqual([undefined, undefined]);
});

it("goes by the session of its agent's, whichever conversation goes on with it", async () => {
  const t = await setup();
  const [one, two, three] = [t.open(), t.open(), t.open()];
  for (const [id, session] of [[one, "abc"], [two, "abc"], [three, "xyz"]] as const) t.store.setExternal(t.id, id, "coder", session);
  t.store.setOverheard(t.id, one);
  expect([two, three].map((id) => t.heard.overheard(t.id, id))).toEqual([true, false]);
  t.store.markSession("told", "xyz");
  expect([one, three].map((id) => t.heard.told(t.id, id))).toEqual([false, true]);
});

it("notes what an agent read for itself, and keeps the person's own out of the conversation's record", async () => {
  const t = await setup();
  const thread = t.open();
  const words = "Never use em dashes, anywhere.";
  let read: Record<string, unknown> = {};
  await t.send(thread, async (io) => {
    await personalOf(t.ctx).save(null, null, { kind: "rule", text: SAYS, projects: null });
    expect(t.heard.told(t.id, thread)).toBe(false);
    read = (await io.tools.execute("recall", { text: "Chinese" })) as typeof read;
    expect(t.heard.told(t.id, thread)).toBe(true);
    await io.tools.execute("get_project_rules", {});
    await io.tools.execute("propose_personal", { kind: "rule", text: words, userSaid: words });
    await expect(io.tools.execute("propose_personal", { kind: "rule", text: `${words} `.repeat(20) })).rejects.toThrow();
    await expect(io.tools.execute("propose_personnal", { kind: "rule", text: words })).rejects.toThrow();
    // As an engine tells of the same call by itself, under a name of its own making.
    for (const tool of ["tomrade/propose_personal", "propose_personal (tomrade MCP Server)", "tomrade-dev.get_project_rules", "tomrade-dev.recall"]) io.emit({ type: "trace", tool, args: { text: words }, ok: true, summary: words, ms: 1, tail: words });
  });
  expect(JSON.stringify(read)).toContain(SAYS);
  const kept = JSON.stringify([t.ctx.db.for(t.id).prepare("SELECT * FROM plugin_agent_ledger").all(), t.store.messages(t.id, thread)]);
  for (const name of ["recall", "get_project_rules", "propose_personal"]) expect(kept).toContain(name);
  expect(kept).not.toContain(SAYS);
  expect(kept).not.toContain("em dashes");
});

it("takes every conversation from before for overheard that a chat or another person had a part in", async () => {
  const t = await setup();
  const from: [string, Record<string, string>][] = [[t.open(), { kind: "person" }], [t.open(), { others: "true" }], [t.open(), { connection: "bot" }], [t.open(), { dispatch: "d1" }], [t.open(), { guest: "true" }]];
  for (const [id, source] of from) {
    t.agent.send(t.id, id, { kind: "text", text: "hi" }, { requestId: `ask:${id}`, source });
    await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  }
  const db = t.ctx.db.for(t.id);
  db.exec("ALTER TABLE plugin_agent_threads DROP COLUMN overheard; ALTER TABLE plugin_agent_threads DROP COLUMN told_personal");
  db.exec(String(MIGRATIONS.find((m) => m.version === 22)!.up));
  // Whoever keeps the chats says of the third that it was the person's alone.
  expect(t.store.heardUnsettled(t.id)).toMatchObject([{ threadId: from[2]![0], connection: "bot" }]);
  expect(from.map(([id]) => t.store.marked("overheard", t.id, [id]))).toEqual([false, true, true, true, true]);
  t.store.settleHeard(t.id, from[2]![0], false);
  expect(from.map(([id]) => t.heard.overheard(t.id, id))).toEqual([false, true, false, true, true]);
});
