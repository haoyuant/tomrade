/**
 * What travels is what people ticked. Whichever machine, folder or repository
 * an older list comes back from, the last word a person gave stands, and what
 * is `private` leaves a machine only once somebody ticked it there.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Context } from "cordis";
import { spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, readArtifact, type ProjectState } from "@tomradex/storage";
import { GitMissingError } from "@tomradex/git";
import { bareRemote, bind, boot, checkout, copyOf, edit, everPushed, git, host, inFolder, madeAnew, manifestOf, mate, notesPlugin, owner, pushed, root, talkPlugin, tmp } from "./ticks-kit.js";
import { behind, midway, page, titles } from "./broken-off-kit.js";

describe("a plugin unticked here", () => {
  it("stays unticked when a teammate pushed meanwhile, and none of it is pushed since", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    b.ticket("From a teammate");
    await b.sync();
    a.say("a2", "said after");
    await a.tick("notes");
    await a.sync();
    expect(await a.ticked()).toEqual(["notes"]);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said after");
    expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("From a teammate");
    expect(a.said()).toEqual(["a1", "said after"]);
  }, spawnBudget(20_000));

  it("is unticked on the other machines too, whatever they had not sent yet", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    b.say("b1", "from the mate");
    await b.sync();
    await a.sync();
    b.say("b2", "not sent yet");
    b.ticket("Not sent either");
    await a.tick("notes");
    await b.sync();
    expect(await b.ticked()).toEqual(["notes"]);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("not sent yet");
    expect(b.said()).toEqual(["a1", "from the mate", "not sent yet"]);
    await a.sync();
    expect(await a.ticked()).toEqual(["notes"]);
    // Until somebody ticks it again.
    await b.tick("notes", "talk");
    await a.sync();
    expect((await a.storage.info(a.id)).awaiting).toEqual(["talk"]);
    expect(pushed(remote)).toEqual(["notes", "talk"]);
  }, spawnBudget(20_000));

  it("while it was away from a folder that lists it, is not written there again", async () => {
    const a = await owner();
    const first = a.dir();
    await a.storage.setFolder(a.id, tmp("next"));
    await a.tick("notes");
    a.say("a2");
    await a.storage.setFolder(a.id, first);
    expect(await a.ticked()).toEqual(["notes"]);
    expect(manifestOf(first).exports).toEqual(["notes"]);
    expect(inFolder(first, "talk")).toEqual([]);
    expect(a.said()).toEqual(["a1", "a2"]);
  });

  it("while it was away from its repository, is not pushed once that is chosen and claimed again", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const repository = a.dir();
    await a.storage.setFolder(a.id, tmp("next"));
    await a.tick("notes");
    a.say("a2", "said after");
    await a.storage.setFolder(a.id, repository);
    await a.storage.claim(a.id);
    await a.sync();
    expect(await a.ticked()).toEqual(["notes"]);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said after");
  });

  it("is not ticked by what the settings showed before a teammate unticked it", async () => {
    const a = await owner();
    const shown = await a.ticked();
    edit(a.dir(), (state) => {
      state.manifest.exports = ["notes"];
      state.manifest.ticks = { talk: { on: false, at: Date.now() + 1000 } };
      delete state.plugins.talk;
    });
    await a.storage.refresh(a.id);
    await a.storage.setExports(a.id, ["talk"], shown);
    expect(await a.ticked()).toEqual([]);
    expect(manifestOf(a.dir()).exports).toEqual([]);
  });
});

describe("a plugin a teammate unticked", () => {
  it.each([["here", false], ["with an older Tomrade", true]])("%s while the project was away stays so once the repository is claimed", async (_, old) => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const repository = a.dir();
    await a.storage.setFolder(a.id, tmp("next"));
    edit(repository, (state) => {
      state.manifest.exports = [];
      const off = { on: false, at: Date.now() + 1000 };
      state.manifest.ticks = { notes: off, talk: off };
      state.plugins = {};
    }, old);
    await a.storage.setFolder(a.id, repository);
    await a.storage.claim(a.id);
    expect(await a.ticked()).toEqual([]);
    expect(pushed(remote)).toEqual([]);
  });

  it("with an older Tomrade is unticked here", async () => {
    const a = await owner();
    edit(a.dir(), (state) => {
      state.manifest.exports = ["talk"];
      delete state.plugins.notes;
    }, true);
    await a.storage.refresh(a.id);
    expect(await a.ticked()).toEqual(["talk"]);
    await a.storage.publish(a.id);
    expect(manifestOf(a.dir()).exports).toEqual(["talk"]);
  });
});

describe("a plugin nobody ticked here", () => {
  /** A machine that never ticked anything, and a folder of the same project where a teammate ticked both. */
  async function untouched() {
    const a = await owner();
    const team = copyOf(a.dir());
    const bag = await boot("other");
    const seed = copyOf(a.dir());
    edit(seed, (state) => {
      state.manifest.exports = [];
      delete state.manifest.ticks;
      state.plugins = {};
    });
    const b = bag.on(await bag.ctx.storage.attach(seed));
    b.say("b1", "said here");
    b.note("p2", "noted here");
    return { a, b, team };
  }

  it("is not unticked for the team by choosing their folder, and what is private here stays here", async () => {
    const { b, team } = await untouched();
    await b.storage.setFolder(b.id, team);
    expect(manifestOf(team).exports).toEqual(["notes", "talk"]);
    expect(inFolder(team, "talk")).toEqual(["a1"]);
    expect(inFolder(team, "notes")).toEqual(["p1", "noted here"]);
    expect(b.said()).toEqual(["a1", "said here"]);
    expect(await b.storage.info(b.id)).toMatchObject({ exports: ["notes"], awaiting: ["talk"] });
    expect((await b.storage.statusFor(b.id)).state).toBe("synced");
  });

  it("goes on taking in what others write, over nothing said here, until it is ticked", async () => {
    const { b, team } = await untouched();
    await b.storage.setFolder(b.id, team);
    b.say("a1", "gone on with here");
    edit(team, (state) => state.plugins.talk.plugin_talk_lines.push({ id: "a2", project_id: b.id, body: "a2" }));
    await b.storage.refresh(b.id);
    b.ticket("Something to write");
    await b.storage.publish(b.id);
    expect(b.said()).toEqual(["gone on with here", "a2", "said here"]);
    expect(inFolder(team, "talk")).toEqual(["a1", "a2"]);
    await b.storage.rebuild(b.id);
    expect(b.said()).toEqual(["gone on with here", "a2", "said here"]);
    await b.tick("notes", "talk");
    expect(inFolder(team, "talk")).toEqual(["gone on with here", "a2", "said here"]);
    expect(await b.storage.info(b.id)).toMatchObject({ exports: ["notes", "talk"], awaiting: [] });
  });

  it("is not taken out of the folder because this machine's copy of it was cut short", async () => {
    const { b, team } = await untouched();
    await b.storage.setFolder(b.id, team);
    const published = path.join(path.dirname(b.ctx.db.pathFor(b.id)), "published", ARTIFACT_DIR, "state", "items.jsonl");
    fs.appendFileSync(published, "{");
    b.storage["carries"].clear();
    b.ticket("Something to write");
    await b.storage.publish(b.id);
    expect(inFolder(team, "talk")).toEqual(["a1"]);
  });

  it("does not leave for a code repository whose manifest somebody else put it in", async () => {
    const { b, team } = await untouched();
    const code = copyOf(team, checkout());
    git(["add", "-A"], code);
    git(["commit", "-q", "-m", "theirs"], code);
    await b.storage.setFolder(b.id, code);
    b.say("b2", "said later");
    await b.storage.publish(b.id);
    expect(manifestOf(code).exports).toContain("talk");
    expect(inFolder(code, "talk")).toEqual(["a1"]);
  });

  it("does not leave a machine that opened the project from its remote", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    expect(b.said()).toEqual(["a1"]);
    b.say("b1", "said by the mate");
    b.ticket("From the mate");
    await b.sync();
    expect(pushed(remote)).toEqual(["notes", "talk"]);
    expect(everPushed(remote)).not.toContain("said by the mate");
  });

  it("is not taken for one that may leave before its plugin is there to say", async () => {
    const { team } = await untouched();
    const bag = await boot("late", [notesPlugin]);
    const b = bag.on(await bag.ctx.storage.attach(team));
    await b.load(talkPlugin);
    expect(b.said()).toEqual(["a1"]);
    b.say("b1", "said here");
    await b.storage.publish(b.id);
    expect(inFolder(team, "talk")).toEqual(["a1"]);
    expect((await b.storage.info(b.id)).awaiting).toEqual(["talk"]);
  });

  it("and is not private, travels once its plugin is there", async () => {
    const { team } = await untouched();
    const bag = await boot("late", [talkPlugin]);
    const b = bag.on(await bag.ctx.storage.attach(team));
    await b.load(notesPlugin);
    b.note("p2", "noted here");
    await b.storage.publish(b.id);
    expect(inFolder(team, "notes")).toEqual(["p1", "noted here"]);
    expect(await b.ticked()).toEqual(["notes"]);
  });
});

