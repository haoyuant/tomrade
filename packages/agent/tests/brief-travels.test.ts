/**
 * The brief describes the project and conversations are somebody's own, so each travels, or stays, by a tick of its
 * own; a Tomrade from before the two were parted still finds the brief where it knows it, and loses none.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { z } from "zod";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, Storage, digestState, readArtifact, writeArtifact, type RemoteVisibility } from "@tomradex/storage";
import storageGit, { createRemoteProvider } from "@tomradex/storage-git";
import { BRIEF as NAMESPACE, BRIEF_MIGRATIONS, BRIEF_TABLES, BriefStore } from "@tomradex/memory";
import { MIGRATIONS, TABLES } from "../src/store.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-brief-travels-"));
afterAll(async () => {
  await disposeFresh();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
let n = 0;
const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();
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

/** The conversations' and the brief's tables, as they are declared now: the memory plugin is there before the agent's. */
const now = {
  name: "agent-now",
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate(NAMESPACE, BRIEF_MIGRATIONS, { tables: BRIEF_TABLES });
    ctx.db.migrate("agent", MIGRATIONS, { tables: TABLES });
  }
};
/** As it declared them while the brief was one of the conversations' tables. */
const before = {
  name: "agent-before",
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate("agent", MIGRATIONS, { tables: { ...TABLES, plugin_agent_briefs: { project: "project_id", export: { order: "project_id" } } } });
  }
};

const host = { visibility: "public" as RemoteVisibility, asked: null as (() => void) | null };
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
          host.asked?.();
          return host.visibility;
        }
      })
    );
  }
};
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, visibilityMs: 0 };

async function boot(device: string, first: typeof now | null = now) {
  const bag = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, plugins: [[Storage, QUIET], storageGit, hosted] });
  let loaded = first && ((await bag.ctx.plugin(first)) as unknown as { dispose(): Promise<void> });
  await settle();
  await bag.ctx.storage.ready;
  const on = (id: string) => {
    const { storage } = bag.ctx;
    const store = new BriefStore((projectId) => bag.ctx.db.for(projectId));
    const db = () => bag.ctx.db.for(id);
    return {
      ...bag,
      id,
      storage,
      dir: () => storage.entry(id)!.dir!,
      say: (title: string) => void db().prepare("INSERT INTO plugin_agent_threads (id, project_id, title, engine, created_at, updated_at) VALUES (?, ?, ?, 'claude-code', 1, 1)").run(title, id, title),
      said: () => (db().prepare("SELECT title FROM plugin_agent_threads ORDER BY id").all() as { title: string }[]).map((r) => r.title),
      brief: () => store.text(id)?.body ?? null,
      setBrief: (body: string) => store.settle(id, body),
      oldBrief: (body: string, at = Date.now()) => void db().prepare("INSERT OR REPLACE INTO plugin_agent_briefs (project_id, body, updated_at) VALUES (?, ?, ?)").run(id, body, at),
      ticked: async () => (await storage.info(id)).exports,
      tick: (...namespaces: string[]) => storage.setExports(id, namespaces),
      sync: () => storage.sync(id),
      previous: () => store.text(id)?.previous ?? null,
      /** The plugin is switched off; `upgrade` has it on again, in this version of Tomrade. */
      off: async () => {
        await loaded?.dispose();
        loaded = null;
        await settle();
      },
      upgrade: async () => {
        await loaded?.dispose();
        await settle();
        loaded = (await bag.ctx.plugin(now)) as unknown as { dispose(): Promise<void> };
        await settle();
      }
    };
  };
  return { ...bag, on };
}
type Machine = ReturnType<Awaited<ReturnType<typeof boot>>["on"]>;

/** A machine with a project made now, a conversation and a brief in it. */
async function owner(device = "owner") {
  const bag = await boot(device);
  const m = bag.on(bag.ctx.projects.create({ name: "Shop" }).id);
  await m.storage.publish(m.id);
  m.say("a secret plan");
  m.setBrief("Shop: sells tea.");
  return m;
}
/** One whose project was there before the brief had a tick of its own. */
async function earlier(chats: boolean) {
  const bag = await boot("earlier", before);
  const m = bag.on(bag.ctx.projects.create({ name: "Shop" }).id);
  await m.storage.publish(m.id);
  m.say("a secret plan");
  m.oldBrief("Shop: sells tea.");
  if (chats) await m.tick("agent");
  await m.storage.publish(m.id);
  return m;
}
const bind = (m: Machine, remote: string, provider = "git") => m.storage.bind(m.id, provider, { remote, branch: "main" });
async function mate(remote: string, first: typeof now | null = now) {
  const bag = await boot("mate", first);
  return bag.on(await bag.ctx.storage.attachRemote("git", { remote, branch: "main" }));
}

