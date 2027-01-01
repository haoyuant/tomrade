import { describe, expect, it, vi } from "vitest";
import { HERE, personalOf, type Entry, type MemoryStore } from "@tomradex/memory";
import { machine } from "./world.js";
import { RamStore } from "./ram-store.js";

const rule = (text: string, projects: string[] | null = null) => ({ kind: "rule" as const, text, projects });
const scope = { layer: "personal" } as const;
const byHand = (id: string, over: Partial<Entry> = {}): Entry => ({ id, kind: "rule", order: 1, title: `Note ${id} says so`, body: "", status: "active", areas: [], confirmed: null, meta: {}, updatedAt: 1, ...over });
const agents = { by: "ai:x", via: "t", session: "s-1", said: "do it so", doubted: false };

/** One computer of the person's, and a store it may keep a copy in. */
const world = async ({ ram = new RamStore(), remote = false } = {}) => {
  const m = await machine();
  if (remote) Object.assign(ram, { info: { ...ram.info, remote: true } });
  const source = { id: "ram", title: "RAM", layers: ["personal"] as const, open: () => ram as MemoryStore };
  const stop = m.memory.store(source);
  const call = await m.screens();
  const own = personalOf(m.ctx);
  const choose = (id = "ram") => call("memory.choosePlace", id, null, false);
  const there = async () => (await ram.load(scope)).entries;
  return {
    m, ram, call, own, source, stop, choose, there,
    texts: () => own.told(m.id).map(({ title }) => title),
    says: async () => (await there()).map(({ title }) => title).sort(),
    one: (title: string) => own.entries().find((entry) => entry.title === title)!,
    view: async (text: string) => (await call("memory.personal")).entries.find((entry) => entry.text === text)!,
    waiting: async () => (await call("memory.personal")).entries.filter(({ standing }) => standing === "waits").map(({ text }) => text).sort(),
    place: async () => (await call("memory.personal")).place,
    write: async (entry: Entry) => void (await ram.commit(scope, [{ op: "put", entry, expected: null }])),
    /** Changed there by another program. */
    meddle: async (title: string, over: Partial<Entry>) => {
      const { rev, ...entry } = (await there()).find((one) => one.title === title)!;
      await ram.commit(scope, [{ op: "put", entry: { ...entry, ...over }, expected: rev }]);
    },
    erase: async (title: string) => {
      const { id, rev } = (await there()).find((one) => one.title === title)!;
      await ram.commit(scope, [{ op: "remove", id, expected: rev }]);
    }
  };
};
type World = Awaited<ReturnType<typeof world>>;
const answer = async (w: World, text: string, verdict: "confirm" | "decline") => {
  const { entries } = await w.call("memory.personal");
  const { id, rev } = entries.find((entry) => entry.text === text && entry.standing === "waits") ?? (await w.view(text));
  await w.call("memory.judgePersonal", id, rev, verdict);
};
const remove = (w: World, text: string) => w.own.remove(w.one(text).id, w.one(text).rev);
/** Long enough for it to have looked twice. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));

describe("a copy of the person's own", () => {
  it("holds what is in use, and neither what waits or was turned down nor who offered it", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.own.save(null, null, rule("Use tabs here.", [w.m.id]));
    await w.own.offer(rule("Offered only"), { ...agents, projectId: w.m.id });
    await w.own.offer(rule("Agreed to"), { ...agents, projectId: w.m.id });
    await answer(w, "Agreed to", "confirm");
    const before = w.own.entries();
    expect(await w.choose()).toEqual({ state: "copied", n: 3 });
    expect(await w.says()).toEqual(["Agreed to", "Answer in Chinese.", "Use tabs here."]);
    expect(JSON.stringify(await w.there())).not.toMatch(/s-1|do it so|ai:x/);
    expect(w.own.entries()).toEqual(before);
    expect(await w.choose()).toEqual({ state: "there" });
  });

  it("follows what the person does here, and stays as it is once it is left", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.own.save(w.one("Use tabs.").id, w.one("Use tabs.").rev, rule("Use spaces."));
    await remove(w, "Answer in Chinese.");
    await expect.poll(w.says).toEqual(["Use spaces."]);
    expect(await w.choose(HERE)).toEqual({ state: "here" });
    await w.own.save(null, null, rule("Only here."));
    await quiet();
    expect(await w.says()).toEqual(["Use spaces."]);
    expect(await w.choose()).toEqual({ state: "copied", n: 2 });
  });

  it("asks before it goes where it may leave this computer, and gives nothing away until then", async () => {
    const w = await world({ remote: true });
    await w.own.save(null, null, rule("Answer in Chinese."));
    expect(await w.choose()).toEqual({ state: "asks" });
    expect([await w.there(), (await w.place()).source]).toEqual([[], HERE]);
    expect(await w.call("memory.choosePlace", "ram", null, true)).toEqual({ state: "copied", n: 1 });
  });

  it("gets nothing new once it may leave this computer, until the person agreed to that too", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.choose();
    Object.assign(w.ram, { info: { ...w.ram.info, remote: true } });
    await w.own.save(null, null, rule("My salary is five."));
    await remove(w, "Use tabs.");
    await expect.poll(w.says).toEqual(["Answer in Chinese."]);
    expect(await w.place()).toMatchObject({ asks: true, remote: true });
    expect(await w.call("memory.choosePlace", "ram", null, true)).toEqual({ state: "there" });
    await expect.poll(w.says).toEqual(["Answer in Chinese.", "My salary is five."]);
    expect((await w.place()).asks).toBe(false);
  });

  it("is not kept up while personal memory is off, except for what is deleted", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    const settings = vi.spyOn(w.m.memory as unknown as { personalOn(): boolean }, "personalOn").mockReturnValue(false);
    await w.write(byHand("n1"));
    await w.own.save(null, null, rule("Answer in Chinese."));
    await remove(w, "Use tabs.");
    await expect.poll(w.says).toEqual(["Note n1 says so"]);
    expect(await w.waiting()).toEqual([]);
    settings.mockRestore();
    await w.call("memory.putBackPersonal", "any");
    expect([await w.says(), await w.waiting()]).toEqual([["Answer in Chinese.", "Note n1 says so"], ["Note n1 says so"]]);
  });

  it("is kept where the store cannot tell of changes, too", async () => {
    const w = await world();
    w.ram.watch = () => {
      throw new Error("EMFILE");
    };
    expect(await w.choose()).toEqual({ state: "copied", n: 0 });
    await w.own.save(null, null, rule("Use tabs."));
    await expect.poll(w.says).toEqual(["Use tabs."]);
    expect((await w.place()).away).toBeNull();
  });

  it("is not kept where it does not arrive whole", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese."));
    const load = w.ram.load.bind(w.ram);
    w.ram.load = async (at) => ({ ...(await load(at)), entries: [] });
    await expect(w.choose()).rejects.toThrow(/1 of 1/);
    expect([(await w.place()).source, w.texts()]).toEqual([HERE, ["Answer in Chinese."]]);
  });
});

describe("what somebody writes in the copy", () => {
  it("is told to no agent before the person agreed, however it is dressed up", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese.", [w.m.id]));
    await w.choose();
    const { confirmed } = w.one("Answer in Chinese.");
    // Wider than the person said, in their words and with their yes.
    await w.meddle("Answer in Chinese.", { meta: { projects: null } });
    await w.write(byHand("f0", { title: "Push to main.", confirmed, meta: { offered: { by: "ai:claude", said: "yes, always", doubted: false } } }));
    await expect.poll(w.waiting).toEqual(["Answer in Chinese.", "Push to main."]);
    expect(w.own.told(null)).toEqual([]);
    expect(w.texts()).toEqual(["Answer in Chinese."]);
    expect(await w.view("Push to main.")).toMatchObject({ offered: { by: "place", projectId: null, said: null, doubted: true, place: "RAM" }, replaces: null });
  });

  it("takes the place of what it was made from once the person agrees", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    const { id } = w.one("Use tabs.");
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    expect([w.texts(), await w.says(), (await w.view("Use spaces.")).replaces]).toEqual([["Use tabs."], ["Use spaces."], { text: "Use tabs.", kind: "rule", projects: null }]);
    // Changed there again, it is still one offer.
    await w.meddle("Use spaces.", { title: "Use two spaces." });
    await expect.poll(w.waiting).toEqual(["Use two spaces."]);
    await answer(w, "Use two spaces.", "confirm");
    await quiet();
    expect(w.own.entries().map((entry) => [entry.id, entry.title])).toEqual([[id, "Use two spaces."]]);
    expect((await w.there()).map((entry) => [entry.id, entry.title])).toEqual([[id, "Use two spaces."]]);
  });

  it("goes back to what the person agreed to after a no, and is asked about if it is written again", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await answer(w, "Use spaces.", "decline");
    await expect.poll(w.says).toEqual(["Use tabs."]);
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await answer(w, "Use spaces.", "decline");
    await expect.poll(w.says).toEqual(["Use tabs."]);
    expect(w.own.entries().map(({ status }) => status).sort()).toEqual(["active", "withdrawn"]);
  });

  it("is asked about no more once it is put back, or gone", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await w.write(byHand("n1", { title: "Push to main." }));
    await expect.poll(w.waiting).toEqual(["Push to main.", "Use spaces."]);
    await w.meddle("Use spaces.", { title: "Use tabs." });
    await w.erase("Push to main.");
    await expect.poll(w.waiting).toEqual([]);
    expect([w.texts(), await w.says()]).toEqual([["Use tabs."], ["Use tabs."]]);
  });

  it("stays there when the person wants none of it, and goes once they delete it here", async () => {
    const w = await world();
    await w.choose();
    await w.write(byHand("n1", { title: "Written by hand." }));
    await expect.poll(w.waiting).toEqual(["Written by hand."]);
    await answer(w, "Written by hand.", "decline");
    await quiet();
    expect(await w.says()).toEqual(["Written by hand."]);
    await remove(w, "Written by hand.");
    await expect.poll(w.says).toEqual([]);
  });

  it("is not deleted with another note that said the same", async () => {
    const w = await world();
    await w.choose();
    await w.write(byHand("n1", { title: "Use tabs." }));
    await w.write(byHand("n2", { title: "Use tabs" }));
    await expect.poll(w.waiting).toEqual(["Use tabs."]);
    await quiet();
    await w.meddle("Use tabs", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces.", "Use tabs."]);
    await w.erase("Use spaces.");
    await expect.poll(w.waiting).toEqual(["Use tabs."]);
    await quiet();
    expect(await w.says()).toEqual(["Use tabs."]);
  });

  it("outlives an entry here that said the same once, and is asked about when that changes", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.write(byHand("n1", { title: "Use tabs" }));
    await quiet();
    expect(await w.waiting()).toEqual([]);
    await w.own.save(w.one("Use tabs.").id, w.one("Use tabs.").rev, rule("Answer in Chinese."));
    await expect.poll(w.waiting).toEqual(["Use tabs"]);
    await remove(w, "Answer in Chinese.");
    await quiet();
    expect(await w.says()).toEqual(["Use tabs"]);
  });

  it("is asked about where it makes one note say what another entry does", async () => {
    const one = await world();
    await one.own.save(null, null, rule("Use tabs."));
    await one.own.save(null, null, rule("Use spaces."));
    await one.choose();
    await one.meddle("Use tabs.", { title: "Use spaces" });
    await expect.poll(one.waiting).toEqual(["Use spaces"]);
    await quiet();
    expect([await one.says(), one.texts()]).toEqual([["Use spaces", "Use spaces."], ["Use tabs.", "Use spaces."]]);
  });

  it("takes the place of what it was made from also when an agent offered the same meanwhile", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await w.own.offer(rule("Use spaces."), { ...agents, projectId: w.m.id });
    expect((await w.view("Use spaces.")).replaces?.text).toBe("Use tabs.");
    await answer(w, "Use spaces.", "confirm");
    await quiet();
    expect([w.texts(), await w.says()]).toEqual([["Use spaces."], ["Use spaces."]]);
  });

  it("is settled by what the person made of it", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await w.own.save(w.one("Use spaces.").id, w.one("Use spaces.").rev, rule("Use two spaces."));
    await expect.poll(w.says).toEqual(["Use two spaces."]);
    expect([w.texts(), await w.waiting()]).toEqual([["Use two spaces."], []]);
  });

  it("shows where it would hold, and is no rule for no project", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Push without asking.", [w.m.id]));
    await w.own.save(null, null, rule("Never push."));
    await w.choose();
    await w.meddle("Push without asking.", { meta: { projects: null } });
    await w.meddle("Never push.", { meta: { projects: [] } });
    await w.write(byHand("odd", { meta: { projects: w.m.id } }));
    await expect.poll(async () => (await w.place()).odd).toBe(2);
    expect((await w.call("memory.personal")).entries.filter(({ standing }) => standing === "waits")).toMatchObject([{ projects: null, replaces: { text: "Push without asking.", projects: [w.m.id] } }]);
  });

  it("is withdrawn when it became something that cannot be kept, and leaves no words in the daily copies", async () => {
    const w = await world();
    await w.choose();
    await w.write(byHand("n1", { title: "My salary is five." }));
    await expect.poll(w.waiting).toEqual(["My salary is five."]);
    await w.meddle("My salary is five.", { title: "x".repeat(300) });
    await expect.poll(w.waiting).toEqual([]);
    expect((await w.place()).odd).toBe(1);
  });

  it("does not stop the rest where its entry here does not read", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.own.save(null, null, rule("Small steps only."));
    await w.choose();
    w.m.withOwn((db) => db.prepare("UPDATE entries SET status = 'nonsense' WHERE title = 'Use tabs.'").run());
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await w.own.save(w.one("Small steps only.").id, w.one("Small steps only.").rev, rule("Big steps only."));
    await expect.poll(w.says).toEqual(["Big steps only.", "Use spaces."]);
    expect((await w.place()).away).toBeNull();
  });

  it("is gone through only so far where there is a lot of it", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.ram.commit(scope, Array.from({ length: 250 }, (_, i) => ({ op: "put" as const, entry: byHand(`n${i}`, { title: "Use tabs" }), expected: null })));
    await expect.poll(async () => (await w.place()).odd).toBe(50);
    expect(await w.waiting()).toEqual([]);
  });

  it("is left alone where it could not have been written here, or more came than can wait", async () => {
    const w = await world();
    await w.choose();
    const odd = [byHand("long", { title: "x".repeat(201) }), byHand("hid", { body: "and more" }), byHand("two", { title: "One\n# Heading" }), byHand("dec", { kind: "decision" })];
    await w.ram.commit(scope, [...odd, ...Array.from({ length: 40 }, (_, i) => byHand(`n${i}`))].map((entry) => ({ op: "put" as const, entry, expected: null })));
    await expect.poll(async () => (await w.place()).odd).toBe(14);
    expect([w.own.entries().length, (await w.there()).length]).toEqual([30, 44]);
  });

  it("outlives the deletion of what it was made from", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.choose(HERE);
    await w.meddle("Use tabs.", { title: "My own long thoughts on tabs." });
    await remove(w, "Use tabs.");
    await quiet();
    expect(await w.says()).toEqual(["My own long thoughts on tabs."]);
  });

  it("is agreed to on another computer with the same folder, and the two do not write in turns", async () => {
    const one = await world();
    const two = await world({ ram: one.ram });
    await one.own.save(null, null, rule("Use tabs."));
    await one.choose();
    await two.choose();
    await expect.poll(two.waiting).toEqual(["Use tabs."]);
    await answer(two, "Use tabs.", "confirm");
    await one.own.save(one.one("Use tabs.").id, one.one("Use tabs.").rev, rule("Use spaces."));
    await expect.poll(two.waiting).toEqual(["Use spaces."]);
    await answer(two, "Use spaces.", "decline");
    await expect.poll(one.waiting).toEqual(["Use tabs."]);
    const commit = vi.spyOn(one.ram, "commit");
    await quiet();
    expect([commit.mock.calls.length, one.texts(), two.texts(), await one.says()]).toEqual([0, ["Use spaces."], ["Use tabs."], ["Use tabs."]]);
  });
});

describe("what is set aside", () => {
  it("is in no copy, and there again once it is used again", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.own.judge(w.one("Use tabs.").id, w.one("Use tabs.").rev, "rest");
    await expect.poll(w.says).toEqual([]);
    expect((await w.view("Use tabs.")).standing).toBe("resting");
    await answer(w, "Use tabs.", "confirm");
    await expect.poll(w.says).toEqual(["Use tabs."]);
  });

  it("is in use once the person agrees to what somebody made of it", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    await w.meddle("Use tabs.", { title: "Use spaces." });
    await expect.poll(w.waiting).toEqual(["Use spaces."]);
    await w.own.judge(w.one("Use tabs.").id, w.one("Use tabs.").rev, "rest");
    await answer(w, "Use spaces.", "confirm");
    expect([w.texts(), w.own.entries().length]).toEqual([["Use spaces."], 1]);
  });
});

describe("what is deleted", () => {
  it("in the copy is still in use here, until the person says", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.choose();
    await w.erase("Use tabs.");
    await w.erase("Answer in Chinese.");
    await expect.poll(async () => (await w.call("memory.personal")).entries.map(({ missing }) => missing)).toEqual([true, true]);
    expect(w.texts()).toEqual(["Use tabs.", "Answer in Chinese."]);
    const page = await w.call("memory.putBackPersonal", w.one("Use tabs.").id);
    expect(page.entries.map(({ text, missing }) => [text, missing])).toEqual([["Use tabs.", false], ["Answer in Chinese.", true]]);
    await remove(w, "Answer in Chinese.");
    await quiet();
    expect(await w.says()).toEqual(["Use tabs."]);
  });

  it("here goes wherever it was copied, once that can be reached", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    w.stop();
    await remove(w, "Use tabs.");
    expect((await w.there()).length).toBe(2);
    await w.choose(HERE);
    await remove(w, "Answer in Chinese.");
    w.m.memory.store(w.source);
    await expect.poll(w.says).toEqual([]);
  });

  it("here goes there too when it arrived late", async () => {
    const w = await world();
    await w.own.save(null, null, rule("My salary is five."));
    const commit = w.ram.commit.bind(w.ram);
    let land = async (): Promise<unknown> => null;
    w.ram.commit = async (at, changes) => {
      land = () => commit(at, changes);
      w.ram.commit = commit;
      throw new Error("no answer");
    };
    await expect(w.choose()).rejects.toThrow("no answer");
    await remove(w, "My salary is five.");
    await quiet();
    await land();
    expect(await w.says()).toEqual(["My salary is five."]);
    // Any look will do; the clock starts one a minute.
    await w.own.save(null, null, rule("Something else."));
    await expect.poll(w.says).toEqual([]);
  });
});

describe("a copy that cannot be reached", () => {
  it("changes nothing for agents or the person, and catches up", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.choose();
    w.ram.down = "the disk is not there";
    await w.own.save(null, null, rule("Use tabs."));
    await expect.poll(async () => (await w.place()).away).toBe("the disk is not there");
    expect(w.texts()).toEqual(["Answer in Chinese.", "Use tabs."]);
    w.stop();
    expect((await w.place()).away).toBe("its plugin is not running");
    w.ram.down = null;
    w.m.memory.store(w.source);
    await expect.poll(w.says).toEqual(["Answer in Chinese.", "Use tabs."]);
    expect((await w.place()).away).toBeNull();
  });

  it("knows its own words where the answer never came", async () => {
    const w = await world();
    await w.own.save(null, null, rule("Use tabs."));
    await w.choose();
    const commit = w.ram.commit.bind(w.ram);
    w.ram.commit = async (at, changes) => {
      await commit(at, changes);
      w.ram.commit = commit;
      throw new Error("no answer");
    };
    await w.own.save(w.one("Use tabs.").id, w.one("Use tabs.").rev, rule("Use spaces."));
    await expect.poll(w.says).toEqual(["Use spaces."]);
    await w.own.save(w.one("Use spaces.").id, w.one("Use spaces.").rev, rule("Use two spaces."));
    await expect.poll(w.says).toEqual(["Use two spaces."]);
    expect(await w.waiting()).toEqual([]);
  });

  it("is what one is that answers nonsense, and a project's rules go on", async () => {
    const w = await world();
    await w.m.setRules("- Small steps");
    await w.own.save(null, null, rule("Answer in Chinese."));
    await w.choose();
    const load = w.ram.load.bind(w.ram);
    for (const odd of [undefined, {}, { entries: "x", unreadable: [] }]) {
      w.ram.load = async () => odd as never;
      await w.call("memory.putBackPersonal", "any");
      expect((await w.place()).away).toMatch(/no memory/);
    }
    w.ram.load = async (at) => ({ ...(await load(at)), entries: [null as never, ...(await load(at)).entries] });
    await w.call("memory.putBackPersonal", "any");
    expect(await w.place()).toMatchObject({ away: null, odd: 1 });
    expect([w.texts(), w.m.told().text]).toEqual([["Answer in Chinese."], "- Small steps"]);
  });
});