it("a plugin ticked elsewhere stays ticked when the repository is chosen and claimed again", async () => {
  const a = await owner();
  await a.tick("notes");
  const remote = bareRemote();
  await bind(a, remote);
  const repository = a.dir();
  await a.storage.setFolder(a.id, tmp("next"));
  await a.tick("notes", "talk");
  a.say("a2");
  await a.storage.setFolder(a.id, repository);
  await a.storage.claim(a.id);
  expect(await a.ticked()).toEqual(["notes", "talk"]);
  expect(pushed(remote)).toEqual(["notes", "talk"]);
  expect(inFolder(repository, "talk")).toEqual(["a1", "a2"]);
});

describe("beside a Tomrade that records no ticks", () => {
  it("goes on syncing, and does not take its list for somebody's word", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const work = tmp("older");
    git(["clone", "-q", remote, "."], work);
    git(["config", "user.email", "old@localhost"], work);
    git(["config", "user.name", "Old"], work);
    await a.tick("notes");
    edit(work, (state) => {
      state.manifest.exports = ["notes", "talk"];
      state.plugins.talk.plugin_talk_lines.push({ id: "o1", project_id: a.id, body: "from the older one" });
      state.plugins.notes.plugin_notes_pages.push({ id: "p2", project_id: a.id, body: "p2" });
    }, true);
    git(["add", "-A"], work);
    git(["commit", "-q", "-m", "older"], work);
    git(["fetch", "-q", "origin"], work);
    git(["merge", "-q", "-s", "ours", "--no-edit", "origin/main"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    await a.sync();
    expect(await a.ticked()).toEqual(["notes"]);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(a.db.prepare("SELECT id FROM plugin_notes_pages ORDER BY id").all()).toEqual([{ id: "p1" }, { id: "p2" }]);
  });

  it("does not write a manifest again only because it left them out", async () => {
    const a = await owner();
    const file = path.join(a.dir(), ARTIFACT_DIR, "project.json");
    const { ticks, ...older } = manifestOf(a.dir());
    expect(Object.keys(ticks!)).toEqual(["notes", "talk"]);
    fs.writeFileSync(file, JSON.stringify(older, null, 2) + "\n");
    await a.storage.publish(a.id);
    expect(manifestOf(a.dir()).ticks).toBeUndefined();
  });
});

it("two machines that unticked the same come to rest", async () => {
  const a = await owner();
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  await a.tick("talk");
  await b.tick();
  for (const m of [b, a]) await m.sync();
  const tip = git(["rev-parse", "main"], remote);
  for (const m of [b, a]) await m.sync();
  expect(git(["rev-parse", "main"], remote)).toBe(tip);
  expect([await a.ticked(), await b.ticked()]).toEqual([["talk"], []]);
  expect(pushed(remote)).toEqual(["talk"]);
}, spawnBudget(20_000));

describe("rows are never taken for deleted because a list lacks their plugin", () => {
  it("when it was unticked there and ticked again here", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await a.tick("notes");
    b.say("b1");
    await b.tick("notes", "talk");
    await b.sync();
    expect(b.said()).toEqual(["a1", "b1"]);
    expect(inFolder(b.dir(), "talk")).toEqual(["a1", "b1"]);
    await a.sync();
    expect(a.said()).toEqual(["a1", "b1"]);
  }, spawnBudget(20_000));

  it("when an older Tomrade that wrote before unticks it, which still counts", async () => {
    const a = await owner();
    const drop = (state: ProjectState) => {
      state.manifest.exports = ["talk"];
      delete state.plugins.notes;
    };
    edit(a.dir(), (state) => state.plugins.notes.plugin_notes_pages.push({ id: "p2", project_id: a.id, body: "p2" }), true);
    await a.storage.refresh(a.id);
    expect(await a.ticked()).toEqual(["notes", "talk"]);
    a.ticket("Not written yet");
    edit(a.dir(), drop, true);
    await a.storage.refresh(a.id);
    await a.storage.publish(a.id);
    expect(await a.ticked()).toEqual(["talk"]);
    expect(a.noted()).toEqual(["p1", "p2"]);
    expect(manifestOf(a.dir()).exports).toEqual(["talk"]);
  });

  it("when it is ticked again before the folder was written", async () => {
    const a = await owner();
    await a.tick("talk");
    edit(a.dir(), (state) => {
      state.manifest.exports = ["notes", "talk"];
      state.plugins.notes = { plugin_notes_pages: ["p1", "p2"].map((id) => ({ id, project_id: a.id, body: `${id} there` })) };
    }, true);
    await a.storage.refresh(a.id);
    expect(a.noted()).toEqual(["p1"]);
    await a.tick("notes", "talk");
    expect(a.noted()).toEqual(["p1", "p2 there"]);
    expect(inFolder(a.dir(), "notes")).toEqual(["p1", "p2 there"]);
  });

  it("when it is ticked from settings that did not know it travels already", async () => {
    const a = await owner();
    a.note("p1", "p1, edited");
    a.note("p9");
    await a.storage.setExports(a.id, ["notes", "talk"], ["talk"]);
    expect(a.noted()).toEqual(["p1, edited", "p9"]);
    expect(inFolder(a.dir(), "notes")).toEqual(["p1, edited", "p9"]);
  });
});

