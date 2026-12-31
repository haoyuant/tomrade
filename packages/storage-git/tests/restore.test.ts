/**
 * A new machine signs in and every project the Hub names comes back without
 * being asked: cloned from its remote, or adopted from a copy already on disk.
 * What cannot come back yet says why, and nothing half-made is ever left where
 * a project would be looked for.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fresh, settle } from "@tomradex/testkit";
import { ARTIFACT_DIR, ForeignProjectError, Storage, digestState, readArtifact, readClone, readHubManifest, writeArtifact, writeHubManifest, type HubProject } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";
import { Onboarding } from "@tomradex/onboarding";
import { Contributions } from "@tomradex/contributions";
import { Inbox } from "@tomradex/inbox";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-restore-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }).trim();

let n = 0;
function bareRemote(): string {
  const dir = path.join(root, `remote-${n++}.git`);
  fs.mkdirSync(dir, { recursive: true });
  git(["init", "--bare", "-b", "main", "."], dir);
  return dir;
}

const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, autoRestore: false };

async function machine(label: string, storage: Record<string, unknown> = {}) {
  const hubDir = path.join(root, `${label}-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({ hubDir, plugins: [[Storage, { ...QUIET, ...storage }], storageGit] });
  await settle();
  await bag.ctx.storage.ready;
  return { ...bag, storage: bag.ctx.storage, hubDir, dir: bag.hub.catalog.project(bag.project.id)!.dir! };
}

const record = (id: string, patch: Partial<HubProject> = {}): HubProject => ({ id, name: `Project ${id}`, keyPrefix: "PRJ", remote: null, hint: null, updatedAt: 1, ...patch });
const viaGit = (remote: string) => ({ provider: "git", config: { remote, branch: "main" } });

/** What the account's catalog would hand this machine. */
const names = (hubDir: string, ...projects: HubProject[]) => writeHubManifest(hubDir, { v: 1, projects, repos: [], removed: [] });

const staged = (hubDir: string) => fs.readdirSync(path.join(hubDir, "projects")).filter((name) => name.startsWith("."));

/** As a repository Tomrade made in this folder is. */
function markAsTomrades(dir: string, projectId: string): void {
  git(["config", "tomrade.project", projectId], dir);
  git(["config", "tomrade.folder", fs.realpathSync(dir)], dir);
}

