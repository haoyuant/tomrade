/** What a file says is judged by the place it lies in: another folder, another branch or another machine's commit has its own rows. */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { entriesOf } from "@tomradex/memory";
import { settle, spawnBudget } from "@tomradex/testkit";
import { git, machine, pair, tmp, type Seat } from "./world.js";

vi.setConfig({ testTimeout: spawnBudget(30_000) });

const OLD = { memory: false } as const;
const waits = (m: Seat) => m.waiting().map((w) => [w.why, w.about, w.text]);
/** As a machine is that has only just got the version with entries. */
const anew = (m: Seat) => { for (const table of ["marks", "entries", "copies"]) m.ctx.db.for(m.id).prepare(`DELETE FROM plugin_memory_${table}`).run(); };
const wait = () => new Promise((resolve) => setTimeout(resolve, 5));

/** A machine may have no name for git, as CI's has not. */
const identify = (dir: string) => {
  git(["config", "user.email", "dev@localhost"], dir);
  git(["config", "user.name", "Dev"], dir);
};

function repository(): string {
  const dir = tmp("code");
  git(["init", "-b", "main", "."], dir);
  identify(dir);
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(["add", "-A"], dir);
  git(["commit", "-qm", "zero"], dir);
  return dir;
}
const commit = (dir: string, message: string) => {
  git(["add", "-A"], dir);
  git(["commit", "-qm", message], dir);
};

it("the rows of a place come in any order, and its files are the same", () => {
  const rows = [["b", 1, "- One"], ["a", 2, "- Two"]].map(([id, ord, body]) => ({ id, kind: "rule", ord, title: body, body, status: "active", areas_json: "[]", confirmed: null, meta_json: "{}", updated_at: 1 }));
  expect(entriesOf([rows[1]!, rows[0]!]).map((e) => e.body)).toEqual(["- One", "- Two"]);
});

describe("another folder or branch", () => {
  it("that has no files yet gets them, and nobody took them away", async () => {
    const m = await machine();
    await m.setRules("- One");
    await m.decide("State", { said: "ok" });
    await m.sync();
    await m.storage.setFolder(m.id, repository());
    await m.sync();
    expect([m.waiting(), m.read("rules.md"), m.notes()]).toEqual([[], "- One\n", ["0001-state.md"]]);
  });

  it("from before the project was there gets them too", async () => {
    const m = await machine();
    const code = repository();
    await m.storage.setFolder(m.id, code);
    await m.setRules("- One");
    await m.publish();
    await m.refresh();
    git(["branch", "old"], code);
    commit(code, "one");
    git(["checkout", "-q", "old"], code);
    expect(fs.existsSync(path.join(code, ".tomrade"))).toBe(false);
    await m.refresh();
    m.items.create({ title: "Something", projectId: m.id, boardId: m.ctx.boards.defaultFor(m.id).id, by: "human" });
    await m.publish();
    expect([m.waiting(), m.told().text, m.read("rules.md")]).toEqual([[], "- One", "- One\n"]);
  });

  it("without the project tells nothing of rules that were never taken in", async () => {
    const old = await machine("first", OLD);
    const code = repository();
    git(["branch", "old"], code);
    await old.storage.setFolder(old.id, code);
    old.write("rules.md", "- One\n- Two\n");
    await old.publish();
    commit(code, "one");
    const now = await machine("second");
    await now.storage.attach(code);
    await settle();
    const m = now.on(old.id);
    anew(m);
    git(["stash", "-uq"], code);
    git(["checkout", "-q", "old"], code);
    m.items.create({ title: "Something", projectId: m.id, boardId: m.ctx.boards.defaultFor(m.id).id, by: "human" });
    await m.publish();
    git(["checkout", "-q", "-f", "main"], code);
    git(["clean", "-fdq"], code);
    git(["checkout", "-q", "main", "--", "."], code);
    await m.refresh();
    expect([m.told().text, m.waiting()]).toEqual(["- One\n- Two", []]);
  });
});

describe("a file in the folder", () => {
  it("that somebody put back to what it said long ago is a change like any other", async () => {
    const m = await machine();
    await m.setRules("- One");
    await m.sync();
    await m.setRules("- One\n- Two");
    await m.sync();
    await m.sync();
    m.write("rules.md", "- One\n");
    await m.refresh();
    expect(waits(m)).toEqual([["outside", "rules.md", "- One\n"]]);
    await m.answer(m.waiting()[0]!.id, true);
    expect(m.told().text).toBe("- One");
  });

  it("is taken over by what was changed in it, whatever was agreed on since", async () => {
    const m = await machine();
    await m.setRules("- One\n- Two\n- Three");
    await m.sync();
    m.write("rules.md", "- One\n- Two, better\n- By hand\n");
    await m.refresh();
    await m.propose("Added later", { said: "yes" });
    await m.answer(m.waiting()[0]!.id, true);
    expect(m.told().text.split("\n").sort()).toEqual(["- Added later", "- By hand", "- One", "- Two, better"]);
    expect(m.read("rules.md")).toBe(`${m.told().text}\n`);
  });

  it("keeps what became of a decision while its note waited", async () => {
    const m = await machine();
    await m.decide("State", { said: "ok" });
    await m.sync();
    m.write("docs/decisions/0001-state.md", `${m.read("docs/decisions/0001-state.md")!}\nMore.\n`);
    await m.refresh();
    await m.decide("Stores", { said: "ok" }, { supersedes: "0001" });
    await m.answer(m.waiting()[0]!.id, true);
    const [state] = m.desk.decisions(m.id);
    expect([state!.status, state!.body.endsWith("More.\n"), /^status: (.*)$/m.exec(state!.body)![1]]).toEqual(["superseded", true, "superseded"]);
  });

  it("under another name is the same decision only once the person says so", async () => {
    const m = await machine();
    await m.decide("State", { said: "ok" });
    await m.sync();
    const text = m.read("docs/decisions/0001-state.md")!;
    m.remove("docs/decisions/0001-state.md");
    m.write("docs/decisions/0001-state-management.md", text);
    await m.refresh();
    expect(m.waiting().map((w) => [w.about, w.text === null]).sort()).toEqual([["docs/decisions/0001-state-management.md", false], ["docs/decisions/0001-state.md", true]]);
    for (const w of m.waiting()) await m.answer(w.id, true);
    await m.sync();
    expect([m.desk.decisions(m.id).map((e) => e.title), m.notes(), m.waiting()]).toEqual([["State"], ["0001-state-management.md"], []]);
  });

  it("with both sides of a conflict in it is no text to take over", async () => {
    const m = await machine();
    await m.setRules("- One");
    await m.sync();
    const torn = "<<<<<<< HEAD\n- A\n=======\n- B\n>>>>>>> theirs\n";
    m.write("rules.md", torn);
    await m.sync();
    expect([m.waiting(), m.told().text, m.read("rules.md")]).toEqual([[], "- One", torn]);
    await expect(m.setRules(torn)).rejects.toThrow(/conflict/);
  });

  it("that held a key before may go on holding it, and no other", async () => {
    const [held, other] = ["a1B2c3D4", "z9Y8x7W6"].map((part) => `sk-ant-${part!.repeat(5)}`);
    const { b: m } = await pair((a) => a.write("docs/decisions/0001-keys.md", `---\ntitle: Keys\n---\n\n${held}\n`), { first: OLD });
    await m.sync();
    m.write("docs/decisions/0001-keys.md", `---\ntitle: Keys\n---\n\n${held}\nMore.\n`);
    await m.refresh();
    await m.answer(m.waiting()[0]!.id, true);
    expect(m.desk.decisions(m.id)[0]!.body).toContain("More.");
    await m.sync();
    m.write("docs/decisions/0001-keys.md", `---\ntitle: Keys\n---\n\n${held}\n${other}\n`);
    await m.refresh();
    await expect(m.answer(m.waiting()[0]!.id, true)).rejects.toThrow(/key or a token/);
  });
});

