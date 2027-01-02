import { describe, expect, it } from "vitest";
import { CORE_RULES, commonState, mergeStates, type LogOp, type MergeState } from "../src/merge.js";

const item = (id: string, key: number, patch: Record<string, unknown> = {}) => ({
  id,
  project_id: "p",
  board_id: "b",
  key_num: key,
  title: `Item ${key}`,
  body: null,
  kind: "ticket",
  status: "backlog",
  priority: 2,
  parent_id: null,
  rank: 0,
  updated_at: 100,
  updated_by: "human",
  version: 1,
  human_locked: 0,
  ...patch
});

const state = (items: Record<string, unknown>[], extra: Partial<MergeState["tables"]> = {}): MergeState => ({
  project: { id: "p", name: "P", description: null, key_prefix: "APP", created_at: 1 },
  tables: { items, ...extra }
});

const op = (device: string, seq: number, at: number, entityId: string, patch: Record<string, unknown>): LogOp => ({
  device,
  deviceSeq: seq,
  at,
  by: "human",
  entity: "item",
  entityId,
  op: "update",
  patch
});

const merge = (base: MergeState | null, ours: MergeState, theirs: MergeState, logs = { ours: [] as LogOp[], theirs: [] as LogOp[] }) =>
  mergeStates({ base, ours, theirs, logs, rules: CORE_RULES });

describe("two states with no recorded common one", () => {
  it("keep every row that no log tells of, but a deleted item's; of two that differ the later stands, ours without a time", () => {
    const delivery = (id: string, itemId: string, patch: Record<string, unknown> = {}) => ({ id, project_id: "p", item_id: itemId, sequence: 1, state: "active", updated_at: 100, ...patch });
    const known = state([item("a", 1), item("b", 2)]);
    const ours = state([item("a", 1)], { deliveries: [delivery("d1", "a", { state: "completed" })], labels: [{ id: "l1", name: "mine" }, { id: "l2", name: "ours" }], fields: [{ id: "f1", name: "Old", updated_at: 1 }] });
    const theirs = state([item("a", 1), item("b", 2)], { deliveries: [delivery("d1", "a", { updated_at: 300 }), delivery("d2", "b")], labels: [{ id: "l1", name: "theirs" }, { id: "l3", name: "new" }], fields: [{ id: "f1", name: "New", updated_at: 2 }] });
    const { tables } = merge(commonState(known, ours, theirs, CORE_RULES), ours, theirs).merged;
    expect(tables.items.map((r) => r.id)).toEqual(["a"]);
    expect(tables.deliveries).toEqual([delivery("d1", "a", { state: "completed" })]);
    expect(tables.labels).toEqual([{ id: "l1", name: "mine" }, { id: "l2", name: "ours" }, { id: "l3", name: "new" }]);
    expect(tables.fields).toEqual([{ id: "f1", name: "New", updated_at: 2 }]);
  });
});

describe("a label both sides made", () => {
  const label = (id: string) => ({ id, project_id: "p", name: "ui" });
  const worn = (itemId: string, labelId: string) => ({ item_id: itemId, label_id: labelId });
  const items = [item("a", 1), item("b", 2)];

  it("is one, and a ticket labelled under the id another machine let go keeps it", () => {
    const base = state(items, { labels: [label("f")], item_labels: [worn("a", "f")] });
    const ours = state(items, { labels: [label("f")], item_labels: [worn("a", "f"), worn("b", "f")] });
    const theirs = state(items, { labels: [label("0")], item_labels: [worn("a", "0")] });
    for (const { merged } of [merge(base, ours, theirs), merge(base, theirs, ours)]) {
      expect(merged.tables.labels).toEqual([label("0")]);
      expect(merged.tables.item_labels).toEqual([worn("a", "0"), worn("b", "0")]);
    }
  });

  it("stays off a ticket it was taken from meanwhile", () => {
    const base = state(items, { labels: [label("f")], item_labels: [worn("a", "f")] });
    const ours = state(items, { labels: [label("f")], item_labels: [] });
    const theirs = state(items, { labels: [label("0")], item_labels: [worn("a", "0")] });
    expect(merge(base, ours, theirs).merged.tables.item_labels).toEqual([]);
  });
});

