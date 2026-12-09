/**
 * The digest: facts since a position, the cap, the shared position and the tool.
 * The moves, the news flag and the cap were first tested in PR #879's workcheck digest tests, by @ab2525.
 */
import type { Context } from "cordis";
import { expect, it } from "vitest";
import { fresh, settle as ready } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Digest, hasNews, type DigestFact, type DigestSource } from "@tomradex/digest";

async function boot() {
  const f = await fresh({ plugins: [Tools, Digest] });
  await ready();
  const p = f.project.id;
  const board = f.boards.list(p)[0]!.id;
  const make = (title: string, extra: Record<string, unknown> = {}) => f.items.create({ projectId: p, boardId: board, title, status: "todo", workType: "coding", by: "human", ...extra });
  const digest = f.ctx.digest;
  const told = (reading = digest.read(p)) => digest.settle(p, reading.position, reading.asOf);
  return { ...f, p, make, digest, told };
}

const source = (id: string, facts: () => DigestFact[]): DigestSource => ({ id, facts });
const plugin = (s: DigestSource) => ({ name: `source-${s.id}`, inject: ["digest"], apply: (ctx: Context) => void ctx.digest.source(s) });

it("a move after the position is a new fact, and is gone once told", async () => {
  const t = await boot();
  const a = t.make("A");
  t.told();
  t.items.update(t.p, a.id, { status: "verifying" }, "ai:test");
  const reading = t.digest.read(t.p);
  expect(reading.facts).toMatchObject([{ section: "moved", itemId: a.id, key: a.key, title: "A", new: true, data: { from: "todo", to: "verifying", by: "ai:test" } }]);
  expect(hasNews(reading)).toBe(true);
  t.told(reading);
  const after = t.digest.read(t.p);
  expect(after.facts).toEqual([]);
  expect(hasNews(after)).toBe(false);
});

it("reading does not move the position; settling does", async () => {
  const t = await boot();
  const a = t.make("A");
  t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  const first = t.digest.read(t.p);
  expect(t.digest.read(t.p).facts).toEqual(first.facts);
  expect(first.position.seq).toBeGreaterThan(first.since.seq);
  t.told(first);
  expect(t.digest.told(t.p)).toMatchObject({ seq: first.position.seq, seen: first.facts.map((f) => f.id) });
  expect(t.digest.read(t.p).since.seq).toBe(first.position.seq);
});

it("a ticket that moved several times is one fact, from where it started to where it ended up", async () => {
  const t = await boot();
  const a = t.make("A");
  const b = t.make("B");
  t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "ai:test");
  t.items.update(t.p, a.id, { status: "verifying" }, "sync:git");
  t.items.update(t.p, b.id, { status: "doing" }, "human");
  t.items.update(t.p, b.id, { status: "todo" }, "human");
  t.items.update(t.p, a.id, { title: "A, renamed" }, "human");
  const moved = t.digest.read(t.p).facts.filter((f) => f.section === "moved");
  // B came back to where it was: nothing to tell.
  expect(moved).toMatchObject([{ itemId: a.id, title: "A, renamed", data: { from: "todo", to: "verifying", by: "sync:git" } }]);
});

it("a ticket an agent filed is a created fact; a person's own is not", async () => {
  const t = await boot();
  t.told();
  const filed = t.make("Found on the way", { by: "ai:claude" });
  t.make("Mine");
  expect(t.digest.read(t.p).facts).toMatchObject([{ id: `created:${filed.id}`, section: "created", itemId: filed.id, new: true, data: { by: "ai:claude" } }]);
});

it("a project never told is read a day back", async () => {
  const t = await boot();
  const a = t.make("A");
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  expect(t.digest.told(t.p)).toBeNull();
  expect(t.digest.read(t.p).facts.map((f) => f.section)).toEqual(["moved"]);
  // The same history read two days later is too old to be news.
  const later = t.digest.read(t.p, Date.now() + 2 * 86_400_000);
  expect(later.facts).toEqual([]);
  expect(later.position.seq).toBe(later.since.seq);
});

it("a source's facts are read while its plugin is loaded, and a fact that still stands is new only once", async () => {
  const t = await boot();
  t.told();
  const wait: DigestFact = { id: "wait:1", section: "needs-you", data: { text: "Which database?" } };
  const fiber = t.ctx.plugin(plugin(source("asks", () => [wait])));
  await ready();
  const first = t.digest.read(t.p);
  expect(first.facts).toMatchObject([{ id: "wait:1", new: true }]);
  t.told(first);
  expect(t.digest.read(t.p).facts).toMatchObject([{ id: "wait:1", new: false }]);
  await fiber.dispose();
  expect(t.digest.read(t.p).facts).toEqual([]);
});

it("a source that throws costs its own facts only", async () => {
  const t = await boot();
  const a = t.make("A");
  t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  t.ctx.plugin(plugin(source("broken", () => {
    throw new Error("no");
  })));
  await ready();
  expect(t.digest.read(t.p).facts.map((f) => f.section)).toEqual(["moved"]);
});

it("over the cap, every section stays represented and the rest is counted", async () => {
  const t = await boot();
  t.told();
  for (let i = 0; i < 45; i++) t.items.update(t.p, t.make(`Busy ${i}`).id, { status: "doing" }, "ai:test");
  t.make("Idea", { by: "ai:claude" });
  t.ctx.plugin(plugin(source("asks", () => [{ id: "wait:1", section: "needs-you", data: {} }])));
  await ready();
  const reading = t.digest.read(t.p);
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
  t.told();
  t.items.update(t.p, a.id, { status: "doing" }, "human");
  t.told();
  expect(t.digest.told(other.id)).toBeNull();
  expect(t.digest.read(t.p).facts).toEqual([]);
});

it("the tool returns the facts and counts them as told, unless it only peeks", async () => {
  const t = await boot();
  const a = t.make("A");
  t.told();
  t.items.update(t.p, a.id, { status: "verifying" }, "ai:test");
  const call = (args: Record<string, unknown> = {}) => t.ctx.tools.execute("read_digest", args, { by: "ai:test", projectId: t.p }) as Promise<{ new: number; more: number; since: string; facts: Record<string, unknown>[] }>;
  const peeked = await call({ peek: true });
  expect(peeked).toMatchObject({ new: 1, more: 0, facts: [{ section: "moved", key: a.key, title: "A", new: true, data: { from: "todo", to: "verifying" } }] });
  expect(peeked.facts[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(await call()).toMatchObject({ new: 1 });
  expect(await call()).toMatchObject({ new: 0, facts: [] });
  expect(t.ctx.tools.served().map((tool) => tool.name)).toContain("read_digest");
});
