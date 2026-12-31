import { expect, it } from "vitest";
import { stored, type Entry, type MemoryStore, type Scope } from "@tomradex/memory";

export const entry = (id: string, over: Partial<Entry> = {}): Entry => ({
  id, kind: "rule", order: 1, title: `Title of ${id}`, body: `- Body of ${id}`, status: "active", areas: [], confirmed: null, meta: {}, updatedAt: 1000, ...over
});

const ids = async (store: MemoryStore, scope: Scope) => (await store.load(scope)).entries.map((e) => e.id);

/** What `memory` counts on from any store. `open` hands over an empty one, and two scopes it keeps apart. */
export function storeContract(open: () => Promise<{ store: MemoryStore; scope: Scope; other: Scope }>): void {
  it("hands back what it was given, whole, with keys it does not know", async () => {
    const { store, scope } = await open();
    const given = entry("a", { areas: ["routing", "链接"], confirmed: "h", body: "- 规则\r\n  \u2028 \"quoted\"\n", order: 1.5, meta: { lead: "\n\n", later: { deep: [1, null, true] } } });
    expect(await store.commit(scope, [{ op: "put", entry: given, expected: null }])).toEqual({ ok: true, entries: [stored(given)] });
    expect(await store.load(scope)).toEqual({ entries: [stored(given)], unreadable: [] });
  });

  it("orders entries by their place, then by id", async () => {
    const { store, scope } = await open();
    await store.commit(scope, [entry("c", { order: 2 }), entry("b", { order: 2 }), entry("d", { order: 1 })].map((e) => ({ op: "put", entry: e, expected: null })));
    expect(await ids(store, scope)).toEqual(["d", "b", "c"]);
  });

  it("changes nothing at all where one of the changes was made on something older", async () => {
    const { store, scope } = await open();
    await store.commit(scope, [entry("a"), entry("b")].map((e) => ({ op: "put", entry: e, expected: null })));
    const [a, b] = (await store.load(scope)).entries;
    await store.commit(scope, [{ op: "put", entry: { ...a!, body: "- theirs" }, expected: a!.rev }]);
    const theirs = (await store.load(scope)).entries.find((e) => e.id === "a")!;
    const late = await store.commit(scope, [{ op: "remove", id: "b", expected: b!.rev }, { op: "put", entry: { ...a!, body: "- mine" }, expected: a!.rev }, { op: "put", entry: entry("new"), expected: null }]);
    expect(late).toEqual({ ok: false, stale: [{ id: "a", now: theirs }] });
    expect(await ids(store, scope)).toEqual(["a", "b"]);
  });

  it("does not write over an entry it was told is new, nor take away one that is gone", async () => {
    const { store, scope } = await open();
    await store.commit(scope, [{ op: "put", entry: entry("a"), expected: null }]);
    const [a] = (await store.load(scope)).entries;
    expect(await store.commit(scope, [{ op: "put", entry: entry("a", { body: "- again" }), expected: null }])).toEqual({ ok: false, stale: [{ id: "a", now: a }] });
    expect(await store.commit(scope, [{ op: "remove", id: "a", expected: a!.rev }])).toEqual({ ok: true, entries: [] });
    expect(await store.commit(scope, [{ op: "remove", id: "a", expected: a!.rev }])).toEqual({ ok: false, stale: [{ id: "a", now: null }] });
  });

  it("keeps one scope's entries from another's", async () => {
    const { store, scope, other } = await open();
    await store.commit(scope, [{ op: "put", entry: entry("a"), expected: null }]);
    expect(await ids(store, other)).toEqual([]);
  });

  it("tells who watches of a change, until they stop", async () => {
    const { store, scope } = await open();
    let told = 0;
    const stop = store.watch(scope, () => told++);
    await store.commit(scope, [{ op: "put", entry: entry("a"), expected: null }]);
    await expect.poll(() => told).toBeGreaterThan(0);
    stop();
    const before = told;
    await store.commit(scope, [{ op: "put", entry: entry("b"), expected: null }]);
    expect(told).toBe(before);
  });
}
