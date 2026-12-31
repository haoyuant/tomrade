/**
 * Conversations are for the people a project is shared with. Against a real
 * bare repository: a remote known to be public never gets a `private`
 * namespace — unticked when it is found public, kept off it if ticked again or
 * brought back by a teammate — while a private or unknown one gets it once
 * ticked, and this machine's own rows are never lost along the way.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Context } from "cordis";
import { fresh, settle } from "@tomradex/testkit";
import { ARTIFACT_DIR, Storage, digestState, readArtifact, writeArtifact, type RemoteVisibility } from "@tomradex/storage";
import storageGit, { createRemoteProvider } from "@tomradex/storage-git";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-visibility-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
function bareRemote(): string {
  const dir = path.join(root, `remote-${n++}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], dir);
  return dir;
}

/** A host that says whatever `answer` holds — or nothing at all. */
const answer: { value: RemoteVisibility | Error } = { value: "public" };
const held: { value: Promise<RemoteVisibility> | null } = { value: null };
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
          if (held.value) return held.value;
          if (answer.value instanceof Error) throw answer.value;
          return answer.value;
        }
      })
    );
  }
};

/** `talk` is a conversation-like namespace; `notes` is ordinary project data. */
const plugins = {
  name: "talk-and-notes",
  inject: ["db"],
  apply(ctx: Context) {
    ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
    });
    ctx.db.migrate("notes", [{ version: 1, up: "CREATE TABLE plugin_notes_pages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
      tables: { plugin_notes_pages: { project: "project_id", export: { order: "id" } } }
    });
  }
};

async function machine(label: string, storage: Record<string, unknown> = {}) {
  const hubDir = path.join(root, `${label}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, plugins: [[Storage, { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, ...storage }], storageGit, plugins] });
  const plugged = new Map([["hosted", (await bag.ctx.plugin(hosted)) as unknown as { dispose(): Promise<void> }]]);
  await settle();
  await bag.ctx.storage.ready;
  const id = bag.project.id;
  const db = bag.ctx.db.for(id);
  db.prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t1', ?, 'what we said')").run(id);
  db.prepare("INSERT INTO plugin_notes_pages (id, project_id, body) VALUES ('p1', ?, 'a page')").run(id);
  await bag.ctx.storage.setExports(id, ["notes", "talk"]);
  const talk = () => db.prepare("SELECT id, body FROM plugin_talk_lines ORDER BY id").all();
  return { ...bag, plugged, storage: bag.ctx.storage, dir: bag.hub.catalog.project(id)!.dir!, talk };
}

const pushed = (remote: string, ref = "main") => git(["ls-tree", "-r", "--name-only", ref, `${ARTIFACT_DIR}/plugins/`], remote).split("\n").filter(Boolean);
const TALK = `${ARTIFACT_DIR}/plugins/talk/plugin_talk_lines.jsonl`;
const NOTES = `${ARTIFACT_DIR}/plugins/notes/plugin_notes_pages.jsonl`;

describe("a new project's folder", () => {
  it("carries its plugins' data, and conversations only once they are ticked", async () => {
    answer.value = "private";
    const a = await machine("default");
    const made = a.ctx.projects.create({ name: "Made here" });
    await a.storage.publish(made.id);
    const info = await a.storage.info(made.id);
    expect(info.exportable.map((e) => e.namespace)).toEqual(["notes", "talk"]);
    expect(info.exports).toEqual(["notes"]);
    a.ctx.db.for(made.id).prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t2', ?, 'between us')").run(made.id);
    a.ctx.db.for(made.id).prepare("INSERT INTO plugin_notes_pages (id, project_id, body) VALUES ('p2', ?, 'a page')").run(made.id);
    const remote = bareRemote();
    await a.storage.bind(made.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual([NOTES]);
    await a.storage.setExports(made.id, ["notes", "talk"]);
    await a.storage.sync(made.id);
    expect(pushed(remote)).toEqual([NOTES, TALK]);
  });
});

describe("a remote anyone can read", () => {
  it("never gets conversations: unticked when it is found public, and not a choice while it is", async () => {
    answer.value = "public";
    const a = await machine("public");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual([NOTES]);
    expect(JSON.parse(git(["show", `main:${ARTIFACT_DIR}/project.json`], remote)).exports).toEqual(["notes"]);
    const info = await a.storage.info(a.project.id);
    expect(info.visibility).toBe("public");
    expect(info.exports).toEqual(["notes"]);
    expect(info.exportable.find((e) => e.namespace === "talk")?.private).toBe(true);
    // Ticking it again is refused, and the conversation is still here.
    expect((await a.storage.setExports(a.project.id, ["notes", "talk"])).exports).toEqual(["notes"]);
    await a.storage.sync(a.project.id);
    expect(pushed(remote)).toEqual([NOTES]);
    expect(a.talk()).toEqual([{ id: "t1", body: "what we said" }]);
  });

  it("drops them from the next push once a private repository turns public; history keeps what was pushed", async () => {
    answer.value = "private";
    const a = await machine("flip", { visibilityMs: 0 });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual([NOTES, TALK]);
    answer.value = "public";
    a.ctx.db.for(a.project.id).prepare("INSERT INTO plugin_notes_pages (id, project_id, body) VALUES ('p2', ?, 'another')").run(a.project.id);
    await a.storage.publish(a.project.id);
    expect(pushed(remote)).toEqual([NOTES]);
    expect(pushed(remote, "main~1")).toContain(TALK);
    expect(a.talk()).toEqual([{ id: "t1", body: "what we said" }]);
    expect((await a.storage.info(a.project.id)).exports).toEqual(["notes"]);
  });

  it("keeps a teammate's re-ticking off it, and never trades this machine's conversations for theirs", async () => {
    answer.value = "public";
    const a = await machine("mate");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    // A teammate on an older build ticks conversations back on and pushes theirs.
    const work = path.join(root, `mate-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    git(["config", "user.email", "mate@localhost"], work);
    git(["config", "user.name", "Mate"], work);
    const state = readArtifact(work)!;
    state.manifest.exports = ["notes", "talk"];
    state.plugins.talk = { plugin_talk_lines: [{ id: "t9", project_id: a.project.id, body: "theirs" }] };
    state.manifest.snapshot!.digest = digestState(state);
    writeArtifact(work, state);
    git(["add", "-A"], work);
    git(["commit", "-q", "-m", "teammate"], work);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);

    await a.storage.sync(a.project.id);
    expect((await a.storage.info(a.project.id)).exports).toEqual(["notes"]);
    expect(a.talk()).toEqual([{ id: "t1", body: "what we said" }]);
    // And what they pushed there is taken out of the repository's current state again.
    a.ctx.db.for(a.project.id).prepare("INSERT INTO plugin_notes_pages (id, project_id, body) VALUES ('p3', ?, 'after')").run(a.project.id);
    await a.storage.publish(a.project.id);
    expect(pushed(remote)).toEqual([NOTES]);
  });
});

