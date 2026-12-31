/**
 * The files people read, over two computers. Nobody's words are lost, whichever version of Tomrade wrote them, and
 * nobody is asked about a change that is none: a file another computer wrote, a clean merge, another branch.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { git, machine, pair, type Seat } from "./world.js";

vi.setConfig({ testTimeout: spawnBudget(30_000) });

const RULES = "How we work.\n\n- Write tickets in Chinese\n- Never touch billing\n";
const note = (title: string, status = "accepted") => `---\ntitle: ${title}\nstatus: ${status}\nareas: [${title.toLowerCase()}]\n---\n\nBecause.\n`;
const outside = (m: Seat) => m.waiting().filter((w) => w.why === "outside").map((w) => [w.about, w.text]);
const texts = (m: Seat) => m.desk.now(m.id).entries.map((e) => e.title);
const OLD = { memory: false } as const;

/** Nothing was taken in yet, as on the first start with entries. */
const fromBefore = (m: Seat) => void m.ctx.db.for(m.id).prepare("DELETE FROM plugin_memory_marks").run();

/** A project as a Tomrade from before there were entries left it. */
const before = (m: Seat) => {
  m.write("rules.md", RULES);
  m.write("docs/decisions/0001-state.md", note("State"));
  m.write("docs/decisions/0002-by-hand.md", "Just prose\n");
  if (m.memory) fromBefore(m);
};

describe("what was there before there were entries", () => {
  it("is told before it is taken in, and taken in once, with its files as they were", async () => {
    const { a, b } = await pair(before, { first: OLD });
    expect(b.told().text).toBe(RULES.trim());
    expect(texts(b)).toEqual(["How we work.", "State", "Write tickets in Chinese", "by hand", "Never touch billing"].sort((x, y) => texts(b).indexOf(x) - texts(b).indexOf(y)));
    await b.sync();
    await a.sync();
    expect([a.read("rules.md"), a.notes(), a.read("docs/decisions/0002-by-hand.md")]).toEqual([RULES, ["0001-state.md", "0002-by-hand.md"], "Just prose\n"]);
    const ids = b.desk.now(b.id).entries.map((e) => e.id);
    await b.sync();
    expect(b.desk.now(b.id).entries.map((e) => e.id)).toEqual(ids);
    expect(b.waiting()).toEqual([]);
    expect(git(["status", "--porcelain"], b.dir())).toBe("");
  });

  it("is the same when two computers take it in before they hear of each other", async () => {
    const { a, b, meet, remote } = await pair((m) => {
      before(m);
    });
    // The first took it in as it joined; the second starts from the same files without its rows.
    expect(texts(a)).toEqual(texts(b));
    await meet();
    for (const m of [a, b]) {
      expect(m.told().text).toBe(RULES.trim());
      expect(m.desk.decisions(m.id)).toHaveLength(2);
      expect(m.waiting()).toEqual([]);
    }
    expect(git(["show", "main:.tomrade/rules.md"], remote)).toBe(RULES.trim());
  });

  it("is not taken for nothing when it cannot be read, and is not written over", async () => {
    if (process.platform === "win32") return;
    const m = await machine();
    const elsewhere = path.join(m.dir(), "..", "elsewhere.md");
    fs.writeFileSync(elsewhere, "- Not of this project\n");
    fs.mkdirSync(path.dirname(path.join(m.dir(), ".tomrade", "rules.md")), { recursive: true });
    fs.rmSync(path.join(m.dir(), ".tomrade", "rules.md"), { force: true });
    fs.symlinkSync(elsewhere, path.join(m.dir(), ".tomrade", "rules.md"));
    fromBefore(m);
    expect(m.told()).toMatchObject({ text: "", unread: true });
    await expect(m.setRules("- Mine")).rejects.toThrow(/cannot be read/);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("- Not of this project\n");
  });

  it("goes through a link inside the project and through none that leads out of it", async () => {
    const m = await machine();
    const outside = path.join(m.dir(), "..", "notes-elsewhere");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "0001-theirs.md"), note("Theirs"));
    const place = path.join(m.dir(), ".tomrade", "docs", "decisions");
    fs.mkdirSync(path.dirname(place), { recursive: true });
    fs.symlinkSync(outside, place, "junction");
    await m.refresh();
    await m.decide("Mine", { said: "ok" });
    await m.publish();
    expect([texts(m), fs.readdirSync(outside)]).toEqual([["Mine"], ["0001-theirs.md"]]);
    fs.rmSync(place);
    const inside = path.join(m.dir(), "docs", "adr");
    fs.mkdirSync(inside, { recursive: true });
    fs.symlinkSync(inside, place, "junction");
    await m.publish();
    expect(fs.readdirSync(inside)).toEqual(["0001-mine.md"]);
  });

  it("leaves a note that does not read where it is, and asks nobody about it", async () => {
    const broken = "---\ntitle: [\n---\n";
    const { b } = await pair((m) => { before(m); m.write("docs/decisions/0007-broken.md", broken); }, { first: OLD });
    await b.sync();
    expect([b.read("docs/decisions/0007-broken.md"), b.waiting()]).toEqual([broken, []]);
    await b.decide("Next", { said: "ok" });
    expect(b.notes().at(-1)).toBe("0008-next.md");
  });
});