describe("three-way merge", () => {
  it("takes a row changed on one side exactly as that side has it, version included", () => {
    const base = state([item("a", 1)]);
    // The second one's clock runs behind: its edit is stamped before the base's own.
    for (const at of [200, 50]) {
      const edited = state([item("a", 1, { title: "Renamed", updated_at: at, updated_by: "ai:mcp", version: 2 })]);
      expect(merge(base, base, edited).merged.tables.items).toEqual(edited.tables.items);
      expect(merge(base, edited, base).merged.tables.items).toEqual(edited.tables.items);
    }
  });

  it("moves the version past both sides once, and settles: taking the merge in changes nothing more", () => {
    const base = state([item("a", 1)]);
    const ours = state([item("a", 1, { status: "doing", updated_at: 200, version: 2 })]);
    const theirs = state([item("a", 1, { title: "Renamed", updated_at: 300, version: 4 })]);
    const { merged } = merge(base, ours, theirs);
    expect(merged.tables.items[0]).toMatchObject({ status: "doing", title: "Renamed", version: 5 });
    expect(merge(theirs, theirs, merged).merged).toEqual(merged);
    expect(merge(theirs, merged, theirs).merged).toEqual(merged);
  });

  it("leaves the version alone when one side already holds everything the merge would", () => {
    const base = state([item("a", 1)]);
    const less = state([item("a", 1, { status: "doing", updated_at: 200, version: 2 })]);
    // The same row with its columns in another order.
    const more = state([Object.fromEntries(Object.entries(item("a", 1, { status: "doing", title: "Renamed", updated_at: 300, version: 3 })).reverse())]);
    expect(merge(base, less, more).merged.tables.items[0]).toMatchObject({ status: "doing", title: "Renamed", version: 3 });
    expect(merge(base, more, less).merged.tables.items[0]).toMatchObject({ status: "doing", title: "Renamed", version: 3 });
  });

  it("moves the version past a side whose row the merge replaced, so a write that read it is refused", () => {
    const base = state([item("a", 1)]);
    const row = (patch: Record<string, unknown>) => state([item("a", 1, { updated_at: 200, ...patch })]);
    const cases = [
      { name: "the same field on both sides", loser: row({ title: "Mine", version: 2 }), winner: row({ title: "Theirs", version: 2 }) },
      { name: "fewer edits under a higher version", loser: row({ status: "doing", version: 5 }), winner: row({ status: "doing", title: "Theirs", version: 3 }) },
      { name: "an edit taken back", loser: row({ version: 3 }), winner: row({ title: "Theirs", version: 2 }) }
    ];
    const theirs = [op("m2", 9, 2000, "a", { title: "Theirs" })];
    for (const { name, loser, winner } of cases) {
      const above = Number(loser.tables.items[0].version) + 1;
      expect(merge(base, loser, winner, { ours: [], theirs }).merged.tables.items[0], name).toMatchObject({ title: "Theirs", version: above });
      expect(merge(base, winner, loser, { ours: theirs, theirs: [] }).merged.tables.items[0], name).toMatchObject({ title: "Theirs", version: above });
    }
  });

  it("refuses incompatible delivery histories instead of importing two active deliveries", () => {
    const delivery = (id: string, sequence: number) => ({ id, item_id: "a", sequence, state: "active" });
    const base = state([item("a", 1)]);
    expect(() => merge(base, state([item("a", 1)], { deliveries: [delivery("one", 1)] }), state([item("a", 1)], { deliveries: [delivery("two", 2)] }))).toThrow("Delivery sync conflict");
    const both = state([item("a", 1)], { deliveries: [delivery("a:delivery:1", 1)] });
    expect(merge(base, both, both).merged.tables.deliveries).toHaveLength(1);
  });

  it("without a common state, takes the later row where no log speaks: a delivery closed and followed by another stays closed", () => {
    const delivery = (sequence: number, state: string, updated_at: number) => ({ id: `a:delivery:${sequence}`, item_id: "a", sequence, state, updated_at });
    const ours = state([item("a", 1)], { deliveries: [delivery(1, "completed", 20), delivery(2, "active", 20)] });
    const theirs = state([item("a", 1)], { deliveries: [delivery(1, "active", 10)] });
    const states = (merged: MergeState) => merged.tables.deliveries!.map((d) => d.state);
    expect(states(merge(null, ours, theirs).merged)).toEqual(["completed", "active"]);
    expect(states(merge(null, theirs, ours).merged)).toEqual(["completed", "active"]);
    // Whatever the clock of the machine that still has it open says.
    const ahead = state([item("a", 1)], { deliveries: [delivery(1, "active", 99)] });
    expect(states(merge(null, ours, ahead).merged)).toEqual(["completed", "active"]);
  });

  it("commits an undo that orphans a concurrently submitted file reference and flags it", () => {
    const resource = { id: "r", role: "output", deliveryId: "d", createdAt: 1 };
    const evidence = (resources: unknown[], submissions: unknown[]) => JSON.stringify({ resources, submissions, reviews: [] });
    const base = state([item("a", 1, { evidence_json: evidence([resource], []) })]);
    const undo = state([item("a", 1, { evidence_json: evidence([], []) })]);
    const submitted = state([item("a", 1, { evidence_json: evidence([resource], [{ id: "s", deliveryId: "d", artifactIds: ["r"], submittedAt: 2 }]) })]);
    expect(merge(base, undo, submitted).attention).toEqual([{ kind: "evidence", entityId: "a", code: "orphan-artifact" }]);
    expect(merge(base, submitted, undo).attention).toEqual([{ kind: "evidence", entityId: "a", code: "orphan-artifact" }]);
  });

  it("commits a done ticket whose latest submission was not accepted and flags it", () => {
    const evidence = (decision: string) => JSON.stringify({ resources: [], submissions: [{ id: "s", deliveryId: "a:delivery:1", artifactIds: [] }], reviews: [{ id: "v", submissionId: "s", decision }] });
    const delivery = { id: "a:delivery:1", item_id: "a", sequence: 1, state: "completed" };
    const base = state([item("a", 1, { status: "doing", evidence_json: evidence("changes-requested") })], { deliveries: [{ ...delivery, state: "active" }] });
    const ours = state([item("a", 1, { status: "done", version: 2, updated_at: 200, evidence_json: evidence("changes-requested") })], { deliveries: [delivery] });
    const result = merge(base, ours, base);
    expect(result.merged.tables.items[0].status).toBe("done");
    expect(result.attention).toEqual([{ kind: "evidence", entityId: "a", code: "done-unaccepted" }]);
    const accepted = state([item("a", 1, { status: "done", version: 2, updated_at: 200, evidence_json: evidence("accepted") })], { deliveries: [delivery] });
    expect(merge(base, accepted, base).attention).toEqual([]);
  });

  it("flags a review of a submission that is gone and two reviews of one submission", () => {
    const evidence = (reviews: unknown[]) => JSON.stringify({ resources: [], submissions: [{ id: "s", deliveryId: "d", artifactIds: [] }], reviews });
    const base = state([item("a", 1, { evidence_json: evidence([]) })]);
    const orphan = state([item("a", 1, { version: 2, evidence_json: evidence([{ id: "v", submissionId: "gone", decision: "accepted" }]) })]);
    expect(merge(base, orphan, base).attention.map((n) => n.code)).toEqual(["orphan-review"]);
    const twice = state([item("a", 1, { version: 2, evidence_json: evidence([{ id: "v1", submissionId: "s", decision: "accepted" }, { id: "v2", submissionId: "s", decision: "changes-requested" }]) })]);
    expect(merge(base, twice, base).attention.map((n) => n.code)).toEqual(["duplicate-review"]);
  });

  it("keeps independent delivery artifacts from both machines and honors undo removals", () => {
    const evidence = (resources: { id: string; createdAt: number }[]) => JSON.stringify({ resources, submissions: [], reviews: [] });
    const original = { id: "reference", createdAt: 1 };
    const a = { id: "artifact-a", createdAt: 2 };
    const b = { id: "artifact-b", createdAt: 3 };
    const base = state([item("a", 1, { evidence_json: evidence([original]) })]);
    const ours = state([item("a", 1, { evidence_json: evidence([original, a]) })]);
    const theirs = state([item("a", 1, { evidence_json: evidence([original, b]) })]);
    const merged = merge(base, ours, theirs).merged.tables.items[0];
    expect(JSON.parse(String(merged.evidence_json)).resources).toEqual([original, a, b]);
    const undone = state([item("a", 1, { evidence_json: evidence([]) })]);
    expect(JSON.parse(String(merge(base, undone, theirs).merged.tables.items[0].evidence_json)).resources).toEqual([b]);
  });
  it("takes each side's own edits when they touch different fields of one row", () => {
    const base = state([item("a", 1)]);
    const ours = state([item("a", 1, { status: "doing", updated_at: 200, version: 2 })]);
    const theirs = state([item("a", 1, { title: "Renamed", updated_at: 300, version: 2 })]);
    const { merged, conflicts } = merge(base, ours, theirs);
    expect(merged.tables.items[0]).toMatchObject({ status: "doing", title: "Renamed", updated_at: 300, version: 3 });
    expect(conflicts).toEqual([]);
  });

  it("settles the same field by the later log entry and notes it", () => {
    const base = state([item("a", 1)]);
    const ours = state([item("a", 1, { status: "doing" })]);
    const theirs = state([item("a", 1, { status: "done" })]);
    const logs = { ours: [op("m1", 5, 1000, "a", { status: "doing" })], theirs: [op("m2", 9, 2000, "a", { status: "done" })] };
    const { merged, conflicts } = merge(base, ours, theirs, logs);
    expect(merged.tables.items[0].status).toBe("done");
    expect(conflicts).toEqual([expect.objectContaining({ entity: "item", entityId: "a", field: "status", ours: "doing", theirs: "done", took: "theirs", reason: "later" })]);
    const flipped = merge(base, ours, theirs, { ours: [op("m1", 5, 3000, "a", { status: "doing" })], theirs: logs.theirs });
    expect(flipped.merged.tables.items[0].status).toBe("doing");
    expect(flipped.conflicts[0].took).toBe("ours");
  });

  it("breaks a timestamp tie by device id, and falls back to theirs without a log", () => {
    const base = state([item("a", 1)]);
    const ours = state([item("a", 1, { status: "doing" })]);
    const theirs = state([item("a", 1, { status: "done" })]);
    const tie = merge(base, ours, theirs, { ours: [op("zz", 1, 1000, "a", { status: "doing" })], theirs: [op("aa", 1, 1000, "a", { status: "done" })] });
    expect(tie.merged.tables.items[0].status).toBe("doing");
    expect(tie.conflicts[0].reason).toBe("device");
    const silent = merge(base, ours, theirs);
    expect(silent.merged.tables.items[0].status).toBe("done");
    expect(silent.conflicts[0].reason).toBe("no-log");
  });

  it("is deterministic: swapping sides yields the same rows", () => {
    const base = state([item("a", 1), item("b", 2)]);
    const ours = state([item("a", 1, { status: "doing" }), item("b", 2, { title: "B!" })]);
    const theirs = state([item("a", 1, { status: "done" }), item("b", 2, { priority: 1 })]);
    const logs = { ours: [op("m1", 1, 100, "a", { status: "doing" })], theirs: [op("m2", 1, 200, "a", { status: "done" })] };
    const one = merge(base, ours, theirs, logs).merged;
    const two = merge(base, theirs, ours, { ours: logs.theirs, theirs: logs.ours }).merged;
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });

  it("lets a ticket stay deleted that only got another number on the other side", () => {
    const base = state([item("a", 1), item("b", 2)]);
    const gone = state([item("a", 1)]);
    const moved = state([item("a", 1), { ...item("b", 2), key_num: 3 }]);
    for (const [ours, theirs] of [[gone, moved], [moved, gone]]) {
      const { merged, conflicts } = merge(base, ours!, theirs!);
      expect([merged.tables.items.map((r) => r.id), conflicts]).toEqual([["a"], []]);
    }
    const edited = state([item("a", 1), { ...item("b", 2, { title: "edited" }), key_num: 3 }]);
    expect(merge(base, gone, edited).merged.tables.items.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("keeps a row one side edited and the other deleted, with a note", () => {
    const base = state([item("a", 1), item("b", 2)]);
    const ours = state([item("a", 1, { title: "kept" })]); // deleted b, edited a
    const theirs = state([item("b", 2, { title: "edited there" })]); // deleted a, edited b
    const { merged, conflicts } = merge(base, ours, theirs);
    expect(merged.tables.items.map((r) => r.id).sort()).toEqual(["a", "b"]);
    expect(conflicts.map((c) => [c.entityId, c.reason, c.took])).toEqual([
      ["a", "edited-over-delete", "ours"],
      ["b", "edited-over-delete", "theirs"]
    ]);
  });

  it("lets it stand too where a merge wrote the untouched row in another order", () => {
    const turned = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).reverse());
    const [a, b] = [item("a", 1), item("b", 2)];
    for (const [ours, theirs] of [[[a], [a, turned(b)]], [[a, turned(b)], [a]]] as const) {
      const { merged, conflicts } = merge(state([a, b]), state([...ours]), state([...theirs]));
      expect([merged.tables.items.map((r) => r.id), conflicts]).toEqual([["a"], []]);
    }
    const rules = { ...CORE_RULES, "x/t": { key: ["id"], mode: "rows" as const, clock: "updated_at", derived: ["updated_at"], together: ["body", "by"] } };
    const row = { id: "1", body: "b", by: "x", place: 1, updated_at: 1 };
    const of = (...rows: Record<string, unknown>[]) => state([], { "x/t": rows });
    const run = (base: Record<string, unknown>, ours: ReturnType<typeof of>, theirs: ReturnType<typeof of>) => mergeStates({ base: of(base), ours, theirs, logs: { ours: [], theirs: [] }, rules }).merged.tables["x/t"];
    expect(run(row, of(), of(turned(row)))).toEqual([]);
    // Another version may have one more, with nothing in it.
    expect(run(row, of(), of({ ...row, added: null }))).toEqual([]);
    // What a merge makes of two rows is in the order they have.
    const [made] = run(row, of({ ...row, body: "mine", updated_at: 5 }), of({ ...row, place: 2, updated_at: 4 }))!;
    expect(Object.keys(made!)).toEqual(Object.keys(row));
  });

  it("lets an untouched row's deletion stand", () => {
    const base = state([item("a", 1), item("b", 2)]);
    const ours = state([item("a", 1)]);
    const theirs = state([item("a", 1), item("b", 2)]);
    expect(merge(base, ours, theirs).merged.tables.items.map((r) => r.id)).toEqual(["a"]);
  });

  it("merges set tables as union minus one side's removals", () => {
    const rel = (from: string, to: string) => ({ from_item_id: from, to_item_id: to, kind: "blocks" });
    const base = state([], { item_relations: [rel("a", "b"), rel("a", "c")] });
    const ours = state([], { item_relations: [rel("a", "b"), rel("a", "d")] }); // removed a→c, added a→d
    const theirs = state([], { item_relations: [rel("a", "b"), rel("a", "c"), rel("x", "y")] }); // added x→y
    const rows = merge(base, ours, theirs).merged.tables.item_relations.map((r) => `${r.from_item_id}>${r.to_item_id}`);
    expect(rows).toEqual(["a>b", "a>d", "x>y"]);
    // Without a base nothing can be called a removal: pure union.
    const union = merge(null, ours, theirs).merged.tables.item_relations.length;
    expect(union).toBe(4);
  });

  it("renumbers our unpublished issues when both sides created the same key", () => {
    const base = state([item("a", 1)]);
    const ours = state([item("a", 1), item("o1", 2), item("o2", 3)]);
    const theirs = state([item("a", 1), item("t1", 2)]);
    const { merged, renumbered } = merge(base, ours, theirs);
    const keys = Object.fromEntries(merged.tables.items.map((r) => [r.id, r.key_num]));
    expect(keys.t1).toBe(2);
    expect(keys.o2).toBe(3);
    expect(keys.o1).toBe(4);
    expect(renumbered).toEqual([{ itemId: "o1", from: 2, to: 4 }]);
  });

  it("orders quietly: view ranks take theirs on a collision with no note", () => {
    const base = state([], { view_item_rank: [{ view_id: "v", item_id: "a", rank: 1 }] });
    const ours = state([], { view_item_rank: [{ view_id: "v", item_id: "a", rank: 2 }] });
    const theirs = state([], { view_item_rank: [{ view_id: "v", item_id: "a", rank: 3 }] });
    const { merged, conflicts } = merge(base, ours, theirs);
    expect(merged.tables.view_item_rank[0].rank).toBe(3);
    expect(conflicts).toEqual([]);
  });

  it("arbitrates a custom value through the item's fields patch", () => {
    const base = state([item("a", 1)], { item_values: [{ item_id: "a", field_id: "f", num: 1, text: null }] });
    const ours = state([item("a", 1)], { item_values: [{ item_id: "a", field_id: "f", num: 5, text: null }] });
    const theirs = state([item("a", 1)], { item_values: [{ item_id: "a", field_id: "f", num: 8, text: null }] });
    const logs = { ours: [op("m1", 1, 900, "a", { fields: { f: 5 } })], theirs: [op("m2", 1, 500, "a", { fields: { f: 8 } })] };
    const { merged, conflicts } = merge(base, ours, theirs, logs);
    expect(merged.tables.item_values[0].num).toBe(5);
    expect(conflicts[0]).toMatchObject({ table: "item_values", entityId: "a", took: "ours" });
  });
});

describe("a table whose rows tell their own time", () => {
  const rules = { ...CORE_RULES, "x/t": { key: ["id"], mode: "rows" as const, clock: "updated_at", derived: ["updated_at"], together: ["body", "by"] } };
  const row = (patch: Record<string, unknown> = {}) => ({ id: "1", body: "b", by: "x", place: 1, updated_at: 1, ...patch });
  const both = (ours: Record<string, unknown>, theirs: Record<string, unknown>, base: Record<string, unknown> | null = row()) => {
    const of = (r: Record<string, unknown> | null) => state([], { "x/t": r ? [r] : [] });
    const run = (o: Record<string, unknown>, t: Record<string, unknown>) => mergeStates({ base: base && of(base), ours: of(o), theirs: of(t), logs: { ours: [], theirs: [] }, rules });
    const [here, there] = [run(ours, theirs), run(theirs, ours)];
    // Whichever machine merges, it is the same.
    expect(here.merged.tables["x/t"]).toEqual(there.merged.tables["x/t"]);
    return { row: here.merged.tables["x/t"]![0], conflicts: here.conflicts };
  };

  it("has the later one's words and whose they are, and what only the other changed beside", () => {
    const { row: merged, conflicts } = both(row({ body: "mine", updated_at: 5 }), row({ by: "y", place: 2, updated_at: 4 }));
    expect(merged).toEqual({ id: "1", body: "mine", by: "x", place: 2, updated_at: 5 });
    expect(conflicts).toMatchObject([{ took: "ours", reason: "later", rows: { ours: { body: "mine" }, theirs: { by: "y" } } }]);
  });

  it("takes a change of one side whatever its clock reads, and settles the same moment the same way everywhere", () => {
    expect(both(row({ body: "new", updated_at: 0 }), row({ place: 3, updated_at: 9 })).row).toMatchObject({ body: "new", place: 3 });
    expect(both(row({ body: "new", updated_at: 0 }), row({ place: 3, updated_at: 9 })).conflicts).toEqual([]);
    both(row({ body: "one", updated_at: 5 }), row({ body: "two", updated_at: 5 }));
    expect(both(row({ body: "late", updated_at: 7 }), row({ body: "early", updated_at: 6 }), null).row).toMatchObject({ body: "late" });
  });
});