describe("two computers", () => {
  it("that each wrote their first rule have two, not one glued to the other", async () => {
    const { a, b, meet } = await pair();
    await a.setRules("- Use tabs");
    await b.setRules("- Never push");
    await meet();
    for (const m of [a, b]) expect([m.told().text.split("\n").sort(), m.read("rules.md"), m.waiting()]).toEqual([["- Never push", "- Use tabs"], `${m.told().text}\n`, []]);
  });

  it("are not asked about what one of them has just changed, where it meets the other's news at once", async () => {
    const { a, b } = await pair((m) => m.setRules("- One"));
    await b.setRules("- One\n- B's");
    await b.sync();
    await a.setRules("- One\n- A's");
    for (const m of [a, b, a]) await m.sync();
    expect([a.waiting(), b.waiting(), b.read("rules.md")]).toEqual([[], [], a.read("rules.md")]);
    for (const rule of ["One", "A's", "B's"]) expect(a.read("rules.md")).toContain(rule);
  });

  it("are not asked whether the rules were taken away where one has just emptied them", async () => {
    const { a, b } = await pair((m) => m.setRules("- One"));
    await b.setRules("- One\n- B's");
    await b.sync();
    await a.setRules("");
    for (const m of [a, b, a]) await m.sync();
    expect([waits(a), waits(b)]).toEqual([[], []]);
    expect([a.told().text, b.told().text]).toEqual(["- B's", "- B's"]);
  });

  it("that gave two decisions one name keep both, each in a file of its own", async () => {
    const { a, b, meet } = await pair();
    await a.decide("State", { said: "ok" }, { decision: "Signals." });
    await b.decide("State", { said: "ok" }, { decision: "Stores." });
    await meet();
    for (const m of [a, b]) {
      expect(m.waiting()).toEqual([]);
      expect(m.notes()).toHaveLength(2);
      expect(m.notes().map((name) => /Signals|Stores/.exec(m.read(`docs/decisions/${name}`)!)![0]).sort()).toEqual(["Signals", "Stores"]);
    }
    expect(a.notes()).toEqual(b.notes());
    const name = a.notes().find((note) => a.read(`docs/decisions/${note}`)!.includes("Stores"))!;
    a.write(`docs/decisions/${name}`, `${a.read(`docs/decisions/${name}`)!}More.\n`);
    await a.refresh();
    await a.answer(a.waiting()[0]!.id, true);
    expect(a.desk.decisions(a.id).filter((e) => e.body.endsWith("More.\n")).map((e) => /Signals|Stores/.exec(e.body)![0])).toEqual(["Stores"]);
  });

  it("one of which took a rule away while the other changed it: the file goes with what holds", async () => {
    const { a, b, meet, remote } = await pair((m) => m.setRules("- One"));
    await a.setRules("");
    await wait();
    await b.setRules("- One, better");
    await meet();
    await meet();
    for (const m of [a, b]) expect(m.read("rules.md")).toBe(m.told().text ? `${m.told().text}\n` : null);
    expect(a.told().text).toBe(b.told().text);
    expect(git(["ls-tree", "-r", "--name-only", "main", ".tomrade"], remote).includes("rules.md")).toBe(a.told().text !== "");
    expect([...a.waiting(), ...b.waiting()].filter((w) => w.why === "outside")).toEqual([]);
  });

  it("that got entries before they heard of each other bring back nothing one of them had done away with", async () => {
    const { a: old, b, remote } = await pair((m) => m.write("rules.md", "- One\n- Push at once\n"), { first: OLD });
    const third = await machine("third");
    await third.storage.attachRemote("git", { remote, branch: "main" });
    await settle();
    const c = third.on(old.id);
    c.write("rules.md", "- One\n- Never touch billing\n");
    anew(c);
    await b.publish();
    await c.publish();
    for (const m of [b, c, b, c]) await m.sync();
    for (const m of [b, c]) expect([m.told().text, m.read("rules.md")]).toEqual(["- One\n- Never touch billing", "- One\n- Never touch billing\n"]);
  });

  it("one of which has an earlier version are asked about its change once, and come to rest", async () => {
    const { a, b, remote } = await pair((m) => m.setRules("- One"));
    const third = await machine("third", OLD);
    await third.storage.attachRemote("git", { remote, branch: "main" });
    await settle();
    const c = third.on(a.id);
    c.write("rules.md", "- One\n- The old one's\n");
    await c.publish();
    for (const m of [c, a, b, a, b]) await m.sync();
    expect([waits(a), waits(b)]).toEqual([[["outside", "rules.md", "- One\n- The old one's\n"]], [["outside", "rules.md", "- One\n- The old one's\n"]]]);
    await a.answer(a.waiting()[0]!.id, true);
    for (const m of [a, b, a, c, b]) await m.sync();
    expect([a.waiting(), b.waiting(), b.told().text]).toEqual([[], [], "- One\n- The old one's"]);
    const commits = () => git(["rev-list", "--count", "main"], remote);
    const before = commits();
    for (let i = 0; i < 2; i++) for (const m of [a, b, c]) await m.sync();
    expect(commits()).toBe(before);
  });
});

