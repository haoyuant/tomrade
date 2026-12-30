/**
 * What travels is what people ticked. Whichever machine, folder or repository
 * an older list comes back from, the last word a person gave stands, and what
 * is `private` leaves a machine only once somebody ticked it there.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Context } from "cordis";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, Storage, digestState, readArtifact, writeArtifact, type ProjectState } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";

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

const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

async function boot(device: string, plugins = [talkPlugin, notesPlugin]) {
  const bag = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, plugins: [[Storage, QUIET], storageGit, ...plugins] });
  await settle();
  await bag.ctx.storage.ready;
  const on = (id: string) => {
    const { storage } = bag.ctx;
    const db = () => bag.ctx.db.for(id);
    const rows = (name: string) => () => (db().prepare(`SELECT body FROM ${name} ORDER BY id`).all() as { body: string }[]).map((r) => r.body);
    const put = (name: string) => (line: string, body = line) => void db().prepare(`INSERT OR REPLACE INTO ${name} (id, project_id, body) VALUES (?, ?, ?)`).run(line, id, body);
    return {
      ...bag,
      id,
      storage,
      dir: () => storage.entry(id)!.dir!,
      say: put("plugin_talk_lines"),
      said: rows("plugin_talk_lines"),
      note: put("plugin_notes_pages"),
      ticked: async () => (await storage.info(id)).exports,
      ticket: (title: string) => bag.items.create({ title, projectId: id, boardId: bag.ctx.boards.defaultFor(id).id, by: "human" }),
      sync: () => storage.sync(id),
      tick: (...namespaces: string[]) => storage.setExports(id, namespaces)
    };
  };
  return { ...bag, on };
}

/** A machine whose project carries both, with a line and a page in it. */
async function owner(device = "owner") {
  const bag = await boot(device);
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
  });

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
    await b.ctx.plugin(talkPlugin);
    await settle();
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
    await b.ctx.plugin(notesPlugin);
    await settle();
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
