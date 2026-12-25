/**
 * The digest: facts since a position, the cap, the shared position and the tool.
 * The moves, the news flag and the cap were first tested in PR #879's workcheck digest tests, by @ab2525.
 */
import type { Context } from "cordis";
import { describe, expect, it } from "vitest";
import { fresh, settle as ready } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Digest, hasNews, type DigestFact, type DigestReading, type DigestSource, startOffers, type OfferLook } from "@tomradex/digest";

async function boot(config: Record<string, unknown> = {}) {
  const f = await fresh({ plugins: [Tools, [Digest, config]] });
  await ready();
  const p = f.project.id;
  const board = f.boards.list(p)[0]!.id;
  const make = (title: string, extra: Record<string, unknown> = {}) => f.items.create({ projectId: p, boardId: board, title, status: "todo", workType: "coding", by: "human", ...extra });
  const digest = f.ctx.digest;
  const told = async (given?: DigestReading) => {
    const reading = given ?? (await digest.read(p));
    digest.settle(p, reading.position, reading.asOf);
  };
  return { ...f, p, make, digest, told };
}

const source = (id: string, facts: () => DigestFact[]): DigestSource => ({ id, facts });
const plugin = (s: DigestSource) => ({ name: `source-${s.id}`, inject: ["digest"], apply: (ctx: Context) => void ctx.digest.source(s) });

it("a move after the position is a new fact, and is gone once told", async () => {
  const t = await boot();
  const a = t.make("A");
  await t.told();
  t.items.update(t.p, a.id, { status: "verifying" }, "ai:test");
  const reading = (await t.digest.read(t.p));
  expect(reading.facts).toMatchObject([{ section: "moved", itemId: a.id, key: a.key, title: "A", new: true, data: { from: "todo", to: "verifying", by: "ai:test" } }]);
  expect(hasNews(reading)).toBe(true);
  await t.told(reading);
  const after = (await t.digest.read(t.p));
  expect(after.facts).toEqual([]);
  expect(hasNews(after)).toBe(false);
});

it("reading does not move the position; settling does", async () => {
  const t = await boot();
  const a = t.make("A");
  await t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  const first = (await t.digest.read(t.p));
  expect((await t.digest.read(t.p)).facts).toEqual(first.facts);
  expect(first.position.seq).toBeGreaterThan(first.since.seq);
  await t.told(first);
  expect(t.digest.told(t.p)).toMatchObject({ seq: first.position.seq, seen: first.facts.map((f) => f.id) });
  expect((await t.digest.read(t.p)).since.seq).toBe(first.position.seq);
});

it("a ticket that moved several times is one fact, from where it started to where it ended up", async () => {
  const t = await boot();
  const a = t.make("A");
  const b = t.make("B");
  await t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "ai:test");
  t.items.update(t.p, a.id, { status: "verifying" }, "sync:git");
  t.items.update(t.p, b.id, { status: "doing" }, "human");
  t.items.update(t.p, b.id, { status: "todo" }, "human");
  t.items.update(t.p, a.id, { title: "A, renamed" }, "human");
  const moved = (await t.digest.read(t.p)).facts.filter((f) => f.section === "moved");
  // B came back to where it was: nothing to tell.
  expect(moved).toMatchObject([{ itemId: a.id, title: "A, renamed", data: { from: "todo", to: "verifying", by: "sync:git" } }]);
});

it("a ticket an agent filed is a created fact; a person's own is not", async () => {
  const t = await boot();
  await t.told();
  const filed = t.make("Found on the way", { by: "ai:claude" });
  t.make("Mine");
  expect((await t.digest.read(t.p)).facts).toMatchObject([{ id: `created:${filed.id}`, section: "created", itemId: filed.id, new: true, data: { by: "ai:claude" } }]);
});

it("a project never told is read a day back", async () => {
  const t = await boot();
  const a = t.make("A");
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  expect(t.digest.told(t.p)).toBeNull();
  expect((await t.digest.read(t.p)).facts.map((f) => f.section)).toEqual(["moved"]);
  // The same history read two days later is too old to be news.
  const later = (await t.digest.read(t.p, Date.now() + 2 * 86_400_000));
  expect(later.facts).toEqual([]);
  expect(later.position.seq).toBe(later.since.seq);
});