it("a second checkout of the same repository goes on carrying what the first did", async () => {
  const a = await owner();
  const [one, two] = [copyOf(a.dir(), checkout()), copyOf(a.dir(), checkout())];
  const bag = await boot("other");
  const b = bag.on(await bag.ctx.storage.attach(one));
  await b.storage.setFolder(b.id, two);
  expect(manifestOf(two).exports).toEqual(["notes", "talk"]);
  expect(inFolder(two, "notes")).toEqual(["p1"]);
  expect(inFolder(two, "talk")).toEqual(["a1"]);
});

it("a private plugin ticked in one folder is not thereby ticked in another that does not list it", async () => {
  const a = await owner();
  const team = copyOf(a.dir());
  edit(team, (state) => {
    state.manifest.exports = ["notes"];
    delete state.plugins.talk;
  }, true);
  await a.storage.setFolder(a.id, team);
  expect(await a.ticked()).toEqual(["notes"]);
  expect(inFolder(team, "talk")).toEqual([]);
});

describe("a rebuild", () => {
  it("keeps what others changed since in the rows that wait to be ticked here", async () => {
    const a = await owner();
    a.say("a2");
    await a.storage.publish(a.id);
    const bag = await boot("other");
    const b = bag.on(await bag.ctx.storage.attach(copyOf(a.dir())));
    b.say("b1");
    edit(b.dir(), (state) => (state.plugins.talk.plugin_talk_lines = [{ id: "a1", project_id: b.id, body: "a1, edited there" }]));
    await b.storage.rebuild(b.id);
    expect(b.said()).toEqual(["a1, edited there", "b1"]);
  });

  const ticked = (state: ProjectState, ns: string, on: boolean) => {
    state.manifest.exports = [...(state.manifest.exports ?? []).filter((each) => each !== ns), ...(on ? [ns] : [])].sort();
    state.manifest.ticks = { ...state.manifest.ticks, [ns]: { on, at: Date.now() + 60_000 } };
  };

  it("keeps this machine's rows when others stopped sharing them and that was not read here yet", async () => {
    const a = await owner();
    const { talk } = readArtifact(a.dir())!.plugins;
    await a.tick("notes");
    edit(a.dir(), (state) => (ticked(state, "talk", true), (state.plugins.talk = talk!)));
    await a.storage.refresh(a.id);
    expect(a.storage.entry(a.id)).toMatchObject({ awaiting: ["talk"] });
    edit(a.dir(), (state) => (ticked(state, "talk", false), delete state.plugins.talk));
    await a.storage.rebuild(a.id);
    expect(a.said()).toEqual(["a1"]);
  });

  it("does not put an older row over what others changed since", async () => {
    const a = await owner();
    await a.tick("talk");
    edit(a.dir(), (state) => (ticked(state, "notes", true), (state.plugins.notes = { plugin_notes_pages: [{ id: "p1", project_id: a.id, body: "p1, edited there" }] })));
    await a.storage.rebuild(a.id);
    expect(a.noted()).toEqual(["p1, edited there"]);
    await a.storage.publish(a.id);
    expect(inFolder(a.dir(), "notes")).toEqual(["p1, edited there"]);
  });

  it("keeps what is unticked, and waits for a plugin that is off", async () => {
    const a = await owner();
    await a.tick("notes");
    a.say("a2");
    await a.unload(talkPlugin);
    await expect(a.storage.rebuild(a.id)).rejects.toThrow(/talk/);
    // Said before a repository is made for the project, not once it is there.
    expect((await a.storage.setupCheck(a.id)).refused).toMatch(/talk/);
    await a.load(talkPlugin);
    expect((await a.storage.setupCheck(a.id)).refused).toBeNull();
    await a.storage.rebuild(a.id);
    expect(a.said()).toEqual(["a1", "a2"]);
  });

  it("does not lose what a plugin kept here when that goes off while the folder is written", async () => {
    const a = await owner();
    await a.tick("notes");
    a.say("a2");
    a.ticket("Something to write");
    const storage = a.storage as unknown as { writeOut(...args: unknown[]): Promise<boolean> };
    const write = storage.writeOut.bind(a.storage);
    storage.writeOut = async (...args) => {
      const wrote = await write(...args);
      await a.unload(talkPlugin);
      return wrote;
    };
    await expect(a.storage.rebuild(a.id)).rejects.toThrow(/talk/);
    storage.writeOut = write;
    await a.load(talkPlugin);
    expect(a.said()).toEqual(["a1", "a2"]);
  });

  it("goes on watching the folder when it waits, and does not wait for a plugin with nothing here", async () => {
    const bag = await boot("owner");
    const b = bag.on(bag.project.id);
    await b.unload(talkPlugin);
    await b.storage.rebuild(b.id);
    await b.load(talkPlugin);
    b.say("b1");
    await b.unload(talkPlugin);
    let left = 0;
    const storage = b.storage as unknown as { unwatch(id: string): void };
    const unwatch = storage.unwatch.bind(b.storage);
    storage.unwatch = (id) => (left++, unwatch(id));
    await expect(b.storage.rebuild(b.id)).rejects.toThrow(/talk/);
    expect(left).toBe(0);
  });
});