const BRIEF = "brief/plugin_brief_texts.jsonl";
/** What is known of its parts goes, or stays, with it. */
const MARKS = "brief/plugin_brief_marks.jsonl";
const OLD = "agent/plugin_agent_briefs.jsonl";
const plugins = `${ARTIFACT_DIR}/plugins/`;
/** Rules and decisions go wherever the project does; nobody is asked about them. */
const asked = (file: string) => !file.startsWith("memory/");
const pushed = (remote: string) => git(["ls-tree", "-r", "--name-only", "main", plugins], remote).split("\n").filter(Boolean).map((f) => f.slice(plugins.length)).filter(asked);
const everPushed = (remote: string) => git(["log", "-p", "--all"], remote);
const inFolder = (dir: string) => (fs.existsSync(path.join(dir, plugins)) ? (fs.readdirSync(path.join(dir, plugins), { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl") && asked(f)).sort() : []);
const rowsAt = (dir: string, file: string) => fs.readFileSync(path.join(dir, plugins, file), "utf8").split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { body: string }).body);

/** What a Tomrade from before the change leaves in a folder: no ticks, the brief written only where it knows it. */
function byAnEarlierTomrade(dir: string, change: (state: NonNullable<ReturnType<typeof readArtifact>>) => void) {
  const state = readArtifact(dir)!;
  delete state.manifest.ticks;
  change(state);
  state.manifest.snapshot = { ...state.manifest.snapshot!, at: Date.now(), digest: digestState(state) };
  writeArtifact(dir, state);
}

describe("the brief of a new project", () => {
  it("travels without any conversation, and is there on another machine", async () => {
    const a = await owner();
    expect(await a.ticked()).toEqual(["brief"]);
    const remote = bareRemote();
    await bind(a, remote);
    expect(pushed(remote)).toEqual([MARKS, BRIEF]);
    expect(everPushed(remote)).not.toContain("a secret plan");
    const b = await mate(remote);
    expect(b.brief()).toBe("Shop: sells tea.");
    expect(await b.ticked()).toEqual(["brief"]);
    b.say("the mate's own talk");
    b.setBrief("Shop: sells tea and cups.");
    await b.sync();
    await a.sync();
    expect(a.brief()).toBe("Shop: sells tea and cups.");
    expect(everPushed(remote)).not.toMatch(/a secret plan|own talk/);
  }, spawnBudget(20_000));

  it("stays here while the conversations travel, in no file of theirs either", async () => {
    const a = await owner();
    await a.tick("agent");
    const remote = bareRemote();
    await bind(a, remote);
    expect(await a.ticked()).toEqual(["agent"]);
    expect(everPushed(remote)).toContain("a secret plan");
    expect(everPushed(remote)).not.toContain("sells tea");
    expect(a.brief()).toBe("Shop: sells tea.");
  }, spawnBudget(20_000));

  it("does not go to a public repository, nor on to one that turns public", async () => {
    host.visibility = "public";
    const a = await owner();
    const open = bareRemote();
    await bind(a, open, "hosted");
    expect(everPushed(open)).not.toContain("sells tea");
    expect((await a.tick("brief")).exports).toEqual([]);

    host.visibility = "private";
    const b = await owner("other");
    const remote = bareRemote();
    await bind(b, remote, "hosted");
    expect(pushed(remote)).toEqual([MARKS, BRIEF]);
    host.visibility = "public";
    b.setBrief("Shop: written since.");
    await b.sync();
    expect(pushed(remote)).toEqual([]);
    expect(everPushed(remote)).not.toContain("written since");
    expect(b.brief()).toBe("Shop: written since.");
  }, spawnBudget(20_000));
});

describe("a project from before", () => {
  it("whose conversations travelled goes on carrying its brief", async () => {
    const a = await earlier(true);
    expect(inFolder(a.dir())).toContain(OLD);
    expect(inFolder(a.dir())).not.toContain(BRIEF);
    await a.upgrade();
    expect(a.brief()).toBe("Shop: sells tea.");
    expect(await a.ticked()).toEqual(["agent", "brief"]);
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: sells tea."]);
    expect(rowsAt(a.dir(), OLD)).toEqual(["Shop: sells tea."]);
    a.setBrief("Shop: sells cups.");
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), OLD)).toEqual(["Shop: sells cups."]);
    // Without the brief the conversations go alone, and the other way round.
    await a.tick("agent");
    expect(inFolder(a.dir()).filter((f) => f === OLD || f === BRIEF)).toEqual([]);
    await a.tick("brief");
    expect(inFolder(a.dir())).toEqual([MARKS, BRIEF]);
  });

  it("has its brief taken out of the folder when it is unticked right after the upgrade", async () => {
    const a = await earlier(true);
    await a.upgrade();
    await a.tick("agent");
    expect(inFolder(a.dir()).filter((f) => f === OLD || f === BRIEF)).toEqual([]);
    expect(a.brief()).toBe("Shop: sells tea.");
  });

  it("whose conversations stayed here keeps its brief here too, until somebody ticks it", async () => {
    const a = await earlier(false);
    await a.upgrade();
    expect(a.brief()).toBe("Shop: sells tea.");
    expect(await a.ticked()).toEqual([]);
    const remote = bareRemote();
    await bind(a, remote);
    a.setBrief("Shop: sells cups.");
    await a.sync();
    expect(everPushed(remote)).not.toContain("sells");
    // Nor is it taken along by the conversations, on any machine.
    await a.tick("agent");
    await a.sync();
    expect(everPushed(remote)).not.toContain("sells");
    const b = await mate(remote);
    expect(await b.ticked()).toEqual([]);
    await a.tick("agent", "brief");
    await b.sync();
    expect(b.brief()).toBe("Shop: sells cups.");
  }, spawnBudget(20_000));

  it("opened from what an earlier Tomrade pushed brings its brief, and its conversations wait to be ticked", async () => {
    const a = await earlier(true);
    const remote = bareRemote();
    await bind(a, remote);
    expect(pushed(remote)).not.toContain(BRIEF);
    const b = await mate(remote);
    expect(b.brief()).toBe("Shop: sells tea.");
    expect(await b.ticked()).toEqual(["brief"]);
    expect((await b.storage.info(b.id)).awaiting).toEqual(["agent"]);
  }, spawnBudget(20_000));

  it("does not lose a brief changed just before the upgrade to the copy already published", async () => {
    const a = await earlier(true);
    a.oldBrief("Shop: changed last.", Date.now() + 1_000);
    await a.upgrade();
    await a.storage.refresh(a.id);
    expect(a.brief()).toBe("Shop: changed last.");
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: changed last."]);
  });
});