it("a source's facts are read while its plugin is loaded, and a fact that still stands is new only once", async () => {
  const t = await boot();
  await t.told();
  const wait: DigestFact = { id: "wait:1", section: "needs-you", data: { text: "Which database?" } };
  const fiber = t.ctx.plugin(plugin(source("asks", () => [wait])));
  await ready();
  const first = (await t.digest.read(t.p));
  expect(first.facts).toMatchObject([{ id: "wait:1", new: true }]);
  await t.told(first);
  expect((await t.digest.read(t.p)).facts).toMatchObject([{ id: "wait:1", new: false }]);
  await fiber.dispose();
  expect((await t.digest.read(t.p)).facts).toEqual([]);
});

it("a source that throws costs its own facts only", async () => {
  const t = await boot();
  const a = t.make("A");
  await t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  t.ctx.plugin(plugin(source("broken", () => {
    throw new Error("no");
  })));
  await ready();
  expect((await t.digest.read(t.p)).facts.map((f) => f.section)).toEqual(["moved"]);
});

it("a source may take its time, and one that takes too long costs its own facts only", async () => {
  const t = await boot({ sourceMs: 60 });
  await t.told();
  t.ctx.plugin(plugin({ id: "slow", facts: async () => [{ id: "checks:1", section: "checks", data: { state: "passed" } }] }));
  t.ctx.plugin(plugin({ id: "stuck", facts: () => new Promise<DigestFact[]>(() => {}) }));
  await ready();
  expect((await t.digest.read(t.p)).facts.map((f) => f.id)).toEqual(["checks:1"]);
});

it("a ticket whose last open blocker closed is unblocked, with the blockers that closed named", async () => {
  const t = await boot();
  const [a, b, c, d] = [t.make("A"), t.make("B"), t.make("C"), t.make("D")];
  t.items.addRelation(t.p, a.id, c.id);
  t.items.addRelation(t.p, b.id, c.id);
  t.items.addRelation(t.p, a.id, d.id);
  t.items.addRelation(t.p, c.id, d.id);
  await t.told();
  t.items.update(t.p, a.id, { status: "done" }, "sync:git");
  // B still blocks C, and C still blocks D.
  expect((await t.digest.read(t.p)).facts.filter((f) => f.section === "unblocked")).toEqual([]);
  t.items.update(t.p, b.id, { status: "done" }, "sync:git");
  const reading = await t.digest.read(t.p);
  expect(reading.facts.filter((f) => f.section === "unblocked")).toMatchObject([{ itemId: c.id, key: c.key, title: "C", new: true, data: { blockers: [a.key, b.key] } }]);
  await t.told(reading);
  expect((await t.digest.read(t.p)).facts).toEqual([]);
  // A blocker that closed before the position is not named again.
  t.items.update(t.p, c.id, { status: "cancelled" }, "human");
  expect((await t.digest.read(t.p)).facts.filter((f) => f.section === "unblocked")).toMatchObject([{ itemId: d.id, data: { blockers: [c.key] } }]);
});

it("a ticket in Doing or Verifying that nothing happened on for the set days is stale, once", async () => {
  const t = await boot({ staleDays: 3 });
  const DAY = 86_400_000;
  const [a, b, c] = [t.make("A", { status: "doing" }), t.make("B", { status: "verifying" }), t.make("C", { status: "doing" })];
  t.make("Waiting", { status: "todo" });
  await t.told();
  const now = Date.now();
  // What a source saw on a ticket counts as something happening on it.
  const seen = new Map([[c.id, now + 3 * DAY]]);
  t.ctx.plugin(plugin({ id: "sessions", facts: () => [], activity: () => seen }));
  await ready();
  expect((await t.digest.read(t.p, now + 2 * DAY)).facts).toEqual([]);
  const reading = await t.digest.read(t.p, now + 4 * DAY);
  expect(reading.facts.map((f) => [f.section, f.itemId, f.data.idleDays, f.new])).toEqual(expect.arrayContaining([["stale", a.id, 4, true], ["stale", b.id, 4, true]]));
  expect(reading.facts).toHaveLength(2);
  expect(reading.facts[0]!.data).toMatchObject({ status: expect.stringMatching(/doing|verifying/) });
  t.digest.settle(t.p, reading.position, reading.asOf);
  expect((await t.digest.read(t.p, now + 5 * DAY)).facts.map((f) => f.new)).toEqual([false, false]);
  // Something happening on it ends that, and the next silence is told again.
  seen.set(a.id, now + 4 * DAY);
  expect((await t.digest.read(t.p, now + 5 * DAY)).facts.map((f) => f.itemId)).toEqual([b.id]);
  expect((await t.digest.read(t.p, now + 8 * DAY)).facts.map((f) => [f.itemId, f.data.idleDays, f.new])).toEqual(expect.arrayContaining([[a.id, 4, true], [b.id, 8, false]]));
});