describe("while its plugin is off", () => {
  it("what was unticked is not written again from an older list, nor over what is here once it is on", async () => {
    const a = await owner();
    const older = copyOf(a.dir());
    await a.tick("notes");
    a.say("a1", "gone on with");
    a.say("a2");
    await a.unload(talkPlugin);
    fs.cpSync(path.join(older, ARTIFACT_DIR), path.join(a.dir(), ARTIFACT_DIR), { recursive: true });
    await a.storage.refresh(a.id);
    a.ticket("Something to write");
    await a.storage.publish(a.id);
    expect(manifestOf(a.dir()).exports).toEqual(["notes"]);
    expect(inFolder(a.dir(), "talk")).toEqual([]);
    await a.load(talkPlugin);
    expect(a.said()).toEqual(["gone on with", "a2"]);
  });

  it("what is private does not go to a public remote", async () => {
    const a = await owner();
    const remote = bareRemote();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    a.say("a2", "said since");
    await a.unload(talkPlugin);
    host.visibility = "public";
    a.ticket("Something to write");
    await a.sync();
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said since");
  });

  it("the project neither moves, nor changes remote, nor is rebuilt", async () => {
    const a = await owner();
    const [from, next, remote] = [a.dir(), path.join(root, "never-made"), bareRemote()];
    await a.unload(talkPlugin);
    await expect(a.storage.setFolder(a.id, next)).rejects.toThrow(/talk/);
    await expect(bind(a, remote)).rejects.toThrow(/talk/);
    await expect(a.storage.rebuild(a.id)).rejects.toThrow(/talk/);
    git(["init", "-b", "main", "."], from);
    await expect(a.storage.claim(a.id)).rejects.toThrow(/talk/);
    expect(a.dir()).toBe(from);
    expect(a.storage.entry(a.id)!.remote).toBeNull();
    expect(fs.existsSync(next)).toBe(false);
    expect(git(["for-each-ref"], remote)).toBe("");
    await a.load(talkPlugin);
    await a.storage.setFolder(a.id, next);
    expect(inFolder(next, "talk")).toEqual(["a1"]);
  });

  it("nor where only the folder has something of it, the one left or the one chosen", async () => {
    const bag = await boot("owner", [notesPlugin, talkPlugin]);
    const a = bag.on(bag.project.id);
    await a.tick("notes");
    const other = copyOf(a.dir());
    const page = (state: ProjectState) => void (state.plugins.notes = { plugin_notes_pages: [{ id: "t1", project_id: a.id, body: "from a teammate" }] });
    edit(other, page);
    await a.unload(notesPlugin);
    await expect(a.storage.setFolder(a.id, other)).rejects.toThrow(/notes/);
    edit(a.dir(), page);
    const team = a.dir();
    await a.storage.refresh(a.id);
    await expect(a.storage.setFolder(a.id, checkout())).rejects.toThrow(/notes/);
    await a.load(notesPlugin);
    await a.storage.setFolder(a.id, checkout());
    await a.storage.setFolder(a.id, team);
    expect(a.noted()).toEqual(["from a teammate"]);
    expect(inFolder(team, "notes")).toEqual(["from a teammate"]);
  });

  it("nor where the plugin has not been on since Tomrade remembers what plugins say", async () => {
    const a = await owner();
    await a.unload(talkPlugin);
    delete (a.ctx.hub.catalog as unknown as { data: { declared: Record<string, unknown> } }).data.declared.talk;
    await expect(a.storage.rebuild(a.id)).rejects.toThrow(/talk/);
    await a.load(talkPlugin);
    await a.storage.rebuild(a.id);
    expect(a.said()).toEqual(["a1"]);
  });

  it("a plugin never seen here moves with the project, and travels once it is there", async () => {
    const a = await owner();
    const bag = await boot("other", [talkPlugin]);
    const b = bag.on(await bag.ctx.storage.attach(copyOf(a.dir())));
    const next = tmp("next");
    await b.storage.setFolder(b.id, next);
    expect(manifestOf(next).exports).toEqual(["notes"]);
    await b.load(notesPlugin);
    await b.storage.publish(b.id);
    expect(inFolder(next, "notes")).toEqual(["p1"]);
    expect(await b.ticked()).toEqual(["notes"]);
  });
});

describe("what others did while a plugin was off here", () => {
  it("does not replace the rows of this machine when they ticked it again", async () => {
    const a = await owner();
    await a.tick("talk");
    a.note("p9", "only here");
    await a.unload(notesPlugin);
    edit(a.dir(), (state) => {
      state.manifest.exports = ["notes", "talk"];
      state.manifest.ticks = { ...state.manifest.ticks, notes: { on: true, at: state.manifest.ticks!.notes!.at + 1 } };
      state.plugins.notes = { plugin_notes_pages: [{ id: "p1", project_id: a.id, body: "p1" }] };
    });
    await a.storage.refresh(a.id);
    await a.load(notesPlugin);
    expect(a.noted()).toEqual(["p1", "only here"]);
    await a.storage.publish(a.id);
    expect(await a.ticked()).toEqual(["notes", "talk"]);
    expect(inFolder(a.dir(), "notes")).toEqual(["p1", "only here"]);
  });

  it("is what is here once it is on, and not undone by ticking it", async () => {
    const a = await owner();
    const bag = await boot("other");
    const b = bag.on(await bag.ctx.storage.attach(copyOf(a.dir())));
    await b.unload(talkPlugin);
    edit(b.dir(), (state) => (state.plugins.talk.plugin_talk_lines = [{ id: "a1", project_id: b.id, body: "a1, edited there" }]));
    await b.storage.refresh(b.id);
    await b.load(talkPlugin);
    expect(b.said()).toEqual(["a1, edited there"]);
    await b.tick("notes", "talk");
    expect(inFolder(b.dir(), "talk")).toEqual(["a1, edited there"]);
  });
});

describe("a plugin never seen here that was unticked", () => {
  it("is not written again from an older list, nor into a folder where it was", async () => {
    const a = await owner();
    const listing = copyOf(a.dir());
    await a.tick("talk");
    const without = copyOf(a.dir());
    const bag = await boot("other", [talkPlugin]);
    const b = bag.on(await bag.ctx.storage.attach(copyOf(without)));
    fs.cpSync(path.join(listing, ARTIFACT_DIR), path.join(b.dir(), ARTIFACT_DIR), { recursive: true });
    await b.storage.refresh(b.id);
    b.ticket("Something to write");
    await b.storage.publish(b.id);
    expect(inFolder(b.dir(), "notes")).toEqual([]);

    const more = await boot("third", [talkPlugin]);
    const c = more.on(await more.ctx.storage.attach(listing));
    await c.storage.setFolder(c.id, without);
    expect(manifestOf(without).exports).not.toContain("notes");
    expect(inFolder(without, "notes")).toEqual([]);
  });
});

it("a folder cannot make every object say that its data travels", async () => {
  const a = await owner();
  await a.tick("notes");
  const planted = copyOf(a.dir());
  const at = path.join(planted, ARTIFACT_DIR, "plugins", "__proto__");
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, "always.jsonl"), "");
  try {
    readArtifact(planted, { verify: false });
    expect(({} as { always?: unknown }).always).toBeUndefined();
  } finally {
    delete (Object.prototype as { always?: unknown }).always;
  }
});