describe("a remote only some can read", () => {
  it("gets conversations as before when private, or when the host can't say", async () => {
    answer.value = "private";
    const a = await machine("private");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual([NOTES, TALK]);
    expect((await a.storage.info(a.project.id)).visibility).toBe("private");

    const b = await machine("plain-git");
    const other = bareRemote();
    await b.storage.bind(b.project.id, "git", { remote: other, branch: "main" });
    expect(pushed(other)).toEqual([NOTES, TALK]);
    expect((await b.storage.info(b.project.id)).visibility).toBe("unknown");
  });

  it("keeps the last answer when the host doesn't give one", async () => {
    answer.value = "public";
    const a = await machine("silent", { visibilityMs: 0 });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    answer.value = new Error("offline");
    await a.storage.sync(a.project.id);
    expect((await a.storage.info(a.project.id)).visibility).toBe("public");
    expect(pushed(remote)).toEqual([NOTES]);
  });
});

describe("a repository a host said is public", () => {
  const plain = (a: Awaited<ReturnType<typeof machine>>, remote: string) => a.storage.bind(a.project.id, "git", { remote, branch: "main" });
  const check = (a: Awaited<ReturnType<typeof machine>>) => (a.storage as unknown as { checkVisibility(id: string, force: boolean): Promise<void> }).checkVisibility(a.project.id, true);
  const tickAndSync = async (a: Awaited<ReturnType<typeof machine>>) => {
    const { exports } = await a.storage.setExports(a.project.id, ["notes", "talk"]);
    await a.storage.sync(a.project.id);
    return exports;
  };

  it.each(["right after", "disconnected in between", "with the host's plugin off", "known from a version that kept no address", "known from such a version, the host silent", "known from such a version, the host's plugin off"])("stays so when it is connected by plain git: %s", async (how) => {
    answer.value = "public";
    const a = await machine("public-then-plain");
    const id = a.project.id;
    const remote = bareRemote();
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    if (how === "disconnected in between") await a.storage.unbind(id);
    if (how === "with the host's plugin off") await a.plugged.get("hosted")!.dispose();
    if (how.startsWith("known from")) {
      a.hub.catalog.patchProject(id, { publicRemotes: [] });
      if (how.endsWith("silent")) answer.value = new Error("offline");
      if (how.endsWith("plugin off")) await a.plugged.get("hosted")!.dispose();
      await a.storage.reconcile(id);
    }
    await plain(a, remote);
    expect((await a.storage.info(id)).visibility).toBe("public");
    expect(await tickAndSync(a)).toEqual(["notes"]);
    expect(pushed(remote)).toEqual([NOTES]);
    expect(git(["log", "-p", "--all"], remote)).not.toContain("what we said");
  }, 20_000);

  it.each(["a later one", "a disconnect"])("stays so when an answer that comes too late says otherwise: after %s", async (how) => {
    answer.value = "public";
    const a = await machine("public-late", { visibilityMs: 0 });
    const id = a.project.id;
    const remote = bareRemote();
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    let say!: (value: RemoteVisibility) => void;
    held.value = new Promise((resolve) => (say = resolve));
    const early = check(a);
    await settle();
    held.value = null;
    if (how === "a later one") await check(a);
    else {
      let sayPublic!: (value: RemoteVisibility) => void;
      held.value = new Promise((resolve) => (sayPublic = resolve));
      const later = check(a);
      await settle();
      held.value = null;
      await a.storage.unbind(id);
      sayPublic("public");
      await later;
    }
    say("private");
    await early;
    await plain(a, remote);
    expect((await a.storage.info(id)).visibility).toBe("public");
    expect(await tickAndSync(a)).toEqual(["notes"]);
    expect(pushed(remote)).toEqual([NOTES]);
  }, 20_000);

  it.each(["connected by plain git", "disconnected", "moved into a person's own code"])("stays so when an earlier version's project is first %s", async (how) => {
    answer.value = "public";
    const a = await machine("public-first");
    const id = a.project.id;
    const remote = bareRemote();
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    await a.plugged.get("hosted")!.dispose();
    a.hub.catalog.patchProject(id, { publicRemotes: [] });
    if (how === "disconnected") await a.storage.unbind(id);
    if (how.startsWith("moved")) {
      const code = path.join(root, `code-${n++}`);
      fs.mkdirSync(code);
      git(["init", "-q", "-b", "main", "."], code);
      git(["remote", "add", "origin", "https://git.invalid/me/code.git"], code);
      await a.storage.setFolder(id, code);
      await a.storage.setFolder(id, code);
      const own = path.join(root, `own-${n++}`);
      await a.storage.setFolder(id, own);
    }
    await plain(a, remote);
    expect((await a.storage.info(id)).visibility).toBe("public");
    expect(await tickAndSync(a)).toEqual(["notes"]);
    expect(pushed(remote)).toEqual([NOTES]);
  }, 20_000);

  it("is not taken for the origin of a person's own code", async () => {
    answer.value = "public";
    const a = await machine("public-shared");
    const id = a.project.id;
    const remote = bareRemote();
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    await a.plugged.get("hosted")!.dispose();
    git(["remote", "set-url", "origin", "https://git.invalid/me/code.git"], a.dir);
    const kept = () => a.hub.catalog.project(id)!.publicRemotes;
    a.hub.catalog.patchProject(id, { publicRemotes: [], git: "shared" });
    await a.storage.publish(id);
    expect(kept()).toEqual([]);
    await a.ctx.plugin(hosted);
    await a.storage.setFolder(id, a.dir);
    expect(a.hub.catalog.project(id)!.remote).toBeNull();
    expect(kept()).toEqual([remote]);
  }, 20_000);

  it("is kept without what signs in to it", async () => {
    answer.value = "public";
    const a = await machine("public-secret");
    const id = a.project.id;
    await a.storage.bind(id, "hosted", { remote: bareRemote(), branch: "main" });
    await a.plugged.get("hosted")!.dispose();
    git(["remote", "set-url", "origin", "https://me:to@ken@git.invalid/me/app.git?access_token=tok"], a.dir);
    a.hub.catalog.patchProject(id, { publicRemotes: [] });
    await a.storage.publish(id);
    expect(a.hub.catalog.project(id)!.publicRemotes).toEqual(["https://git.invalid/me/app.git"]);
  }, 20_000);

  it("stays so when the host's plugin goes off before it has answered", async () => {
    answer.value = "public";
    const a = await machine("public-gone", { visibilityMs: 0 });
    const id = a.project.id;
    const [first, remote] = [bareRemote(), bareRemote()];
    await a.storage.bind(id, "hosted", { remote: first, branch: "main" });
    answer.value = "private";
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    let say!: (value: RemoteVisibility) => void;
    held.value = new Promise((resolve) => (say = resolve));
    const asked = check(a);
    await settle();
    await a.plugged.get("hosted")!.dispose();
    held.value = null;
    say("public");
    await asked;
    await plain(a, remote);
    expect((await a.storage.info(id)).visibility).toBe("public");
  }, 20_000);

  it("is known by its other spellings", async () => {
    answer.value = "public";
    const a = await machine("public-spelled");
    const remote = bareRemote();
    const config = path.join(root, "gitconfig");
    fs.writeFileSync(config, `[url "${remote}"]\n\tinsteadOf = https://git.invalid/Acme/App.git\n\tinsteadOf = git@git.invalid:acme/app\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    await a.storage.bind(a.project.id, "hosted", { remote: "https://git.invalid/Acme/App.git", branch: "main" });
    expect(pushed(remote)).toEqual([NOTES]);
    await plain(a, "git@git.invalid:acme/app");
    expect(await tickAndSync(a)).toEqual(["notes"]);
    expect(pushed(remote)).toEqual([NOTES]);
    vi.unstubAllEnvs();
  }, 20_000);

  it("says nothing of another repository, nor of itself once the host says it is private", async () => {
    answer.value = "public";
    const a = await machine("public-other", { visibilityMs: 0 });
    const [remote, other] = [bareRemote(), bareRemote()];
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    await plain(a, other);
    expect((await a.storage.info(a.project.id)).visibility).toBe("unknown");
    expect(await tickAndSync(a)).toEqual(["notes", "talk"]);
    expect(pushed(other)).toEqual([NOTES, TALK]);

    answer.value = "private";
    await a.storage.bind(a.project.id, "hosted", { remote, branch: "main" });
    await plain(a, remote);
    expect((await a.storage.info(a.project.id)).visibility).toBe("unknown");
  }, 20_000);
});

describe("while the plugin that connects the remote is off", () => {
  it("the window is told once it is back, with nothing waiting", async () => {
    answer.value = "private";
    const a = await machine("provider-back");
    const id = a.project.id;
    await a.storage.bind(id, "hosted", { remote: bareRemote(), branch: "main" });
    await a.plugged.get("hosted")!.dispose();
    expect((await a.storage.statusFor(id)).state).toBe("offline");
    const seen: string[] = [];
    vi.spyOn(a.storage as unknown as { notify(id: string): void }, "notify").mockImplementation(() => void seen.push(a.storage.cachedState(id)));
    await a.ctx.plugin(hosted);
    await vi.waitFor(() => expect(seen.at(-1)).toBe("synced"), { timeout: 5_000 });
  }, 20_000);

  it.each(["published", "at a quit"])("what is written counts as not sent, the status says why, and it goes once the plugin is back: %s", async (how) => {
    answer.value = "private";
    const a = await machine("provider-off");
    const id = a.project.id;
    const remote = bareRemote();
    await a.storage.bind(id, "hosted", { remote, branch: "main" });
    expect(a.storage.pending(id)?.count).toBe(0);
    const told = vi.spyOn(a.storage as unknown as { notify(id: string): void }, "notify");
    await a.plugged.get("hosted")!.dispose();
    await settle();
    expect(told).toHaveBeenCalledWith(id);

    a.items.create({ title: "Written meanwhile", projectId: id, boardId: a.board.id, by: "human" });
    if (how === "published") await a.storage.publish(id);
    else await a.storage.flushAll();
    const status = await a.storage.statusFor(id);
    expect(status).toMatchObject({ state: "offline", detail: expect.stringContaining("hosted") });
    expect(a.storage.pending(id)?.count).toBeGreaterThan(0);
    const items = () => git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote);
    expect(items()).not.toContain("Written meanwhile");

    await a.ctx.plugin(hosted);
    await vi.waitFor(() => expect(items()).toContain("Written meanwhile"), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await a.storage.statusFor(id)).state).toBe("synced"), { timeout: 5_000 });
    expect(a.storage.pending(id)?.count).toBe(0);
  }, 30_000);
});