it("over the cap, every section stays represented and the rest is counted", async () => {
  const t = await boot();
  await t.told();
  for (let i = 0; i < 45; i++) t.items.update(t.p, t.make(`Busy ${i}`).id, { status: "doing" }, "ai:test");
  t.make("Idea", { by: "ai:claude" });
  t.ctx.plugin(plugin(source("asks", () => [{ id: "wait:1", section: "needs-you", data: {} }])));
  await ready();
  const reading = (await t.digest.read(t.p));
  expect(reading.facts).toHaveLength(40);
  expect(reading.more).toBe(7);
  expect(new Set(reading.facts.map((f) => f.section))).toEqual(new Set(["moved", "created", "needs-you"]));
  // The newest moves are the ones kept.
  expect(reading.facts[0]).toMatchObject({ section: "moved", title: "Busy 44" });
});

it("each project has its own position", async () => {
  const t = await boot();
  const other = t.projects.create({ name: "Other" });
  const a = t.make("A");
  await t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  await t.told();
  expect(t.digest.told(other.id)).toBeNull();
  expect((await t.digest.read(t.p)).facts).toEqual([]);
});

it("the tool returns the facts and counts them as told, unless it only peeks", async () => {
  const t = await boot();
  const a = t.make("A");
  await t.told();
  t.items.update(t.p, a.id, { status: "verifying" }, "ai:test");
  const call = (args: Record<string, unknown> = {}) => t.ctx.tools.execute("read_digest", args, { by: "ai:test", projectId: t.p }) as Promise<{ new: number; more: number; since: string; facts: Record<string, unknown>[] }>;
  const peeked = await call({ peek: true });
  expect(peeked).toMatchObject({ new: 1, more: 0, facts: [{ section: "moved", key: a.key, title: "A", new: true, data: { from: "todo", to: "verifying" } }] });
  expect(peeked.facts[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(await call()).toMatchObject({ new: 1 });
  expect(await call()).toMatchObject({ new: 0, facts: [] });
  expect(t.ctx.tools.served().map((tool) => tool.name)).toContain("read_digest");
});

describe("tickets a digest offers to start", () => {
  const look = (t: Awaited<ReturnType<typeof boot>>, over: Partial<OfferLook> = {}): OfferLook => ({ item: (id) => t.items.get(t.p, id), working: () => false, ...over });
  const offered = async (t: Awaited<ReturnType<typeof boot>>, over: Partial<OfferLook> = {}, max?: number) =>
    startOffers([{ reading: await t.digest.read(t.p), look: look(t, over) }], max).map((o) => o.key);

  it("are the ones whose last open blocker closed or that entered To Do, once", async () => {
    const t = await boot();
    const [a, b, c] = [t.make("A"), t.make("B"), t.make("C", { status: "backlog" })];
    const [later, planned, stays] = [t.make("Later", { status: "backlog" }), t.make("Planned", { status: "backlog" }), t.make("Stays")];
    t.items.addRelation(t.p, a.id, c.id);
    t.items.addRelation(t.p, b.id, c.id);
    t.items.addRelation(t.p, b.id, later.id);
    await t.told();
    expect(await offered(t)).toEqual([]);

    t.items.update(t.p, a.id, { status: "done" }, "sync:git");
    t.items.update(t.p, planned.id, { status: "todo" }, "human");
    // Entering To Do while a blocker is open is not ready; a ticket that only sat in To Do is not news.
    t.items.update(t.p, later.id, { status: "todo" }, "human");
    const reading = await t.digest.read(t.p);
    expect(startOffers([{ reading, look: look(t) }])).toEqual([{ projectId: t.p, itemId: planned.id, key: planned.key, title: "Planned", status: "todo" }]);
    await t.told(reading);
    expect(await offered(t)).toEqual([]);

    // The last blocker closes: C, not started and in Backlog, and Later, in To Do, are both free.
    t.items.update(t.p, b.id, { status: "done" }, "sync:git");
    expect((await offered(t)).sort()).toEqual([c.key, later.key].sort());
    expect(stays.status).toBe("todo");
    await t.told();
    expect(await offered(t)).toEqual([]);
  });

  it("leave out a ticket someone works on, one a rule holds back, and one that moved on", async () => {
    const t = await boot();
    const [a, b, c, d] = [t.make("A", { status: "backlog" }), t.make("B", { status: "backlog" }), t.make("C", { status: "backlog" }), t.make("D", { status: "backlog" })];
    await t.told();
    for (const item of [a, b, c, d]) t.items.update(t.p, item.id, { status: "todo" }, "human");
    t.items.update(t.p, d.id, { status: "doing" }, "ai:test");
    expect((await offered(t, { working: (id) => id === a.id, held: (item) => item.id === b.id }))).toEqual([c.key]);
  });

  it("are at most three, highest priority first and then by rank, across projects", async () => {
    const t = await boot();
    const made = [t.make("Low", { status: "backlog", priority: 1 }), t.make("First", { status: "backlog", priority: 2 }), t.make("Urgent", { status: "backlog", priority: 4 }), t.make("Second", { status: "backlog", priority: 2 }), t.make("High", { status: "backlog", priority: 3 })];
    await t.told();
    for (const item of made) t.items.update(t.p, item.id, { status: "todo" }, "human");
    // Ranked as made, whatever order they entered the column in.
    const ranked = { item: (id: string) => ({ ...t.items.get(t.p, id)!, rank: made.findIndex((m) => m.id === id) }) };
    expect(await offered(t, ranked)).toEqual([made[2]!.key, made[4]!.key, made[1]!.key]);
    expect(await offered(t, ranked, 5)).toEqual([made[2]!.key, made[4]!.key, made[1]!.key, made[3]!.key, made[0]!.key]);
    const reading = await t.digest.read(t.p);
    const elsewhere = { ...reading, projectId: "other", facts: reading.facts.filter((f) => f.itemId === made[0]!.id) };
    expect(startOffers([{ reading: elsewhere, look: look(t) }, { reading, look: look(t, { held: (item) => item.priority < 4 }) }]).map((o) => o.key)).toEqual([made[2]!.key, made[0]!.key]);
  });
});

it("what is ahead is never news, and takes only the room the rest leaves", async () => {
  const t = await boot();
  await t.told();
  const facts = (section: string, n: number): DigestFact[] => Array.from({ length: n }, (_, i) => ({ id: `${section}:${i}`, section, data: { kind: "wakeup" } }));
  let given = facts("ahead", 2);
  await t.ctx.plugin(plugin(source("next", () => given)));
  const only = await t.digest.read(t.p);
  expect(only.facts).toMatchObject([{ section: "ahead", new: false }, { section: "ahead", new: false }]);
  expect(hasNews(only)).toBe(false);
  given = [...facts("ahead", 5), ...facts("inbox", 38)];
  const full = await t.digest.read(t.p);
  expect(full.facts.filter((f) => f.section === "inbox")).toHaveLength(38);
  expect(full.facts.filter((f) => f.section === "ahead")).toHaveLength(2);
  expect(full.more).toBe(3);
});

it("read_digest gives what a wake-up is for only to its own conversation", async () => {
  const t = await boot();
  await t.ctx.plugin(plugin(source("next", () => [{ id: "w", section: "ahead", at: 5, threadId: "mine", data: { kind: "wakeup", conversation: "Salaries", text: "ask about the raise" } }])));
  const read = async (threadId?: string) => ((await t.ctx.tools.execute("read_digest", { peek: true }, { by: "ai:test", projectId: t.p, ...(threadId ? { run: { threadId } as never } : {}) })) as { facts: Record<string, unknown>[] }).facts;
  for (const other of [undefined, "a-group's"]) expect(await read(other)).toEqual([{ section: "ahead", new: false, at: "1970-01-01T00:00:00.005Z", data: { kind: "wakeup" } }]);
  expect(await read("mine")).toMatchObject([{ data: { conversation: "Salaries", text: "ask about the raise" } }]);
});