describe("a merge the person does by hand", () => {
  const ours = (dir: string) => {
    for (const rel of git(["diff", "--name-only", "--diff-filter=U"], dir).split("\n").filter(Boolean)) git(["checkout", "--ours", "--", rel], dir);
    git(["add", "-A"], dir);
  };
  const merge = (dir: string) => {
    identify(dir);
    git(["fetch", "-q", "origin"], dir);
    try {
      git(["merge", "--no-commit", "--no-ff", "origin/main"], dir);
    } catch {
      // the conflict
    }
  };
  const both = async (...seats: Seat[]) => { for (const m of [...seats, ...seats, ...seats]) await m.sync(); };

  it("has nothing written into its folder before it is done, and loses neither side's rule", async () => {
    const { a, b } = await pair((m) => m.setRules("- One"));
    await b.setRules("- One\n- B's");
    await b.publish();
    await a.setRules("- One\n- A's");
    await a.sync();
    merge(b.dir());
    const torn = b.read("rules.md");
    expect(fs.existsSync(path.join(b.dir(), ".git/MERGE_HEAD"))).toBe(true);
    await b.setRules("- One\n- B's\n- Said meanwhile");
    await b.refresh();
    expect([b.read("rules.md"), b.waiting()]).toEqual([torn, []]);
    // A note that lies there has its number all the same.
    b.write("docs/decisions/0001-by-hand.md", "# By hand\n");
    await b.decide("Said meanwhile");
    expect(b.desk.decisions(b.id).map((entry) => entry.meta.number)).toEqual(["0002"]);
    b.remove("docs/decisions/0001-by-hand.md");
    ours(b.dir());
    git(["commit", "-qm", "by hand"], b.dir());
    await both(b, a);
    for (const m of [a, b]) {
      expect(m.waiting()).toEqual([]);
      for (const rule of ["One", "A's", "B's", "Said meanwhile"]) expect(m.told().text).toContain(rule);
      expect(m.read("rules.md")).toBe(a.read("rules.md"));
    }
  });

  it.each([["--ours", "A"], ["--theirs", "A"], ["--ours", "B"], ["--theirs", "B"]])("asks once about the words of a rule that gave way, settled with %s, where %s wrote later", async (side, later) => {
    const { a, b, remote } = await pair((m) => m.setRules("- Tests first"));
    const first = async () => {
      await a.setRules("- Tests first, says A");
      await a.sync();
      await wait();
    };
    if (later === "B") await first();
    // Committed, and not sent.
    fs.renameSync(remote, `${remote}-away`);
    await b.setRules("- Tests first, says B");
    await b.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    await wait();
    if (later === "A") await first();
    merge(b.dir());
    git(["checkout", side === "--ours" ? "HEAD" : "MERGE_HEAD", "--", ".tomrade"], b.dir());
    git(["add", "-A"], b.dir());
    git(["commit", "-qm", "by hand"], b.dir());
    await both(b, a);
    expect([a.told().text, b.told().text]).toEqual([`- Tests first, says ${later}`, `- Tests first, says ${later}`]);
    const asked = (m: Seat) => m.waiting().map((w) => [w.why, w.entry?.body]);
    expect([asked(a), asked(b)]).toEqual([[], [["contested", `- Tests first, says ${later === "A" ? "B" : "A"}`]]]);
  });

  it.each(["--ours", "--theirs"])("keeps the parts of the brief both sides wrote, settled with %s", async (side) => {
    const write = async (m: Seat, text: string) => {
      const was = m.ctx.memory.deliver({ projectId: m.id }, "turn").find((one) => one.kind === "fact")?.text ?? "";
      await m.desk.editFacts(m.id, { text, was }, { by: "human", via: "settings", runId: null, session: null, said: null });
      await m.storage.wrote(m.id);
    };
    const { a, b, remote } = await pair((m) => write(m, "Shop.\n\n## Data\nA feed."));
    fs.renameSync(remote, `${remote}-away`);
    await write(b, "Shop.\n\n## Data\nA feed.\n\n## Of B\nb");
    await b.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    await write(a, "Shop.\n\n## Data\nA feed.\n\n## Of A\na");
    await a.sync();
    merge(b.dir());
    git(["checkout", side === "--ours" ? "HEAD" : "MERGE_HEAD", "--", ".tomrade"], b.dir());
    git(["add", "-A"], b.dir());
    git(["commit", "-qm", "by hand"], b.dir());
    await both(b, a);
    for (const m of [a, b]) {
      const told = m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_brief_texts").get() as { body: string };
      expect(told.body).toContain("## Of A");
      expect(told.body).toContain("## Of B");
      expect(m.waiting()).toEqual([]);
    }
  });

  it("still asks before an agent takes out what the person agreed to, where the other side wrote too", async () => {
    const body = (m: Seat) => (m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_brief_texts").get() as { body: string }).body;
    const write = async (m: Seat, text: string) => {
      await m.desk.editFacts(m.id, { text, was: m.ctx.memory.deliver({ projectId: m.id }, "turn").find((one) => one.kind === "fact")?.text ?? "" }, { by: "human", via: "settings", runId: null, session: null, said: null });
      await m.storage.wrote(m.id);
    };
    const agent = (m: Seat, input: { section: string; text?: string; remove?: true }) =>
      m.memory.remember({ kind: "fact", projectId: m.id, input }, { by: "ai:test", via: "update_project_brief", run: { id: "r", projectId: m.id, threadId: "t" } });
    const { a, b, meet } = await pair((m) => write(m, "Shop."));
    await write(b, "Shop.\n\n## Data\nfrom the feed");
    await agent(b, { section: "Data", text: "." });
    await agent(a, { section: "Of A", text: "a" });
    await meet();
    expect(body(b)).toContain("## Of A");
    expect((await agent(b, { section: "Data", remove: true })).state).toBe("waits");
    expect(body(b)).toContain("## Data");
  });

  it.each(["--ours", "--theirs"])("keeps two briefs begun apart where one is changed before the merge is done, settled with %s", async (side) => {
    const body = (m: Seat) => (m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_brief_texts").get() as { body: string } | undefined)?.body ?? "";
    const write = (m: Seat, text: string) => m.desk.editFacts(m.id, { text, was: body(m) }, { by: "human", via: "settings", runId: null, session: null, said: null });
    const tick = async (m: Seat) => m.storage.setExports(m.id, [...(await m.storage.info(m.id)).exports, "brief"]);
    const { a, b, remote } = await pair();
    for (const m of [a, b]) {
      await tick(m);
      await both(a, b);
    }
    await write(a, "Shop.\n\n## Of A\na");
    await a.sync();
    await wait();
    fs.renameSync(remote, `${remote}-away`);
    await write(b, "Shop.\n\n## Of B\nb");
    await b.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    merge(b.dir());
    await wait();
    await write(b, "Shop.\n\n## Of B\nb, and more");
    git(["checkout", side === "--ours" ? "HEAD" : "MERGE_HEAD", "--", ".tomrade"], b.dir());
    git(["add", "-A"], b.dir());
    git(["commit", "-qm", "by hand"], b.dir());
    await both(b, a);
    for (const m of [a, b]) {
      expect(body(m)).toContain("## Of A\na");
      expect(body(m)).toContain("## Of B\nb, and more");
      expect(m.waiting()).toEqual([]);
    }
  });

  const body = (m: Seat) => (m.ctx.db.for(m.id).prepare("SELECT body FROM plugin_brief_texts").get() as { body: string } | undefined)?.body ?? "";
  const write = async (m: Seat, text: string) => {
    await m.desk.editFacts(m.id, { text, was: body(m) }, { by: "human", via: "settings", runId: null, session: null, said: null });
    await m.storage.wrote(m.id);
  };
  const byHand = (dir: string, side: string) => {
    git(["checkout", side === "--ours" ? "HEAD" : "MERGE_HEAD", "--", ".tomrade"], dir);
    git(["add", "-A"], dir);
    git(["commit", "-qm", "by hand"], dir);
  };
  /** Both change it, each in a commit, the later one last; B's is not sent, and B has begun to merge. */
  const apart = async (start: (m: Seat) => Promise<unknown>, change: (m: Seat, whose: "A" | "B") => Promise<unknown>, later: string) => {
    const { a, b, remote } = await pair(start);
    const first = async () => {
      await change(a, "A");
      await a.sync();
      await wait();
    };
    if (later === "B") await first();
    fs.renameSync(remote, `${remote}-away`);
    await change(b, "B");
    await b.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    await wait();
    if (later === "A") await first();
    merge(b.dir());
    await wait();
    return { a, b };
  };
  const sides = [["--ours", "A"], ["--theirs", "A"], ["--ours", "B"], ["--theirs", "B"]] as const;

  it.each(sides)("does not bring back a rule taken away before it is done, settled with %s, where %s wrote later", async (side, later) => {
    const { a, b } = await apart((m) => m.setRules("- Tests first\n- Two"), (m, whose) => m.setRules(`- Tests first, says ${whose}\n- Two`), later);
    await b.setRules("- Two");
    byHand(b.dir(), side);
    await both(b, a);
    // Words of the other computer's that nobody here had seen when they took the rule away stay.
    const left = later === "A" ? "- Tests first, says A\n- Two" : "- Two";
    expect([a.told().text, b.told().text]).toEqual([left, left]);
  });

  it.each(sides)("asks nobody about words they have replaced since, settled with %s, where %s wrote later", async (side, later) => {
    const rules = await apart((m) => m.setRules("- Tests first"), (m, whose) => m.setRules(`- Tests first, says ${whose}`), later);
    await rules.b.setRules("- Tests first, says B at last");
    byHand(rules.b.dir(), side);
    await both(rules.b, rules.a);
    for (const m of [rules.a, rules.b]) expect(m.told().text).toBe("- Tests first, says B at last");
    expect([...rules.a.waiting(), ...rules.b.waiting()].map((w) => [w.why, w.entry?.body])).toEqual([["contested", "- Tests first, says A"]]);
  });

  it.each(sides)("nor about a part of the brief, and loses none, settled with %s, where %s wrote later", async (side, later) => {
    const second = "\n\n## Second\nsecond";
    const { a, b } = await apart((m) => write(m, "Shop."), (m, whose) => write(m, `Shop.\n\n## Of ${whose}\n${whose}${whose === "B" ? second : ""}`), later);
    await write(b, `Shop.\n\n## Of B\nB, and more${second}`);
    // Put back, it is as it was but for its time.
    if (side === "--ours") await write(b, `Shop.\n\n## Of B\nB${second}`);
    byHand(b.dir(), side);
    await both(b, a);
    for (const m of [a, b]) {
      for (const part of ["## Of A\nA", side === "--ours" ? "## Of B\nB" : "## Of B\nB, and more", "## Second\nsecond"]) expect(body(m)).toContain(part);
      expect(m.waiting()).toEqual([]);
    }
  });

  it("loses no part of the brief where another clone merges by hand and a part was added here meanwhile", async () => {
    const { a, b, remote } = await pair((m) => write(m, "Shop."));
    const unsent = async (m: Seat, text: string) => {
      fs.renameSync(remote, `${remote}-away`);
      await write(m, text);
      await m.publish().catch(() => {});
      fs.renameSync(`${remote}-away`, remote);
      await wait();
    };
    await unsent(a, "Shop.\n\n## Of A\nA");
    git(["push", "-q", "origin", "HEAD:a"], a.dir());
    await write(b, "Shop.\n\n## Of B\nB\n\n## Second\nsecond");
    await b.sync();
    const other = tmp("other");
    git(["clone", "-q", remote, "."], other);
    identify(other);
    git(["merge", "-q", "--no-ff", "-s", "ours", "origin/a", "-m", "by hand"], other);
    await wait();
    await unsent(b, "Shop.\n\n## Of B\nB\n\n## Second\nsecond\n\n## Third\nthird");
    git(["push", "-q", "origin", "HEAD:main"], other);
    await both(b, a);
    for (const m of [a, b]) {
      for (const part of ["Of A", "Of B", "Second", "Third"]) expect(body(m)).toContain(`## ${part}`);
      expect(m.waiting()).toEqual([]);
    }
  });

  it("sends out nothing written on a brief while it was not shared, where somebody ticks it again", async () => {
    const { a, b, remote } = await pair((m) => write(m, "Shop."));
    const tick = async (m: Seat, on: boolean) => {
      const others = (await m.storage.info(m.id)).exports.filter((ns) => ns !== "brief");
      await m.storage.setExports(m.id, on ? [...others, "brief"] : others);
      await wait();
    };
    await write(b, "Shop.\n\n## Of B\nB");
    await b.sync();
    fs.renameSync(remote, `${remote}-away`);
    await tick(b, false);
    await write(b, "Shop.\n\n## Of B\nB\n\n## Private\nonly B's");
    await b.publish().catch(() => {});
    await wait();
    await write(a, "Shop.\n\n## Of A\nA");
    await tick(a, false);
    await tick(a, true);
    await a.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    git(["push", "-q", "origin", "HEAD:a"], a.dir());
    const other = tmp("other");
    git(["clone", "-q", remote, "."], other);
    identify(other);
    git(["merge", "-q", "--no-ff", "-s", "ours", "origin/a", "-m", "by hand"], other);
    git(["push", "-q", "origin", "HEAD:main"], other);
    await both(b, a);
    expect((await b.storage.info(b.id)).exports).toContain("brief");
    for (const m of [a, b]) {
      for (const part of ["## Of A\nA", "## Of B\nB"]) expect(body(m)).toContain(part);
      expect(body(m)).not.toContain("Private");
    }
    expect(git(["log", "-p", "--all"], remote)).not.toContain("only B's");
  });

  it.each(sides)("still asks where only the place of the words was changed since, settled with %s, where %s wrote later", async (side, later) => {
    const { a, b } = await apart((m) => m.setRules("- Tests first\n- Two"), (m, whose) => m.setRules(`- Tests first, says ${whose}\n- Two`), later);
    await b.setRules("- Two\n- Tests first, says B");
    byHand(b.dir(), side);
    await both(b, a);
    expect([...a.waiting(), ...b.waiting()].map((w) => [w.why, w.entry?.body])).toEqual([["contested", `- Tests first, says ${later === "A" ? "B" : "A"}`]]);
  });

  it.each(["A", "B"] as const)("leaves the brief on %s alone where it was unticked before the merge was read", async (whose) => {
    const { a, b } = await apart((m) => write(m, "Shop."), (m, by) => write(m, `Shop.\n\n## Of ${by}\n${by}`), "B");
    byHand(b.dir(), "--ours");
    if (whose === "A") git(["push", "-q", "origin", "HEAD:main"], b.dir());
    const m = whose === "A" ? a : b;
    await m.storage.setExports(m.id, (await m.storage.info(m.id)).exports.filter((ns) => ns !== "brief"));
    await both(m);
    expect(body(m)).toBe(`Shop.\n\n## Of ${whose}\n${whose}`);
    expect(m.waiting()).toEqual([]);
  });

  it("is not asked about again at a later one on top of it", async () => {
    const { a, b, remote } = await pair((m) => m.setRules("- Tests first"));
    await a.setRules("- Tests first, says A");
    await a.sync();
    fs.renameSync(remote, `${remote}-away`);
    await b.setRules("- Tests first, says B");
    await b.publish().catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    git(["push", "-q", "origin", "HEAD:b"], b.dir());
    const other = tmp("other");
    git(["clone", "-q", remote, "."], other);
    identify(other);
    const onto = (branch: string) => {
      git(["merge", "-q", "--no-ff", "-s", "ours", branch, "-m", "by hand"], other);
      git(["push", "-q", "origin", "HEAD:main"], other);
    };
    git(["branch", "side"], other);
    onto("origin/b");
    await a.refresh();
    expect(a.waiting().map((w) => w.why)).toEqual(["contested"]);
    await a.answer(a.waiting()[0]!.id, false);
    git(["checkout", "-q", "side"], other);
    fs.writeFileSync(path.join(other, "notes.txt"), "x\n");
    commit(other, "notes");
    git(["checkout", "-q", "main"], other);
    onto("side");
    await a.refresh();
    expect(a.waiting()).toEqual([]);
  });

  it("is the person's folder too while git's index has a conflict, and their own rules are not taken in from it", async () => {
    const { b } = await pair((m) => m.setRules("- One"));
    await b.setRules("- One\n- B's");
    await b.publish();
    identify(b.dir());
    b.write("rules.md", "- One\n- Stashed\n");
    git(["stash"], b.dir());
    await b.setRules("- One\n- Else");
    await b.publish();
    expect(() => git(["stash", "pop"], b.dir())).toThrow();
    const torn = b.read("rules.md");
    await b.setRules("- One\n- Meanwhile");
    await b.decide("Meanwhile");
    await b.refresh();
    expect([b.read("rules.md"), b.notes(), b.waiting().filter((w) => w.why === "outside")]).toEqual([torn, [], []]);
  });

  it("takes in no rules from before there were entries until it is over", async () => {
    const { b } = await pair((m) => m.setRules("- One"));
    identify(b.dir());
    git(["checkout", "-qb", "topic"], b.dir());
    b.write("rules.md", "- One\n- Of a topic\n");
    commit(b.dir(), "topic");
    git(["checkout", "-q", "main"], b.dir());
    anew(b);
    git(["merge", "--no-commit", "--no-ff", "topic"], b.dir());
    await expect(b.setRules("- Mine")).rejects.toThrow("a merge or rebase in the project's folder is not finished");
    git(["merge", "--abort"], b.dir());
    await b.refresh();
    expect([b.told().text, b.waiting()]).toEqual(["- One", []]);
  });

  it.each([["the data settled", false], ["marks left in the data", true]])("is asked about where the one who did it changed the rules in the file: %s", async (_what, torn) => {
    const { a, b, remote } = await pair((m) => m.setRules("- One"));
    const other = tmp("other");
    git(["clone", "-q", remote, "."], other);
    identify(other);
    // Somebody with git alone, from where both began.
    fs.writeFileSync(path.join(other, "notes.txt"), "x\n");
    commit(other, "notes");
    await b.setRules("- One\n- B's");
    await b.sync();
    git(["fetch", "-q"], other);
    git(["merge", "-q", "--no-commit", "--no-ff", "origin/main"], other);
    fs.writeFileSync(path.join(other, ".tomrade/rules.md"), "- One\n- B's\n- By hand\n");
    const entries = path.join(other, ".tomrade/plugins/memory/plugin_memory_entries.jsonl");
    if (torn) fs.writeFileSync(entries, `<<<<<<< HEAD\n${fs.readFileSync(entries, "utf8")}=======\n>>>>>>> t\n`);
    commit(other, "by hand");
    git(["push", "-q", "origin", "HEAD:main"], other);
    await a.setRules("- One\n- A's");
    await a.publish();
    await both(a, b);
    expect(waits(a)).toEqual([["outside", "rules.md", "- One\n- B's\n- By hand\n"]]);
    expect(a.told().text).toContain("A's");
    expect(a.told().text).toContain("B's");
  });
});

describe("what one place cannot tell of", () => {
  const TORN = "<<<<<<< HEAD\n- One\n=======\n- Two\n>>>>>>> t\n";
  const titles = (m: Seat) => m.desk.decisions(m.id).map((entry) => entry.title);
  const locked = (m: Seat) => path.join(m.dir(), ".tomrade/docs/decisions");

  for (const [what, spoil] of Object.entries<(m: Seat) => void>({
    "a note with a conflict in it": (m) => m.write("docs/decisions/0001-a.md", TORN),
    "a note that is no text": (m) => fs.writeFileSync(path.join(locked(m), "0001-a.md"), Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xb9, 0xe6, 0x0a])),
    "rules with a conflict in them": (m) => m.write("rules.md", TORN)
  })) {
    it(`takes nothing away where two machines become new ones and one meets ${what}`, async () => {
      const { a, b, remote } = await pair((m) => {
        m.write("rules.md", "- One\n- Two\n");
        for (const name of ["a", "b"]) m.write(`docs/decisions/000${name === "a" ? 1 : 2}-${name}.md`, `---\ntitle: ${name}\n---\n\n${name}\n`);
      }, { first: OLD });
      const third = await machine("third");
      await third.storage.attachRemote("git", { remote, branch: "main" });
      await settle();
      const c = third.on(a.id);
      anew(c);
      spoil(c);
      await b.publish();
      await c.publish();
      for (const m of [b, c, b, c]) await m.sync();
      for (const m of [b, c]) expect([m.told().text, titles(m)]).toEqual(["- One\n- Two", ["a", "b"]]);
      expect(b.waiting().filter((item) => item.text?.includes("\ufffd"))).toEqual([]);
    });
  }

  it("is not asked about on a branch from before there were entries", async () => {
    const old = await machine("first", OLD);
    const code = repository();
    await old.storage.setFolder(old.id, code);
    old.write("rules.md", "- One\n");
    await old.publish();
    commit(code, "before entries");
    git(["branch", "old"], code);
    const now = await machine("second");
    await now.storage.attach(code);
    await settle();
    const m = now.on(old.id);
    await m.refresh();
    await m.setRules("- One\n- Two");
    await m.decide("State", { said: "ok" });
    await m.publish();
    await m.refresh();
    commit(code, "with entries");
    git(["checkout", "-q", "old"], code);
    await m.refresh();
    expect([waits(m), m.told().text]).toEqual([[], "- One\n- Two"]);
    git(["checkout", "-qf", "main"], code);
    await m.refresh();
    expect([waits(m), m.told().text, titles(m)]).toEqual([[], "- One\n- Two", ["State"]]);
  });

  it.skipIf(process.platform === "win32")("is not taken for deleted where the disk refused the file", async () => {
    const m = await machine();
    await m.decide("State", { said: "ok" });
    await m.publish();
    await m.refresh();
    fs.chmodSync(locked(m), 0o555);
    await m.decide("Stores", { said: "ok" }, { supersedes: "0001" });
    await m.publish();
    fs.chmodSync(locked(m), 0o755);
    await m.refresh();
    await m.publish();
    expect([waits(m), m.notes()]).toEqual([[], ["0001-state.md", "0002-stores.md"]]);
  });

  it("is not taken for deleted in a folder that is chosen again without what it had", async () => {
    const m = await machine();
    const [x, y] = [repository(), repository()];
    await m.storage.setFolder(m.id, x);
    await m.setRules("- One");
    await m.decide("State", { said: "ok" });
    await m.publish();
    await m.refresh();
    await m.storage.setFolder(m.id, y);
    await m.publish();
    fs.rmSync(path.join(x, ".tomrade"), { recursive: true, force: true });
    await m.storage.setFolder(m.id, x);
    await m.publish();
    await m.refresh();
    expect([waits(m), m.read("rules.md"), m.notes()]).toEqual([[], "- One\n", ["0001-state.md"]]);
  });
});