describe("an earlier Tomrade on the same project", () => {
  it("has its change of the brief taken in, and does not untick what it does not know", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    expect(rowsAt(a.dir(), OLD)).toEqual(["Shop: sells tea."]);
    byAnEarlierTomrade(a.dir(), (state) => {
      state.manifest.exports = ["agent"];
      const [row] = state.plugins.agent!.plugin_agent_briefs!;
      state.plugins.agent!.plugin_agent_briefs = [{ ...row, body: "Shop: from the earlier one.", updated_at: Date.now() + 1_000 }];
    });
    await a.storage.refresh(a.id);
    expect(a.brief()).toBe("Shop: from the earlier one.");
    expect(await a.ticked()).toEqual(["agent", "brief"]);
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: from the earlier one."]);
  });

  it("does not bring back a brief that was unticked; its own copy is left alone until it knows better", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    const row = readArtifact(a.dir())!.plugins.brief!.plugin_brief_texts![0]!;
    await a.tick("agent");
    byAnEarlierTomrade(a.dir(), (state) => {
      state.plugins.agent!.plugin_agent_briefs = [{ ...row, body: "Shop: written by the earlier one." }];
    });
    await a.storage.refresh(a.id);
    expect(a.brief()).toBe("Shop: sells tea.");
    expect(await a.ticked()).toEqual(["agent"]);
    // Taken out, it would be written there again, by turns and for ever.
    const manifest = path.join(a.dir(), ARTIFACT_DIR, "project.json");
    const left = fs.readFileSync(manifest, "utf8");
    a.setBrief("Shop: not for them.");
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), OLD)).toEqual(["Shop: written by the earlier one."]);
    expect(inFolder(a.dir())).not.toContain(BRIEF);
    expect(fs.readFileSync(manifest, "utf8")).toBe(left);
    // Once that machine runs this version it writes both, and hears that the brief was unticked.
    byAnEarlierTomrade(a.dir(), (state) => {
      state.manifest.exports = ["agent", "brief"];
      state.plugins.brief = { plugin_brief_texts: state.plugins.agent!.plugin_agent_briefs! };
    });
    await a.storage.refresh(a.id);
    await a.storage.publish(a.id);
    expect(await a.ticked()).toEqual(["agent"]);
    expect(inFolder(a.dir()).filter((f) => f === OLD || f === BRIEF)).toEqual([]);
    expect(a.brief()).toBe("Shop: not for them.");
  });

  it("the project's brief stands over one kept here, which is not sent out", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    // Its conversations go, which a copy for earlier Tomrades goes along with.
    await b.tick("agent");
    await b.sync();
    await a.sync();
    a.setBrief("Shop: the team's.");
    // The later of the two, all the same.
    await new Promise((resolve) => setTimeout(resolve, 5));
    b.setBrief("the mate's private notes");
    b.items.create({ title: "Not sent yet", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
    await a.tick("brief");
    await a.sync();
    await b.sync();
    await a.sync();
    expect(b.brief()).toBe("Shop: the team's.");
    expect(b.previous()).toBe("the mate's private notes");
    expect(a.brief()).toBe("Shop: the team's.");
    expect(everPushed(remote)).not.toContain("private notes");
  }, spawnBudget(20_000));
});

/** A text that is in no commit of a remote, and in none of a folder's plugin files. */
const nowhere = (text: string, remote: string, dir: string) => {
  expect(everPushed(remote)).not.toContain(text);
  for (const file of inFolder(dir)) expect(fs.readFileSync(path.join(dir, plugins, file), "utf8")).not.toContain(text);
};