describe("a folder something else changed, not read here yet", () => {
  it.each(["while the remote is connected", "when it is connected again", "with commits of this machine still to push"] as const)("is taken in along with what others pushed, %s", async (when) => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    if (when === "when it is connected again") await a.storage.unbind(a.id);
    b.ticket("From the mate");
    b.note("p2");
    await b.sync();
    if (when === "with commits of this machine still to push") {
      a.ticket("Not pushed yet");
      const away = `${remote}.away`;
      fs.renameSync(remote, away);
      await a.storage.publish(a.id);
      fs.renameSync(away, remote);
    }
    edit(a.dir(), (state) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "p3", body: "by hand" }));
    if (when === "when it is connected again") await bind(a, remote);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a)).toContain("From the mate");
    expect(a.noted()).toEqual(["p1", "p2", "by hand"]);
    await b.sync();
    expect(b.noted()).toEqual(["p1", "p2", "by hand"]);
  }, spawnBudget(20_000));

  it.each([
    ["conflict markers", "nothing"],
    ["conflict markers", "a commit"],
    ["the schema of a newer Tomrade", "a commit"]
  ] as const)("is left as it is while it has %s, with %s of this machine to push", async (what, unpushed) => {
    const { a } = await behind(unpushed === "a commit");
    const file = path.join(a.dir(), ARTIFACT_DIR, what === "conflict markers" ? "state/items.jsonl" : "project.json");
    const before = fs.readFileSync(file, "utf8");
    const unread = what === "conflict markers" ? `${before}<<<<<<< ours\n` : before.replace(/("schemaVersion":\s*)\d+/, "$19999");
    expect(unread).not.toBe(before);
    fs.writeFileSync(file, unread);
    const head = git(["rev-parse", "HEAD"], a.dir());
    await a.sync().catch(() => undefined);
    await a.storage.reconcile(a.id).catch(() => undefined);
    expect(fs.readFileSync(file, "utf8")).toBe(unread);
    expect(git(["rev-parse", "HEAD"], a.dir())).toBe(head);
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    fs.writeFileSync(file, before);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a)).toContain("From the mate");
  }, spawnBudget(20_000));

  it("keeps what somebody committed in it, though it does not read", async () => {
    const { a } = await behind(false);
    const file = path.join(a.dir(), ARTIFACT_DIR, "state/items.jsonl");
    const before = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, `${before}<<<<<<< ours\n`);
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-a", "-m", "by hand"], a.dir());
    const head = git(["rev-parse", "HEAD"], a.dir());
    expect(await a.sync()).toMatchObject({ state: "error", detail: expect.stringContaining("conflict markers") });
    expect(git(["rev-parse", "HEAD"], a.dir())).toBe(head);
    fs.writeFileSync(file, before);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a)).toEqual(["From the mate"]);
  }, spawnBudget(20_000));

  /** A ticks one more plugin and both have news, with git told by `rule` to ignore that plugin's file. */
  async function ignored(rule: (a: Awaited<ReturnType<typeof owner>>, b: Awaited<ReturnType<typeof owner>>) => void) {
    const bag = await boot("owner");
    const a = bag.on(bag.project.id);
    a.say("a1");
    a.note("p1");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    rule(a, b);
    fs.renameSync(remote, `${remote}.away`);
    await a.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    b.ticket("From b");
    await b.sync();
    a.ticket("From a");
    const wellTogether = async () => {
      for (const m of [a, b, a, b]) await m.sync();
      for (const m of [a, b]) {
        expect((await m.storage.statusFor(m.id)).state).toBe("synced");
        expect(titles(m).sort()).toEqual(["From a", "From b"]);
      }
      expect(b.said()).toEqual(["a1"]);
    };
    return { a, remote, wellTogether };
  }

  it("keeps what was committed here before a teammate's rule ignored it", async () => {
    const { wellTogether } = await ignored((_, b) => fs.writeFileSync(path.join(b.dir(), ".gitignore"), "*.jsonl\n"));
    await wellTogether();
  }, spawnBudget(30_000));

  it("does not send what was ignored here all along, and says so before anything is changed", async () => {
    const rule = (a: { dir(): string }) => path.join(a.dir(), ".git", "info", "exclude");
    const { a, remote, wellTogether } = await ignored((a) => fs.writeFileSync(rule(a), "talk/\n"));
    await expect(a.sync()).rejects.toThrow(/plugins\/talk\/.*ignores/);
    expect(everPushed(remote)).not.toContain('"a1"');
    expect(fs.existsSync(path.join(a.dir(), ".git", "MERGE_HEAD"))).toBe(false);
    expect(inFolder(a.dir(), "talk")).toEqual(["a1"]);
    fs.writeFileSync(rule(a), "");
    await wellTogether();
  }, spawnBudget(30_000));

  describe("a file of it that git leaves out", () => {
    const rule = (m: { dir(): string }) => path.join(m.dir(), ".git", "info", "exclude");
    async function hidden(rules: string) {
      const bag = await boot("owner");
      const a = bag.on(bag.project.id);
      a.say("a1");
      a.note("p1");
      await a.tick("notes");
      const remote = bareRemote();
      await bind(a, remote);
      fs.writeFileSync(rule(a), rules);
      return { a, remote, tip: git(["rev-parse", "main"], remote) };
    }

    it.each([["a publish", "publish"], ["a sync", "sync"], ["a quit", "quit"]] as const)("holds the push by %s, which names it, until it is ignored no more", async (_, by) => {
      const { a, remote, tip } = await hidden("talk/\n");
      // Ticked with the remote away, so that the step under test is the first that could push it.
      fs.renameSync(remote, `${remote}.away`);
      await a.tick("notes", "talk");
      fs.renameSync(`${remote}.away`, remote);
      a.ticket("From a");
      if (by === "quit") await a.storage.flushAll();
      else if (by === "sync") await a.sync();
      else await a.storage.publish(a.id);
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/plugins\/talk\/.*ignores/) });
      expect(inFolder(a.dir(), "talk")).toEqual(["a1"]);
      fs.writeFileSync(rule(a), "");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      const b = await mate(remote);
      expect(b.said()).toEqual(["a1"]);
      expect(titles(b)).toEqual(["From a"]);
    }, spawnBudget(30_000));

    it("holds the push no longer once what it belongs to is unticked", async () => {
      const { a, remote } = await hidden("talk/\n");
      await a.tick("notes", "talk");
      a.ticket("From a");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("error");
      await a.tick("notes");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(await mate(remote))).toEqual(["From a"]);
      expect(everPushed(remote)).not.toContain('"a1"');
      expect(a.said()).toEqual(["a1"]);
    }, spawnBudget(30_000));

    it("holds the push where a teammate's rule came in by a merge that was stopped, and it was ticked only then", async () => {
      const { a, remote } = await hidden("");
      const b = await mate(remote);
      fs.writeFileSync(path.join(b.dir(), ".gitignore"), "talk/\n");
      b.ticket("From b");
      await b.sync();
      const tip = git(["rev-parse", "main"], remote);
      fs.renameSync(remote, `${remote}.away`);
      a.ticket("From a");
      await a.storage.publish(a.id);
      fs.renameSync(`${remote}.away`, remote);
      const off = midway(a, "land", async (real) => {
        await real();
        throw new Error("stopped");
      });
      await a.sync().catch(() => undefined).finally(off);
      expect(fs.existsSync(path.join(a.dir(), ".git", "MERGE_HEAD"))).toBe(true);
      expect(fs.existsSync(path.join(a.dir(), ".gitignore"))).toBe(true);
      await a.tick("notes", "talk");
      await a.sync().catch(() => undefined);
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/plugins\/talk\/.*ignores/) });
      fs.writeFileSync(path.join(a.dir(), ".gitignore"), "");
      for (const m of [a, b]) await m.sync();
      for (const m of [a, b]) {
        expect((await m.storage.statusFor(m.id)).state).toBe("synced");
        expect(titles(m).sort()).toEqual(["From a", "From b"]);
        expect(m.said()).toEqual(["a1"]);
      }
    }, spawnBudget(30_000));

    it("is told of where the remote already counts it and there is nothing to push", async () => {
      const { a, remote } = await hidden("");
      await a.tick("notes", "talk");
      await a.sync();
      git(["rm", "-r", "-q", "--cached", "--", `${ARTIFACT_DIR}/plugins/talk`], a.dir());
      git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "as an earlier version left it"], a.dir());
      git(["push", "-q", "origin", "HEAD:main"], a.dir());
      fs.writeFileSync(rule(a), "talk/\n");
      await a.sync();
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/plugins\/talk\//) });
      fs.writeFileSync(rule(a), "");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect((await mate(remote)).said()).toEqual(["a1"]);
    }, spawnBudget(30_000));

    it("holds the first push where it is the manifest itself", async () => {
      const a = await owner();
      const remote = bareRemote();
      fs.writeFileSync(path.join(a.dir(), ".gitignore"), "project.json\n");
      await bind(a, remote);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/project\.json.*ignores/) });
      expect(git(["for-each-ref"], remote)).toBe("");
      fs.writeFileSync(path.join(a.dir(), ".gitignore"), "");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect((await mate(remote)).noted()).toEqual(["p1"]);
    }, spawnBudget(20_000));

    it("holds no push for a file nobody misses: one left over, or an empty one that always travels", async () => {
      const { a, remote } = await hidden("* 2.jsonl\nfiles/\n");
      await a.load({
        name: "files",
        inject: ["db"],
        apply(ctx: Context) {
          ctx.db.migrate("files", [{ version: 1, up: "CREATE TABLE plugin_files_remotes (project_id TEXT PRIMARY KEY, backend TEXT NOT NULL)" }], { tables: { plugin_files_remotes: { project: "project_id", export: { order: "project_id", always: true } } } });
        }
      });
      a.ticket("From a");
      await a.storage.publish(a.id);
      const over = path.join(a.dir(), ARTIFACT_DIR, "state", "items 2.jsonl");
      fs.writeFileSync(over, "{}\n");
      await a.sync();
      expect([fs.existsSync(over), inFolder(a.dir(), "files")]).toEqual([true, []]);
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      const b = await mate(remote);
      expect(titles(b)).toEqual(["From a"]);
      // Nor does it keep what others send from coming in.
      b.ticket("From b");
      await b.sync();
      await a.sync();
      expect(titles(a).sort()).toEqual(["From a", "From b"]);
      // With something in it, it is missed.
      a.db.prepare("INSERT INTO plugin_files_remotes VALUES (?, ?)").run(a.id, "git");
      await a.sync();
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/plugins\/files\//) });
    }, spawnBudget(30_000));
  });

  it.each([["sync", "showMany"], ["publish", "showMany"], ["publish", "aheadBehind"]] as const)("is left as it is, and out of any commit, when it stops reading during a %s, at %s", async (by, step) => {
    const { a } = await behind();
    if (by === "publish") a.note("p2");
    const file = path.join(a.dir(), ARTIFACT_DIR, "state/items.jsonl");
    const before = fs.readFileSync(file, "utf8");
    const unread = `${before}<<<<<<< ours\n`;
    const off = midway(a, step, async (real) => {
      fs.writeFileSync(file, unread);
      return real();
    });
    await (by === "sync" ? a.sync() : a.storage.publish(a.id)).finally(off);
    expect(fs.readFileSync(file, "utf8")).toBe(unread);
    expect(git(["show", `HEAD:${ARTIFACT_DIR}/state/items.jsonl`], a.dir())).not.toContain("<<<<<<<");
    fs.writeFileSync(file, before);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a)).toEqual(expect.arrayContaining(["From the mate", "Not pushed yet"]));
  }, spawnBudget(20_000));

  it.each(["an answer from long ago", "no answer since it was connected again"] as const)("is taken in by a quit, which asks nobody and merges nothing, with %s", async (which) => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    b.ticket("From the mate");
    await b.sync();
    host.visibility = null;
    if (which === "an answer from long ago") a.ctx.hub.catalog.patchProject(a.id, { visibilityAt: Date.now() - 86_400_000 });
    else await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    edit(a.dir(), (state) => page(state, "by hand"));
    const { asked } = host;
    const tip = git(["rev-parse", "main"], remote);
    await a.storage.flushAll();
    expect(host.asked).toBe(asked);
    expect(git(["rev-parse", "main"], remote)).toBe(tip);
    expect(titles(a)).not.toContain("From the mate");
    expect(a.noted()).toEqual(["p1", "by hand"]);
    host.visibility = "private";
    await a.sync();
    expect(titles(a)).toContain("From the mate");
    expect(a.noted()).toEqual(["p1", "by hand"]);
  }, spawnBudget(20_000));

  it.each(["is not written back once a teammate unticked it", "does not come back to a repository remade for anyone to read"] as const)("what no plugin here reads %s", async (which) => {
    host.visibility = "private";
    const a = await owner();
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const bag = await boot("noplugin", [notesPlugin]);
    const b = bag.on(await bag.ctx.storage.attachRemote("hosted", { remote, branch: "main" }));
    b.ticket("From b, so the two have to be merged");
    await a.tick("notes");
    const open = which !== "is not written back once a teammate unticked it";
    if (open) {
      const clean = git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit-tree", git(["rev-parse", "HEAD^{tree}"], a.dir()), "-m", "clean"], a.dir());
      fs.rmSync(remote, { recursive: true, force: true });
      fs.mkdirSync(remote);
      git(["init", "--bare", "-b", "main", "."], remote);
      git(["push", "-q", remote, `${clean}:refs/heads/main`], a.dir());
      host.visibility = "public";
    }
    for (let i = 0; i < 2; i++) await b.sync().catch(() => undefined);
    host.visibility = "public";
    expect(pushed(remote)).toEqual(["notes"]);
    if (open) expect(everPushed(remote)).not.toContain('"body":"a1"');
  }, spawnBudget(30_000));

  it("counts what it has of a teammate's log, so that a rebuild there brings back what their cache lost", async () => {
    const { a, b } = await behind();
    await a.sync();
    expect(manifestOf(a.dir()).snapshot!.checkpoint).toMatchObject({ [b.ctx.hub.deviceId]: b.ctx.oplog.since(b.id, 0).filter((e) => e.device === b.ctx.hub.deviceId).length });
    await b.sync();
    b.ctx.db.for(b.id).prepare("DELETE FROM items WHERE title = 'Not pushed yet'").run();
    await b.storage.rebuild(b.id);
    expect(titles(b).sort()).toEqual(["From the mate", "Not pushed yet"]);
  }, spawnBudget(20_000));

  it("comes back once a teammate who took it out of the repository puts it back", async () => {
    const { a, b, remote } = await behind(false);
    await a.sync();
    const mate = (...args: string[]) => git(["-c", "user.email=o@localhost", "-c", "user.name=O", ...args], b.dir());
    mate("rm", "-r", "-q", ARTIFACT_DIR);
    mate("commit", "-q", "-m", "out");
    mate("push", "-q", "origin", "HEAD:main");
    await a.sync();
    const made = a.ticket("While it was out");
    await a.sync().catch(() => undefined);
    mate("revert", "--no-edit", "HEAD");
    b.ticket("News");
    await b.sync();
    for (let i = 0; i < 2; i++) await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a).sort()).toEqual(["From the mate", "News", "While it was out"]);
    expect(git(["show", `main:${ARTIFACT_DIR}/log/${a.ctx.hub.deviceId}.jsonl`], remote)).toMatch(new RegExp(`"create"[^\\n]*${made.id}|${made.id}[^\\n]*"create"`));
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("While it was out");
  }, spawnBudget(20_000));

  it("keeps the other machines' logs when it is connected to a repository begun with a README", async () => {
    const { a, b } = await behind(false);
    await a.sync();
    const next = bareRemote();
    const seed = tmp("seed");
    git(["clone", "-q", next, "."], seed);
    fs.writeFileSync(path.join(seed, "README.md"), "hello\n");
    git(["add", "-A"], seed);
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "init"], seed);
    git(["push", "-q", "origin", "HEAD:main"], seed);
    await a.storage.unbind(a.id);
    await bind(a, next);
    expect(git(["ls-tree", "-r", "--name-only", "main", `${ARTIFACT_DIR}/log/`], next)).toContain(b.ctx.hub.deviceId);
  }, spawnBudget(30_000));

  it("leaves a merge somebody is at to them on a quit", async () => {
    const { a, b, remote } = await behind(false);
    await a.sync();
    b.ticket("Later");
    await b.sync();
    const readme = (m: typeof a, text: string) => {
      fs.writeFileSync(path.join(m.dir(), "README.md"), text);
      git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-a", "-m", "readme"], m.dir());
    };
    readme(b, "theirs\n");
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    readme(a, "ours\n");
    git(["fetch", "-q"], a.dir());
    expect(() => git(["-c", "user.email=o@localhost", "-c", "user.name=O", "merge", "-q", "origin/main"], a.dir())).toThrow();
    const head = git(["rev-parse", "HEAD"], a.dir());
    await a.storage.flushAll();
    expect(git(["rev-parse", "HEAD"], a.dir())).toBe(head);
    expect(git(["show", "main:README.md"], remote).trim()).toBe("theirs");
  }, spawnBudget(30_000));

  it("is written to the folder also where git cannot be run", async () => {
    const { a } = await behind();
    const inner = a.storage as unknown as { runGit: unknown };
    const real = inner.runGit;
    inner.runGit = async () => { throw new GitMissingError(); };
    a.ticket("Since");
    await a.storage.publish(a.id).catch(() => undefined);
    inner.runGit = real;
    expect(readArtifact(a.dir())!.tables.items.map((i) => i.title)).toContain("Since");
  }, spawnBudget(20_000));

  it("stays the project's where a teammate took it out of the repository", async () => {
    const { a, b, remote } = await behind();
    git(["rm", "-r", "-q", ARTIFACT_DIR], b.dir());
    git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", "out"], b.dir());
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(titles(a)).toEqual(["Not pushed yet"]);
    expect(pushed(remote)).toContain("notes");
  }, spawnBudget(20_000));
});