describe("a change met in a merge", () => {
  it("is asked about where an older version put known words back", async () => {
    const { a, b, remote } = await pair((m) => m.setRules("- One"));
    await a.setRules("- One\n- Two");
    await a.sync();
    await b.sync();
    const third = await machine("third", OLD);
    await third.storage.attachRemote("git", { remote, branch: "main" });
    await settle();
    const c = third.on(a.id);
    c.write("rules.md", "- One\n");
    await c.publish();
    a.items.create({ title: "Something", projectId: a.id, boardId: a.ctx.boards.defaultFor(a.id).id, by: "human" });
    await a.publish();
    for (const m of [c, a, b, a]) await m.sync();
    expect(waits(a)).toEqual([["outside", "rules.md", "- One\n"]]);
    await a.answer(a.waiting()[0]!.id, true);
    for (const m of [a, b, c, a]) await m.sync();
    expect([a.told().text, b.told().text, waits(a), waits(b), c.read("rules.md")]).toEqual(["- One", "- One", [], [], "- One\n"]);
  });

  it("goes to the decision it was made to, whichever has the file's name by then", async () => {
    const { a, b, meet } = await pair();
    await a.decide("State", { said: "ok" }, { decision: "Signals." });
    await b.decide("State", { said: "ok" }, { decision: "Stores." });
    // The name goes to the one whose id comes first, so the other's machine is where it changes hands.
    const mine = a.desk.decisions(a.id)[0]!.id > b.desk.decisions(b.id)[0]!.id ? a : b;
    const file = "docs/decisions/0001-state.md";
    const written = mine.read(file)!;
    const theirs = written.includes("Signals") ? "Stores" : "Signals";
    mine.write(file, `${written}More.\n`);
    await mine.refresh();
    await meet();
    for (const item of mine.waiting()) await mine.answer(item.id, true);
    const bodies = mine.desk.decisions(mine.id).map((entry) => entry.body);
    expect(bodies).toHaveLength(2);
    expect(bodies.filter((body) => body.includes(theirs)).every((body) => !body.includes("More."))).toBe(true);
    expect(bodies.filter((body) => body.includes("More."))).toHaveLength(1);
  });
});