describe("what a person did not agree to send", () => {
  it("is not in the brief that is sent: what was taken out of it before stays here, to go back to", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    a.setBrief("Shop: the password is tea.");
    a.setBrief("Shop: clean.");
    const remote = bareRemote();
    await bind(a, remote);
    expect(everPushed(remote)).toContain("Shop: clean.");
    nowhere("the password", remote, a.dir());
    expect(a.previous()).toBe("Shop: the password is tea.");
    a.setBrief(a.previous()!);
    expect([a.brief(), a.previous()]).toEqual(["Shop: the password is tea.", "Shop: clean."]);
  }, spawnBudget(20_000));

  it("waits here when a teammate without a brief ticks it, until it is ticked here or the project has one", async () => {
    const bag = await boot("empty");
    const a = bag.on(bag.ctx.projects.create({ name: "Shop" }).id);
    await a.storage.publish(a.id);
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick();
    await b.sync();
    b.setBrief("the mate's private notes");
    await a.sync();
    await a.tick("brief");
    await a.sync();
    await b.sync();
    await b.sync();
    expect((await b.storage.info(b.id)).awaiting).toEqual(["brief"]);
    nowhere("private notes", remote, b.dir());
    // Nor is it ticked by having been in a code repository meanwhile.
    await b.storage.setFolder(b.id, checkout());
    await b.storage.setFolder(b.id, tmp("next"));
    expect(await b.ticked()).toEqual([]);
    expect(inFolder(b.dir())).toEqual([]);
    expect(b.brief()).toBe("the mate's private notes");
  }, spawnBudget(20_000));

  it("is ticked by nobody on a machine that opens a project without one", async () => {
    const bag = await boot("empty");
    const a = bag.on(bag.ctx.projects.create({ name: "Shop" }).id);
    await a.storage.publish(a.id);
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    expect([await b.ticked(), (await b.storage.info(b.id)).awaiting]).toEqual([[], ["brief"]]);
    b.setBrief("the mate's private notes");
    await b.sync();
    nowhere("private notes", remote, b.dir());
    await b.tick("brief");
    await b.sync();
    await a.sync();
    expect(a.brief()).toBe("the mate's private notes");
  }, spawnBudget(20_000));

  it("is not written into somebody's code because the project there lists it", async () => {
    const a = await owner();
    const code = checkout();
    fs.cpSync(path.join(a.dir(), ARTIFACT_DIR), path.join(code, ARTIFACT_DIR), { recursive: true });
    byAnEarlierTomrade(code, (state) => void (state.plugins = {}));
    const bag = await boot("reader");
    const b = bag.on(await bag.ctx.storage.attach(code));
    b.setBrief("written from a private talk");
    b.items.create({ title: "A change", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
    await b.storage.publish(b.id);
    expect(b.storage.entry(b.id)!.git).toBe("shared");
    expect((await b.storage.info(b.id)).awaiting).toEqual(["brief"]);
    expect(inFolder(code)).toEqual([]);
    await b.tick("brief");
    expect(rowsAt(code, BRIEF)).toEqual(["written from a private talk"]);
  }, spawnBudget(20_000));

  it("does not go to a public repository from a machine where the plugin is off", async () => {
    host.visibility = "private";
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote, "hosted");
    const bag = await boot("without", null);
    const b = bag.on(await bag.ctx.storage.attachRemote("hosted", { remote, branch: "main" }));
    host.visibility = "public";
    const open = bareRemote();
    await expect(bind(b, open, "hosted")).rejects.toThrow(/agent/);
    expect(everPushed(open)).toBe("");
    // The one it has turning public is not asked first.
    await b.sync();
    expect(pushed(remote)).toEqual([]);
    await a.sync();
    expect(a.brief()).toBe("Shop: sells tea.");
  }, spawnBudget(20_000));
});

/** B opened a project of A's without a brief and wrote one of its own, which waits; its conversations travel. */
async function waiting() {
  const bag = await boot("empty");
  const a = bag.on(bag.ctx.projects.create({ name: "Shop" }).id);
  await a.storage.publish(a.id);
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  await b.tick("agent");
  await b.sync();
  b.setBrief("the mate's private notes");
  await a.sync();
  await a.tick("brief");
  await a.sync();
  await b.sync();
  expect((await b.storage.info(b.id)).awaiting).toEqual(["brief"]);
  return { a, b, remote };
}

describe("a brief that waits here", () => {
  it("is not sent once the project has one, though it is the later and the plugin was off meanwhile", async () => {
    const { a, b, remote } = await waiting();
    await b.off();
    a.setBrief("Shop: the team's.");
    b.ctx.db.for(b.id).prepare("UPDATE plugin_brief_texts SET updated_at = ?").run(Date.now() + 60_000);
    await a.sync();
    await b.sync();
    await b.upgrade();
    await b.sync();
    expect([b.brief(), b.previous()]).toEqual(["Shop: the team's.", "the mate's private notes"]);
    nowhere("private notes", remote, b.dir());
  }, spawnBudget(20_000));

  it("does not join for a row of some other project", async () => {
    const { b, remote } = await waiting();
    byAnEarlierTomrade(b.dir(), (state) => void (state.plugins.brief = { plugin_brief_texts: [{ project_id: "another", body: "x", updated_at: 1 }] }));
    await b.storage.refresh(b.id);
    await b.sync();
    expect(await b.ticked()).toEqual(["agent"]);
    nowhere("private notes", remote, b.dir());
  }, spawnBudget(20_000));
});