describe("a file changed outside Tomrade", () => {
  it("is asked about and left alone, and the rules agreed to are told meanwhile", async () => {
    const m = await machine();
    await m.setRules("- One\n- Two");
    await m.sync();
    m.write("rules.md", "- One\n- Two\n- Three\n");
    await m.sync();
    expect(outside(m)).toEqual([["rules.md", "- One\n- Two\n- Three\n"]]);
    expect(m.told().text).toBe("- One\n- Two");
    await m.propose("Four", { said: "yes" });
    await m.publish();
    expect(m.read("rules.md")).toBe("- One\n- Two\n- Three\n");
    // Said no to: the file is what the entries are again.
    await m.desk.settle(m.id, m.waiting()[0]!.id, false);
    expect(m.read("rules.md")).toBe("- One\n- Two\n- Four\n");
    await m.sync();
    expect(m.waiting()).toEqual([]);
  });

  it("is taken as it is once the person agrees, entry by entry", async () => {
    const m = await machine();
    await m.setRules("- One\n- Two");
    await m.decide("State", { said: "ok" });
    await m.sync();
    const [one] = m.desk.now(m.id).entries.filter((e) => e.kind === "rule");
    m.write("rules.md", "- One\n- Another\n");
    m.write("docs/decisions/0002-routing.md", note("Routing"));
    m.remove("docs/decisions/0001-state.md");
    await m.refresh();
    expect(outside(m).map(([file]) => file).sort()).toEqual(["docs/decisions/0001-state.md", "docs/decisions/0002-routing.md", "rules.md"]);
    for (const w of m.waiting()) await m.desk.settle(m.id, w.id, true);
    expect(m.told().text).toBe("- One\n- Another");
    expect(m.desk.now(m.id).entries.find((e) => e.title === "One")!.id).toBe(one!.id);
    expect(m.desk.decisions(m.id).map((e) => e.title)).toEqual(["Routing"]);
    expect(m.notes()).toEqual(["0002-routing.md"]);
    await m.sync();
    expect(m.waiting()).toEqual([]);
  });

  it("is no news once it is put back, and a file taken away comes back when the person says no", async () => {
    const m = await machine();
    await m.setRules("- One");
    await m.sync();
    m.write("rules.md", "- Other\n");
    await m.refresh();
    expect(m.waiting()).toHaveLength(1);
    // Other line ends are nobody's change either.
    m.write("rules.md", "- One\r\n");
    await m.refresh();
    expect(m.waiting()).toEqual([]);
    m.remove("rules.md");
    await m.refresh();
    expect(outside(m)).toEqual([["rules.md", null]]);
    await m.desk.settle(m.id, m.waiting()[0]!.id, false);
    expect(m.read("rules.md")).toBe("- One\n");
  });
});