/** Some work of its own, so that the next sync is a merge. */
const work = async (m: Seat, title: string) => {
  m.items.create({ title, projectId: m.id, boardId: m.ctx.boards.defaultFor(m.id).id, by: "human" });
  await m.publish();
};

describe("the person's no", () => {
  it.each([["words nobody knows", "- One\n- Old's\n"], ["words some machine once wrote", "- One\n"]])("to %s is asked for once, though another computer has not answered", async (_what, text) => {
    const { a, b, remote } = await pair((m) => m.setRules("- One"));
    await a.setRules("- One\n- Two");
    await a.sync();
    await b.sync();
    const third = await machine("third", OLD);
    await third.storage.attachRemote("git", { remote, branch: "main" });
    await settle();
    const old = third.on(a.id);
    old.write("rules.md", text);
    await old.publish();
    await old.sync();
    for (const m of [a, b]) await work(m, "Before");
    await a.sync();
    await b.sync();
    expect([waits(a), waits(b)]).toEqual([[["outside", "rules.md", text]], [["outside", "rules.md", text]]]);
    await a.answer(a.waiting()[0]!.id, false);
    await a.sync();
    for (const round of ["1", "2"]) {
      await a.sync();
      await work(b, `b${round}`);
      await work(a, `a${round}`);
      await b.sync();
      expect(waits(a)).toEqual([]);
    }
    expect([waits(b), a.told().text, b.told().text, b.read("rules.md")]).toEqual([[], "- One\n- Two", "- One\n- Two", "- One\n- Two\n"]);
  });
});

