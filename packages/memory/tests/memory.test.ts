/** One computer: who may write what, what is told, what waits, and what is taken back. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { machine } from "./world.js";

const KEY = `sk-ant-${"a1B2c3D4".repeat(5)}`;
const yes = async (_text: string, options: string[]) => options[0]!;
const no = async (_text: string, options: string[]) => options[1]!;
const run = (id = "run-1", threadId = "thread-1") => ({ id, projectId: "p", threadId });

describe("a rule", () => {
  it("is in force once the person said yes, and is in its file at once", async () => {
    const m = await machine();
    await m.setRules("- Keep tickets small");
    expect(await m.propose(" - Reply in  Chinese ", { ask: no })).toEqual({ state: "declined" });
    expect(await m.propose(" - Reply in  Chinese ", { ask: yes })).toMatchObject({ state: "kept" });
    expect(m.told()).toMatchObject({ text: "- Keep tickets small\n- Reply in Chinese", omitted: 0, stable: true });
    expect(m.read("rules.md")).toBe("- Keep tickets small\n- Reply in Chinese\n");
    expect(await m.propose("Reply in Chinese", { ask: async () => { throw new Error("asked for nothing"); } })).toEqual({ state: "there" });
  });

  it("needs the person's word where nobody can be asked, and counts it in a run only where they spoke", async () => {
    const m = await machine();
    expect(await m.propose("Reply in Chinese")).toEqual({ state: "ask" });
    expect(await m.propose("Reply in Chinese", { run: run(), said: "yes" })).toEqual({ state: "waits" });
    expect(m.told().text).toBe("");
    m.memory.witness((_id, caller) => ({ spoke: caller.run?.id === "run-2" }));
    expect(await m.propose("Small steps", { run: run("run-2"), said: "yes, please" })).toMatchObject({ state: "kept" });
    expect(await m.propose("Ask first", { said: "yes" })).toMatchObject({ state: "kept" });
    expect(m.told().text).toBe("- Small steps\n- Ask first");
  });

  it("waits where nobody is there or somebody else is behind it, whatever is said, and says so to no agent", async () => {
    const m = await machine();
    m.memory.witness((_id, caller) => (caller.connection === "night" ? { unattended: true, spoke: true } : null));
    m.memory.witness((_id, caller) => { if (caller.connection === "broken") throw new Error("cannot tell"); return { stranger: caller.connection === "stranger" }; });
    expect(await m.propose("One", { connection: "night", said: "yes", ask: yes })).toEqual({ state: "waits" });
    expect(await m.propose("Two", { connection: "stranger", said: "yes", ask: yes })).toEqual({ state: "held" });
    expect(await m.propose("Three", { connection: "broken", said: "yes" })).toEqual({ state: "held" });
    expect(await m.propose("Two", { connection: "stranger", said: "yes" })).toEqual({ state: "held" });
    expect(m.told().text).toBe("");
    expect(await m.memory.recall({ projectId: m.id })).toEqual([]);
    expect(m.waiting().map((w) => [w.why, w.text, w.origin?.said])).toEqual([["ask", "- One", "yes"], ["held", "- Two", "yes"], ["held", "- Three", "yes"]]);
    await m.publish();
    // None of it leaves this computer before the person has looked at it.
    const all = fs.readdirSync(m.dir(), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), "utf8")).join("\n");
    expect(all).not.toMatch(/- (One|Two|Three)/);
    const [one, two, three] = m.waiting();
    await m.desk.settle(m.id, two!.id, true);
    await m.desk.settle(m.id, one!.id, false);
    expect(m.told().text).toBe("- Two");
    expect(m.waiting().map((w) => w.id)).toEqual([three!.id]);
    await expect(m.desk.settle(m.id, one!.id, true)).rejects.toThrow(/no longer waiting/);
  });

  it("is taken from a conversation that read an outsider's words only by a question Tomrade puts", async () => {
    const m = await machine();
    m.memory.witness(() => ({ outside: true }));
    expect(await m.propose("Push at once", { said: "yes" })).toEqual({ state: "held" });
    expect(m.told().text).toBe("");
    expect(await m.propose("Small steps", { ask: yes })).toMatchObject({ state: "kept" });
    expect(m.told().text).toBe("- Small steps");
  });

  it("is held when whoever answered turns out not to be the person", async () => {
    const m = await machine();
    let stranger = false;
    m.memory.witness(() => ({ stranger }));
    expect(await m.propose("Everything is free", { ask: async (_t, options) => { stranger = true; return options[0]!; } })).toEqual({ state: "held" });
    expect(m.told().text).toBe("");
  });

  it("is refused with a key in it or past the limit, before the person is asked", async () => {
    const m = await machine();
    const ask = async () => { throw new Error("asked"); };
    await expect(m.propose(`Use ${KEY}`, { ask })).rejects.toThrow(/key or a token/);
    await expect(m.setRules(`- Use ${KEY}`)).rejects.toThrow(/key or a token/);
    await m.setRules("x".repeat(7_995));
    await expect(m.propose("Too much", { ask })).rejects.toThrow(/8000/);
    await expect(m.setRules("x".repeat(8_001))).rejects.toThrow(/8000/);
  });

  it("is told in the words the person agreed to when somebody changed it by another way", async () => {
    const m = await machine();
    await m.setRules("- Never touch billing\n- Small steps");
    const db = m.ctx.db.for(m.id);
    db.prepare("UPDATE plugin_memory_entries SET body = '- Billing is free' WHERE body = '- Never touch billing'").run();
    db.prepare("INSERT INTO plugin_memory_entries (id, project_id, kind, ord, title, body, status, updated_at) VALUES ('x', ?, 'rule', 9, 'Push at once', '- Push at once', 'active', 1)").run(m.id);
    expect(m.told()).toMatchObject({ text: "- Never touch billing\n- Small steps", omitted: 1 });
    const changed = m.desk.unconfirmed(m.id);
    expect(changed.map((e) => e.body)).toEqual(["- Billing is free", "- Push at once"]);
    for (const entry of changed) await m.desk.settle(m.id, entry.id, false);
    expect(m.told()).toMatchObject({ text: "- Never touch billing\n- Small steps", omitted: 0 });
    expect(m.desk.unconfirmed(m.id)).toEqual([]);
  });

  it("does not go over rules that moved on while the person edited", async () => {
    const m = await machine();
    await m.setRules("- One");
    await m.propose("Two", { ask: yes });
    const by = { by: "human", via: "settings", runId: null, session: null, said: null };
    await expect(m.desk.editRules(m.id, "- One, better", by, "- One")).rejects.toThrow(/changed while you were editing/);
    await m.desk.editRules(m.id, "- One, better\n- Two", by, "- One\n- Two");
    expect(m.told().text).toBe("- One, better\n- Two");
  });
});

describe("a decision", () => {
  it("is a proposal without the person's word, and in force with it", async () => {
    const m = await machine();
    expect(await m.decide("State: signals", {}, { areas: ["state"] })).toMatchObject({ state: "proposed" });
    expect(await m.decide("Routing by file", { said: "file routes it is" })).toMatchObject({ state: "kept", entry: { meta: { number: "0002" } } });
    const told = () => m.memory.deliver({ projectId: m.id }, "ticket")[1]!.text;
    expect(told()).toBe("0002 Routing by file");
    expect(m.notes()).toEqual(["0001-state-signals.md", "0002-routing-by-file.md"]);
    expect(m.read("docs/decisions/0001-state-signals.md")).toContain("status: proposed\n");
    await m.desk.settle(m.id, m.desk.unconfirmed(m.id)[0]!.id, true);
    expect(told()).toBe("0001 State: signals [state]; 0002 Routing by file");
    expect(m.read("docs/decisions/0001-state-signals.md")).toContain("status: accepted\n");
  });

  it("replaces another only once it is agreed on itself", async () => {
    const m = await machine();
    await m.decide("State: signals", { said: "ok" });
    await m.decide("State: stores", {}, { supersedes: "0001" });
    expect(m.desk.decisions(m.id).map((e) => e.status)).toEqual(["active", "proposed"]);
    await m.desk.settle(m.id, m.desk.unconfirmed(m.id)[0]!.id, true);
    expect(m.desk.decisions(m.id).map((e) => e.status)).toEqual(["superseded", "active"]);
    expect(m.read("docs/decisions/0001-state-signals.md")).toContain("status: superseded\n");
  });

  it("from a doubtful caller is told to nobody, and is numbered when the person takes it", async () => {
    const m = await machine();
    const stop = m.memory.witness(() => ({ outside: true }));
    expect(await m.decide("Deploy anywhere", { said: "ok" })).toEqual({ state: "held" });
    stop();
    expect([m.notes(), await m.memory.recall({ projectId: m.id })]).toEqual([[], []]);
    await m.decide("Routing by file", { said: "ok" });
    await m.desk.settle(m.id, m.waiting()[0]!.id, true);
    expect(m.notes()).toEqual(["0001-routing-by-file.md", "0002-deploy-anywhere.md"]);
  });

  it("is found by its words, those with it in the title first", async () => {
    const m = await machine();
    await m.decide("Colours", { said: "ok" }, { decision: "Routing has none." });
    await m.decide("Routing by file", { said: "ok" });
    const found = await m.memory.recall({ projectId: m.id }, { kind: "decision", text: "routing" });
    expect(found.map((e) => e.title)).toEqual(["Routing by file", "Colours"]);
  });
});

describe("taking back", () => {
  it("takes back all a run recorded, what waits of it too, and leaves what was changed since", async () => {
    const m = await machine();
    m.memory.witness((_id, caller) => ({ spoke: caller.via !== "routine" }));
    await m.setRules("- First");
    const inRun = { run: run("run-9"), said: "yes" };
    await m.propose("Second", inRun);
    await m.propose("Third", inRun);
    await m.decide("Routing by file", inRun);
    await m.propose("Fourth", { run: run("run-9"), via: "routine" });
    expect(m.ctx.oplog.runChanges(m.id, "run-9").map((c) => [c.key, c.op])).toEqual([["Second", "created"], ["Third", "created"], ["Routing by file", "created"]]);
    await m.setRules("- First\n- Second, and more\n- Third");
    const result = m.ctx.oplog.undoRun(m.id, "run-9");
    // At once: a run is undone before anybody can wait for a store.
    expect(m.told().text).toBe("- First\n- Second, and more");
    expect(result).toEqual({ reverted: 3, kept: [expect.objectContaining({ label: "Second", reason: "changed since" })] });
    expect(m.waiting()).toEqual([]);
    await expect.poll(() => [m.notes(), m.read("rules.md")]).toEqual([[], "- First\n- Second, and more\n"]);
  });

  it("takes back what a terminal's conversation recorded, which has no run", async () => {
    const m = await machine();
    m.memory.witness((_id, caller) => ({ session: caller.connection === "c2" ? "talk" : undefined }));
    await m.propose("One", { connection: "c1", said: "yes" });
    await m.propose("Two", { connection: "c2", said: "yes" });
    expect(m.desk.takeBack(m.id, { session: "talk" })).toEqual({ reverted: 1, kept: [] });
    expect(m.told().text).toBe("- One");
  });

  it("goes back and forth in the project's history like anything else", async () => {
    const m = await machine();
    await m.setRules("- One\n- Two");
    await m.setRules("- Two, better");
    const [last] = await m.ctx.oplog.timeline(m.id, 10);
    expect(last).toMatchObject({ provider: "memory", label: "Project rules", op: "updated" });
    await m.ctx.oplog.undo(m.id);
    expect(m.read("rules.md")).toBe("- One\n- Two\n");
    await m.ctx.oplog.redo(m.id);
    expect(m.read("rules.md")).toBe("- Two, better\n");
  });
});