describe("two computers", () => {
  it("both add rules and decisions, and nobody is asked anything", async () => {
    const { a, b, meet, remote } = await pair((m) => m.setRules("- One"));
    await a.propose("From a", { said: "yes" });
    await b.propose("From b", { said: "yes" });
    await a.decide("State", { said: "ok" });
    await b.decide("Routing", { said: "ok" });
    await meet();
    for (const m of [a, b]) {
      expect(m.told().text.split("\n").sort()).toEqual(["- From a", "- From b", "- One"]);
      expect(m.desk.decisions(m.id).map((e) => e.title).sort()).toEqual(["Routing", "State"]);
      expect(m.waiting()).toEqual([]);
      expect(m.read("rules.md")).toBe(`${m.told().text}\n`);
    }
    expect(a.told().text).toBe(b.told().text);
    expect(git(["show", "main:.tomrade/rules.md"], remote)).toBe(a.told().text);
  });

  it("changed the same rule: the later stands on both, and the other is kept for the person to see", async () => {
    const { a, b, meet } = await pair((m) => m.setRules("- One\n- Two"));
    await a.setRules("- One, says a\n- Two");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await b.setRules("- One, says b\n- Two");
    await meet();
    for (const m of [a, b]) expect([m.told().text, m.read("rules.md")]).toEqual(["- One, says b\n- Two", "- One, says b\n- Two\n"]);
    const lost = b.waiting();
    expect([a.waiting(), lost.map((w) => [w.why, w.text])]).toEqual([[], [["contested", "- One, says a"]]]);
    await b.desk.settle(b.id, lost[0]!.id, true);
    await meet();
    for (const m of [a, b]) expect(m.told().text).toBe("- One, says a\n- Two");
  });

  it("one took away what the other never touched: it is gone on both, file and all", async () => {
    const { a, b, meet } = await pair(async (m) => { await m.setRules("- One\n- Two"); await m.decide("State", { said: "ok" }); });
    await a.setRules("");
    a.desk.takeBack(a.id, { session: "none" });
    const [state] = a.desk.decisions(a.id);
    a.remove("docs/decisions/0001-state.md");
    await a.refresh();
    await a.desk.settle(a.id, a.waiting()[0]!.id, true);
    expect(a.desk.decisions(a.id)).toEqual([]);
    b.items.create({ title: "Something else", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
    await meet();
    for (const m of [a, b]) expect([m.told().text, m.read("rules.md"), m.notes(), m.waiting()]).toEqual(["", null, [], []]);
    expect(state!.title).toBe("State");
  });
});

describe("an earlier Tomrade on the other computer", () => {
  it("goes on reading and changing the files, and what it changed is asked about here", async () => {
    const { a, b, meet } = await pair(before, { first: OLD });
    await b.propose("From the new one", { said: "yes" });
    await meet();
    const both = `${RULES.trim()}\n- From the new one\n`;
    expect(a.read("rules.md")).toBe(both);
    // It writes its files as it always did, and carries the rows it does not know.
    a.write("rules.md", `${both}- From the old one\n`);
    a.write("docs/decisions/0003-old.md", note("Old"));
    await b.decide("New", { said: "ok" });
    await meet();
    expect(outside(b).map(([file]) => file).sort()).toEqual(["docs/decisions/0003-old.md", "rules.md"]);
    expect(b.told().text).toBe(both.trim());
    for (const m of [a, b]) expect([m.read("rules.md"), m.notes()]).toEqual([`${both}- From the old one\n`, ["0001-state.md", "0002-by-hand.md", "0003-new.md", "0003-old.md"]]);
    for (const w of b.waiting()) await b.desk.settle(b.id, w.id, true);
    await meet();
    expect(b.told().text).toBe(`${both}- From the old one`);
    expect(b.waiting()).toEqual([]);
    expect(b.desk.decisions(b.id).map((e) => e.title).sort()).toEqual(["New", "Old", "State", "by hand"]);
  });

  it("changed the rules while the new one did too: neither is lost", async () => {
    const { a, b, meet } = await pair(before, { first: OLD });
    await b.sync();
    await a.sync();
    a.write("rules.md", "- Only what the old one says\n");
    await b.setRules("- Only what the new one says");
    await meet();
    expect(b.told().text).toBe("- Only what the new one says");
    expect(outside(b)).toEqual([["rules.md", "- Only what the old one says\n"]]);
    // Until somebody has looked at it, the old one's words stay in its file.
    expect(a.read("rules.md")).toBe("- Only what the old one says\n");
    await b.desk.settle(b.id, b.waiting()[0]!.id, false);
    await meet();
    for (const m of [a, b]) expect(m.read("rules.md")).toBe("- Only what the new one says\n");
    expect(b.waiting()).toEqual([]);
  });

  it("changed the rules, and only then became a new one: asked about, not doubled", async () => {
    const { a, b, meet } = await pair(before, { first: OLD });
    await b.sync();
    a.write("rules.md", RULES.replace("Never touch billing", "Never touch payments"));
    await a.publish();
    await meet();
    expect(b.told().text).toBe(RULES.trim());
    expect(outside(b)).toEqual([["rules.md", RULES.replace("Never touch billing", "Never touch payments")]]);
    await b.desk.settle(b.id, b.waiting()[0]!.id, true);
    expect(b.told().text).toBe(RULES.replace("Never touch billing", "Never touch payments").trim());
    expect(b.desk.now(b.id).entries.filter((e) => e.kind === "rule")).toHaveLength(3);
  });
});

it("rides along in a repository of the person's own, over its branches, without a word", async () => {
  const m = await machine();
  const code = path.join(m.dir(), "..", "..", "code");
  fs.mkdirSync(path.join(code, "docs", "adr"), { recursive: true });
  git(["init", "-b", "main", "."], code);
  git(["config", "user.email", "dev@localhost"], code);
  git(["config", "user.name", "Dev"], code);
  await m.setRules("- One");
  await m.storage.setFolder(m.id, code);
  git(["add", "-A"], code);
  git(["commit", "-qm", "one"], code);
  git(["checkout", "-qb", "work"], code);
  await m.setRules("- One\n- Two");
  await m.decide("State", { said: "ok" });
  await m.publish();
  git(["add", "-A"], code);
  git(["commit", "-qm", "two"], code);
  git(["checkout", "-q", "main"], code);
  await m.refresh();
  expect(m.waiting()).toEqual([]);
  git(["checkout", "-q", "-f", "work"], code);
  await m.refresh();
  expect(m.waiting()).toEqual([]);
});
