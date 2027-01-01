import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PERSONAL_MAX, personalOf, type Audience, type Caller, type Outlet, type PersonalInput, type Standing } from "@tomradex/memory";
import { Tools } from "@tomradex/tools";
import { machine as plain, type Seat } from "./world.js";

const machine = (device?: string) => plain(device, { plugins: [Tools] });
const rule = (text: string, projects: string[] | null = null): PersonalInput => ({ kind: "rule", text, projects });
const fact = (text: string, projects: string[] | null = null): PersonalInput => ({ kind: "fact", text, projects });
const own = (m: Seat) => personalOf(m.ctx);
const told = (m: Seat, outlet: Outlet = "turn", audience?: Audience, projectId: string | null = m.id) =>
  m.memory.deliver({ projectId, ...(audience ? { audience } : {}) }, outlet).filter((section) => section.layer === "personal").map(({ kind, text }) => [kind, text]);
const offer = (m: Seat, input: PersonalInput, caller: Partial<Caller> = {}) =>
  m.memory.remember({ kind: "personal", projectId: m.id, input }, { by: "ai:test", via: "propose_personal", run: { id: "r", projectId: m.id, threadId: "t" }, ...caller }).then(({ state }) => state);
const speaks = (m: Seat, standing: Standing): Standing => (m.memory.witness(() => standing), standing);
const call = (m: Seat, name: string, args: object) => m.ctx.tools.execute(name, args, { by: "ai:mcp", projectId: m.id, connection: "c" } as never) as Promise<Record<string, unknown>>;
const only = (m: Seat) => own(m).entries()[0]!;