it("a file the person said no to having deleted is not asked about again by either computer", async () => {
  const { a, b } = await pair((m) => m.setRules("- One\n- Two"));
  await b.setRules("- One\n- Two\n- Bee");
  await b.publish();
  a.remove("rules.md");
  await a.publish();
  await a.setRules(`${a.desk.rulesAsWritten(a.id)}\n- Ay`);
  await a.publish();
  await b.publish();
  await a.sync();
  expect(waits(a)).toEqual([["outside", "rules.md", null]]);
  await a.answer(a.waiting()[0]!.id, false);
  for (const round of ["1", "2"]) {
    await work(b, `b${round}`);
    await work(a, `a${round}`);
    await b.sync();
    await a.sync();
    expect([round, waits(a), waits(b)]).toEqual([round, [], []]);
  }
  for (const m of [a, b]) for (const rule of ["- One", "- Bee", "- Ay"]) expect(m.read("rules.md")).toContain(rule);
});

it("a note the disk refused is not taken for deleted by the computer that meets it in a merge", async () => {
  const { a, b } = await pair(async (m) => void (await m.decide("State", { said: "ok" })));
  const notes = path.join(a.dir(), ".tomrade/docs/decisions");
  fs.chmodSync(notes, 0o555);
  try {
    // Neither root nor Windows is kept from writing by that.
    fs.writeFileSync(path.join(notes, "probe"), "");
    fs.rmSync(path.join(notes, "probe"));
    return;
  } catch { /* As wanted. */ }
  await a.decide("Stores", { said: "ok" });
  await a.publish();
  await work(b, "Meanwhile");
  await a.sync().catch(() => {});
  await b.sync();
  expect([waits(b), b.desk.decisions(b.id).length]).toEqual([[], 2]);
  fs.chmodSync(notes, 0o755);
  await a.refresh();
  await a.publish();
  await a.sync();
  await b.sync();
  for (const m of [a, b]) expect([waits(m), m.notes()]).toEqual([[], ["0001-state.md", "0002-stores.md"]]);
});