describe("where the brief waits", () => {
  it("ticking only the conversations is no word on it: it goes on travelling elsewhere", async () => {
    const { a, b, remote } = await waiting();
    expect(b.storage.entry(b.id)!.ticks.brief).toBeUndefined();
    await a.sync();
    expect(await a.ticked()).toEqual(["brief"]);
    a.setBrief("Shop: the team's.");
    // Not read by B yet: neither tick nor untick of its conversations takes it from the project.
    await a.sync();
    await b.storage.setExports(b.id, [], ["agent"]);
    await b.storage.setExports(b.id, ["agent"], []);
    await b.sync();
    await a.sync();
    expect([a.brief(), b.brief()]).toEqual(["Shop: the team's.", "Shop: the team's."]);
    expect(pushed(remote)).toContain(BRIEF);
  }, spawnBudget(20_000));

  it("nor is ticking them in somebody's code, where the brief is held back", async () => {
    const a = await owner();
    const first = a.dir();
    await a.storage.setFolder(a.id, checkout());
    expect(await a.ticked()).toEqual([]);
    await a.storage.setExports(a.id, ["agent"], []);
    expect(a.storage.entry(a.id)!.ticks.brief).toBeUndefined();
    expect(inFolder(a.dir())).not.toContain(BRIEF);
    // The conversations were ticked for the code only; the brief goes on where it travelled.
    await a.storage.setFolder(a.id, first);
    expect(await a.ticked()).toEqual(["brief"]);
  }, spawnBudget(20_000));

  it.each(["pulled", "merged", "rebuilt", "read with the plugin off"])("one that was emptied (%s) neither starts it nor takes the place of the one here", async (how) => {
    const { a, b, remote } = await waiting();
    a.setBrief("Shop: the team's.");
    a.setBrief("");
    await a.sync();
    if (how === "merged") {
      b.items.create({ title: "Not sent yet", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
      await b.storage.publish(b.id);
    }
    if (how === "rebuilt") {
      git(["pull", "-q", "origin", "main"], b.dir());
      await b.storage.rebuild(b.id);
    }
    if (how === "read with the plugin off") await b.off();
    await b.sync();
    if (how === "read with the plugin off") await b.upgrade();
    await b.sync();
    expect([b.brief(), await b.ticked(), (await b.storage.info(b.id)).awaiting]).toEqual(["the mate's private notes", ["agent"], ["brief"]]);
    b.setBrief("more private notes");
    await b.sync();
    nowhere("private notes", remote, b.dir());
    // The person's own word sends it.
    await b.tick("agent", "brief");
    await b.sync();
    await a.sync();
    expect(a.brief()).toBe("more private notes");
  }, spawnBudget(30_000));

  it("emptying it where it travels empties it for everybody it travels with", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    a.setBrief("");
    await a.sync();
    await b.sync();
    expect([b.brief() || "", b.previous(), await b.ticked()]).toEqual(["", "Shop: sells tea.", ["brief"]]);
  }, spawnBudget(20_000));
});

describe("a rebuild of the cache", () => {
  const TEAMS = "Shop: the team's.";
  /** As `waiting`, with the project's own brief come into the folder and not read yet. */
  async function unread() {
    const all = await waiting();
    all.a.setBrief(TEAMS);
    await all.a.sync();
    git(["pull", "-q", "origin", "main"], all.b.dir());
    return all;
  }

  it("does not send a brief that waits", async () => {
    const { b, remote } = await waiting();
    await b.storage.rebuild(b.id);
    expect(await b.ticked()).toEqual(["agent"]);
    expect((await b.storage.info(b.id)).awaiting).toEqual(["brief"]);
    await b.storage.publish(b.id);
    await b.sync();
    expect(b.brief()).toBe("the mate's private notes");
    nowhere("private notes", remote, b.dir());
  }, spawnBudget(20_000));

  it("takes in the project's where there is one by now", async () => {
    const { b, remote } = await unread();
    await b.storage.rebuild(b.id);
    expect([b.brief(), b.previous(), await b.ticked()]).toEqual([TEAMS, "the mate's private notes", ["agent", "brief"]]);
    await b.sync();
    nowhere("private notes", remote, b.dir());
  }, spawnBudget(20_000));

  it("that fails leaves it waiting", async () => {
    const { b, remote } = await unread();
    const saving = vi.spyOn(b.storage as unknown as { savePublished(): void }, "savePublished").mockImplementationOnce(() => {
      throw new Error("no room");
    });
    await expect(b.storage.rebuild(b.id)).rejects.toThrow("no room");
    saving.mockRestore();
    expect([b.brief(), await b.ticked()]).toEqual(["the mate's private notes", ["agent"]]);
    await b.sync();
    expect([b.brief(), b.previous()]).toEqual([TEAMS, "the mate's private notes"]);
    nowhere("private notes", remote, b.dir());
  }, spawnBudget(20_000));

  it("leaves one that was unticked as it is here, whatever the folder holds", async () => {
    const a = await owner();
    await a.tick("agent");
    byAnEarlierTomrade(a.dir(), (state) => void (state.plugins.brief = { plugin_brief_texts: [{ project_id: a.id, body: "Shop: somebody's.", updated_at: Date.now() + 60_000 }] }));
    await a.storage.rebuild(a.id);
    expect([a.brief(), await a.ticked()]).toEqual(["Shop: sells tea.", ["agent"]]);
  });

  it("has what only the old cache held written out", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    // As after a stop before it was written: no write of it is waiting its turn.
    a.ctx.db.for(a.id).prepare("UPDATE plugin_brief_texts SET body = ?").run("Shop: not written yet.");
    const schedule = vi.spyOn(a.storage as unknown as { schedule(id: string): void }, "schedule");
    await a.storage.rebuild(a.id);
    expect(schedule).toHaveBeenCalledWith(a.id);
    await a.storage.flushAll();
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: not written yet."]);
  });

  it("names the brief alone when that cannot be read", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    a.ctx.db.for(a.id).exec("DROP TABLE plugin_brief_texts; CREATE VIEW plugin_brief_texts AS SELECT 1 AS rowid, project_id, abs(-9223372036854775807 - 1) AS body, 1 AS updated_at FROM plugin_agent_threads");
    const { unkept } = await a.storage.rebuild(a.id);
    expect(unkept?.plugins).toEqual(["brief"]);
    expect(a.brief()).toBe("Shop: sells tea.");
  });
});

