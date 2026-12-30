/**
 * What travels is what people ticked. Whichever machine, folder or repository
 * an older list comes back from, the last word a person gave stands, and what
 * is `private` leaves a machine only once somebody ticked it there.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { z } from "zod";
import { ARTIFACT_DIR, Storage, digestState, readArtifact, writeArtifact, type ProjectState, type RemoteVisibility } from "@tomradex/storage";
import storageGit, { createRemoteProvider } from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-ticks-"));
afterAll(async () => {
  await disposeFresh();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const bareRemote = () => {
  const dir = tmp("remote");
  git(["init", "--bare", "-b", "main", "."], dir);
  return dir;
};
/** A repository of somebody's own code. */
const checkout = () => {
  const dir = tmp("code");
  git(["init", "-b", "main", "."], dir);
  git(["config", "user.email", "dev@localhost"], dir);
  git(["config", "user.name", "Dev"], dir);
  return dir;
};

const table = (ns: string, name: string, closed: boolean) => ({
  name: ns,
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate(ns, [{ version: 1, up: `CREATE TABLE ${name} (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)` }], {
      tables: { [name]: { project: "project_id", export: { order: "id", ...(closed ? { private: true } : {}) } } }
    });
  }
});
/** `talk` is a conversation-like namespace; `notes` is ordinary project data. */
const talkPlugin = table("talk", "plugin_talk_lines", true);
const notesPlugin = table("notes", "plugin_notes_pages", false);

/** A host whose repositories anyone can read, or not; null where it does not answer. */
const host = { visibility: "public" as RemoteVisibility | null, asked: 0 };
const hosted = {
  name: "hosted",
  inject: ["storage"],
  apply(ctx: Context) {
    ctx.storage.register(
      createRemoteProvider({
        id: "hosted",
        title: "A hosted repository",
        configSchema: z.object({ remote: z.string(), branch: z.string().default("main") }),
        defaults: { remote: "", branch: "main" },
        toRemote: (c) => ({ url: c.remote, branch: c.branch }),
        visibility: async () => {
          host.asked++;
          if (!host.visibility) throw new Error("no answer");
          return host.visibility;
        }
      })
    );
  }
};

const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

async function boot(device: string, plugins = [talkPlugin, notesPlugin], config: { remoteFreshMs?: number; snapshotIdleMs?: number } = {}) {
  const bag = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, plugins: [[Storage, { ...QUIET, ...config }], storageGit, hosted] });
  const loaded = new Map<string, { dispose(): Promise<void> }>();
  const load = async (plugin: typeof talkPlugin) => {
    loaded.set(plugin.name, (await bag.ctx.plugin(plugin)) as unknown as { dispose(): Promise<void> });
    await settle();
  };
  const unload = async (plugin: typeof talkPlugin) => {
    await loaded.get(plugin.name)!.dispose();
    await settle();
  };
  for (const plugin of plugins) await load(plugin);
  await settle();
  await bag.ctx.storage.ready;
  const on = (id: string) => {
    const { storage } = bag.ctx;
    const db = () => bag.ctx.db.for(id);
    const rows = (name: string) => () => (db().prepare(`SELECT body FROM ${name} ORDER BY id`).all() as { body: string }[]).map((r) => r.body);
    const put = (name: string) => (line: string, body = line) => void db().prepare(`INSERT OR REPLACE INTO ${name} (id, project_id, body) VALUES (?, ?, ?)`).run(line, id, body);
    return {
      ...bag,
      load,
      unload,
      id,
      storage,
      dir: () => storage.entry(id)!.dir!,
      say: put("plugin_talk_lines"),
      said: rows("plugin_talk_lines"),
      note: put("plugin_notes_pages"),
      noted: rows("plugin_notes_pages"),
      ticked: async () => (await storage.info(id)).exports,
      ticket: (title: string) => bag.items.create({ title, projectId: id, boardId: bag.ctx.boards.defaultFor(id).id, by: "human" }),
      sync: () => storage.sync(id),
      tick: (...namespaces: string[]) => storage.setExports(id, namespaces)
    };
  };
  return { ...bag, on };
}