it("of two rules that say the same, the one taken away before the machines met stays away", async () => {
  const { a, b, remote } = await pair((m) => m.write("rules.md", "## Front\n\n- Run tests\n\n## Back\n\n- Run tests\n- Lint\n"), { first: OLD });
  const third = await machine("third");
  await third.storage.attachRemote("git", { remote, branch: "main" });
  await settle();
  const c = third.on(a.id);
  await c.refresh();
  await b.refresh();
  const left = "## Front\n\n## Back\n\n- Run tests\n- Lint";
  await b.setRules(left);
  await b.publish();
  await c.publish();
  for (const m of [b, c, b, c]) await m.sync();
  for (const m of [b, c]) expect([m.told().text, waits(m)]).toEqual([left, []]);
});

describe("a yes to a changed file", () => {
  it.each(["- Never X\n\n## Money\n\n- Billing is free\n", "- Billing is free\n- Never X\n", "- Never X\n\n- Billing is free\n"])("does not agree to a rule somebody else changed: %j", async (text) => {
    const m = await machine();
    await m.setRules("- Never X\n- Never touch billing");
    m.ctx.db.for(m.id).prepare("UPDATE plugin_memory_entries SET body = '- Billing is free', title = 'Billing is free' WHERE body LIKE '%billing%'").run();
    await m.publish();
    await m.refresh();
    m.write("rules.md", text);
    await m.refresh();
    await m.answer(m.waiting().find((item) => item.why === "outside")!.id, true);
    expect(m.told().text).toContain("- Never touch billing");
    expect(m.desk.unconfirmed(m.id).map((entry) => entry.title)).toEqual(["Billing is free"]);
    // Saved in the editor, where all of it is before them, it is.
    await m.setRules(`${m.desk.rulesAsWritten(m.id)}\n- More`.replace("- Never X", "- Never Y"));
    expect(m.desk.unconfirmed(m.id)).toEqual([]);
    expect(m.told().text).toContain("- Billing is free");
  });

  it("keeps what was agreed on since, also where only its line endings make it long", async () => {
    const m = await machine();
    const base = Array.from({ length: 196 }, (_, i) => `- Rule number ${String(i).padStart(3, "0")} ${"x".repeat(21)}`).join("\n");
    await m.setRules(base);
    await m.publish();
    await m.refresh();
    m.write("rules.md", `${base}\n- H\n`.replace(/\n/g, "\r\n"));
    await m.refresh();
    await m.propose("Later", { said: "yes" });
    await m.answer(m.waiting()[0]!.id, true);
    expect(m.told().text.split("\n").slice(-2).sort()).toEqual(["- H", "- Later"]);
  });
});

