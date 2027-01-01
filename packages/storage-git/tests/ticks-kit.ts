/**
 * Machines whose project carries a private plugin and an ordinary one, and hosts anyone or nobody can read.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import type { Context } from "cordis";
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import { z } from "zod";
import { ARTIFACT_DIR, Storage, digestState, readArtifact, writeArtifact, type ProjectState, type RemoteVisibility } from "@tomradex/storage";
import storageGit, { createRemoteProvider } from "@tomradex/storage-git";

export const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-ticks-"));
afterAll(async () => {
  await disposeFresh();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

export const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
export const tmp = (name: string) => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
export const bareRemote = () => {
  const dir = tmp("remote");
  git(["init", "--bare", "-b", "main", "."], dir);
  // Git packs what was pushed in the background, and a clone by path that copies the loose files just then fails.
  git(["config", "receive.autogc", "false"], dir);
  return dir;
};
/** A repository of somebody's own code. */
export const checkout = () => {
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
export const talkPlugin = table("talk", "plugin_talk_lines", true);
export const notesPlugin = table("notes", "plugin_notes_pages", false);

/** A host whose repositories anyone can read, or not; null where it does not answer. */
export const host = { visibility: "public" as RemoteVisibility | null, asked: 0 };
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

export async function boot(device: string, plugins = [talkPlugin, notesPlugin], config: { remoteFreshMs?: number; snapshotIdleMs?: number } = {}) {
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
export async function owner(device = "owner", config: { remoteFreshMs?: number; snapshotIdleMs?: number } = {}) {
  const bag = await boot(device, undefined, config);
  const m = bag.on(bag.project.id);
  m.say("a1");
  m.note("p1");
  await m.tick("notes", "talk");
  return m;
}

export const bind = (m: { storage: Storage; id: string }, remote: string) => m.storage.bind(m.id, "git", { remote, branch: "main" });

export async function mate(remote: string, device = "mate") {
  const bag = await boot(device);
  return bag.on(await bag.ctx.storage.attachRemote("git", { remote, branch: "main" }));
}

export const manifestOf = (dir: string) => readArtifact(dir)!.manifest;
export const inFolder = (dir: string, ns: string) => Object.values(readArtifact(dir)!.plugins[ns] ?? {}).flat().map((r) => r.body);
export const pushed = (remote: string) => git(["ls-tree", "-r", "--name-only", "main", `${ARTIFACT_DIR}/plugins/`], remote).split("\n").filter(Boolean).map((f) => f.split("/")[2]);
export const everPushed = (remote: string) => git(["log", "-p", "--all"], remote);

/** What someone else did to a folder, `old` with a Tomrade that records no ticks. */
export function edit(dir: string, change: (state: ProjectState) => void, old = false) {
  const state = readArtifact(dir)!;
  change(state);
  if (old) delete state.manifest.ticks;
  state.manifest.snapshot = { ...state.manifest.snapshot!, at: Date.now(), digest: digestState(state) };
  writeArtifact(dir, state);
}
/** The remote's history made anew by somebody whose earlier Tomrade had `ns` unticked. */
export function madeAnew(remote: string, ns: string) {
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
export const copyOf = (dir: string, to = tmp("copy")) => {
  fs.cpSync(path.join(dir, ARTIFACT_DIR), path.join(to, ARTIFACT_DIR), { recursive: true });
  return to;
};