/** A machine whose project carries both, with a line and a page in it. */
async function owner(device = "owner", config: { remoteFreshMs?: number; snapshotIdleMs?: number } = {}) {
  const bag = await boot(device, undefined, config);
  const m = bag.on(bag.project.id);
  m.say("a1");
  m.note("p1");
  await m.tick("notes", "talk");
  return m;
}

const bind = (m: { storage: Storage; id: string }, remote: string) => m.storage.bind(m.id, "git", { remote, branch: "main" });

async function mate(remote: string, device = "mate") {
  const bag = await boot(device);
  return bag.on(await bag.ctx.storage.attachRemote("git", { remote, branch: "main" }));
}

const manifestOf = (dir: string) => readArtifact(dir)!.manifest;
const inFolder = (dir: string, ns: string) => Object.values(readArtifact(dir)!.plugins[ns] ?? {}).flat().map((r) => r.body);
const pushed = (remote: string) => git(["ls-tree", "-r", "--name-only", "main", `${ARTIFACT_DIR}/plugins/`], remote).split("\n").filter(Boolean).map((f) => f.split("/")[2]);
const everPushed = (remote: string) => git(["log", "-p", "--all"], remote);

/** What someone else did to a folder, `old` with a Tomrade that records no ticks. */
function edit(dir: string, change: (state: ProjectState) => void, old = false) {
  const state = readArtifact(dir)!;
  change(state);
  if (old) delete state.manifest.ticks;
  state.manifest.snapshot = { ...state.manifest.snapshot!, at: Date.now(), digest: digestState(state) };
  writeArtifact(dir, state);
}
const copyOf = (dir: string, to = tmp("copy")) => {
  fs.cpSync(path.join(dir, ARTIFACT_DIR), path.join(to, ARTIFACT_DIR), { recursive: true });
  return to;
};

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

