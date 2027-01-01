import assert from "node:assert/strict";
import { stored } from "./entry.js";
import type { Entry, MemoryStore, Scope } from "./types.js";

/** An empty store and a scope it keeps; `other`, where it keeps more than one. */
export interface Opened {
  store: MemoryStore;
  scope: Scope;
  other?: Scope;
  /** Another store over the same entries, as another program or the next start of this one has it. */
  again?: () => Promise<MemoryStore>;
}
export interface StoreCheck {
  name: string;
  run(open: () => Promise<Opened>): Promise<void>;
}

export const sampleEntry = (id: string, over: Partial<Entry> = {}): Entry => ({
  id, kind: "rule", order: 1, title: `Title of ${id}`, body: `- Body of ${id}`, status: "active", areas: [], confirmed: null, meta: {}, updatedAt: 1000, ...over
});

const ids = async (store: MemoryStore, scope: Scope) => (await store.load(scope)).entries.map((entry) => entry.id);
const add = (...entries: Entry[]) => entries.map((entry) => ({ op: "put" as const, entry, expected: null }));

/** A disk may take a moment before it tells of anything, so there is more to tell of until it does. */
async function eventually(so: () => boolean, by: MemoryStore, scope: Scope, what: string): Promise<void> {
  for (let n = 0; n < 20; n++) {
    for (let i = 0; i < 20; i++, await new Promise((resolve) => setTimeout(resolve, 25))) if (so()) return;
    await by.commit(scope, add(sampleEntry(`more${n}`, { order: 100 + n })));
  }
  assert.fail(what);
}

/**
 * What `memory` counts on from any store, Tomrade's own included. Each is run on a new, empty store by whichever test
 * runner is at hand: `for (const check of STORE_CHECKS) it(check.name, () => check.run(open))`.
 */
export const STORE_CHECKS: readonly StoreCheck[] = [
  {
    name: "hands back what it was given, whole, with keys it does not know",
    async run(open) {
      const { store, scope } = await open();
      const given = sampleEntry("a", { areas: ["routing", "链接"], confirmed: "h", title: "Say: \"yes\" # not --- no", body: "- 规则\r\n  \u2028 \"quoted\"\n---\n", order: 1.5, meta: { lead: "\n\n", later: { deep: [1, null, true, "2027-01-01", "no"] } } });
      assert.deepEqual(await store.commit(scope, add(given)), { ok: true, entries: [stored(given)] });
      assert.deepEqual(await store.load(scope), { entries: [stored(given)], unreadable: [] });
    }
  },
  {
    name: "orders entries by their place, then by id",
    async run(open) {
      const { store, scope } = await open();
      await store.commit(scope, add(sampleEntry("c", { order: 2 }), sampleEntry("b", { order: 2 }), sampleEntry("d", { order: 1 })));
      assert.deepEqual(await ids(store, scope), ["d", "b", "c"]);
    }
  },
  {
    name: "changes nothing at all where one of the changes was made on something older",
    async run(open) {
      const { store, scope } = await open();
      await store.commit(scope, add(sampleEntry("a"), sampleEntry("b")));
      const [a, b] = (await store.load(scope)).entries;
      await store.commit(scope, [{ op: "put", entry: sampleEntry("a", { body: "- theirs" }), expected: a!.rev }]);
      const now = (await store.load(scope)).entries.find((entry) => entry.id === "a")!;
      const result = await store.commit(scope, [{ op: "remove", id: "b", expected: b!.rev }, { op: "put", entry: sampleEntry("a", { body: "- mine" }), expected: a!.rev }, ...add(sampleEntry("c"))]);
      assert.deepEqual(result, { ok: false, stale: [{ id: "a", now }] });
      assert.deepEqual(await ids(store, scope), ["a", "b"]);
    }
  },
  {
    name: "takes nothing for new that is there, nor changes or removes what is not",
    async run(open) {
      const { store, scope } = await open();
      await store.commit(scope, add(sampleEntry("a")));
      const [a] = (await store.load(scope)).entries;
      assert.deepEqual(await store.commit(scope, add(sampleEntry("a", { body: "- again" }))), { ok: false, stale: [{ id: "a", now: a }] });
      assert.deepEqual(await store.commit(scope, [{ op: "remove", id: "z", expected: "1" }]), { ok: false, stale: [{ id: "z", now: null }] });
      assert.deepEqual(await store.commit(scope, [{ op: "remove", id: "a", expected: a!.rev }]), { ok: true, entries: [] });
      assert.deepEqual(await ids(store, scope), []);
      assert.deepEqual(await store.commit(scope, [{ op: "put", entry: sampleEntry("a"), expected: a!.rev }]), { ok: false, stale: [{ id: "a", now: null }] });
    }
  },
  {
    name: "removes nothing that was changed since it was read",
    async run(open) {
      const { store, scope } = await open();
      await store.commit(scope, add(sampleEntry("a")));
      const [a] = (await store.load(scope)).entries;
      await store.commit(scope, [{ op: "put", entry: sampleEntry("a", { body: "- theirs" }), expected: a!.rev }]);
      const [now] = (await store.load(scope)).entries;
      assert.deepEqual(await store.commit(scope, [{ op: "remove", id: "a", expected: a!.rev }]), { ok: false, stale: [{ id: "a", now }] });
      assert.deepEqual(await ids(store, scope), ["a"]);
    }
  },
  {
    name: "lets one of two commits at once through where both are made on the same",
    async run(open) {
      const { store, scope } = await open();
      const came = await Promise.all(["- one", "- two"].map((body) => store.commit(scope, add(sampleEntry("a", { body })))));
      assert.deepEqual(came.map(({ ok }) => ok).sort(), [false, true]);
      const won = came.find((one) => one.ok) as { entries: unknown[] };
      assert.deepEqual((await store.load(scope)).entries, won.entries);
    }
  },
  {
    name: "still has it all when it is opened again, and tells of what the other changed",
    async run(open) {
      const { store, scope, again } = await open();
      if (!again) return;
      await store.commit(scope, add(sampleEntry("a"), sampleEntry("b", { order: 2 })));
      const second = await again();
      assert.deepEqual(await second.load(scope), await store.load(scope));
      let told = 0;
      const stop = store.watch(scope, () => told++);
      try {
        await second.commit(scope, add(sampleEntry("c", { order: 3 })));
        assert.deepEqual(await ids(store, scope), ["a", "b", "c"]);
        await eventually(() => told > 0, second, scope, "nobody was told of what the other changed");
      } finally {
        stop();
        await second.close?.();
      }
    }
  },
  {
    name: "keeps one scope's entries from another's",
    async run(open) {
      const { store, scope, other } = await open();
      if (!other) return;
      await store.commit(scope, add(sampleEntry("a")));
      assert.deepEqual(await ids(store, other), []);
    }
  },
  {
    name: "tells who watches of a change, until they stop",
    async run(open) {
      const { store, scope } = await open();
      let told = 0;
      const stop = store.watch(scope, () => told++);
      await store.commit(scope, add(sampleEntry("a")));
      await eventually(() => told > 0, store, scope, "nobody was told of a commit");
      stop();
      const before = told;
      await store.commit(scope, add(sampleEntry("b")));
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(told, before);
    }
  }
];