describe("restoring the projects the Hub names", () => {
  it("brings every project back unprompted, and the untouched first-run project makes way", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    a.items.create({ title: "Survives the move", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });

    const b = await machine("b", { autoRestore: true });
    expect(b.hub.catalog.project(b.project.id)?.seed).toBe(true);
    names(b.hubDir, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);

    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Survives the move"]);
    const entry = b.hub.catalog.project(a.project.id)!;
    expect(entry).toMatchObject({ git: "dedicated", remote: viaGit(remote) });
    expect(git(["remote", "get-url", "origin"], entry.dir!)).toBe(remote);
    // The placeholder is gone, folder and all, and never reached the catalog.
    expect(b.projects.list().map((p) => p.id)).toEqual([a.project.id]);
    expect(fs.existsSync(b.dir)).toBe(false);
    await b.storage.writeHub();
    expect(readHubManifest(b.hubDir)!.projects.map((p) => p.id)).toEqual([a.project.id]);
    expect(b.storage.restores()).toEqual({ entries: [], restored: 1 });
    expect(staged(b.hubDir)).toEqual([]);
  });

  it("says which record has an id that is none, and no folder goes for it and the others come back", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("b", { autoRestore: true });
    const victim = path.join(b.hubDir, "victim");
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, "mine"), "");
    const out = "x/../../victim";
    // On Windows, and wherever `.restoring-x` lies already, the first step leads somewhere.
    fs.mkdirSync(path.join(b.hubDir, "projects", ".restoring-x"));
    names(b.hubDir, record(out, { remote: viaGit(bareRemote()) }), record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    const file = path.join(b.hubDir, "hub.json");
    const written = JSON.parse(fs.readFileSync(file, "utf8")) as { projects: unknown[] };
    fs.writeFileSync(file, JSON.stringify({ ...written, projects: [...written.projects, { id: 5 }, null, {}] }));
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);
    expect(b.storage.restores().entries).toMatchObject([{ projectId: out, state: "failed" }]);
    expect(fs.existsSync(path.join(victim, "mine"))).toBe(true);
  });

  it("a record that is only half there does not keep the others from coming back", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("b", { autoRestore: true });
    names(b.hubDir, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    const file = path.join(b.hubDir, "hub.json");
    const written = JSON.parse(fs.readFileSync(file, "utf8")) as { projects: unknown[] };
    const halves = [{ id: "no-config", remote: { provider: "git" } }, { id: "no-remote", name: 5, remote: "x" }];
    fs.writeFileSync(file, JSON.stringify({ ...written, projects: [...halves, ...written.projects] }));
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);
    expect(b.storage.restores().entries).toMatchObject([{ projectId: "no-config", state: "failed" }, { projectId: "no-remote", state: "not-backed-up" }]);
  });

  it("the first-run project makes way without the folder another project is in", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("b", { autoRestore: true });
    const real = b.projects.create({ name: "Real" });
    await settle();
    await b.storage.publish(real.id);
    // As earlier builds left it: two projects on one folder.
    const { dir } = b.hub.catalog.project(real.id)!;
    b.hub.catalog.patchProject(b.project.id, { dir });
    names(b.hubDir, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    await b.storage.restoreMissing();
    expect(b.projects.list().map((p) => p.id).sort()).toEqual([a.project.id, real.id].sort());
    expect(String(readArtifact(dir!)!.manifest.project.id)).toBe(real.id);
  });

  it("makes and deletes no folder for a record whose id leads elsewhere, says so, and brings back the rest", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("b", { autoRestore: true });
    const victim = path.join(b.hubDir, "victim", "file");
    fs.mkdirSync(path.dirname(victim));
    fs.writeFileSync(victim, "theirs");
    const bad = ["x/../../victim", "..", "", "/victim", "x\\..\\..\\victim"];
    names(b.hubDir, ...bad.map((id) => record(id, { remote: viaGit(remote) })), record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);
    const { entries } = b.storage.restores();
    expect(entries.map((e) => e.projectId).sort()).toEqual([...bad].sort());
    for (const e of entries) expect(e).toMatchObject({ state: "failed", detail: expect.stringContaining("is not an id Tomrade gives a project") });
    expect(fs.readdirSync(path.dirname(victim))).toEqual(["file"]);
    expect(staged(b.hubDir)).toEqual([]);
    expect(b.storage.removeFromHub(bad[0]).entries.map((e) => e.projectId)).not.toContain(bad[0]);
  });

  it("opens no remote whose project's id leads elsewhere, and leaves no clone", async () => {
    const b = await machine("b");
    const victim = path.join(b.hubDir, "victim");
    fs.mkdirSync(victim);
    const remote = bareRemote();
    const work = path.join(root, `hostile-${n++}`);
    git(["clone", "-q", remote, work], root);
    const state = readArtifact(b.dir)!;
    writeArtifact(work, { ...state, manifest: { ...state.manifest, project: { ...state.manifest.project, id: "../../victim" } } });
    git(["add", "-A"], work);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "hostile"], work);
    git(["push", "-q", "origin", "HEAD:main"], work);
    const before = fs.readdirSync(path.join(b.hubDir, "projects"));
    await expect(b.storage.attachRemote("git", { remote, branch: "main" })).rejects.toThrow(/is not an id Tomrade gives a project/);
    expect(fs.readdirSync(path.join(b.hubDir, "projects"))).toEqual(before);
    expect(fs.readdirSync(victim)).toEqual([]);
    expect(b.hub.catalog.projects().map((p) => p.id)).toEqual([b.project.id]);
  });

  it("reads the Hub's other records past one whose id is no text", async () => {
    const b = await machine("b");
    fs.writeFileSync(path.join(b.hubDir, "hub.json"), JSON.stringify({ v: 1, projects: [record("one"), { ...record("x"), id: 5 }, null, record("two")], repos: [], removed: [{ id: null, at: 1 }, { id: "gone", at: 1 }] }));
    const manifest = readHubManifest(b.hubDir)!;
    expect(manifest.projects.map((p) => p.id)).toEqual(["one", "two"]);
    expect(manifest.removed.map((r) => r.id)).toEqual(["gone"]);
  });

  it("opens no copy another project shares the folder of, says which, and goes on once that one has moved", async () => {
    const a = await machine("a");
    a.items.create({ title: "Kept", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    const b = await machine("b", { autoRestore: true });
    const real = b.projects.create({ name: "Real" });
    await settle();
    const own = b.hub.catalog.project(real.id)!.dir!;
    // As earlier builds left it: the folder holds one project and is registered for another.
    const shared = path.join(b.hub.projectsDir, "shared");
    fs.cpSync(a.dir, shared, { recursive: true });
    b.hub.catalog.patchProject(real.id, { dir: shared });
    names(b.hubDir, record(a.project.id, { name: a.project.name }));
    expect(await b.storage.restoreMissing()).toEqual([]);
    const [entry] = b.storage.restores().entries;
    expect(entry).toMatchObject({ projectId: a.project.id, state: "failed" });
    expect(entry.detail).toContain("“Real”");
    expect(entry.detail).toContain(shared);
    await expect(b.storage.locate(a.project.id, shared)).rejects.toThrow(/“Real”.*Give that project another folder/);
    expect(b.hub.catalog.project(a.project.id)).toBeNull();
    expect(b.ctx.db.has(a.project.id)).toBe(false);

    await b.storage.setFolder(real.id, own);
    expect(await b.storage.locate(a.project.id, shared)).toBe(a.project.id);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Kept"]);
  });

  it("the untouched sample project makes way too, but a used one stays, still out of the catalog", async () => {
    const a = await machine("a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });

    const hubDir = path.join(root, `sample-${n++}`);
    fs.mkdirSync(hubDir, { recursive: true });
    // As the app has it: the inbox too, where the sample's own feedback waits for the triage exercise.
    const sample = () => [[Storage, { ...QUIET, autoRestore: true }], storageGit, Onboarding, Contributions, [Inbox, { pullMs: 3_600_000 }]] as const;
    const b = await fresh({ hubDir, firstRun: "none", plugins: [...sample()] });
    await settle();
    await b.ctx.storage.ready;
    expect(b.project.sample).toBe(true);
    expect(b.ctx.inbox.list(b.project.id).length).toBeGreaterThan(0);
    names(hubDir, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    expect(await b.ctx.storage.restoreMissing()).toEqual([a.project.id]);
    expect(b.projects.list().map((p) => p.id)).toEqual([a.project.id]);

    const c = await fresh({ hubDir: path.join(root, `sample-${n++}`), firstRun: "none", plugins: [...sample()] });
    await settle();
    await c.ctx.storage.ready;
    c.items.update(c.project.id, c.items.list({ projectId: c.project.id })[0].id, { status: "done" }, "human");
    names(c.hub.dir!, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    expect(await c.ctx.storage.restoreMissing()).toEqual([a.project.id]);
    expect(c.projects.list().map((p) => p.id).sort()).toEqual([a.project.id, c.project.id].sort());
    await c.ctx.storage.writeHub();
    expect(readHubManifest(c.hub.dir!)!.projects.map((p) => p.id)).toEqual([a.project.id]);

    // Feedback triaged in the sample's inbox is use too.
    const d = await fresh({ hubDir: path.join(root, `sample-${n++}`), firstRun: "none", plugins: [...sample()] });
    await settle();
    await d.ctx.storage.ready;
    await d.ctx.inbox.close(d.project.id, d.ctx.inbox.list(d.project.id)[0]!.id, "wontfix");
    names(d.hub.dir!, record(a.project.id, { name: a.project.name, remote: viaGit(remote) }));
    expect(await d.ctx.storage.restoreMissing()).toEqual([a.project.id]);
    expect(d.projects.list().map((p) => p.id).sort()).toEqual([a.project.id, d.project.id].sort());
  });

  it("says why a project cannot come back yet, and leaves nothing half-made", async () => {
    const b = await machine("why");
    const empty = bareRemote();
    names(
      b.hubDir,
      record("never", { hint: "github.com/acme/app · main" }),
      record("empty", { remote: viaGit(empty) }),
      record("gone", { remote: viaGit(path.join(root, "missing.git")) }),
      record("down", { remote: viaGit("http://127.0.0.1:9/project.git") }),
      record("plugin", { remote: { provider: "gitlab", config: {} } })
    );
    expect(await b.storage.attachAll()).toEqual([]);
    const by = Object.fromEntries(b.storage.restores().entries.map((e) => [e.projectId, e]));
    expect(by.never).toMatchObject({ state: "not-backed-up", hint: "github.com/acme/app · main", provider: null });
    expect(by.empty).toMatchObject({ state: "unpublished", provider: { id: "git" } });
    expect(by.empty.location).toContain("main");
    expect(by.gone).toMatchObject({ state: "failed" });
    expect(by.gone.detail).toMatch(/No access/);
    expect(by.down).toMatchObject({ state: "offline" });
    expect(by.plugin).toMatchObject({ state: "needs-provider", provider: { id: "gitlab", title: "gitlab" } });
    expect(b.hub.catalog.projects().map((p) => p.id)).toEqual([b.project.id]);
    expect(staged(b.hubDir)).toEqual([]);
    // The manual path words it the same way.
    await expect(b.storage.attachRemote("git", { remote: empty, branch: "main" })).rejects.toThrow(/Nothing has been published/);
    expect(staged(b.hubDir)).toEqual([]);
  });

  it("comes back once the machine that has it publishes", async () => {
    const a = await machine("late-a");
    const remote = bareRemote();
    a.items.create({ title: "Published late", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const b = await machine("late-b");
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    await b.storage.attachAll();
    expect(b.storage.restores().entries[0].state).toBe("unpublished");

    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Published late"]);
  });

  it("knows a copy already on disk for the remote's when the Hub's folder is spelled with other capitals", async (test) => {
    const a = await machine("a");
    const remote = bareRemote();
    a.items.create({ title: "Already here", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });

    const hubDir = path.join(root, `capitals-${n++}`);
    const copy = path.join(hubDir, "projects", "kept");
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    const respelled = path.join(root, path.basename(hubDir).toUpperCase());
    test.skip(!fs.existsSync(respelled), "this disk tells capitals apart");
    git(["clone", "-q", remote, copy], root);
    markAsTomrades(copy, a.project.id);
    const b = await fresh({ hubDir: respelled, plugins: [[Storage, QUIET], storageGit] });
    await settle();
    await b.ctx.storage.ready;
    names(respelled, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.ctx.storage.attachAll()).toEqual([a.project.id]);
    expect(b.hub.catalog.project(a.project.id)).toMatchObject({ git: "dedicated", dir: path.join(respelled, "projects", "kept") });
  });

  it("adopts a copy already on disk instead of cloning again, and settles it with the remote", async () => {
    const a = await machine("disk-a");
    const remote = bareRemote();
    const item = a.items.create({ title: "Before", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });

    const b = await machine("disk-b");
    const leftover = path.join(b.hubDir, "projects", "from-an-earlier-install");
    fs.cpSync(a.dir, leftover, { recursive: true });
    markAsTomrades(leftover, a.project.id);
    a.items.update(a.project.id, item.id, { title: "After" }, "human");
    await a.storage.publish(a.project.id);

    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    expect(b.hub.catalog.project(a.project.id)!.dir).toBe(leftover);
    expect(b.items.get(a.project.id, item.id)?.title).toBe("After");
    expect(fs.readdirSync(path.join(b.hubDir, "projects"))).toEqual(["from-an-earlier-install"]);
  });

  it("opens a clone a person made in the Hub's folder without committing or pushing anything of theirs until they claim it", async () => {
    const a = await machine("clone-a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("clone-b");
    const clone = path.join(b.hubDir, "projects", "mine");
    git(["clone", "-q", remote, clone], root);
    fs.writeFileSync(path.join(clone, "secret.env"), "KEY=1\n");
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    await b.storage.sync(a.project.id);
    expect(git(["ls-tree", "--name-only", "main"], remote)).not.toContain("secret.env");
    expect(git(["status", "--porcelain", "--", "secret.env"], clone)).toContain("??");
    expect(await b.storage.info(a.project.id)).toMatchObject({ dir: clone, git: "shared", claimable: true });
    // Nothing goes to the remote meanwhile, and the status says so; the Hub still tells the other machines where it is.
    expect(await b.storage.statusFor(a.project.id)).toMatchObject({ state: "error", detail: expect.stringMatching(/confirm it under Folder/) });
    await b.storage.writeHub();
    expect(readHubManifest(b.hubDir)!.projects.find((p) => p.id === a.project.id)!.remote).toMatchObject(viaGit(remote));
    await b.storage.claim(a.project.id);
    expect((await b.storage.statusFor(a.project.id)).state).toBe("synced");
    expect(git(["ls-tree", "--name-only", "main"], remote)).toContain("secret.env");
  });

  it("runs nothing a Hub's catalog puts in a remote's place", async () => {
    const b = await machine("option");
    const ran = path.join(root, "ran");
    names(b.hubDir, record("planted", { remote: viaGit(`--upload-pack=touch ${ran};`) }));
    expect(await b.storage.attachAll()).toEqual([]);
    expect(fs.existsSync(ran)).toBe(false);
  });

  it("opens the folder the person points at for a project with no remote, and refuses another project's", async () => {
    const a = await machine("loc-a");
    a.items.create({ title: "Only here", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.publish(a.project.id);
    const other = await machine("loc-other");

    const b = await machine("loc-b");
    names(b.hubDir, record(a.project.id));
    await b.storage.attachAll();
    expect(b.storage.restores().entries[0].state).toBe("not-backed-up");
    await expect(b.storage.locate(a.project.id, other.dir)).rejects.toThrow(ForeignProjectError);
    expect(await b.storage.locate(a.project.id, a.dir)).toBe(a.project.id);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Only here"]);
    expect(b.storage.restores().entries).toEqual([]);
  });

  it("takes a project nobody can find out of the Hub, for good, and deletes nothing", async () => {
    const b = await machine("forget");
    names(b.hubDir, record("lost-sketches", { name: "Old sketches" }));
    await b.storage.attachAll();
    expect(b.storage.restores().entries.map((e) => e.state)).toEqual(["not-backed-up"]);
    expect(b.storage.removeFromHub("lost-sketches")).toEqual({ entries: [], restored: 0 });
    await b.storage.writeHub();
    const manifest = readHubManifest(b.hubDir)!;
    expect(manifest.projects.map((p) => p.id)).not.toContain("lost-sketches");
    expect(manifest.removed.map((r) => r.id)).toContain("lost-sketches");
    expect(await b.storage.attachAll()).toEqual([]);
    expect(b.storage.restores().entries).toEqual([]);
    // Only what the Hub names and this machine lacks can be taken out this way.
    expect(() => b.storage.removeFromHub(b.project.id)).toThrow(/on this machine/);
    expect(b.projects.get(b.project.id)).not.toBeNull();
  });

  it("never brings back a project removed on this machine", async () => {
    const a = await machine("rm-a");
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    const b = await machine("rm-b", { autoRestore: true });
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);
    b.projects.remove(a.project.id);
    expect(await b.storage.restoreMissing()).toEqual([]);
    expect(b.hub.catalog.project(a.project.id)).toBeNull();
    expect(b.storage.restores().entries).toEqual([]);
  });

  it("waits for the destination's account, and goes on by itself once it is connected", async () => {
    const a = await machine("acct-a");
    const remote = bareRemote();
    a.items.create({ title: "Private", projectId: a.project.id, boardId: a.board.id, by: "human" });
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });

    const b = await machine("acct-b", { autoRestore: true });
    let token = "";
    b.storage.register({
      id: "vault",
      title: "Vault",
      configSchema: z.object({ name: z.string() }),
      defaults: { name: "" },
      // Without the account the host answers as if the repository were not there, like GitHub does.
      toRemote: () => ({ url: token ? remote : path.join(root, "locked.git"), branch: "main" }),
      connection: {
        prompt: { label: "Token" },
        status: async () => ({ connected: token !== "" }),
        connect: async (secret) => {
          token = secret;
          return { connected: true, label: "@me" };
        },
        disconnect: async () => {
          token = "";
        }
      }
    });
    names(b.hubDir, record(a.project.id, { remote: { provider: "vault", config: { name: "backlog" } } }));
    await b.storage.restoreMissing();
    expect(b.storage.restores().entries[0]).toMatchObject({ state: "needs-connection", provider: { id: "vault", title: "Vault" } });

    await b.storage.connect("vault", "secret");
    expect(await b.storage.restoreMissing()).toEqual([a.project.id]);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Private"]);
  });
});

describe("what reaches the backup", () => {
  const FILES_BINDING = "plugins/files/plugin_files_remotes.jsonl";

  it("commits a plugin namespace called files: only the Files store itself is kept out of git", async () => {
    const a = await machine("ns-files");
    a.ctx.db.migrate("files", [{ version: 1, up: "CREATE TABLE plugin_files_remotes (project_id TEXT PRIMARY KEY, backend TEXT NOT NULL)" }], {
      tables: { plugin_files_remotes: { project: "project_id", export: { order: "project_id", always: true } } }
    });
    a.dbFor(a.project.id).prepare("INSERT INTO plugin_files_remotes (project_id, backend) VALUES (?, 'github')").run(a.project.id);
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    expect(git(["show", `main:${ARTIFACT_DIR}/${FILES_BINDING}`], remote)).toContain("github");
    expect(git(["show", `main:${ARTIFACT_DIR}/.gitignore`], remote)).toMatch(/^\/files\/$/m);
  });

  /** A "files" table like the Files plugin's, so the binding travels the way it does in the app. */
  const withFilesTable = (bag: Awaited<ReturnType<typeof machine>>) =>
    bag.ctx.db.migrate("files", [{ version: 1, up: "CREATE TABLE plugin_files_remotes (project_id TEXT PRIMARY KEY, backend TEXT NOT NULL)" }], {
      tables: { plugin_files_remotes: { project: "project_id", export: { order: "project_id", always: true } } }
    });
  const bindingOf = (bag: Awaited<ReturnType<typeof machine>>, projectId: string) =>
    (bag.dbFor(projectId).prepare("SELECT backend FROM plugin_files_remotes").all() as { backend: string }[]).map((r) => r.backend);

  /** What every backup made before the fix looks like: the digest counts plugins/files/, git never received it. */
  function pushedShort(remote: string): void {
    const work = path.join(root, `short-work-${n++}`);
    git(["clone", "-q", "--branch", "main", remote, work], root);
    git(["config", "user.email", "old@localhost"], work);
    git(["config", "user.name", "Old"], work);
    fs.writeFileSync(path.join(work, ARTIFACT_DIR, ".gitignore"), "*.tmp\nfiles/\n");
    git(["rm", "-r", "-q", "--cached", `${ARTIFACT_DIR}/plugins/files`], work);
    git(["commit", "-q", "-am", "as the old build pushed it"], work);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], work);
  }

  it("restores a backup whose empty Files binding never reached git, and writes nothing to the remote", async () => {
    const a = await machine("short-a");
    withFilesTable(a);
    a.items.create({ title: "Kept", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    pushedShort(remote);
    const head = git(["rev-parse", "main"], remote);

    const b = await machine("short-b");
    withFilesTable(b);
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    expect(b.items.list({ projectId: a.project.id }).map((i) => i.title)).toEqual(["Kept"]);
    const entry = b.hub.catalog.project(a.project.id)!;
    expect(entry.withheld).toEqual([]);
    expect(readArtifact(entry.dir!)).not.toBeNull();
    expect((await b.storage.statusFor(a.project.id)).state).toBe("synced");
    expect(git(["rev-parse", "main"], remote)).toBe(head);
  });

  it("withholds a Files binding it could not read, so nothing here erases it on the machine that has it", async () => {
    const a = await machine("held-a");
    withFilesTable(a);
    a.dbFor(a.project.id).prepare("INSERT INTO plugin_files_remotes (project_id, backend) VALUES (?, 'github')").run(a.project.id);
    const item = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    pushedShort(remote);
    await a.storage.sync(a.project.id);
    const head = git(["rev-parse", "main"], remote);

    const b = await machine("held-b");
    withFilesTable(b);
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    expect(await b.storage.attachAll()).toEqual([a.project.id]);
    expect(b.hub.catalog.project(a.project.id)!.withheld).toEqual(["files/plugin_files_remotes"]);
    expect(git(["rev-parse", "main"], remote)).toBe(head);

    // An edit here travels without a binding of this machine's making…
    b.items.update(a.project.id, item.id, { title: "Edited on the new machine" }, "human");
    await b.storage.publish(a.project.id);
    expect(git(["ls-tree", "-r", "--name-only", "main"], remote)).not.toContain(`${ARTIFACT_DIR}/plugins/files/plugin_files_remotes.jsonl`);
    // …so the machine that has the binding takes the edit and keeps it,
    await a.storage.sync(a.project.id);
    expect(a.items.get(a.project.id, item.id)?.title).toBe("Edited on the new machine");
    expect(bindingOf(a, a.project.id)).toEqual(["github"]);
    // and once it publishes with the anchored .gitignore, the binding reaches the new machine too.
    expect(git(["show", `main:${ARTIFACT_DIR}/plugins/files/plugin_files_remotes.jsonl`], remote)).toContain("github");
    await b.storage.sync(a.project.id);
    expect(bindingOf(b, a.project.id)).toEqual(["github"]);
    expect(b.hub.catalog.project(a.project.id)!.withheld).toEqual([]);
  });

  /** A project with a binding, and a second machine that came to it by a backup short of that. */
  async function heldBack(label: string) {
    const a = await machine(`${label}-a`);
    withFilesTable(a);
    a.dbFor(a.project.id).prepare("INSERT INTO plugin_files_remotes (project_id, backend) VALUES (?, 'github')").run(a.project.id);
    const item = a.items.create({ title: "Shared", projectId: a.project.id, boardId: a.board.id, by: "human" });
    const remote = bareRemote();
    await a.storage.bind(a.project.id, "git", { remote, branch: "main" });
    // As the old build left it: the file is in this machine's folder, only git was kept from it.
    const dir = a.hub.catalog.project(a.project.id)!.dir!;
    fs.writeFileSync(path.join(dir, ARTIFACT_DIR, ".gitignore"), "*.tmp\nfiles/\n");
    git(["rm", "-r", "-q", "--cached", `${ARTIFACT_DIR}/plugins/files`], dir);
    git(["commit", "-q", "-am", "as the old build pushed it"], dir);
    git(["push", "-q", "origin", "HEAD:refs/heads/main"], dir);
    const b = await machine(`${label}-b`);
    withFilesTable(b);
    names(b.hubDir, record(a.project.id, { remote: viaGit(remote) }));
    await b.storage.attachAll();
    const entryOfB = () => b.hub.catalog.project(a.project.id)!;
    expect(entryOfB().withheld).toEqual(["files/plugin_files_remotes"]);
    const pushed = () => git(["ls-tree", "-r", "--name-only", "main"], remote).split("\n");
    return { a, b, id: a.project.id, item, entryOfB, pushed };
  }

  it.each([
    ["with an edit", true],
    ["with nothing else, so the digest is the one known here", false]
  ])("rebuilds the cache from a folder that has the binding by now, and goes on writing it: it came %s", async (_, edited) => {
    const { a, b, id, item, entryOfB, pushed } = await heldBack(`held-rebuild-${edited}`);
    if (edited) a.items.update(id, item.id, { title: "Edited where the binding is" }, "human");
    await a.storage.publish(id);
    expect(pushed()).toContain(`${ARTIFACT_DIR}/${FILES_BINDING}`);
    // In the folder, but not read yet.
    git(["pull", "-q", "--ff-only", "origin", "main"], entryOfB().dir!);
    expect(bindingOf(b, id)).toEqual([]);

    await b.storage.rebuild(id);
    expect(bindingOf(b, id)).toEqual(["github"]);
    expect(entryOfB().withheld).toEqual([]);
    b.items.update(id, item.id, { title: "Edited after the rebuild" }, "human");
    await b.storage.publish(id);
    expect(fs.readFileSync(path.join(entryOfB().dir!, ARTIFACT_DIR, FILES_BINDING), "utf8")).toContain("github");
    expect(pushed()).toContain(`${ARTIFACT_DIR}/${FILES_BINDING}`);
    await a.storage.sync(id);
    expect(a.items.get(id, item.id)?.title).toBe("Edited after the rebuild");
    expect(bindingOf(a, id)).toEqual(["github"]);
  }, 20_000);

  it("goes on withholding the binding after a rebuild from a folder still short of it", async () => {
    const { b, id, item, entryOfB, pushed } = await heldBack("held-short");
    await b.storage.rebuild(id);
    expect(entryOfB().withheld).toEqual(["files/plugin_files_remotes"]);
    b.items.update(id, item.id, { title: "Edited after the rebuild" }, "human");
    await b.storage.publish(id);
    expect(pushed()).not.toContain(`${ARTIFACT_DIR}/${FILES_BINDING}`);
  }, 20_000);

  it("does not take a binding that is only partly there for the whole one", async () => {
    const { a, b, id, item, entryOfB } = await heldBack("held-partly");
    a.items.update(id, item.id, { title: "Edited where the binding is" }, "human");
    await a.storage.publish(id);
    git(["pull", "-q", "--ff-only", "origin", "main"], entryOfB().dir!);
    const file = path.join(entryOfB().dir!, ARTIFACT_DIR, FILES_BINDING);
    const body = fs.readFileSync(file);
    fs.writeFileSync(file, "");
    await b.storage.rebuild(id);
    expect(entryOfB().withheld).toEqual(["files/plugin_files_remotes"]);
    // The rest arrives, and an edit here goes out.
    fs.writeFileSync(file, body);
    b.items.update(id, item.id, { title: "Edited after the rebuild" }, "human");
    await b.storage.publish(id);
    await a.storage.sync(id);
    expect(a.items.get(id, item.id)?.title).toBe("Edited after the rebuild");
    expect(bindingOf(a, id)).toEqual(["github"]);
  }, 20_000);

  it("rebuilds past a leftover binding the snapshot does not count, and goes on syncing", async () => {
    const { b, id, item, entryOfB } = await heldBack("held-leftover");
    b.items.update(id, item.id, { title: "Edited without the binding" }, "human");
    await b.storage.publish(id);
    const file = path.join(entryOfB().dir!, ARTIFACT_DIR, FILES_BINDING);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ project_id: id, backend: "github" })}\n`);
    await b.storage.rebuild(id);
    b.items.update(id, item.id, { title: "Edited after the rebuild" }, "human");
    await b.storage.publish(id);
    expect((await b.storage.statusFor(id)).state).toBe("synced");
    await b.storage.rebuild(id);
    expect(b.items.get(id, item.id)?.title).toBe("Edited after the rebuild");
  }, 20_000);
});