describe("commits never pushed", () => {
  async function offline() {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const away = `${remote}.away`;
    fs.renameSync(remote, away);
    a.say("a2", "said offline");
    await a.storage.publish(a.id);
    return { a, remote, back: () => fs.renameSync(away, remote) };
  }

  it("do not take along what was unticked since", async () => {
    const { a, remote, back } = await offline();
    await a.tick("notes");
    a.ticket("Made offline");
    await a.storage.publish(a.id);
    back();
    await a.sync();
    expect(pushed(remote)).toEqual(["notes"]);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made offline");
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  });

  it("stay where they are when somebody's own are among them, and the status says why", async () => {
    const { a, remote, back } = await offline();
    fs.writeFileSync(path.join(a.dir(), "mine.md"), "mine");
    git(["add", "mine.md"], a.dir());
    git(["commit", "-q", "-m", "My own"], a.dir());
    await a.tick("notes");
    back();
    await a.sync();
    expect(everPushed(remote)).not.toContain("said offline");
    expect(git(["log", "--format=%s"], a.dir())).toContain("My own");
    expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("never pushed") });
  });

  it("do not take a private past to a public remote", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    await a.storage.unbind(a.id);
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  });

  it("do not take along what a teammate unticked before the news of it came", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await b.sync();
    await a.sync();
    await a.tick("notes");
    b.say("b1", "not sent yet");
    b.ticket("From the mate");
    await b.storage.publish(b.id);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From the mate");
    expect(everPushed(remote)).not.toContain("not sent yet");
  }, spawnBudget(20_000));

  it("do not go to a new remote for what the last one had", async () => {
    const a = await owner("owner", { remoteFreshMs: 60_000 });
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    a.ticket("Sent there");
    await a.sync();
    // Asked just now: that answer is still fresh when the address changes.
    await a.sync();
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  });

  it("do not take along what was unticked here and ticked again elsewhere", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    fs.renameSync(remote, `${remote}.away`);
    a.say("a2", "said offline");
    await a.storage.publish(a.id);
    await a.tick("notes");
    fs.renameSync(`${remote}.away`, remote);
    await b.sync();
    await b.tick("notes");
    await b.tick("notes", "talk");
    b.say("b1");
    await b.sync();
    await a.sync();
    expect(pushed(remote)).toEqual(["notes", "talk"]);
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it("take nothing back that was fetched just before they became one", async () => {
    const { a, remote, back } = await offline();
    await a.tick("notes");
    back();
    const b = await mate(remote);
    const storage = a.storage as unknown as { clearToPush(...args: unknown[]): Promise<unknown> };
    const clear = storage.clearToPush.bind(a.storage);
    let came = false;
    storage.clearToPush = async (...args) => {
      if (!came) {
        came = true;
        b.ticket("From the mate");
        await b.sync();
        git(["fetch", "-q", "origin", "main"], a.dir());
      }
      return clear(...args);
    };
    await a.sync();
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From the mate");
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it("go to a new remote with somebody's own among them where nothing was unticked", async () => {
    const a = await owner();
    await bind(a, bareRemote());
    const old = path.join(a.dir(), ARTIFACT_DIR, "plugins", "notes", "plugin_notes_old.jsonl");
    fs.writeFileSync(old, "{\"id\":\"o1\"}\n");
    git(["add", "-A"], a.dir());
    git(["commit", "-q", "-m", "My own"], a.dir());
    fs.rmSync(old);
    a.ticket("Another");
    await a.sync();
    const next = bareRemote();
    await a.storage.unbind(a.id);
    await bind(a, next);
    expect(pushed(next)).toEqual(["notes", "talk"]);
    expect(git(["log", "--format=%s"], next)).toContain("My own");
  });

  it("wait for a plugin that is off and has not said here whether it is private, where anyone can read them", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    a.say("a2", "said since");
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    await a.unload(talkPlugin);
    delete (a.ctx.hub.catalog as unknown as { data: { declared: Record<string, unknown> } }).data.declared.talk;
    host.visibility = "public";
    await a.sync();
    expect(everPushed(remote)).not.toContain("said since");
    expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("talk") });
    await a.load(talkPlugin);
    await a.sync();
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said since");
  });

  it("go where they were judged for when the project gets another remote meanwhile", async () => {
    const a = await owner();
    const [first, next] = [bareRemote(), bareRemote()];
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: first, branch: "main" });
    a.say("a2", "said since");
    const storage = a.storage as unknown as { clearToPush(...args: unknown[]): Promise<unknown> };
    const clear = storage.clearToPush.bind(a.storage);
    let bound: Promise<unknown> | null = null;
    storage.clearToPush = async (...args) => {
      const said = await clear(...args);
      if (!bound) {
        host.visibility = "public";
        bound = a.storage.bind(a.id, "hosted", { remote: next, branch: "main" });
        // Long enough for it to get where it waits for this push, or, waiting for none, past it.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      return said;
    };
    await a.storage.publish(a.id);
    await bound;
    expect(everPushed(first)).toContain("said since");
    expect(pushed(next)).toEqual(["notes"]);
    expect(everPushed(next)).not.toContain("talk_lines.jsonl");
  }, spawnBudget(20_000));

  it("are not judged by who could read the remote before this one", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const storage = a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } };
    const provider = storage.get("hosted");
    const ask = provider.visibility;
    let answer = (_: RemoteVisibility) => {};
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    provider.visibility = ask;
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    answer("private");
    await syncing;
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes"]);
  });

  it("go on to a branch the project was not cloned from, and what others put there comes in", async () => {
    const a = await owner();
    const [first, next] = [bareRemote(), bareRemote()];
    await bind(a, first);
    const b = await mate(first);
    await b.storage.bind(b.id, "git", { remote: next, branch: "trunk" });
    const c = await boot("third");
    const there = c.on(await c.ctx.storage.attachRemote("git", { remote: next, branch: "trunk" }));
    b.ticket("Made after the first push");
    await b.sync();
    expect(git(["show", `trunk:${ARTIFACT_DIR}/state/items.jsonl`], next)).toContain("Made after the first push");
    await there.sync();
    there.ticket("From the third");
    await there.sync();
    await b.sync();
    expect(b.items.list({ projectId: b.id }).map((i) => i.title)).toContain("From the third");
    b.ticket("Made just before quitting");
    await b.storage.flushAll();
    expect(git(["show", `trunk:${ARTIFACT_DIR}/state/items.jsonl`], next)).toContain("Made just before quitting");
  }, spawnBudget(20_000));

  it("are those that were judged, whatever is committed or undone in the folder meanwhile", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const storage = a.storage as unknown as { sameOrigin(...args: unknown[]): Promise<boolean> };
    const same = storage.sameOrigin.bind(a.storage);
    const meanwhile = async (act: () => void) => {
      storage.sameOrigin = async (...args) => (act(), same(...args));
      a.ticket("Another");
      await a.storage.publish(a.id);
      storage.sameOrigin = same;
    };
    await meanwhile(() => {
      fs.writeFileSync(path.join(a.dir(), "mine.md"), "unjudged");
      git(["add", "mine.md"], a.dir());
      git(["commit", "-q", "-m", "My own"], a.dir());
    });
    expect(git(["log", "--format=%s"], remote)).not.toContain("My own");
    await a.sync();
    const tip = git(["rev-parse", "main"], remote);
    await meanwhile(() => git(["reset", "-q", "--soft", "HEAD~2"], a.dir()));
    expect(git(["merge-base", "--is-ancestor", tip, "main"], remote)).toBe("");
  }, spawnBudget(20_000));

  describe("where the remote was taken away and made again, for anyone to read", () => {
    /** `holds`: empty, with a first commit of its own, or with a copy of the project from before. */
    async function remade(holds: Holds = "nothing") {
      const { a, remote, remake } = await sent();
      remake(holds);
      return { a, remote };
    }

    type Holds = "nothing" | "a readme" | "an older copy";
    async function sent() {
      const a = await owner();
      host.visibility = "private";
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      const older = git(["rev-parse", "main"], remote);
      a.ticket("Sent before");
      await a.sync();
      expect(pushed(remote)).toEqual(["notes", "talk"]);
      const remake = (holds: Holds) => {
        const copy = `${remote}.before`;
        fs.renameSync(remote, copy);
        fs.mkdirSync(remote);
        git(["init", "--bare", "-b", "main", "."], remote);
        if (holds === "a readme") {
          const work = checkout();
          fs.writeFileSync(path.join(work, "README.md"), "made again");
          git(["add", "-A"], work);
          git(["commit", "-q", "-m", "Initial commit"], work);
          git(["push", "-q", remote, "main"], work);
        }
        if (holds === "an older copy") git(["push", "-q", remote, `${older}:refs/heads/main`], copy);
        host.visibility = "public";
        a.say("a2", "said since");
        a.ticket("Made since");
      };
      return { a, remote, remake };
    }

    it("stay here when Tomrade quits", async () => {
      const { a, remote } = await remade();
      await a.storage.flushAll();
      expect(everPushed(remote)).toBe("");
    });

    it("stay here when Tomrade quits and somebody's git has forgotten that remote", async () => {
      const { a, remote } = await remade();
      git(["fetch", "-q", "--prune", "origin"], a.dir());
      await a.storage.flushAll();
      expect(everPushed(remote)).toBe("");
    });

    it.each(["nothing", "a readme"] as const)("go there without what is private when it holds %s", async (holds) => {
      const { a, remote } = await remade(holds);
      await a.storage.publish(a.id);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));

    it("add nothing private to an older copy of the project", async () => {
      const { a, remote } = await remade("an older copy");
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("said since");
    }, spawnBudget(20_000));

    it.each([
      ["a look at the status", (a: Awaited<ReturnType<typeof owner>>) => a.storage.statusFor(a.id)],
      ["somebody's own git", (a: Awaited<ReturnType<typeof owner>>) => git(["fetch", "-q", "origin"], a.dir())]
    ] as const)("nor is that missed when %s fetched it first", async (_, fetch) => {
      const { a, remote } = await remade("a readme");
      await fetch(a);
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("nor when somebody's own git fetches it just after Tomrade asked", async () => {
      const { a, remote, remake } = await sent();
      a.ticket("On its way");
      const storage = a.storage as unknown as { askRemote(...args: unknown[]): Promise<unknown> };
      const ask = storage.askRemote.bind(a.storage);
      storage.askRemote = async (...args) => {
        storage.askRemote = ask;
        const probe = await ask(...args);
        a.say("a3", "said meanwhile");
        remake("an older copy");
        git(["fetch", "-q", "origin"], a.dir());
        return probe;
      };
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toMatch(/said (since|meanwhile)/);
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));

    it.each(["connected again", "disconnected first", "connected by another spelling", "connected by its file address"] as const)("wait for the host when that remote is %s", async (how) => {
      const { a, remote } = await remade("a readme");
      host.visibility = null;
      const tip = git(["rev-parse", "main"], remote);
      await a.storage.publish(a.id);
      if (how === "disconnected first") {
        await a.storage.unbind(a.id);
        expect((await a.storage.statusFor(a.id)).state).not.toBe("error");
      }
      const spelled = { "connected by another spelling": `${remote}/`, "connected by its file address": `file://${remote}` }[how as string] ?? remote;
      await a.storage.bind(a.id, "hosted", { remote: spelled, branch: "main" });
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("Who can read it") });
      host.visibility = "public";
      await a.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("are not let out by an answer asked for before that was noticed, the first one there is", async () => {
      const a = await owner();
      host.visibility = null;
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      expect(a.storage.entry(a.id)!.visibility).toBeNull();
      const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
      const ask = provider.visibility;
      let answer: ((_: RemoteVisibility) => void) | null = null;
      provider.visibility = () => new Promise((resolve) => (answer = resolve));
      const syncing = a.sync();
      await vi.waitFor(() => expect(answer).not.toBeNull());
      provider.visibility = ask;
      host.visibility = "public";
      fs.rmSync(remote, { recursive: true, force: true });
      fs.mkdirSync(remote);
      git(["init", "--bare", "-b", "main", "."], remote);
      a.say("a2", "said since");
      await a.storage.statusFor(a.id);
      answer!("private");
      await syncing;
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("wait until it is known who can read it, a quit too, and the status says so", async () => {
      const { a, remote } = await remade("a readme");
      host.visibility = null;
      const tip = git(["rev-parse", "main"], remote);
      await a.storage.publish(a.id);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("Who can read it") });
      await a.storage.publish(a.id);
      await a.storage.flushAll();
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      host.visibility = "public";
      await a.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));
  });

  describe("when Tomrade quits long after it was told who can read the remote", () => {
    async function dayOld(at = Date.now() - 86_400_000) {
      const a = await owner();
      host.visibility = "private";
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      a.ctx.hub.catalog.patchProject(a.id, { visibilityAt: at });
      host.visibility = "public";
      return { a, remote };
    }

    it("stay here if something private is among them", async () => {
      const { a, remote } = await dayOld();
      a.say("a2", "said since");
      await a.storage.flushAll();
      expect(everPushed(remote)).not.toContain("said since");
    });

    it("stay here too if the clock was set back since", async () => {
      const { a, remote } = await dayOld(Date.now() + 86_400_000);
      a.say("a2", "said since");
      await a.storage.flushAll();
      expect(everPushed(remote)).not.toContain("said since");
    });

    it("go if nothing private is", async () => {
      const { a, remote } = await dayOld();
      a.ticket("Made since");
      await a.storage.flushAll();
      expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
    });
  });

  it("are not pushed when it is unticked while the push is about to start", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    a.say("a2", "said just now");
    const storage = a.storage as unknown as { askRemote(...args: unknown[]): Promise<unknown> };
    const ask = storage.askRemote.bind(a.storage);
    let unticked: Promise<unknown> | null = null;
    storage.askRemote = (...args) => {
      unticked ??= a.tick("notes");
      return ask(...args);
    };
    await a.storage.publish(a.id);
    await unticked;
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said just now");
  });

  it("are judged by the latest answer on who can read the remote, not by a late one to an earlier question", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const ask = provider.visibility;
    let answer = (_: RemoteVisibility) => {};
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    provider.visibility = ask;
    host.visibility = "public";
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    answer("private");
    await syncing;
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes"]);
  });

  it("are judged by what the host says of a new remote, not by a doubt about the last one that comes in meanwhile", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    type Probing = { probe(...args: (string | undefined)[]): Promise<unknown> };
    const folder = Object.getPrototypeOf((a.storage as unknown as { git(dir: string): Probing }).git(a.dir())) as Probing;
    const real = folder.probe;
    let held = false;
    const probe = vi.spyOn(folder, "probe").mockImplementation(async function (this: Probing, ...args) {
      if (!held && (args[1] ?? "origin") === "origin") {
        held = true;
        await vi.waitFor(() => expect(git(["remote", "get-url", "origin"], a.dir())).toBe(remote), { timeout: 10_000 });
      }
      return real.apply(this, args);
    });
    try {
      const looking = a.storage.statusFor(a.id);
      await vi.waitFor(() => expect(held).toBe(true));
      const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
      const ask = provider.visibility;
      provider.visibility = async () => {
        host.visibility = null;
        provider.visibility = ask;
        return "public";
      };
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      await looking;
    } finally {
      probe.mockRestore();
    }
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it.each(["the same, known to be public", "another"] as const)("wait for the host when the remote connected after the last was taken off is %s", async (which) => {
    const a = await owner();
    const same = which !== "another";
    host.visibility = same ? "public" : "private";
    let remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.storage.unbind(a.id);
    if (!same) remote = bareRemote();
    a.say("a2", "said since");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes", "talk"]);
    host.visibility = null;
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(everPushed(remote)).not.toContain("said since");
    host.visibility = "public";
    await a.sync();
    await a.storage.publish(a.id);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said since");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it.each(["the same", "another"] as const)("are judged by what the host says of %s repository, not by an answer from before it was connected", async (which) => {
    const a = await owner();
    let remote = bareRemote();
    await bind(a, remote);
    if (which === "another") remote = bareRemote();
    a.say("a2", "said since");
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const answers: ((_: RemoteVisibility) => void)[] = [];
    provider.visibility = () => new Promise((resolve) => answers.push(resolve));
    const binding = a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    const syncing = a.sync();
    await settle();
    const answering = setInterval(() => answers.splice(0).forEach((answer) => answer("public")), 50);
    await Promise.all([binding, syncing]).finally(() => clearInterval(answering));
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("are not let out by an answer to a question from before the remote was connected again", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const ask = provider.visibility;
    let answer: ((_: RemoteVisibility) => void) | null = null;
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    provider.visibility = ask;
    host.visibility = null;
    await a.storage.unbind(a.id);
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    a.say("a2", "said since");
    answer!("private");
    await syncing;
    await a.storage.publish(a.id);
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("wait for the host when another remote takes the last one's place", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("error");
    expect(git(["branch", "--list"], remote)).toBe("");
    host.visibility = "private";
    await a.sync();
    expect(pushed(remote)).toEqual(["notes", "talk"]);
  }, spawnBudget(20_000));

  it.each(["changes", "deletes"] as const)("stay as they are here when a remote now public is connected again, whatever a teammate %s there", async (does) => {
    const a = await owner();
    a.say("a2");
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    await a.storage.unbind(a.id);
    if (does === "changes") b.say("a1", "changed by the mate");
    else b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a2'").run();
    b.ticket("From the mate");
    await b.sync();
    host.visibility = "public";
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.sync();
    expect(a.said()).toEqual(["a1", "a2"]);
    expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("From the mate");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it.each(["changes", "deletes"] as const)("stay as they are here while the host is silent, whatever a teammate %s there", async (does) => {
    const a = await owner();
    a.say("a2");
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    if (does === "changes") b.say("a1", "changed by the mate");
    else b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a2'").run();
    b.ticket("From the mate");
    await b.sync();
    host.visibility = null;
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    expect(a.said()).toEqual(["a1", "a2"]);
    host.visibility = "public";
    await a.sync();
    expect(a.said()).toEqual(["a1", "a2"]);
    expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("From the mate");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it("go on by themselves, and the status says no more of it, once the settings have asked who can read the remote", async () => {
    const a = await owner("owner", { snapshotIdleMs: 50 });
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("error");
    host.visibility = "private";
    await a.storage.setupCheck(a.id, "beside");
    await vi.waitFor(() => expect(pushed(remote)).toEqual(["notes", "talk"]), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await a.storage.statusFor(a.id)).state).toBe("synced"), { timeout: 10_000 });
  }, spawnBudget(20_000));

  it("are judged by the answer there is when a remote is connected twice at once", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const answers: (RemoteVisibility | null)[] = [null, "public"];
    provider.visibility = async () => {
      const said = answers.shift();
      if (!said) throw new Error("no answer");
      return said;
    };
    await Promise.all([1, 2].map(() => a.storage.bind(a.id, "hosted", { remote, branch: "main" })));
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  }, spawnBudget(20_000));

  it("are no error while the host is silent and there are none to push", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("synced");
    a.say("a2", "said since");
    await a.storage.publish(a.id);
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("go to a branch named within the last one's name", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    git(["branch", "-m", "main", "other"], remote);
    await a.storage.bind(a.id, "hosted", { remote, branch: "main/x" });
    a.ticket("Made since");
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(git(["show", `main/x:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
  }, spawnBudget(20_000));

  it("are not held up by what others push in the ordinary way", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    host.asked = 0;
    b.ticket("From the mate");
    await b.sync();
    a.ticket("From here");
    await a.storage.publish(a.id);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From here");
    expect(host.asked).toBe(0);
  }, spawnBudget(20_000));
});

it("a list that is no list is taken for an empty one", async () => {
  const a = await owner();
  a.ticket("Gone there");
  await a.storage.publish(a.id);
  edit(a.dir(), (state) => {
    (state.manifest as { exports: unknown }).exports = { notes: true };
    state.tables.items = [];
  });
  await a.storage.refresh(a.id);
  await a.storage.publish(a.id);
  expect(Array.isArray(manifestOf(a.dir()).exports)).toBe(true);
});

it.each(["bind", "claim"] as const)("a %s that waited while the project moved to somebody's code changes nothing there", async (what) => {
  const a = await owner();
  const from = a.dir();
  const code = checkout();
  if (what === "claim") git(["init", "-b", "main", "."], from);
  host.visibility = "private";
  const storage = a.storage as unknown as { inTurn(...args: unknown[]): Promise<unknown> };
  const inTurn = storage.inTurn.bind(a.storage);
  storage.inTurn = async (...args) => {
    storage.inTurn = inTurn;
    await a.storage.setFolder(a.id, code);
    return inTurn(...args);
  };
  await expect(what === "bind" ? a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" }) : a.storage.claim(a.id)).rejects.toThrow(/moved/);
  expect(a.storage.entry(a.id)).toMatchObject({ dir: code, git: "shared", remote: null });
});

it("a rebuild that waited while the project moved does not take the folder it left for the one it is in", async () => {
  const a = await owner();
  const first = a.dir();
  await a.storage.setFolder(a.id, tmp("second"));
  a.ticket("Made in the second");
  a.note("p2");
  await a.storage.publish(a.id);
  const moving = a.storage.setFolder(a.id, first);
  const storage = a.storage as unknown as { inTurn(...args: unknown[]): Promise<unknown> };
  const inTurn = storage.inTurn.bind(a.storage);
  let rebuilt: Promise<unknown> | null = null;
  // Asked for once the move has its turn, so that it waits right behind it.
  storage.inTurn = (...args) => {
    storage.inTurn = inTurn;
    const turn = inTurn(...args);
    rebuilt = a.storage.rebuild(a.id).then(() => "rebuilt", (error: Error) => error.message);
    return turn;
  };
  await moving;
  expect(await rebuilt).toMatch(/moved/);
  expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("Made in the second");
  expect(a.noted()).toEqual(["p1", "p2"]);
});

it("tags on the remote stay there, and do not stop a project syncing", async () => {
  const a = await owner();
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  git(["tag", "release"], a.dir());
  a.ticket("Tagged");
  await a.sync();
  for (const tag of ["release/1", "origin/main"]) git(["update-ref", `refs/tags/${tag}`, "refs/heads/main"], remote);
  git(["tag", "release"], b.dir());
  await b.sync();
  a.ticket("Made after the tags");
  await a.sync();
  b.ticket("From the mate");
  await b.sync();
  await a.sync();
  expect(git(["tag", "--list"], b.dir())).toBe("release");
  for (const m of [a, b]) expect(m.items.list({ projectId: m.id }).map((i) => i.title)).toEqual(expect.arrayContaining(["Made after the tags", "From the mate"]));
}, spawnBudget(20_000));

it("a folder's files with names no plugin has are left out, and do not stop it syncing", async () => {
  const a = await owner();
  const state = readArtifact(a.dir())!;
  for (const ns of ["no-name", path.join("deep", "notes")]) {
    fs.mkdirSync(path.join(a.dir(), ARTIFACT_DIR, "plugins", ns), { recursive: true });
    fs.writeFileSync(path.join(a.dir(), ARTIFACT_DIR, "plugins", ns, "plugin_notes_pages.jsonl"), "{}\n");
    state.plugins[ns] = { plugin_notes_pages: [{}] };
  }
  state.manifest.snapshot!.digest = digestState(state);
  fs.writeFileSync(path.join(a.dir(), ARTIFACT_DIR, "project.json"), JSON.stringify(state.manifest));
  await a.storage.refresh(a.id);
  expect(a.storage.loadPublished(a.id)).not.toBeNull();
  expect(a.noted()).toEqual(["p1"]);
  a.ticket("Goes on");
  await a.storage.publish(a.id);
  expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  expect(readArtifact(a.dir())!.tables.items.map((i) => i.title)).toContain("Goes on");
});

describe("a folder something else changed, not read here yet", () => {
  const titles = (m: Awaited<ReturnType<typeof mate>>) => m.items.list({ projectId: m.id }).map((i) => i.title);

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

  it("is not committed while it does not read, and nothing here is written over it", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    b.ticket("From the mate");
    await b.sync();
    const file = path.join(a.dir(), ARTIFACT_DIR, "state", "items.jsonl");
    const torn = `${fs.readFileSync(file, "utf8")}<<<<<<< ours\n`;
    fs.writeFileSync(file, torn);
    const head = git(["rev-parse", "HEAD"], a.dir());
    await a.sync().catch(() => undefined);
    expect(fs.readFileSync(file, "utf8")).toBe(torn);
    expect(git(["rev-parse", "HEAD"], a.dir())).toBe(head);
  }, spawnBudget(20_000));
});