describe("data of a plugin that does not run here, not pushed yet when a teammate's news comes in", () => {
  type Rows = Record<string, unknown>[];
  const TABLE = "plugin_maps_pins";
  const pins = (dir: string) => readArtifact(dir)!.plugins.maps?.[TABLE];
  const put = (dir: string, rows: Rows | null) =>
    edit(dir, (state) => {
      if (rows) state.plugins.maps = { [TABLE]: rows };
      else delete state.plugins.maps;
    });
  const row = (id: string, body = id) => ({ id, body });
  /** Two machines without the plugin; `both` is what they had of it before, `here` and `there` what each made of it since. */
  async function apart(both: Rows | null, here: Rows | null, there: Rows | null | undefined) {
    const a = await owner();
    const remote = bareRemote();
    if (both) {
      put(a.dir(), both);
      await a.storage.publish(a.id);
    }
    await bind(a, remote);
    const b = await mate(remote);
    if (there !== undefined) put(b.dir(), there);
    b.ticket("From the mate");
    await b.sync();
    put(a.dir(), here);
    await a.storage.refresh(a.id).catch(() => undefined);
    return { a, b, remote };
  }
  const together = async ({ a, b }: Awaited<ReturnType<typeof apart>>, rows: Rows | undefined) => {
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect(pins(m.dir())).toEqual(rows);
      expect(m.items.list({ projectId: m.id }).map((i) => i.title)).toContain("From the mate");
    }
  };
  const [x, y, z] = [row("x"), row("y"), row("z")];
  const [p, q, r] = [{ from: "p", to: "q" }, { from: "q", to: "r" }, { from: "r", to: "p" }];

  it.each([
    ["is kept where the others have none", null, [x, y], undefined, [x, y]],
    ["is kept where only this machine changed it", [x], [row("x", "here"), y], undefined, [row("x", "here"), y]],
    ["is the others' where only they changed it", [x, y], [x, y], [row("x", "there"), z], [row("x", "there"), z]],
    ["goes where only the others took it out", [y, x], [y, x], null, undefined],
    ["is kept where the others took it out and it was changed here", [x], [x, y], null, [x, y]],
    ["has the rows of both where both changed it", [x], [x, y], [z, row("x", "there")], [z, row("x", "there"), y]],
    ["has the rows of both where they have no id", [p], [p, q], [p, r], [p, r, q]],
    ["has the one row of each where they have no id", null, [q], [r], [r, q]]
  ] as [string, Rows | null, Rows | null, Rows | null | undefined, Rows | undefined][])("%s", async (_, both, here, there, expected) => {
    await together(await apart(both, here, there), expected);
  }, spawnBudget(30_000));

  it.each(["--ours", "--theirs"])("has the rows of both where a person merged by hand and kept one side's files: %s", async (side) => {
    const { a, b, remote } = await apart([x], [x], [x, z]);
    for (const m of [a, b]) await m.sync();
    const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
    fs.renameSync(remote, `${remote}.away`);
    put(a.dir(), [x, y, z]);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    put(b.dir(), [x, z, row("w")]);
    await b.sync();
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    expect(() => git([...someone, "merge", "-q", "origin/main"], a.dir())).toThrow();
    git(["checkout", side, "--", ARTIFACT_DIR], a.dir());
    git(["add", "-A"], a.dir());
    git([...someone, "commit", "-q", "-m", "by hand"], a.dir());
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect(new Set(pins(m.dir())!.map(({ id }) => id))).toEqual(new Set(["w", "x", "y", "z"]));
      expect(m.items.list({ projectId: m.id }).map((i) => i.title)).toContain("From the mate");
    }
  }, spawnBudget(30_000));

  it("does not go back and forth with a machine that has the plugin and orders its rows another way", async () => {
    const queue = {
      name: "queue",
      inject: ["db"],
      apply(ctx: Context) {
        ctx.db.migrate("queue", [{ version: 1, up: "CREATE TABLE plugin_queue_all (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, seq INTEGER)" }], { tables: { plugin_queue_all: { project: "project_id", export: { order: "seq" } } } });
      }
    };
    const a = await owner();
    await a.load(queue);
    const add = (id: string, seq: number) => a.ctx.db.for(a.id).prepare("INSERT INTO plugin_queue_all (id, project_id, seq) VALUES (?, ?, ?)").run(id, a.id, seq);
    add("z", 1);
    add("a", 2);
    await a.tick("notes", "talk", "queue");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    const commits = () => Number(git(["rev-list", "--count", "main"], remote));
    add("m", 0);
    await a.sync();
    const sent = commits();
    for (const m of [b, a, b, a]) await m.sync();
    expect(commits()).toBe(sent);
    expect(readArtifact(b.dir())!.plugins.queue!.plugin_queue_all!.map((r) => r.id)).toEqual(["m", "z", "a"]);
  }, spawnBudget(30_000));

  it("keeps every row of a plugin that was switched off and whose table has no key", async () => {
    const loose = {
      name: "loose",
      inject: ["db"],
      apply(ctx: Context) {
        ctx.db.migrate("loose", [{ version: 1, up: "CREATE TABLE plugin_loose_all (project_id TEXT NOT NULL, body TEXT)" }], { tables: { plugin_loose_all: { project: "project_id", export: { order: "body" } } } });
      }
    };
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const add = (m: typeof a, body: string) => m.ctx.db.for(a.id).prepare("INSERT INTO plugin_loose_all (project_id, body) VALUES (?, ?)").run(a.id, body);
    await a.load(loose);
    add(a, "1");
    add(a, "2");
    await a.tick("notes", "talk", "loose");
    const b = await mate(remote);
    await b.load(loose);
    await b.tick("notes", "talk", "loose");
    await b.sync();
    fs.renameSync(remote, `${remote}.away`);
    add(a, "3");
    await a.storage.publish(a.id).catch(() => undefined);
    await a.unload(loose);
    fs.renameSync(`${remote}.away`, remote);
    add(b, "4");
    await b.sync();
    await a.sync();
    expect(readArtifact(a.dir())!.plugins.loose!.plugin_loose_all!.map((r) => r.body).sort()).toEqual(["1", "2", "3", "4"]);
  }, spawnBudget(30_000));

  it.each(["switched off", "never here"] as const)("is not sent once somebody unticked it with an earlier Tomrade and made the history anew, the plugin %s", async (which) => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const ns = which === "never here" ? "maps" : "talk";
    if (which === "switched off") await a.unload(talkPlugin);
    if (which === "never here") {
      edit(a.dir(), (state) => {
        state.plugins.maps = { [TABLE]: [x] };
        state.manifest.exports = [...(state.manifest.exports ?? []), "maps"].sort();
      });
      await a.sync();
    }
    expect(pushed(remote)).toContain(ns);
    madeAnew(remote, ns);
    a.ticket("Here");
    for (let i = 0; i < 2; i++) await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(pushed(remote)).not.toContain(ns);
  }, spawnBudget(30_000));

  it("leaves a tick of a plugin that runs here, given since the history was made anew", async () => {
    const a = await owner();
    const remote = bareRemote();
    await a.tick("notes");
    await bind(a, remote);
    madeAnew(remote, "talk");
    fs.renameSync(remote, `${remote}.away`);
    await a.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    for (let i = 0; i < 2; i++) await a.sync();
    expect(await a.ticked()).toEqual(["notes", "talk"]);
    expect(pushed(remote)).toEqual(["notes", "talk"]);
  }, spawnBudget(30_000));

  it("has the rows of both where a folder with a copy is chosen", async () => {
    const a = await owner();
    put(a.dir(), [x, row("w", "here")]);
    await a.storage.publish(a.id);
    const copy = copyOf(a.dir());
    put(copy, [row("x", "there"), z]);
    await a.storage.setFolder(a.id, copy);
    expect(pins(copy)).toEqual([x, z, row("w", "here")]);
  }, spawnBudget(20_000));

  it("is not sent once a teammate unticked it, though it was changed here", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const word = (on: boolean) => (state: ProjectState) => {
      state.manifest.ticks = { ...state.manifest.ticks, maps: { on, at: Date.now() } };
      state.manifest.exports = [...(state.manifest.exports ?? []).filter((ns) => ns !== "maps"), ...(on ? ["maps"] : [])].sort();
      if (on) state.plugins.maps = { [TABLE]: [x] };
      else delete state.plugins.maps;
    };
    edit(a.dir(), word(true));
    await a.sync();
    const b = await mate(remote);
    edit(b.dir(), word(false));
    await b.sync();
    expect(pushed(remote)).not.toContain("maps");
    put(a.dir(), [x, row("y", "only here")]);
    for (let i = 0; i < 2; i++) await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(pushed(remote)).not.toContain("maps");
    expect(everPushed(remote)).not.toContain("only here");
  }, spawnBudget(30_000));

  it.each([["a plugin that was switched off", "both"], ["the project's brief", "both"], ["the project's brief", "this machine"]] as const)("has one row, by the key of %s, where %s changed it", async (which, who) => {
    const marks = {
      name: "marks",
      inject: ["db"],
      apply(ctx: Context) {
        ctx.db.migrate("marks", [{ version: 1, up: "CREATE TABLE plugin_marks_all (slug TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], { tables: { plugin_marks_all: { project: "project_id", export: { order: "slug" } } } });
      }
    };
    const a = await owner();
    const [ns, table, line] =
      which === "the project's brief"
        ? (["brief", "plugin_brief_texts", (body: string) => ({ project_id: a.id, body, updated_at: 1 })] as const)
        : (["marks", "plugin_marks_all", (body: string) => ({ slug: "s", project_id: a.id, body })] as const);
    const remote = bareRemote();
    await bind(a, remote);
    if (ns === "marks") {
      await a.load(marks);
      await a.unload(marks);
    }
    const write = (dir: string, body: string) =>
      edit(dir, (state) => {
        state.plugins[ns] = { [table]: [line(body)] };
        state.manifest.exports = [...new Set([...(state.manifest.exports ?? []), ns])].sort();
      });
    write(a.dir(), "first");
    await a.sync();
    const b = await mate(remote);
    if (who === "both") write(b.dir(), "there");
    else b.ticket("From the mate");
    await b.sync();
    write(a.dir(), "here");
    for (const m of [a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      const rows = readArtifact(m.dir())!.plugins[ns]![table]!;
      expect(rows).toHaveLength(1);
      if (who !== "both") expect(rows[0]!.body).toBe("here");
    }
  }, spawnBudget(30_000));

  it("is what was written here before the plugin was switched off, and is there once it is on again", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    b.note("theirs");
    b.ticket("From the mate");
    await b.sync();
    fs.renameSync(remote, `${remote}.away`);
    a.note("mine");
    await a.storage.publish(a.id).catch(() => undefined);
    await a.unload(notesPlugin);
    fs.renameSync(`${remote}.away`, remote);
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    await a.load(notesPlugin);
    await b.sync();
    for (const m of [a, b]) expect(m.noted()).toEqual(["mine", "p1", "theirs"]);
  }, spawnBudget(30_000));
});