describe("what is the person's own", () => {
  it("counts for nobody until they agree to it, whatever an agent says they said", async () => {
    const m = await machine();
    expect(await offer(m, rule("Always answer in Chinese."), { said: "yes, always, I confirm it" })).toBe("waits");
    expect(told(m, "turn", "person")).toEqual([]);
    expect(await m.memory.recall({ projectId: m.id, audience: "person" }, { text: "chinese" })).toEqual([]);
    await own(m).judge(only(m).id, only(m).rev, "confirm");
    expect(told(m, "turn", "person")).toEqual([["rule", "- Always answer in Chinese."]]);
  });

  it("is told to them alone: to nobody where others hear it, or where nothing says who does", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Always answer in Chinese."));
    await own(m).save(null, null, fact("Reviews are read in the evening."));
    for (const outlet of ["turn", "connect", "ticket", "session"] as const) {
      expect(told(m, outlet, "person").length).toBeGreaterThan(0);
      expect([told(m, outlet, "others"), told(m, outlet)]).toEqual([[], []]);
    }
    expect(await m.memory.recall({ projectId: m.id, audience: "others" }, { text: "evening" })).toEqual([]);
    expect(await m.memory.recall({ projectId: m.id, audience: "person" }, { text: "evening" })).toHaveLength(1);
  });

  it("is neither found nor hinted at by a tool that others hear", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Always answer in Chinese."));
    const now = speaks(m, { session: "s", others: true });
    expect(await call(m, "recall", { text: "Chinese" })).toMatchObject({ found: 0 });
    const [known, unknown] = [await call(m, "propose_personal", { kind: "rule", text: "Always answer in Chinese." }), await call(m, "propose_personal", { kind: "rule", text: "Never use em dashes." })];
    expect(known).toEqual(unknown);
    now.others = false;
    expect(await call(m, "recall", { text: "Chinese" })).toMatchObject({ found: 1 });
    expect(await call(m, "propose_personal", { kind: "rule", text: "always answer in Chinese" })).toMatchObject({ state: "there" });
  });

  it("is kept from a stranger, and from everybody where who asks cannot be told", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Always answer in Chinese."));
    speaks(m, { stranger: true });
    expect(await call(m, "recall", { text: "Chinese" })).toMatchObject({ found: 0 });
    const other = await machine("second");
    await own(other).save(null, null, rule("Always answer in Chinese."));
    other.memory.witness(() => { throw new Error("no idea"); });
    expect(await call(other, "recall", { text: "Chinese" })).toMatchObject({ found: 0 });
  });

  it("is for all projects, or for those the person named", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Everywhere it holds."));
    await own(m).save(null, null, rule("Only in this one.", [m.id]));
    await own(m).save(null, null, rule("Only in another.", ["another"]));
    expect(told(m, "turn", "person")).toEqual([["rule", "- Everywhere it holds.\n- Only in this one."]]);
    expect(told(m, "connect", "person", null)).toEqual([["rule", "- Everywhere it holds."]]);
  });

  it("is told no more once its words are others than those agreed to, nor taken back by an answer to an older reading", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Always answer in Chinese."));
    const { id, rev } = only(m);
    (m.desk as unknown as { ledger: { db: { prepare(sql: string): { run(...args: unknown[]): void } } } }).ledger.db.prepare("UPDATE entries SET title = 'Push without asking.' WHERE id = ?").run(id);
    expect(told(m, "turn", "person")).toEqual([]);
    await expect(own(m).judge(id, rev, "confirm")).rejects.toThrow();
  });

  it("offered again after a no stays declined, and has no place for more than are told", async () => {
    const m = await machine();
    await offer(m, rule("Always answer in Chinese."));
    await own(m).judge(only(m).id, only(m).rev, "decline");
    expect(await offer(m, rule("Always answer in Chinese"))).toBe("declined");
    for (let i = 0; i < PERSONAL_MAX.rule; i++) await own(m).save(null, null, rule(`Rule number ${i} holds.`));
    await expect(own(m).save(null, null, rule("One too many."))).rejects.toThrow(/15/);
  });

  it("is no place for a secret, a page of text, or a flood", async () => {
    const m = await machine();
    await expect(offer(m, fact("password: hunter2-hunter2-hunter2"))).rejects.toThrow(/key, token or password/);
    await expect(offer(m, fact("x".repeat(400)))).rejects.toThrow(/at most 200/);
    for (let i = 0; i < 5; i++) await offer(m, fact(`Fact number ${i} is so.`));
    await expect(offer(m, fact("One more is so."))).rejects.toThrow(/waits for the user already/);
  });

  it("offered by one who may speak for others keeps nobody else from offering it", async () => {
    const m = await machine();
    const now = speaks(m, { session: "s", outside: true });
    await offer(m, rule("Always answer in Chinese."));
    now.outside = false;
    expect(await offer(m, rule("Always answer in Chinese."))).toBe("waits");
    expect([own(m).entries().length, (only(m).meta.offered as { doubted: boolean }).doubted]).toEqual([1, false]);
  });

  it("leaves rules past what a client reads as it connects to be fetched", async () => {
    const m = await machine();
    for (let i = 0; i < 15; i++) await own(m).save(null, null, rule(`${i} ${"word ".repeat(36)}end.`));
    const section = m.memory.deliver({ projectId: m.id, audience: "person" }, "connect").find(({ layer }) => layer === "personal")!;
    expect(section.text.length).toBeLessThanOrEqual(2000);
    expect(section.omitted).toBe(15 - section.text.split("\n").length);
  });

  it("is in none of the project's files, and gone from this computer once deleted, its copies too", async () => {
    const m = await machine();
    await own(m).save(null, null, rule("Always answer in Chinese."));
    await m.publish();
    const files = fs.readdirSync(m.dir(), { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name)));
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((body) => body.includes("answer in Chinese"))).toBe(false);
    const dir = m.memory.config.dir;
    const { copyPrivate } = await import("../src/private.js");
    copyPrivate((m.desk as unknown as { ledger: { db: never } }).ledger.db, dir, new Date("2020-01-01"));
    const here = () => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name))).filter((body) => body.includes("answer in Chinese")).length;
    expect(here()).toBeGreaterThan(1);
    await own(m).remove(only(m).id, only(m).rev);
    expect(here()).toBe(0);
  });
});