/** However the brief comes to travel by itself, the project's stands and what was written here meanwhile stays here, to be had back. */
describe("a brief written here while it waited is not sent over the project's own", () => {
  const TEAMS = "Shop: the team's.";
  async function stands(b: Machine, a: Machine, remote: string) {
    expect([b.brief(), b.previous(), await b.ticked()]).toEqual([TEAMS, "the mate's private notes", expect.arrayContaining(["brief"])]);
    if (!b.storage.entry(b.id)!.remote) await bind(b, remote);
    await b.sync();
    await a.sync();
    expect(a.brief()).toBe(TEAMS);
    nowhere("private notes", remote, b.dir());
  }
  /** The project's repository, cloned by a person and opened as their own folder, where its brief waits. */
  async function cloned() {
    const a = await owner();
    a.setBrief(TEAMS);
    const remote = bareRemote();
    await bind(a, remote);
    const clone = tmp("clone");
    git(["clone", "-q", remote, clone], root);
    const bag = await boot("claimer");
    const b = bag.on(await bag.ctx.storage.attach(clone));
    b.setBrief("the mate's private notes");
    return { a, b, remote };
  }

  it("on a pull", async () => {
    const { a, b, remote } = await waiting();
    a.setBrief(TEAMS);
    await a.sync();
    await b.sync();
    await stands(b, a, remote);
  }, spawnBudget(20_000));

  it("on a merge with other work not sent yet", async () => {
    const { a, b, remote } = await waiting();
    a.setBrief(TEAMS);
    await a.sync();
    b.items.create({ title: "Not sent yet", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
    await b.storage.publish(b.id);
    await b.sync();
    await stands(b, a, remote);
  }, spawnBudget(20_000));

  it("on claiming the repository", async () => {
    const { a, b, remote } = await cloned();
    await b.storage.claim(b.id);
    await stands(b, a, remote);
  }, spawnBudget(20_000));

  it("on claiming it with the conversations travelling too", async () => {
    const { a, b, remote } = await cloned();
    await a.tick("agent", "brief");
    await a.sync();
    git(["pull", "-q"], b.dir());
    await b.storage.refresh(b.id);
    await b.storage.claim(b.id);
    await stands(b, a, remote);
  }, spawnBudget(20_000));

  it("on opening it, while its host is asked who can read it", async () => {
    host.visibility = "private";
    const a = await owner();
    a.setBrief(TEAMS);
    const remote = bareRemote();
    await bind(a, remote, "hosted");
    const bag = await boot("opener");
    const b = bag.on(a.id);
    host.asked = () => {
      if (!b.storage.entry(a.id)) return;
      host.asked = null;
      b.setBrief("the mate's private notes");
    };
    await bag.ctx.storage.attachRemote("hosted", { remote, branch: "main" });
    expect(host.asked).toBe(null);
    await stands(b, a, remote);
  }, spawnBudget(20_000));

  it("nor when the folder's two copies disagree about whose it is", async () => {
    const { b, remote } = await waiting();
    await b.tick();
    byAnEarlierTomrade(b.dir(), (state) => {
      state.manifest.exports = ["agent", "brief"];
      state.plugins.brief = { plugin_brief_texts: [{ project_id: "another", body: "x", updated_at: 1 }] };
      state.plugins.agent = { ...state.plugins.agent, plugin_agent_briefs: [{ project_id: b.id, body: TEAMS, previous_body: null, updated_at: Date.now() }] };
    });
    await b.storage.refresh(b.id);
    await b.sync();
    nowhere("private notes", remote, b.dir());
    expect([b.brief(), b.previous()]).toEqual([TEAMS, "the mate's private notes"]);
  }, spawnBudget(20_000));
});

it("a public repository opened and left at once gets no brief", async () => {
  host.visibility = "private";
  const a = await owner();
  const remote = bareRemote();
  await bind(a, remote, "hosted");
  host.visibility = "public";
  const bag = await boot("visitor");
  const b = bag.on(await bag.ctx.storage.attachRemote("hosted", { remote, branch: "main" }));
  b.setBrief("written on the way out");
  await b.storage.flushAll();
  expect(everPushed(remote)).not.toContain("on the way out");
}, spawnBudget(20_000));

describe("no brief is lost", () => {
  it("to an empty copy that an earlier Tomrade's merge left", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    byAnEarlierTomrade(a.dir(), (state) => void (state.plugins.agent!.plugin_agent_briefs = []));
    await a.storage.refresh(a.id);
    await a.storage.publish(a.id);
    expect(a.brief()).toBe("Shop: sells tea.");
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: sells tea."]);
  });

  it("by a change in somebody's code, where an earlier Tomrade keeps it", async () => {
    const a = await earlier(true);
    const code = checkout();
    fs.cpSync(path.join(a.dir(), ARTIFACT_DIR), path.join(code, ARTIFACT_DIR), { recursive: true });
    const bag = await boot("reader");
    const b = bag.on(await bag.ctx.storage.attach(code));
    b.items.create({ title: "A change", projectId: b.id, boardId: b.ctx.boards.defaultFor(b.id).id, by: "human" });
    await b.storage.publish(b.id);
    expect(rowsAt(code, OLD)).toEqual(["Shop: sells tea."]);
  }, spawnBudget(20_000));

  it("by claiming the repository it came in: it goes on travelling", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const clone = tmp("clone");
    git(["clone", "-q", remote, clone], root);
    const bag = await boot("claimer");
    const b = bag.on(await bag.ctx.storage.attach(clone));
    expect(await b.ticked()).toEqual([]);
    await b.storage.claim(b.id);
    expect(await b.ticked()).toEqual(["brief"]);
  }, spawnBudget(20_000));

  it("by opening a project of an earlier Tomrade while the plugin is off", async () => {
    const a = await earlier(true);
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote, null);
    await b.sync();
    await b.upgrade();
    expect(b.brief()).toBe("Shop: sells tea.");
    await b.sync();
    expect(git(["show", `main:${plugins}${BRIEF}`], remote)).toContain("sells tea");
    expect(git(["show", `main:${plugins}${OLD}`], remote)).toContain("sells tea");
  }, spawnBudget(20_000));

  it("nor what an earlier Tomrade changed, by a machine where the plugin is off", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    await a.off();
    byAnEarlierTomrade(a.dir(), (state) => {
      state.plugins.agent!.plugin_agent_briefs = [{ ...state.plugins.agent!.plugin_agent_briefs![0], body: "Shop: from the earlier one.", updated_at: Date.now() + 1_000 }];
    });
    await a.storage.refresh(a.id);
    a.items.create({ title: "A change", projectId: a.id, boardId: a.ctx.boards.defaultFor(a.id).id, by: "human" });
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), OLD)).toEqual(["Shop: from the earlier one."]);
    await a.upgrade();
    expect(a.brief()).toBe("Shop: from the earlier one.");
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: from the earlier one."]);
  });

  it("nor changed back because the clock of an earlier Tomrade is behind, however often its folder is read", async () => {
    const a = await owner();
    await a.tick("agent", "brief");
    byAnEarlierTomrade(a.dir(), (state) => {
      state.plugins.agent!.plugin_agent_briefs = [{ ...state.plugins.agent!.plugin_agent_briefs![0], body: "Shop: from a slow clock.", updated_at: 5 }];
    });
    await a.storage.refresh(a.id);
    expect(a.brief()).toBe("Shop: from a slow clock.");
    byAnEarlierTomrade(a.dir(), (state) => void (state.manifest.project = { ...state.manifest.project, description: "Changed again" }));
    await a.storage.refresh(a.id);
    expect(a.brief()).toBe("Shop: from a slow clock.");
    await a.storage.publish(a.id);
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: from a slow clock."]);
  });

  it.each(["--ours", "--theirs"])("nor lost for such a clock in a merge the person does by hand, settled with %s", async (side) => {
    const a = await owner();
    await a.tick("agent", "brief");
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("agent", "brief");
    await b.sync();
    await a.sync();
    const as = (args: string[], dir: string) => git(["-c", "user.name=Dev", "-c", "user.email=dev@localhost", ...args], dir);
    byAnEarlierTomrade(a.dir(), (state) => {
      state.plugins.agent!.plugin_agent_briefs = [{ ...state.plugins.agent!.plugin_agent_briefs![0], body: "Shop: from a slow clock.", updated_at: 5 }];
    });
    as(["commit", "-qam", "an earlier one's"], a.dir());
    as(["push", "-q", "origin", "HEAD:main"], a.dir());
    fs.renameSync(remote, `${remote}-away`);
    b.setBrief("Shop: the mate's.");
    await b.storage.publish(b.id).catch(() => {});
    fs.renameSync(`${remote}-away`, remote);
    as(["fetch", "-q", "origin"], b.dir());
    try {
      as(["merge", "--no-commit", "--no-ff", "origin/main"], b.dir());
    } catch {
      // the conflict
    }
    as(["checkout", side === "--ours" ? "HEAD" : "MERGE_HEAD", "--", ARTIFACT_DIR], b.dir());
    as(["add", "-A"], b.dir());
    as(["commit", "-qm", "by hand"], b.dir());
    const told: unknown[] = [];
    b.ctx.on("storage/contested", (_id, rows) => void told.push(...rows.map((row) => [row.ours?.body, row.theirs?.body].sort())));
    for (let i = 0; i < 2; i++) await b.sync();
    // Whichever stands, the one that gave way is told of.
    expect(told).toEqual([["Shop: from a slow clock.", "Shop: the mate's."]]);
  }, spawnBudget(20_000));

  it("nor replaced by one an earlier Tomrade wrote of its own, not seeing that there is one", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    byAnEarlierTomrade(a.dir(), (state) => {
      state.manifest.exports = ["agent", "brief"];
      state.plugins.agent = { plugin_agent_briefs: [{ project_id: a.id, body: "Shop: guessed anew.", updated_at: Date.now() + 1_000, previous_body: null }] };
    });
    await a.storage.refresh(a.id);
    await a.storage.publish(a.id);
    expect(a.brief()).toBe("Shop: sells tea.");
    expect(rowsAt(a.dir(), BRIEF)).toEqual(["Shop: sells tea."]);
  });

  it("by coming back from a code repository to the folder the project left", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    const first = a.dir();
    await a.storage.setFolder(a.id, checkout());
    a.setBrief("Shop: changed meanwhile.");
    await a.storage.publish(a.id);
    await a.storage.setFolder(a.id, first);
    expect(a.brief()).toBe("Shop: changed meanwhile.");
  }, spawnBudget(20_000));

  it("by rebuilding the cache before a change of it was written out", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    a.setBrief("Shop: not written yet.");
    await a.storage.rebuild(a.id);
    expect([a.brief(), a.previous()]).toEqual(["Shop: not written yet.", "Shop: sells tea."]);
  });

  it("by rebuilding the cache where the project's changed: this one's is the one before", async () => {
    const a = await owner();
    await a.storage.publish(a.id);
    byAnEarlierTomrade(a.dir(), (state) => void (state.plugins.brief = { plugin_brief_texts: [{ project_id: a.id, body: "Shop: the team's.", updated_at: Date.now() + 60_000 }] }));
    await a.storage.rebuild(a.id);
    expect([a.brief(), a.previous()]).toEqual(["Shop: the team's.", "Shop: sells tea."]);
  });

  it("by rebuilding the cache, when only the conversations are ticked by hand", async () => {
    const a = await owner();
    await a.tick("brief", "agent");
    a.setBrief("Shop: not written yet either.");
    await a.storage.rebuild(a.id);
    expect(a.brief()).toBe("Shop: not written yet either.");
    expect(await a.ticked()).toEqual(["agent", "brief"]);
  });
});