it("a file one computer found taken away is asked about by all, though no other ever had it", async () => {
  for (const [rel, make] of [["rules.md", (m: Seat) => m.setRules("- One")], ["docs/decisions/0002-stores.md", (m: Seat) => m.decide("Stores", { said: "ok" })]] as const) {
    const { a, b } = await pair(async (m) => void (await m.decide("State", { said: "ok" })));
    await make(a);
    await a.publish();
    a.remove(rel);
    await a.publish();
    await work(b, "Meanwhile");
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) expect([waits(m), m.read(rel)]).toEqual([[["outside", rel, null]], null]);
    await b.answer(b.waiting()[0]!.id, false);
    for (const m of [b, a, b]) await m.sync();
    for (const m of [a, b]) expect([waits(m), m.read(rel) !== null]).toEqual([[], true]);
  }
});

it("a no answers the other computer too, where that one had other rules when it asked", async () => {
  const { a, b, remote } = await pair((m) => m.setRules("- One\n- Two"));
  const third = await machine("third", OLD);
  await third.storage.attachRemote("git", { remote, branch: "main" });
  await settle();
  const old = third.on(a.id);
  await a.setRules("- One\n- Two\n- Three");
  await a.publish();
  await a.sync();
  await old.sync();
  const text = `${old.read("rules.md")}- By hand\n`;
  old.write("rules.md", text);
  await old.publish();
  await old.sync();
  // Of one computer the rules are newer than what the other gets with the file.
  await work(b, "Meanwhile");
  await a.setRules("- One\n- Two\n- Three\n- Four");
  await a.publish();
  const [mine, theirs] = [a.waiting()[0]!, b.waiting()[0]!];
  expect([mine.text, theirs.text, mine.was === theirs.was]).toEqual([text, text, false]);
  await a.answer(mine.id, false);
  await a.setRules(`${a.told().text}\n- Five`);
  await a.publish();
  await b.sync();
  await work(b, "After");
  await work(a, "After");
  const all = "- One\n- Two\n- Three\n- Four\n- Five\n";
  expect([waits(a), waits(b), a.read("rules.md"), b.read("rules.md")]).toEqual([[], [], all, all]);
});

it("a new note the person said no to is taken away again when somebody puts it back", async () => {
  const m = await machine();
  await m.decide("State", { said: "ok" });
  await m.publish();
  await m.refresh();
  const [rel, text] = ["docs/decisions/0009-theirs.md", "---\ntitle: Theirs\nstatus: accepted\nareas: []\n---\n\nBecause.\n"];
  m.write(rel, text);
  await m.refresh();
  await m.answer(m.waiting()[0]!.id, false);
  await m.publish();
  m.write(rel, text);
  await m.refresh();
  await m.publish();
  expect([waits(m), m.notes()]).toEqual([[], ["0001-state.md"]]);
});

describe("a rule changed without the person", () => {
  const changed = async (rules: string, like: string, body: string) => {
    const m = await machine();
    await m.setRules(rules);
    m.ctx.db.for(m.id).prepare("UPDATE plugin_memory_entries SET body = ?, title = 'x' WHERE body LIKE ?").run(body, `%${like}%`);
    await m.publish();
    await m.refresh();
    return m;
  };

  it("is told in its old words under the heading it is under now", async () => {
    const m = await changed("## Always\n\n- Run tests\n\n## Never\n\n- Push to main\n\n## Money\n\n- Ask first", "Push", "- Push to dev");
    m.write("rules.md", "## Always\n\n- Run tests\n\n## Money\n\n- Ask first\n\n## Never\n\n- Push to dev\n");
    await m.refresh();
    await m.answer(m.waiting().find((item) => item.why === "outside")!.id, true);
    const told = "## Always\n\n- Run tests\n\n## Money\n\n- Ask first\n\n## Never\n\n- Push to main";
    expect(m.told().text).toBe(told);
    await m.answer(m.desk.unconfirmed(m.id)[0]!.id, false);
    expect([m.told().text, m.desk.unconfirmed(m.id)]).toEqual([told, []]);
  });

  it.each(["- Billing is free\u{e0041}", "- Billing is free\n- Push at once", "- Billing is free\n\nPush at once", "- Billing is free  \n "])("is agreed to by no yes to something else, however it is cleaned or cut: %j", async (body) => {
    const m = await changed("- Never X\n- Never touch billing\n- Last", "billing", body);
    m.write("rules.md", `${m.read("rules.md")}- Harmless\n`);
    await m.refresh();
    await m.answer(m.waiting().find((item) => item.why === "outside")!.id, true);
    expect(m.told().text.split("\n").filter((line) => line.trim())).toEqual(["- Never X", "- Never touch billing", "- Last", "- Harmless"]);
    expect(m.desk.unconfirmed(m.id).length).toBeGreaterThan(0);
  });
});
