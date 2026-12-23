import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Service, type Context } from "cordis";
import { afterEach, expect, it } from "vitest";
import { Agent } from "@tomradex/agent";
import { NightShifts, type NightShiftConfig } from "@tomradex/night-shift";
import { definePlugin, type StartingTicket } from "@tomradex/plugin-sdk";
import { Settings } from "@tomradex/settings";
import { fresh, sdk, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const MINUTE = 60_000;

/** Stands for code link: `start` is what both a run and a person's Start button call. */
class FakeCodeLink extends Service {
  static provide = "codeLink";
  sessions: { id: string; itemIds: string[]; state: string; mode: string; startedAt: number; threadId: string; branch: string; summary: null }[] = [];
  starts: string[] = [];
  store = { sessions: (_: string, q: { itemId: string }) => this.sessions.filter((s) => s.itemIds.includes(q.itemId)), links: () => [] };
  constructor(ctx: Context) {
    super(ctx, "codeLink");
  }
  startDefaults = () => null;
  deliveredInGit = () => true;
  start = async (_projectId: string, itemId: string) => {
    this.starts.push(itemId);
    this.sessions.push({ id: `s-${itemId}`, itemIds: [itemId], state: "running", mode: "terminal", startedAt: Date.now() + 1, threadId: `th-${itemId}`, branch: `b/${itemId}`, summary: null });
    return { ok: true, threadId: `th-${itemId}`, branch: `b/${itemId}` };
  };
}

let dispose: (() => Promise<unknown>) | null = null;
afterEach(async () => {
  await dispose?.();
  dispose = null;
});

async function boot(config: Partial<NightShiftConfig> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-gate-"));
  // the tests drive the clock themselves
  const f = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json") }], Agent, FakeCodeLink, [NightShifts, { tickMs: 3_600_000, settleMs: 3_600_000, ...config }]] });
  dispose = () => f.ctx.fiber.dispose();
  await settle();
  const code = f.ctx.codeLink as unknown as FakeCodeLink;
  const run = f.ctx.nightShift;
  const make = (title: string) => f.items.create({ projectId: f.project.id, boardId: f.board.id, title, status: "todo", workType: "coding", by: "human" });
  const plugin = async (hook: (ticket: StartingTicket) => unknown, name = "queue") => {
    const fiber = f.ctx.plugin(sdk(definePlugin({ inject: ["agent"], apply: async (p) => void (await p.agent.ticketStarting(hook as never)) }), { id: `someone/${name}`, namespace: name, origin: "extension", root: dir, dataDir: dir, title: `The ${name}`, holdTickets: true }));
    await fiber;
    await settle();
    return fiber;
  };
  const latest = () => run.list(f.project.id, 1)[0]!;
  return { ...f, code, run, make, plugin, latest };
}

it("a held ticket shows the reason, counts as no failure, and starts once the plugin lets it", async () => {
  const t = await boot();
  const asked: StartingTicket[] = [];
  let full = true;
  await t.plugin((ticket) => (asked.push(ticket), full ? { hold: "5 decisions are waiting for you" } : undefined));
  const a = t.make("A");
  const { id } = t.run.start(t.project.id, { itemIds: [a.id], maxFailures: 1 });
  const now = Date.now();
  await t.run.tick(now);
  expect(asked).toEqual([{ projectId: t.project.id, runId: id, itemId: a.id, key: a.key, title: "A" }]);
  expect(t.code.starts).toEqual([]);
  expect(t.latest()).toMatchObject({ status: "running", halt: null, failStreak: 0, tickets: [{ state: "queued", note: expect.stringMatching(/The queue.*5 decisions are waiting for you/) }] });
  // Not asked again until its minute is up, and said once however often it is held.
  await t.run.tick(now + MINUTE / 2);
  expect(asked).toHaveLength(1);
  await t.run.tick(now + MINUTE);
  expect(asked).toHaveLength(2);
  full = false;
  await t.run.tick(now + 2 * MINUTE);
  expect(t.code.starts).toEqual([a.id]);
  expect(t.latest().tickets[0]).toMatchObject({ state: "running", note: null });
  expect(t.latest().tickets[0]!.held).toBeUndefined();
  expect(t.latest().steps.map((s) => s.kind)).toEqual(["held", "started"]);
});

it("holding one ticket leaves the others to start", async () => {
  const t = await boot();
  const a = t.make("A");
  const b = t.make("B");
  await t.plugin((ticket) => (ticket.itemId === a.id ? { hold: "not this one" } : undefined));
  t.run.start(t.project.id, { itemIds: [a.id, b.id], concurrency: 1 });
  await t.run.tick();
  await t.run.tick();
  expect(t.code.starts).toEqual([b.id]);
});

it.each([
  ["slow", () => new Promise(() => {}), /did not say in time/],
  ["throwing", () => { throw new Error("boom"); }, /failed when asked/],
  ["reasonless", () => ({ hold: " " }), /failed when asked/]
])("a %s plugin does not keep a ticket from starting, and the run notes it", async (_name, hook, note) => {
  const t = await boot({ gateMs: 50 });
  await t.plugin(hook);
  const a = t.make("A");
  t.run.start(t.project.id, { itemIds: [a.id] });
  await t.run.tick();
  expect(t.code.starts).toEqual([a.id]);
  expect(t.latest()).toMatchObject({ failStreak: 0, steps: [{ kind: "started", note: expect.stringMatching(note) }] });
});

it("another plugin's hold stands when one beside it fails", async () => {
  const t = await boot();
  await t.plugin(() => { throw new Error("boom"); }, "broken");
  await t.plugin(() => ({ hold: "wait" }));
  t.run.start(t.project.id, { itemIds: [t.make("A").id] });
  await t.run.tick();
  expect(t.code.starts).toEqual([]);
});

it("a plugin removed while it holds a ticket, or while it is being asked, lets it start, and the run notes it", async () => {
  const t = await boot();
  const holding = await t.plugin(() => ({ hold: "wait" }));
  const a = t.make("A");
  t.run.start(t.project.id, { itemIds: [a.id] });
  const now = Date.now();
  await t.run.tick(now);
  expect(t.code.starts).toEqual([]);
  await holding.dispose();
  let answer: (value: unknown) => void = () => {};
  const asking = await t.plugin(() => new Promise((resolve) => (answer = resolve)), "late");
  const pass = t.run.tick(now + MINUTE);
  await settle();
  await asking.dispose();
  answer({ hold: "too late" });
  await pass;
  expect(t.code.starts).toEqual([a.id]);
  expect(t.latest().steps.at(-1)).toMatchObject({ kind: "started", note: expect.stringMatching(/The queue is no longer there.*The late is no longer there/) });
});

it("a person's Start is never asked about, and the run follows it rather than starting the ticket twice", async () => {
  const t = await boot();
  let asked = 0;
  await t.plugin(() => ((asked += 1), { hold: "wait" }));
  const a = t.make("A");
  t.run.start(t.project.id, { itemIds: [a.id] });
  const now = Date.now();
  await t.run.tick(now);
  expect(asked).toBe(1);
  // What the Start button calls.
  expect(await t.ctx.codeLink.start(t.project.id, a.id, { mode: "terminal" })).toMatchObject({ ok: true });
  await t.run.tick(now + MINUTE);
  expect(asked).toBe(1);
  expect(t.code.starts).toEqual([a.id]);
  expect(t.latest().tickets[0]).toMatchObject({ state: "running", threadId: `th-${a.id}`, branch: `b/${a.id}` });
});

it("a run stopped while a plugin is thinking starts nothing", async () => {
  const t = await boot();
  let answer: (value: unknown) => void = () => {};
  await t.plugin(() => new Promise((resolve) => (answer = resolve)));
  const { id } = t.run.start(t.project.id, { itemIds: [t.make("A").id] });
  const pass = t.run.tick();
  await settle();
  t.run.stop(t.project.id, id);
  answer(undefined);
  await pass;
  await t.run.tick();
  expect(t.code.starts).toEqual([]);
  expect(t.latest()).toMatchObject({ status: "ended", halt: "stopped", tickets: [{ state: "skipped" }] });
});