it("a folder's history is only worth a word for the brief once that was unticked", async () => {
  const a = await owner();
  await a.storage.publish(a.id);
  await bind(a, bareRemote());
  await a.storage.unbind(a.id);
  expect((await a.storage.setupCheck(a.id)).heldPrivate).toBe(false);
  await a.tick();
  expect((await a.storage.setupCheck(a.id)).heldPrivate).toBe(true);
}, spawnBudget(20_000));

it("a manifest an earlier Tomrade goes on listing the brief in is not written again for that", async () => {
  const a = await owner();
  await a.tick("agent", "brief");
  await a.tick("agent");
  byAnEarlierTomrade(a.dir(), (state) => void (state.manifest.exports = ["agent", "brief"]));
  const manifest = path.join(a.dir(), ARTIFACT_DIR, "project.json");
  const left = fs.readFileSync(manifest, "utf8");
  await a.storage.refresh(a.id);
  await a.storage.publish(a.id);
  expect(fs.readFileSync(manifest, "utf8")).toBe(left);
  expect(await a.ticked()).toEqual(["agent"]);
});

it("commits of the brief go out where only the conversations wait to be ticked", async () => {
  const a = await earlier(true);
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  const away = `${remote}.away`;
  fs.renameSync(remote, away);
  b.setBrief("Shop: one.");
  await b.storage.publish(b.id);
  fs.writeFileSync(path.join(b.dir(), "own.txt"), "mine");
  git(["add", "own.txt"], b.dir());
  git(["-c", "user.name=Me", "-c", "user.email=me@localhost", "commit", "-qm", "my own"], b.dir());
  b.setBrief("Shop: two.");
  await b.storage.publish(b.id);
  fs.renameSync(away, remote);
  expect((await b.sync()).state).toBe("synced");
  expect(git(["show", `main:${plugins}${BRIEF}`], remote)).toContain("Shop: two.");
}, spawnBudget(20_000));

it("a brief unticked here while a teammate pushed is in the repository under neither name", async () => {
  const a = await owner();
  await a.tick("agent", "brief");
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  await b.tick("agent", "brief");
  b.setBrief("Shop: from the mate.");
  await b.sync();
  await a.tick("agent");
  await a.sync();
  const names = () => git(["ls-tree", "-r", "--name-only", "main", plugins], remote);
  expect(names()).not.toMatch(/brief/);
  await b.sync();
  await a.sync();
  expect(names()).not.toMatch(/brief/);
}, spawnBudget(30_000));
