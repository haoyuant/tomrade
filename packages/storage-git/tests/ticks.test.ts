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
import { GitMissingError } from "@tomradex/git";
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
/** The remote's history made anew by somebody whose earlier Tomrade had `ns` unticked. */
function madeAnew(remote: string, ns: string) {
  const work = tmp("work");
  git(["clone", "-q", remote, "."], work);
  edit(work, (state) => {
    state.manifest.exports = (state.manifest.exports ?? []).filter((name) => name !== ns);
    delete state.plugins[ns];
  }, true);
  git(["add", "-A"], work);
  const anew = git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit-tree", git(["write-tree"], work), "-m", "anew"], work);
  git(["push", "-q", "--force", remote, `${anew}:refs/heads/main`], work);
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

  const page = (state: ProjectState, body: string) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "p3", body });
  /** Two machines, news of the mate on the remote, and here maybe a commit that could not be pushed. */
  async function behind(unpushed = true) {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    b.ticket("From the mate");
    fs.writeFileSync(path.join(b.dir(), "README.md"), "from the mate\n");
    await b.sync();
    const offline = async (during: () => Promise<unknown>) => {
      fs.renameSync(remote, `${remote}.away`);
      await during().finally(() => fs.renameSync(`${remote}.away`, remote));
    };
    if (unpushed) {
      a.ticket("Not pushed yet");
      await offline(() => a.storage.publish(a.id));
    }
    return { a, b, remote, offline };
  }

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

  /** Has one git step of the project's folder go as `how` says, the first time. */
  function midway(m: { storage: Storage; dir(): string }, step: string, how: (real: () => Promise<unknown>) => Promise<unknown>) {
    type Steps = Record<string, (...args: unknown[]) => Promise<unknown>>;
    const steps = Object.getPrototypeOf((m.storage as unknown as { git(dir: string): Steps }).git(m.dir())) as Steps;
    const real = steps[step]!;
    const spy = vi.spyOn(steps, step).mockImplementation(async function (this: Steps, ...args) {
      if (this.dir as unknown !== m.dir()) return real.apply(this, args);
      spy.mockRestore();
      return how(() => real.apply(this, args));
    });
    return () => spy.mockRestore();
  }

  describe("because Tomrade was broken off", () => {
    const CUT = new Error("cut off");
    const items = `${ARTIFACT_DIR}/state/items.jsonl`;
    type Steps = Record<string, (...args: unknown[]) => Promise<unknown>>;
    /** The next sync ends where `step` is next called; `first` is what is done of it. */
    const cutAt = async (m: Awaited<ReturnType<typeof owner>>, step: string, first: (real: () => Promise<unknown>) => unknown = () => undefined) => {
      const off = midway(m, step, async (real) => {
        await first(real);
        throw CUT;
      });
      await expect(m.sync()).rejects.toThrow("cut off");
      off();
    };
    /** Files of the snapshot are put in place one by one; the third is not. */
    const tornWrite = (dir: string) => {
      const real = fs.renameSync;
      let left = 2;
      const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(to).startsWith(path.join(dir, ARTIFACT_DIR)) && left-- <= 0) throw CUT;
        real(from, to);
      });
      return () => spy.mockRestore();
    };
    const readme = (m: { dir(): string }) => fs.readFileSync(path.join(m.dir(), "README.md"), "utf8");
    const logOf = (m: { dir(): string }, device: string) =>
      fs.readFileSync(path.join(m.dir(), ARTIFACT_DIR, "log", `${device}.jsonl`), "utf8").trim().split("\n").flatMap((line) => (JSON.parse(line) as { id?: string }).id ?? []);
    /** Every version of every file the remote ever got, on a merge's sides too. */
    const everThere = (remote: string) => git(["cat-file", "--batch-all-objects", "--batch"], remote);

    const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
    /** Stopped at `step`, once the remote's files are in the folder. */
    const afterLanding = (m: Awaited<ReturnType<typeof owner>>, step: string, how: (real: () => Promise<unknown>) => Promise<unknown>) => {
      let off = () => {};
      const none = midway(m, "land", async (real) => {
        await real();
        off = midway(m, step, how);
      });
      return m.sync().finally(() => {
        off();
        none();
      });
    };
    const cuts = {
      "on its way there, with nothing in the folder yet": (a) => cutAt(a, "land"),
      "while git put the files in place": (a) => cutAt(a, "land", () => {
        fs.writeFileSync(path.join(a.dir(), "README.md"), "from the mate\n");
        fs.writeFileSync(path.join(a.dir(), items), `${git(["show", `origin/main:${items}`], a.dir())}\n`);
        expect(() => readArtifact(a.dir())).toThrow();
      }),
      "with the remote's news in the folder and not here yet": (a) => cutAt(a, "land", (real) => real()),
      "with the folder half written": async (a) => {
        let off = () => {};
        const stopped = afterLanding(a, "headOrNone", async (real) => {
          const head = await real();
          off = tornWrite(a.dir());
          return head;
        });
        await expect(stopped).rejects.toThrow("cut off");
        off();
        expect(() => readArtifact(a.dir())).toThrow();
      },
      "with the folder written and not committed": (a) => expect(afterLanding(a, "commit", () => Promise.reject(CUT))).rejects.toThrow("cut off")
    } satisfies Record<string, (a: Awaited<ReturnType<typeof owner>>) => Promise<unknown>>;

    it.each(["while git put the files in place", "with the remote's news in the folder and not here yet", "with the folder half written"] as const)("%s, is gone on with, the remote there or not", async (when) => {
      const { a, b, remote, offline } = await behind();
      a.note("p1", "changed here");
      await cuts[when](a);
      const landed = fs.existsSync(path.join(a.dir(), ".git", "MERGE_HEAD"));
      await offline(async () => {
        a.note("p4", "written since");
        a.ticket("Since");
        await a.storage.reconcile(a.id);
        await a.storage.publish(a.id);
        expect((await a.storage.statusFor(a.id)).state).toBe("offline");
        expect(inFolder(a.dir(), "notes")).toEqual(["changed here", "written since"]);
        if (landed) expect(git(["merge-base", "HEAD", "origin/main"], a.dir())).toBe(git(["rev-parse", "origin/main"], a.dir()));
      });
      b.ticket("More from the mate");
      await b.sync();
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      await b.sync();
      for (const m of [a, b]) {
        expect(titles(m).sort()).toEqual(["From the mate", "More from the mate", "Not pushed yet", "Since"]);
        expect(m.noted()).toEqual(["changed here", "written since"]);
        expect(readme(m)).toBe("from the mate\n");
        for (const { ctx } of [a, b]) {
          const ids = logOf(m, ctx.hub.deviceId);
          const top = ctx.oplog.since(m.id, 0).filter((e) => e.device === ctx.hub.deviceId).length;
          expect(new Set(ids).size).toBe(ids.length);
          expect(ids).toHaveLength(top);
        }
      }
      expect(everThere(remote)).not.toContain("<<<<<<<");
    }, spawnBudget(40_000));

    it("does not bring back what is changed and taken away meanwhile", async () => {
      const { a, b, offline } = await behind();
      const theirs = b.ticket("Of the mate, to go");
      await b.sync();
      await cuts["with the folder written and not committed"](a);
      await offline(async () => {
        a.items.delete(a.id, theirs.id, "human");
        a.items.update(a.id, a.items.list({ projectId: a.id }).find((i) => i.title === "From the mate")!.id, { title: "Renamed here" }, "human");
        await a.storage.publish(a.id);
      });
      b.ticket("More from the mate");
      await b.sync();
      await a.sync();
      await b.sync();
      for (const m of [a, b]) expect(titles(m).sort()).toEqual(["More from the mate", "Not pushed yet", "Renamed here"]);
    }, spawnBudget(40_000));

    it("keeps a file of the person's that both sides changed, and what was staged or written since", async () => {
      const { a, b, remote } = await behind();
      fs.writeFileSync(path.join(a.dir(), "README.md"), "from here\n");
      await cuts["with the remote's news in the folder and not here yet"](a);
      fs.writeFileSync(path.join(a.dir(), "staged.md"), "staged\n");
      git(["add", "staged.md"], a.dir());
      fs.writeFileSync(path.join(a.dir(), "README.md"), "from here, and more\n");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      await b.sync();
      expect(readme(b)).toBe("from here, and more\n");
      expect(fs.readFileSync(path.join(b.dir(), "staged.md"), "utf8")).toBe("staged\n");
      expect(everThere(remote)).not.toContain("<<<<<<<");
    }, spawnBudget(30_000));

    it("on its way to a commit that has all of this machine's, is put right without the remote", async () => {
      const { a, offline } = await behind(false);
      await cutAt(a, "land", () => fs.writeFileSync(path.join(a.dir(), items), `${git(["show", `origin/main:${items}`], a.dir())}\n`));
      expect(() => readArtifact(a.dir())).toThrow();
      a.ticket("Since");
      await offline(async () => {
        await a.storage.publish(a.id);
        expect(readArtifact(a.dir())).not.toBeNull();
      });
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a).sort()).toEqual(["From the mate", "Since"]);
    }, spawnBudget(30_000));

    const byHand = (m: { dir(): string }, message: string) => {
      git(["add", "-A"], m.dir());
      git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "-m", message], m.dir());
    };

    it("on its way there with nothing changed here, is put right too", async () => {
      const { a } = await behind(false);
      await cutAt(a, "land", () => fs.writeFileSync(path.join(a.dir(), items), `${git(["show", `origin/main:${items}`], a.dir())}\n`));
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a)).toEqual(["From the mate"]);
    }, spawnBudget(30_000));

    it.each(["with nothing of the project in the news", "with the remote's news in the folder and not here yet"] as const)("leaves what somebody breaks there later, %s", async (when) => {
      const { a, b, remote } = await behind(when !== "with nothing of the project in the news");
      if (when === "with nothing of the project in the news") {
        a.ticket("Here");
        await a.sync();
        await b.sync();
        fs.writeFileSync(path.join(b.dir(), "only.md"), "of the mate\n");
        byHand(b, "docs");
        git(["push", "-q", "origin", "HEAD:main"], b.dir());
        fs.writeFileSync(path.join(a.dir(), "mine.md"), "mine\n");
        byHand(a, "mine");
        await cuts["with the folder written and not committed"](a);
      } else await cuts[when](a);
      const file = path.join(a.dir(), ARTIFACT_DIR, "state/items.jsonl");
      const before = fs.readFileSync(file, "utf8");
      const broken = `${before}<<<<<<< by hand\n`;
      fs.writeFileSync(file, broken);
      await a.sync().catch(() => undefined);
      expect(fs.readFileSync(file, "utf8")).toBe(broken);
      expect(everThere(remote)).not.toContain("<<<<<<<");
      fs.writeFileSync(file, before);
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(40_000));

    it("goes on with what somebody changed in the folder meanwhile, and what no plugin here reads yet", async () => {
      const a = await owner();
      const remote = bareRemote();
      await bind(a, remote);
      const bag = await boot("late", [talkPlugin]);
      const b = bag.on(await bag.ctx.storage.attachRemote("git", { remote, branch: "main" }));
      a.note("p2");
      a.say("a2");
      a.ticket("From a");
      await a.sync();
      b.ticket("From b");
      await cuts["with the remote's news in the folder and not here yet"](b);
      edit(b.dir(), (state) => {
        const lines = state.plugins.talk!.plugin_talk_lines!;
        lines.push({ ...lines[0], id: "c1", body: "by hand" });
      });
      await b.sync();
      expect((await b.storage.statusFor(b.id)).state).toBe("synced");
      await b.load(notesPlugin);
      await a.sync();
      expect(b.noted()).toEqual(["p1", "p2"]);
      expect(a.noted()).toEqual(["p1", "p2"]);
      expect(inFolder(a.dir(), "talk")).toEqual(["a1", "a2", "by hand"]);
      expect(titles(a).sort()).toEqual(["From a", "From b"]);
    }, spawnBudget(40_000));

    it.each(["on its way there, with nothing in the folder yet", "while git put the files in place", "with the remote's news in the folder and not here yet", "with the folder half written", "with the folder written and not committed"] as const)("%s, still has what no plugin here reads", async (when) => {
      const { a, b, remote, offline } = await behind();
      const pins = (m: { dir(): string }) => readArtifact(m.dir())!.plugins.maps?.plugin_maps_pins;
      const rows = [{ id: "x", body: "x" }, { id: "y", body: "y" }];
      edit(a.dir(), (state) => void (state.plugins.maps = { plugin_maps_pins: rows }));
      await offline(() => a.storage.publish(a.id));
      await cuts[when](a);
      await offline(async () => {
        a.ticket("Since");
        await a.storage.reconcile(a.id).catch(() => undefined);
        await a.storage.publish(a.id).catch(() => undefined);
        expect(pins(a)).toEqual(rows);
      });
      await a.sync();
      await b.sync();
      for (const m of [a, b]) {
        expect(pins(m)).toEqual(rows);
        expect(titles(m).sort()).toEqual(["From the mate", "Not pushed yet", "Since"]);
      }
      expect(pushed(remote)).toContain("maps");
    }, spawnBudget(40_000));

    it.each(["somebody changes the folder", "more news could not be put there", "a plugin was switched off and somebody changes the folder", "it is rebuilt"] as const)("with the news here and not written yet, still has what no plugin here reads once %s", async (then) => {
      const { a, b, offline } = await behind(then !== "it is rebuilt");
      const rows = [{ id: "x", body: "x" }];
      edit(a.dir(), (state) => void (state.plugins.maps = { plugin_maps_pins: rows }));
      await offline(() => a.storage.publish(a.id));
      await expect(afterLanding(a, "headOrNone", () => Promise.reject(CUT))).rejects.toThrow("cut off");
      expect(titles(a)).toContain("From the mate");
      expect(readArtifact(a.dir())!.plugins.maps).toBeUndefined();
      if (then === "more news could not be put there") {
        b.ticket("More from the mate");
        await b.sync();
        await cutAt(a, "land");
      }
      if (then.startsWith("a plugin was switched off")) {
        a.say("a2");
        await a.unload(talkPlugin);
      }
      if (then === "it is rebuilt") await a.storage.rebuild(a.id);
      else edit(a.dir(), (state) => page(state, "by hand"));
      await a.sync();
      expect(readArtifact(a.dir())!.plugins.maps?.plugin_maps_pins).toEqual(rows);
      if (then !== "it is rebuilt") expect(a.noted()).toContain("by hand");
    }, spawnBudget(30_000));

    it("with the news here and not written yet, is cured where the record of edits is damaged", async () => {
      const { a, offline } = await behind();
      edit(a.dir(), (state) => void (state.plugins.maps = { plugin_maps_pins: [{ id: "x", body: "x" }] }));
      await offline(() => a.storage.publish(a.id));
      await expect(afterLanding(a, "headOrNone", () => Promise.reject(CUT))).rejects.toThrow("cut off");
      const db = a.ctx.db.for(a.id);
      const { rootpage } = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'oplog'").get() as { rootpage: number };
      const size = db.pragma("page_size") as number;
      a.ctx.db.close(a.id);
      const file = fs.openSync(a.ctx.db.pathFor(a.id), "r+");
      fs.writeSync(file, Buffer.alloc(size, 0x5a), 0, size, (rootpage - 1) * size);
      fs.closeSync(file);
      a.ctx.db.open(a.id);
      expect((await a.storage.rebuild(a.id)).unkept).toMatchObject({ unread: true });
      for (let i = 0; i < 2; i++) await a.sync();
      expect(titles(a)).toContain("From the mate");
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(30_000));

    it("with nothing in common but the project, does not send what was unticked there", async () => {
      const a = await owner();
      const remote = bareRemote();
      await bind(a, remote);
      await a.unload(talkPlugin);
      madeAnew(remote, "talk");
      a.ticket("Here");
      await cuts["with the remote's news in the folder and not here yet"](a);
      for (let i = 0; i < 2; i++) await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(pushed(remote)).toEqual(["notes"]);
      expect(a.said()).toEqual(["a1"]);
    }, spawnBudget(30_000));

    it("with nothing in common but the project, still has what the remote lacks", async () => {
      const a = await owner();
      const remote = bareRemote();
      await bind(a, remote);
      const start = git([...someone, "commit-tree", git(["rev-parse", "HEAD^{tree}"], a.dir()), "-m", "remade"], a.dir());
      git(["push", "-q", "--force", remote, `${start}:refs/heads/main`], a.dir());
      const b = await mate(remote);
      b.ticket("From the mate");
      await b.sync();
      a.ticket("Here");
      fs.renameSync(remote, `${remote}.away`);
      await a.storage.publish(a.id);
      fs.renameSync(`${remote}.away`, remote);
      await cuts["with the remote's news in the folder and not here yet"](a);
      await a.sync();
      expect(titles(a).sort()).toEqual(["From the mate", "Here"]);
    }, spawnBudget(30_000));

    it("is not joined before the folder has it, where somebody begins a merge there just then", async () => {
      const { a, remote } = await behind();
      a.ticket("More from here");
      const side = git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "side"], a.dir());
      const [head, mode] = ["MERGE_HEAD", "MERGE_MODE"].map((name) => path.join(a.dir(), ".git", name)) as [string, string];
      midway(a, "land", async (real) => {
        fs.writeFileSync(head, `${side}\n`);
        fs.writeFileSync(mode, "no-ff");
        return real();
      });
      await a.storage.publish(a.id).catch(() => undefined);
      expect(git(["show", `main:${items}`], remote)).toContain("From the mate");
      expect(fs.readFileSync(head, "utf8")).toBe(`${side}\n`);
      for (const file of [head, mode]) fs.rmSync(file);
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(git(["show", `main:${items}`], remote)).toContain("From the mate");
      expect(titles(a).sort()).toEqual(["From the mate", "More from here", "Not pushed yet"]);
    }, spawnBudget(30_000));

    it("goes on after somebody commits the merge there with only the remote's version in it, though both gave one number to a ticket", async () => {
      const { a, b } = await behind();
      await cuts["with the remote's news in the folder and not here yet"](a);
      b.ticket("Later from the mate");
      await b.sync();
      git([...someone, "commit", "-q", "-m", "by hand"], a.dir());
      a.ticket("After it");
      for (const m of [a, b, a]) await m.sync();
      const keys = (m: typeof a) => (m.ctx.db.for(m.id).prepare("SELECT title, key_num FROM items ORDER BY title").all() as { title: string; key_num: number }[]).map((i) => `${i.key_num} ${i.title}`);
      expect(titles(a).sort()).toEqual(["After it", "From the mate", "Later from the mate", "Not pushed yet"]);
      expect(keys(a)).toEqual(keys(b));
      expect(keys(b)).toEqual(expect.arrayContaining(["1 From the mate", "2 Later from the mate"]));
    }, spawnBudget(40_000));

    it("is not brought back by a rebuild when a teammate deletes it after", async () => {
      const { a, b, offline } = await behind(false);
      a.note("p2", "of a");
      await offline(() => a.storage.publish(a.id));
      b.note("p7", "of b");
      b.note("p8", "of b too");
      await b.sync();
      await cuts["with the remote's news in the folder and not here yet"](a);
      await a.storage.rebuild(a.id);
      expect(titles(a)).toEqual(["From the mate"]);
      b.ctx.db.for(b.id).prepare("DELETE FROM plugin_notes_pages WHERE id = 'p8'").run();
      for (const m of [b, a, b]) await m.sync();
      for (const m of [a, b]) {
        expect(m.noted()).toEqual(["p1", "of a", "of b"]);
        expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      }
    }, spawnBudget(40_000));

    it("wherever it was stopped, before a step that changes something, costs nobody anything", async () => {
      type Any = Record<string, (...args: unknown[]) => unknown>;
      /** From the `at`th such step on, nothing is done any more. */
      const stopAt = (m: Awaited<ReturnType<typeof owner>>, at: number) => {
        const git = Object.getPrototypeOf((m.storage as unknown as { git(dir: string): object }).git(m.dir())) as Any;
        const storage = m.storage as unknown as Any;
        const steps: string[] = [];
        const spies = ([[git, ["commit", "land", "push"]], [storage, ["savePublished", "mergeWith"]]] as const).flatMap(([on, names]) =>
          names.map((name) => {
            const real = on[name]!;
            return vi.spyOn(on, name).mockImplementation(function (this: { dir?: string }, ...args) {
              if (on === git && this.dir !== m.dir()) return real.apply(this, args);
              if (steps.push(name) > at) throw CUT;
              return real.apply(this, args);
            });
          })
        );
        return { steps, off: () => spies.forEach((spy) => spy.mockRestore()) };
      };
      const { a, b, remote } = await behind();
      const [here, there] = [["Not pushed yet"], ["From the mate"]];
      const pages = ["p1"];
      for (let at = 0, more = true; more; at++) {
        a.note(`a${at}`);
        here.push(a.ticket(`Here ${at}`).title);
        fs.renameSync(remote, `${remote}.away`);
        await a.storage.publish(a.id);
        fs.renameSync(`${remote}.away`, remote);
        b.note(`b${at}`);
        there.push(b.ticket(`There ${at}`).title);
        await b.sync();
        pages.push(`a${at}`, `b${at}`);
        const stop = stopAt(a, at);
        await a.sync().catch(() => undefined);
        stop.off();
        more = stop.steps.length > at;
        if (!more) expect(stop.steps).toEqual(expect.arrayContaining(["land", "mergeWith", "savePublished", "commit", "push"]));
        for (const m of [a, b]) await m.sync();
        for (const m of [a, b]) {
          expect({ at, titles: titles(m).sort() }).toEqual({ at, titles: [...here, ...there].sort() });
          expect({ at, pages: m.noted().sort() }).toEqual({ at, pages: [...pages].sort() });
          expect((await m.storage.statusFor(m.id)).state).toBe("synced");
        }
      }
    }, spawnBudget(240_000));

    it("does not bring back what was deleted here, where git could not go through with the merge", async () => {
      const { a, b } = await behind();
      a.items.delete(a.id, a.items.list({ projectId: a.id }).find((i) => i.title === "Not pushed yet")!.id, "human");
      const lock = path.join(a.dir(), ".git", "index.lock");
      const off = midway(a, "land", (real) => {
        fs.writeFileSync(lock, "");
        return real();
      });
      await a.sync().catch(() => undefined);
      off();
      expect(titles(a)).toEqual([]);
      fs.rmSync(lock);
      for (const m of [a, b]) await m.sync();
      for (const m of [a, b]) expect(titles(m)).toEqual(["From the mate"]);
    }, spawnBudget(30_000));

    const pushAll = (m: { dir(): string }, message: string) => {
      git(["add", "-A", "-f"], m.dir());
      git([...someone, "commit", "-q", "-m", message], m.dir());
      git(["push", "-q", "origin", "HEAD:main"], m.dir());
    };

    it("is not taken for that where somebody changed the folder just before git would have", async () => {
      const { a } = await behind(false);
      const file = path.join(a.dir(), items);
      const unread = `${fs.readFileSync(file, "utf8")}<<<<<<< ours\nby hand\n`;
      const off = midway(a, "land", (real) => {
        fs.writeFileSync(file, unread);
        return real();
      });
      await a.sync().catch(() => undefined);
      off();
      for (let i = 0; i < 2; i++) {
        expect(fs.readFileSync(file, "utf8")).toBe(unread);
        await a.sync().catch(() => undefined);
      }
    }, spawnBudget(20_000));

    it("is not taken for that where the folder did not read before", async () => {
      const { a, b } = await behind(false);
      await a.sync();
      await b.sync();
      const [theirs, ours] = [b, a].map((m) => path.join(m.dir(), ARTIFACT_DIR, "project.json")) as [string, string];
      const good = fs.readFileSync(theirs, "utf8");
      const newer = good.replace(/("schemaVersion":\s*)\d+/, "$19999");
      fs.writeFileSync(theirs, newer);
      pushAll(b, "newer");
      await a.sync().catch(() => undefined);
      fs.writeFileSync(path.join(b.dir(), "more.md"), "more\n");
      pushAll(b, "more");
      const lock = path.join(a.dir(), ".git", "index.lock");
      const off = midway(a, "land", (real) => {
        fs.writeFileSync(lock, "");
        return real();
      });
      await a.sync().catch(() => undefined);
      off();
      fs.rmSync(lock);
      await a.sync().catch(() => undefined);
      expect(fs.readFileSync(ours, "utf8")).toBe(newer);
      fs.writeFileSync(theirs, good);
      pushAll(b, "mended");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(30_000));

    it("leaves the folder as it is while a teammate's commit would not read there", async () => {
      const { a, b } = await behind();
      const odd = path.join(b.dir(), ARTIFACT_DIR, "plugins", "\u00e9vil");
      fs.mkdirSync(odd);
      fs.writeFileSync(path.join(odd, "t.jsonl"), "{}\n");
      pushAll(b, "odd");
      const head = git(["rev-parse", "HEAD"], a.dir());
      await a.sync().catch(() => undefined);
      expect(git(["rev-parse", "HEAD"], a.dir())).toBe(head);
      expect(readArtifact(a.dir())!.tables.items.map((i) => i.title)).toEqual(["Not pushed yet"]);
      expect((await a.storage.statusFor(a.id)).state).not.toBe("synced");
      fs.rmSync(odd, { recursive: true });
      pushAll(b, "taken out");
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a).sort()).toEqual(["From the mate", "Not pushed yet"]);
    }, spawnBudget(30_000));

    it("takes in what a teammate mended of what they broke, though tickets were made here meanwhile", async () => {
      const { a, b, remote } = await behind(false);
      await a.sync();
      const file = path.join(b.dir(), items);
      const good = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, `${good}<<<<<<< ours\n`);
      pushAll(b, "broken");
      await a.sync().catch(() => undefined);
      a.ticket("Meanwhile");
      await a.sync().catch(() => undefined);
      fs.writeFileSync(file, good);
      pushAll(b, "mended");
      for (let i = 0; i < 2; i++) await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(git(["show", `main:${items}`], remote)).toContain("Meanwhile");
    }, spawnBudget(30_000));

    it.each([".Tomrade/plugins", ".tomrade/Plugins"])("takes in a teammate's commit that spells a folder in another way, without that: %s", async (odd) => {
      const { a, b } = await behind();
      const blob = git(["rev-parse", `HEAD:${items}`], b.dir());
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},${odd}/notes/zz.jsonl`], b.dir());
      git([...someone, "commit", "-q", "-m", "odd"], b.dir());
      git(["push", "-q", "origin", "HEAD:main"], b.dir());
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a).sort()).toEqual(["From the mate", "Not pushed yet"]);
    }, spawnBudget(30_000));

    it("takes in no repository a teammate has among its files", async () => {
      const { a, b } = await behind();
      const at = `${ARTIFACT_DIR}/plugins/notes/more.jsonl`;
      fs.writeFileSync(path.join(b.dir(), ".gitmodules"), `[submodule "x"]\n\tpath = ${at}\n\turl = ./x\n`);
      git(["add", ".gitmodules"], b.dir());
      git(["update-index", "--add", "--cacheinfo", `160000,${"1234567890".repeat(4)},${at}`], b.dir());
      git([...someone, "commit", "-q", "-m", "odd"], b.dir());
      git(["push", "-q", "origin", "HEAD:main"], b.dir());
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(git(["ls-files", "-s"], a.dir())).not.toMatch(/^160000/m);
      expect(titles(a).sort()).toEqual(["From the mate", "Not pushed yet"]);
    }, spawnBudget(15_000));

    it.each(["a folder", "a repository"])("keeps its manifest where a teammate has %s instead", async (what) => {
      const { a, b } = await behind();
      const file = path.join(b.dir(), ARTIFACT_DIR, "project.json");
      fs.rmSync(file);
      if (what === "a folder") {
        fs.mkdirSync(file);
        fs.writeFileSync(path.join(file, "x"), "{}\n");
        pushAll(b, "odd");
      } else {
        git(["update-index", "--cacheinfo", `160000,${"1234567890".repeat(4)},${ARTIFACT_DIR}/project.json`], b.dir());
        git([...someone, "commit", "-q", "-m", "odd"], b.dir());
        git(["push", "-q", "origin", "HEAD:main"], b.dir());
      }
      for (let i = 0; i < 2; i++) await a.sync();
      expect(readArtifact(a.dir())).not.toBeNull();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a)).toContain("Not pushed yet");
    }, spawnBudget(30_000));

    it.each([true, false])("where git had taken the manifest away, is put right too, with a commit of this machine to push: %s", async (unpushed) => {
      const { a } = await behind(unpushed);
      await cutAt(a, "land", () => fs.rmSync(path.join(a.dir(), ARTIFACT_DIR, "project.json")));
      await a.storage.reconcile(a.id).catch(() => undefined);
      await a.sync();
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
      expect(titles(a)).toContain("From the mate");
    }, spawnBudget(30_000));

    it("takes in anew what somebody threw away with git reset", async () => {
      const { a, b } = await behind();
      b.note("p7", "of b");
      await b.sync();
      await cuts["with the folder written and not committed"](a);
      git(["reset", "-q", "--hard"], a.dir());
      a.ticket("Since");
      for (const m of [a, b, a]) await m.sync();
      for (const m of [a, b]) {
        expect(titles(m).sort()).toEqual(["From the mate", "Not pushed yet", "Since"]);
        expect(m.noted()).toEqual(["p1", "of b"]);
        expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      }
    }, spawnBudget(40_000));

    it("does not hold the project up once its repository is gone", async () => {
      const { a } = await behind();
      await cuts["with the remote's news in the folder and not here yet"](a);
      fs.rmSync(path.join(a.dir(), ".git"), { recursive: true, force: true });
      a.ticket("Since");
      await a.storage.publish(a.id);
      expect(readArtifact(a.dir())!.tables.items.map((i) => i.title).sort()).toEqual(["From the mate", "Not pushed yet", "Since"]);
      await a.storage.setFolder(a.id, a.dir());
      expect((await a.storage.publish(a.id)).state).toBe("synced");
    }, spawnBudget(30_000));

    it("keeps every row of a plugin that is not here and keys them by something else than an id", async () => {
      const keyed = {
        name: "keyed",
        inject: ["db"],
        apply(ctx: Context) {
          ctx.db.migrate("keyed", [{ version: 1, up: `CREATE TABLE plugin_keyed_marks (project_id TEXT NOT NULL, slot TEXT NOT NULL, body TEXT, PRIMARY KEY (project_id, slot))` }], {
            tables: { plugin_keyed_marks: { project: "project_id", export: { order: "slot" } } }
          });
        }
      };
      const bag = await boot("owner", [notesPlugin, keyed]);
      const a = bag.on(bag.project.id);
      const mark = (slot: string, body = slot) => void a.ctx.db.for(a.id).prepare("INSERT OR REPLACE INTO plugin_keyed_marks (project_id, slot, body) VALUES (?, ?, ?)").run(a.id, slot, body);
      const marks = () => (a.ctx.db.for(a.id).prepare("SELECT body FROM plugin_keyed_marks ORDER BY slot").all() as { body: string }[]).map((r) => r.body);
      for (const slot of ["s1", "s2", "s3"]) mark(slot);
      a.note("p1");
      await a.tick("notes", "keyed");
      const remote = bareRemote();
      await bind(a, remote);
      const other = await boot("without", [notesPlugin]);
      const b = other.on(await other.ctx.storage.attachRemote("git", { remote, branch: "main" }));
      b.ticket("From b");
      mark("s1", "changed");
      mark("s4");
      await a.sync();
      await cuts["with the remote's news in the folder and not here yet"](b);
      edit(b.dir(), (state) => {
        const rows = state.plugins.keyed!.plugin_keyed_marks!;
        rows.push({ ...rows[0], slot: "s5", body: "by hand" });
      });
      await b.sync();
      await a.sync();
      expect(marks()).toEqual(["changed", "s2", "s3", "s4", "by hand"]);
      expect(titles(a)).toEqual(["From b"]);
    }, spawnBudget(40_000));

    it("sends nothing a teammate unticked meanwhile, though somebody wrote more of it into the folder", async () => {
      const a = await owner();
      const remote = bareRemote();
      await bind(a, remote);
      const bag = await boot("without", [notesPlugin]);
      const b = bag.on(await bag.ctx.storage.attachRemote("git", { remote, branch: "main" }));
      b.ticket("From b");
      await a.tick("notes");
      await cuts["on its way there, with nothing in the folder yet"](b);
      edit(b.dir(), (state) => {
        const lines = state.plugins.talk!.plugin_talk_lines!;
        lines.push({ ...lines[0], id: "c1", body: "said in the folder" });
      });
      for (let i = 0; i < 2; i++) await b.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everThere(remote)).not.toContain("said in the folder");
    }, spawnBudget(30_000));

    /** As when Tomrade was stopped with all in place, before it could tell. */
    const lateStop = (m: Awaited<ReturnType<typeof owner>>) =>
      (m.storage as unknown as { noteChanging(id: string, stands: string): void }).noteChanging(m.id, `${git(["rev-parse", "HEAD"], m.dir())} ${m.dir()}`);

    it("with all in place, takes in what somebody changed there since", async () => {
      const { a } = await behind();
      lateStop(a);
      edit(a.dir(), (state) => page(state, "by hand"));
      await a.sync();
      expect(a.noted()).toEqual(["p1", "by hand"]);
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));

    it("with all in place, leaves the conflicts of a merge somebody began since", async () => {
      const { a } = await behind();
      lateStop(a);
      const file = path.join(a.dir(), items);
      const unread = `${fs.readFileSync(file, "utf8")}<<<<<<< ours\n`;
      fs.writeFileSync(file, unread);
      git(["fetch", "-q"], a.dir());
      fs.writeFileSync(path.join(a.dir(), ".git", "MERGE_HEAD"), `${git(["rev-parse", "origin/main"], a.dir())}\n`);
      fs.writeFileSync(path.join(a.dir(), ".git", "MERGE_MODE"), "");
      await a.sync().catch(() => undefined);
      expect(fs.readFileSync(file, "utf8")).toBe(unread);
    }, spawnBudget(20_000));

    it("changes nothing where the two cannot be made one", async () => {
      const { a } = await behind();
      const inner = a.storage as unknown as { merging(): unknown };
      const spy = vi.spyOn(inner, "merging").mockImplementation(() => { throw new Error("reconcile first"); });
      const at = git(["rev-parse", "HEAD"], a.dir());
      await expect(a.sync()).rejects.toThrow("reconcile first");
      spy.mockRestore();
      expect(git(["rev-parse", "HEAD"], a.dir())).toBe(at);
      expect(git(["status", "--porcelain"], a.dir())).toBe("");
      expect(fs.existsSync(path.join(a.dir(), ".git", "MERGE_HEAD"))).toBe(false);
    }, spawnBudget(20_000));

    it("in a repository of somebody's own code, is not taken for that: a commit there says nothing of Tomrade", async () => {
      const a = await owner();
      await a.storage.setFolder(a.id, checkout());
      a.ticket("More");
      a.items.create({ title: "Labelled", projectId: a.id, boardId: a.ctx.boards.defaultFor(a.id).id, by: "human", labels: ["x"] } as never);
      const off = tornWrite(a.dir());
      await a.storage.publish(a.id).catch(() => undefined);
      off();
      expect(() => readArtifact(a.dir())).toThrow();
      const inside = () => git(["status", "--porcelain", "-uall"], a.dir()) + git(["hash-object", ...git(["ls-files", "-co", ARTIFACT_DIR], a.dir()).split("\n")], a.dir());
      const before = inside();
      await a.storage.reconcile(a.id);
      expect(inside()).toBe(before);
    }, spawnBudget(15_000));

    it("is not taken for that once somebody committed there since", async () => {
      const { a } = await behind();
      a.note("p1", "changed here");
      await cuts["with the folder half written"](a);
      const file = path.join(a.dir(), ARTIFACT_DIR, "state/items.jsonl");
      git(["-c", "user.email=o@localhost", "-c", "user.name=O", "commit", "-q", "--allow-empty", "-m", "by hand"], a.dir());
      const before = fs.readFileSync(file, "utf8");
      await a.sync().catch(() => undefined);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect((await a.storage.statusFor(a.id)).state).not.toBe("synced");
    }, spawnBudget(20_000));
  });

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

  describe("written just before its plugin is switched off", () => {
    async function two(config = {}) {
      const a = await owner("owner", config);
      const remote = bareRemote();
      await bind(a, remote);
      const b = await mate(remote);
      await b.tick("notes", "talk");
      await b.sync();
      await a.sync();
      b.ticket("From the mate");
      return { a, b, remote };
    }
    const settledOn = async ({ a, b }: Awaited<ReturnType<typeof two>>, lines: string[]) => {
      for (const m of [a, b, a]) await m.sync();
      for (const m of [a, b]) {
        expect(m.said()).toEqual(lines);
        expect((await m.storage.statusFor(m.id)).state).toBe("synced");
        expect(m.items.list({ projectId: m.id }).map((i) => i.title)).toContain("From the mate");
      }
    };

    it.each([
      ["a line", (a: Awaited<ReturnType<typeof owner>>) => a.say("a2"), ["a1", "a2", "b1"]],
      ["a change", (a: Awaited<ReturnType<typeof owner>>) => a.say("a1", "changed"), ["changed", "b1"]],
      ["a deletion", (a: Awaited<ReturnType<typeof owner>>) => void a.ctx.db.for(a.id).prepare("DELETE FROM plugin_talk_lines").run(), ["b1"]]
    ] as const)("%s is there once it is on again, and everywhere, whatever the others wrote", async (_, write, lines) => {
      const both = await two();
      const { a, b } = both;
      b.say("b1");
      await b.sync();
      write(a);
      await a.unload(talkPlugin);
      await a.sync();
      await a.load(talkPlugin);
      expect(a.said()).toEqual(lines);
      await settledOn(both, [...lines]);
    }, spawnBudget(30_000));

    it.each(["news is put in the folder", "news is merged", "news is merged, which fails", "news is merged that somebody merged by hand, which fails"])("is there though that is while %s", async (when) => {
      const both = await two();
      const { a, b, remote } = both;
      const storage = a.storage as unknown as { changing(...args: unknown[]): Promise<unknown> };
      const real = storage.changing.bind(storage);
      const leaving = async () => {
        storage.changing = real;
        a.say("a2");
        await a.unload(talkPlugin);
      };
      b.say("b1");
      await b.sync();
      if (when.includes("by hand")) {
        const work = tmp("work");
        const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
        git(["clone", "-q", remote, "."], work);
        git(["checkout", "-q", "-b", "side", "HEAD~1"], work);
        edit(work, (state) => void (state.plugins.notes!.plugin_notes_pages![0]!.body = "aside"));
        git([...someone, "commit", "-qam", "aside"], work);
        git([...someone, "merge", "-q", "-s", "ours", "-m", "by hand", "main"], work);
        git(["push", "-q", remote, "HEAD:main"], work);
      }
      if (when.startsWith("news is merged")) {
        fs.renameSync(remote, `${remote}.away`);
        a.ticket("Here");
        await a.storage.publish(a.id).catch(() => undefined);
        fs.renameSync(`${remote}.away`, remote);
      }
      storage.changing = async (...args) => {
        await leaving();
        if (when.endsWith("fails")) throw new Error("no room");
        return real(...args);
      };
      const first = a.sync();
      if (when.endsWith("fails")) {
        await expect(first).rejects.toThrow("no room");
        edit(a.dir(), (state) => void (state.plugins.notes!.plugin_notes_pages![0]!.body = "by hand"));
        fs.renameSync(remote, `${remote}.away`);
        await a.storage.publish(a.id).catch(() => undefined);
        fs.renameSync(`${remote}.away`, remote);
      } else await first;
      await b.sync();
      await a.sync();
      await a.load(talkPlugin);
      await settledOn(both, ["a1", "a2", "b1"]);
    }, spawnBudget(30_000));

    it("goes out by itself, with the plugin still off", async () => {
      const { a, b } = await two({ snapshotIdleMs: 50 });
      a.say("a2");
      await a.unload(talkPlugin);
      await vi.waitFor(() => expect(readArtifact(a.dir())!.plugins.talk!.plugin_talk_lines).toHaveLength(2), { timeout: 10_000 });
      await a.sync();
      await b.sync();
      expect(b.said()).toEqual(["a1", "a2"]);
    }, spawnBudget(30_000));

    it.each(["written out", "switched off again"])("does not go out once it was taken back and the plugin's rows were %s", async (then) => {
      const { a, remote } = await two();
      a.say("a2");
      await a.unload(talkPlugin);
      await a.load(talkPlugin);
      a.ctx.db.for(a.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a2'").run();
      if (then === "switched off again") await a.unload(talkPlugin);
      else {
        await a.storage.publish(a.id);
        // The next start, with the plugin not there: nothing says that it goes.
        (a.ctx.db as unknown as { registry: Map<string, unknown> }).registry.delete("talk");
      }
      a.ticket("Here");
      await a.sync();
      expect(everPushed(remote)).toContain("Here");
      expect(everPushed(remote)).not.toContain('"a2"');
    }, spawnBudget(30_000));

    it("stays here where the plugin is not ticked", async () => {
      const { a, remote } = await two();
      await a.tick("notes");
      a.say("a2");
      await a.unload(talkPlugin);
      await a.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      await a.load(talkPlugin);
      expect(a.said()).toEqual(["a1", "a2"]);
    }, spawnBudget(30_000));
  });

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

describe("a snapshot that lacks a file, pushed by an earlier version and joined by hand on another machine", () => {
  const someone = ["-c", "user.email=o@localhost", "-c", "user.name=O"];
  const titles = (m: Awaited<ReturnType<typeof mate>>) => m.items.list({ projectId: m.id }).map((i) => i.title).sort();

  /** b changed, added and took away, and sent a talk nobody else can have with it; a, with `plugins`, has news of its own. */
  async function apart(plugins = [talkPlugin, notesPlugin]) {
    const bag = await boot("owner", plugins);
    const a = bag.on(bag.project.id);
    a.note("p0");
    a.note("p1");
    a.ticket("First");
    await a.tick("notes");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    fs.renameSync(remote, `${remote}.away`);
    a.ticket("From a");
    a.note("pa");
    await a.storage.publish(a.id);
    b.say("b1");
    b.ticket("From b");
    b.note("pb");
    b.note("p1", "p1, by b");
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_notes_pages WHERE id = 'p0'").run();
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "talk/\n");
    await b.tick("notes", "talk");
    fs.renameSync(`${remote}.away`, remote);
    // As the earlier version did by itself.
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    return { a, b, remote };
  }

  const MERGE = ["merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"];

  /** a has the rest at once and can send it; b waits for its rule to go, and then both have all of it. */
  async function together({ a, b }: Awaited<ReturnType<typeof apart>>, talk = ["b1"]) {
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
    await expect(b.sync()).rejects.toThrow(/plugins\/talk\/.*ignores/);
    expect([titles(b), b.said()]).toEqual([["First", "From b"], ["b1"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said().sort()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"], talk]);
    }
  }

  it.each([
    ["merged, with ours where both changed", MERGE],
    ["merged, with all files as they were here", ["merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"]],
    ["merged, with theirs where both changed", ["merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"]],
    ["rebased, with ours where both changed", ["rebase", "-q", "-X", "theirs", "origin/main"]],
    ["rebased, with theirs where both changed", ["rebase", "-q", "-X", "ours", "origin/main"]]
  ])("loses nothing of either: %s", async (_, how) => {
    const both = await apart();
    // git tells a commit that was put elsewhere by its time, in seconds.
    if (how[0] === "rebase") await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, ...how], both.a.dir());
    await together(both);
  }, spawnBudget(40_000));

  it("loses nothing where somebody changed it by hand before it was joined, which is not taken for what it says", async () => {
    const both = await apart();
    const { a, remote } = both;
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    const file = path.join(work, ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").split("\n").filter((line) => !line.includes('"pb"')).join("\n"));
    git([...someone, "commit", "-q", "-a", "-m", "by hand"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    await together(both);
  }, spawnBudget(40_000));

  it("loses nothing where the one who joined it has talk of its own by then", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    await a.sync();
    a.say("a1");
    await a.tick("notes", "talk");
    await together(both, ["a1", "b1"]);
  }, spawnBudget(40_000));

  it("loses nothing where the one who joined it has never had the plugin", async () => {
    const both = await apart([notesPlugin]);
    const { a, b, remote } = both;
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b, await mate(remote, "later")]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb"]]);
      if (m !== a) expect(m.said()).toEqual(["b1"]);
    }
  }, spawnBudget(40_000));

  it.each(["is ignored no more", "is taken away"])("loses nothing where it lacks one table of a plugin and has the other, and that file %s", async (then) => {
    const pair = {
      name: "pair",
      inject: ["db"],
      apply(ctx: Context) {
        const columns = "(id TEXT PRIMARY KEY, project_id TEXT NOT NULL)";
        const kept = { project: "project_id", export: { order: "id" } };
        ctx.db.migrate("pair", [{ version: 1, up: `CREATE TABLE plugin_pair_left ${columns}; CREATE TABLE plugin_pair_right ${columns}` }], { tables: { plugin_pair_left: kept, plugin_pair_right: kept } });
      }
    };
    const { a, b, remote } = await apart();
    const rows = (m: typeof a) => ["left", "right"].map((side) => m.ctx.db.for(m.id).prepare(`SELECT id FROM plugin_pair_${side}`).all().length);
    for (const m of [a, b]) await m.load(pair);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "plugin_pair_right.jsonl\n");
    for (const side of ["left", "right"]) b.ctx.db.for(b.id).prepare(`INSERT INTO plugin_pair_${side} VALUES ('b', ?)`).run(b.id);
    b.ticket("Later");
    fs.renameSync(remote, `${remote}.away`);
    await b.tick("notes", "talk", "pair");
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), rows(a)]).toEqual([["First", "From a", "From b", "Later"], [1, 0]]);
    // An empty file would say that it was emptied.
    expect(fs.readdirSync(path.join(a.dir(), ARTIFACT_DIR, "plugins/pair"))).toEqual(["plugin_pair_left.jsonl"]);
    if (then === "is taken away") {
      for (const file of ["talk/plugin_talk_lines.jsonl", "pair/plugin_pair_right.jsonl"]) fs.rmSync(path.join(b.dir(), ARTIFACT_DIR, "plugins", file), { force: true });
      for (let i = 0; i < 2; i++) await b.sync().catch(() => undefined);
      expect([rows(b), b.said()]).toEqual([[1, 1], ["b1"]]);
    }
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    expect([a, b].map(rows)).toEqual([[1, 1], [1, 1]]);
  }, spawnBudget(40_000));

  it("takes no ticket for deleted where it lacks those", async () => {
    const { a, b } = await apart();
    git(["rm", "-q", "--cached", `${ARTIFACT_DIR}/state/items.jsonl`], b.dir());
    git([...someone, "commit", "-q", "-m", "tomrade: write"], b.dir());
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, "merge", "-q", "-s", "ours", "-m", "by hand", "origin/main"], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect(titles(a)).toEqual(["First", "From a", "From b"]);
  }, spawnBudget(30_000));

  it.each(["syncs", "merges by hand too", "syncs, with somebody else's merge on top"])("loses nothing where an earlier version passed it over and sent its own, and whoever pushed it then %s", async (then) => {
    const both = await apart();
    const { a, b } = both;
    const first = (m: typeof a) => m.items.list({ projectId: m.id }).find((i) => i.title.startsWith("First"))!;
    b.items.update(b.id, first(b).id, { priority: 3 }, "human");
    fs.renameSync(both.remote, `${both.remote}.away`);
    await b.storage.publish(b.id);
    fs.renameSync(`${both.remote}.away`, both.remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    const earlier = vi.spyOn(a.storage as unknown as { partAt(): Promise<null> }, "partAt").mockResolvedValue(null);
    a.items.update(a.id, first(a).id, { body: "By a" }, "human");
    await a.storage.publish(a.id).catch(() => undefined);
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.noted()]).toEqual([["First", "From a"], ["p0", "p1", "pa"]]);
    earlier.mockRestore();
    const more = then.includes("somebody else") ? ["pc"] : [];
    if (more.length) {
      const work = fs.mkdtempSync(path.join(root, "work-"));
      git(["clone", "-q", both.remote, "."], work);
      git(["checkout", "-q", "-b", "side", git(["rev-list", "--max-parents=0", "HEAD"], work)], work);
      edit(work, (state) => void state.plugins.notes!.plugin_notes_pages!.push({ ...state.plugins.notes!.plugin_notes_pages![0], id: "pc", body: "pc" }));
      git([...someone, "commit", "-q", "-a", "-m", "tomrade: write"], work);
      git([...someone, "merge", "-q", "-X", "ours", "-m", "by hand", "origin/main"], work);
      git(["push", "-q", "origin", "HEAD:main"], work);
    }
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    if (then.includes("by hand too")) {
      fs.renameSync(both.remote, `${both.remote}.away`);
      await b.storage.publish(b.id);
      fs.renameSync(`${both.remote}.away`, both.remote);
      git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], b.dir());
      git([...someone, "merge", "-q", "-X", "theirs", "-m", "by hand", "origin/main"], b.dir());
    }
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) {
      expect((await m.storage.statusFor(m.id)).state).toBe("synced");
      expect([titles(m), m.noted(), m.said()]).toEqual([["First", "From a", "From b"], ["p1, by b", "pa", "pb", ...more], ["b1"]]);
      expect(first(m)).toMatchObject({ priority: 3, body: "By a" });
    }
  }, spawnBudget(40_000));

  it("keeps what was changed and taken away in a file that was there before and is the one it lacks", async () => {
    const { a, b, remote } = await apart();
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    b.say("b2");
    await b.sync();
    await a.tick("notes", "talk");
    for (const m of [a, b]) await m.sync();
    expect(a.said()).toEqual(["b1", "b2"]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "talk/\n");
    git(["rm", "-r", "-q", "--cached", `${ARTIFACT_DIR}/plugins/talk`], b.dir());
    fs.renameSync(remote, `${remote}.away`);
    a.note("p2");
    await a.storage.publish(a.id);
    b.say("b1", "b1, again");
    b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'b2'").run();
    b.ticket("Later");
    await b.storage.publish(b.id);
    fs.renameSync(`${remote}.away`, remote);
    git(["push", "-q", "origin", "HEAD:main"], b.dir());
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect([titles(a), a.said()]).toEqual([["First", "From a", "From b", "Later"], ["b1", "b2"]]);
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect(m.said()).toEqual(["b1, again"]);
  }, spawnBudget(40_000));

  it("keeps what whoever pushed it has changed since", async () => {
    const { a, b } = await apart();
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    b.note("pb", "pb, later");
    fs.writeFileSync(path.join(b.dir(), ".git", "info", "exclude"), "");
    for (const m of [b, a, b, a]) await m.sync();
    for (const m of [a, b]) expect(m.noted()).toEqual(["p1, by b", "pa", "pb, later"]);
  }, spawnBudget(40_000));

  it("is taken in by one who did nothing by hand, and is whole again for all once that one has sent its own", async () => {
    const both = await apart();
    await both.a.sync();
    expect((await mate(both.remote, "later")).noted()).toEqual(["p1, by b", "pa", "pb"]);
    await together(both);
  }, spawnBudget(40_000));

  it("is not taken for what it says where somebody made it anew with other files", async () => {
    const { a, remote } = await apart();
    const work = fs.mkdtempSync(path.join(root, "work-"));
    git(["clone", "-q", remote, "."], work);
    const file = path.join(work, ARTIFACT_DIR, "plugins/notes/plugin_notes_pages.jsonl");
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    fs.writeFileSync(file, `${[...lines, lines[0]!.replace(/"id":"[^"]*"/, '"id":"twice"')].join("\n")}\n`);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    git([...someone, "commit", "-q", "-a", "--amend", "--no-edit"], work);
    git(["push", "-q", "--force", "origin", "HEAD:main"], work);
    git(["fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main"], a.dir());
    git([...someone, ...MERGE], a.dir());
    for (let i = 0; i < 2; i++) await a.sync();
    expect(a.noted()).toEqual(["p0", "p1", "pa"]);
  }, spawnBudget(30_000));

  it("loses nothing where the one who joined it took the snapshot away and chose the folder again", async () => {
    const both = await apart();
    const { a } = both;
    git([...someone, ...MERGE], a.dir());
    fs.rmSync(path.join(a.dir(), ARTIFACT_DIR), { recursive: true });
    await a.storage.setFolder(a.id, a.dir());
    await together(both);
  }, spawnBudget(40_000));
});
