import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MIGRATIONS, NAMESPACE, TABLES, TableStore } from "@tomradex/memory";
import { fresh } from "@tomradex/testkit";
import { RamStore } from "./ram-store.js";
import { entry, storeContract } from "./store-contract.js";

async function tables() {
  const { ctx, project } = await fresh({ memory: false });
  ctx.db.migrate(NAMESPACE, MIGRATIONS, { tables: TABLES });
  const other = ctx.projects.create({ name: "Other", keyPrefix: "OT" });
  const store = new TableStore((projectId) => ctx.db.for(projectId));
  return { ctx, store, projectId: project.id, scope: { layer: "project", projectId: project.id } as const, other: { layer: "project", projectId: other.id } as const };
}

describe("the store Tomrade comes with", () => {
  storeContract(tables);

  it("tells of a row it cannot read, leaves the others readable, and lets nobody write over it", async () => {
    const { ctx, store, scope, projectId } = await tables();
    await store.commit(scope, [entry("a"), entry("b"), entry("c")].map((e) => ({ op: "put", entry: e, expected: null })));
    ctx.db.for(projectId).prepare("UPDATE plugin_memory_entries SET meta_json = '{' WHERE id = 'b'").run();
    ctx.db.for(projectId).prepare("UPDATE plugin_memory_entries SET kind = 'spell' WHERE id = 'c'").run();
    const { entries, unreadable } = await store.load(scope);
    expect(entries.map((e) => e.id)).toEqual(["a"]);
    expect(unreadable.map((p) => p.at).sort()).toEqual(["b", "c"]);
    expect(await store.commit(scope, [{ op: "put", entry: entry("b"), expected: null }])).toEqual({ ok: false, stale: [{ id: "b", now: null }] });
  });

  it("keeps nothing of the person's own", async () => {
    const { store } = await tables();
    await expect(store.load({ layer: "personal" })).rejects.toThrow("keeps no personal entries");
  });
});

describe("another store", () => {
  storeContract(async () => ({ store: new RamStore(), scope: { layer: "project", projectId: randomUUID() }, other: { layer: "personal" } }));
});
