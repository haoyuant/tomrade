import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fakeProgram, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";
import { Files, ProjectRepositoryError, createGitBackend } from "@tomradex/files";
import { collidesWithProject } from "../src/git-sync.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-files-sync-svc-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;

async function machine(extra: unknown[] = []) {
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({
    hubDir,
    plugins: [
      [Settings, { path: path.join(hubDir, "settings.json") }],
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      [Files, { watch: false, autoSyncMs: 0 }],
      ...extra
    ]
  });
  await settle();
  await bag.ctx.storage.ready;
  return bag;
}

const folderBackend = createGitBackend({
  id: "scoped-folder",
  title: "A scoped folder",
  configSchema: z.object({ path: z.string().min(1), directory: z.string(), branch: z.string().default("main") }),
  defaults: { path: "", directory: "", branch: "main" },
  remote: (c) => ({ url: c.path, branch: c.branch, directory: c.directory })
});

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
}

describe("selective sync through ctx.files", { timeout: spawnBudget(60_000) }, () => {
  it("inherits the closest rule, preserves descendant exceptions, and resets to the default", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      await ctx.files.write(id, "docs/private.md", "private");
      await ctx.files.write(id, "docs/public.md", "public");
      await ctx.files.write(id, "elsewhere.md", "other");
      expect(await ctx.files.syncPolicy(id)).toEqual({ default: "shared", rules: [] });
      await ctx.files.setSyncRules(id, ["docs/public.md"], "shared");
      await ctx.files.setSyncRules(id, ["docs"], "local");
      const tree = await ctx.files.tree(id);
      expect(tree.find((e) => e.path === "docs")?.sync).toEqual({ mode: "local", source: "explicit", sourcePath: "docs", mixed: true });
      expect(tree.find((e) => e.path === "docs/private.md")?.sync).toEqual({ mode: "local", source: "inherited", sourcePath: "docs", mixed: false });
      expect(tree.find((e) => e.path === "docs/public.md")?.sync).toEqual({ mode: "shared", source: "explicit", sourcePath: "docs/public.md", mixed: false });
      expect(tree.find((e) => e.path === "elsewhere.md")?.sync).toEqual({ mode: "shared", source: "default", sourcePath: null, mixed: false });
      expect((await ctx.files.list(id, "docs")).find((e) => e.path === "docs/private.md")?.sync).toEqual(tree.find((e) => e.path === "docs/private.md")?.sync);

      await ctx.files.setSyncRules(id, [""], "local");
      await ctx.files.setSyncRules(id, ["docs"], "inherit");
      expect(await ctx.files.syncPolicy(id)).toEqual({ default: "local", rules: [{ path: "docs/public.md", mode: "shared" }] });
      expect((await ctx.files.tree(id)).find((e) => e.path === "docs/private.md")?.sync).toEqual({ mode: "local", source: "default", sourcePath: null, mixed: false });
      await ctx.files.setSyncRules(id, ["docs/public.md"], "inherit");
      expect(await ctx.files.syncPolicy(id)).toEqual({ default: "local", rules: [] });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("validates the whole batch before changing any rule", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      await ctx.files.write(id, "one.md", "one");
      await ctx.files.write(id, "two.md", "two");
      const before = await ctx.files.syncPolicy(id);
      await expect(ctx.files.setSyncRules(id, ["one.md", "../escape.md"], "local")).rejects.toThrow();
      expect(await ctx.files.syncPolicy(id)).toEqual(before);
      await expect(ctx.files.setSyncRules(id, [], "local")).rejects.toThrow();
      expect(await ctx.files.syncPolicy(id)).toEqual(before);
      // Exercise the runtime boundary used by untyped callers such as IPC.
      // @ts-expect-error deliberately invalid runtime mode
      await expect(ctx.files.setSyncRules(id, ["one.md"], "invalid")).rejects.toThrow();
      expect(await ctx.files.syncPolicy(id)).toEqual(before);
      expect(await ctx.files.setSyncRules(id, ["one.md", "two.md", "one.md"], "local")).toEqual({
        default: "shared",
        rules: [{ path: "one.md", mode: "local" }, { path: "two.md", mode: "local" }]
      });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("keeps local-only files versioned and undoable", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      await ctx.files.setSyncRules(id, [""], "local");
      const first = await ctx.files.write(id, "private.md", "first");
      const second = await ctx.files.write(id, "private.md", "second");
      expect(first.fileId).toBeTruthy();
      expect(first.versionId).toBeTruthy();
      expect(second.fileId).toBe(first.fileId);
      expect(second.versionId).not.toBe(first.versionId);
      expect((await ctx.files.history(id, "private.md")).map((v) => v.versionId)).toEqual([second.versionId, first.versionId]);
      const ref = { fileId: first.fileId!, versionId: first.versionId! };
      expect((await ctx.files.readVersion(id, ref))?.body).toBe("first");
      expect((await ctx.oplog.undo(id))?.summary).toBe("Reverted private.md");
      expect((await ctx.files.read(id, "private.md"))?.body).toBe("first");
      await ctx.oplog.redo(id);
      expect((await ctx.files.read(id, "private.md"))?.body).toBe("second");
      expect((await ctx.files.readVersion(id, ref))?.body).toBe("first");
      expect(await ctx.files.syncPolicy(id)).toEqual({ default: "local", rules: [] });
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("tells of the sweep's sync only when it saved or took something, and sweeps a remote rarely while no window shows", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      const remote = path.join(root, `remote-${n++}.git`);
      const seed = path.join(root, `seed-${n++}`);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      execFileSync("git", ["init", "-q", "-b", "main", seed]);
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.com");
      fs.writeFileSync(path.join(seed, "brief.md"), "brief\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "Seed");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "-q", "origin", "main");
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "" })).state).toBe("synced");
      let told = 0;
      ctx.on("files/changed", (projectId) => { if (projectId === id) told += 1; });
      await ctx.files.syncAll();
      expect(told).toBe(0);

      git(seed, "pull", "-q", "--no-rebase", "origin", "main");
      fs.writeFileSync(path.join(seed, "news.md"), "news\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "News from elsewhere");
      git(seed, "push", "-q", "origin", "main");
      ctx.emit("desktop/seen", false);
      await ctx.files.syncAll();
      expect(told).toBe(0);
      ctx.emit("desktop/seen", true);
      await ctx.files.syncAll();
      expect(told).toBeGreaterThan(0);
      expect((await ctx.files.tree(id)).map((e) => e.path)).toContain("news.md");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("sweeps each project on its own: one whose remote is slow holds up no other", async () => {
    const flag = path.join(root, `slow-flag-${n++}`);
    const wrapper = path.join(root, `git-${n++}.sh`);
    // git as the store runs it, except that asking a remote whose URL says "slow" takes a while. Windows starts git an
    // order slower, so the slow remote and the bound grow together there, the slow one always the longer.
    const slowMs = spawnBudget(4_000);
    const bound = slowMs - 500;
    const wrapperRun = fakeProgram(wrapper, `#!/bin/sh\ncase " $* " in *" ls-remote "*) if [ -f '${flag}' ] && git config --get remote.origin.url | grep -q slow; then sleep ${slowMs / 1000}; fi;; esac\nexec git "$@"\n`);
    const hubDir = path.join(root, `hub-${n++}`);
    fs.mkdirSync(hubDir, { recursive: true });
    const { ctx, project } = await fresh({
      hubDir,
      plugins: [
        [Settings, { path: path.join(hubDir, "settings.json") }],
        [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
        [Files, { watch: false, autoSyncMs: 0, gitBinary: wrapperRun }]
      ]
    });
    await settle();
    await ctx.storage.ready;
    try {
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      const slow = path.join(root, `slow-${n++}.git`);
      const fast = path.join(root, `fast-${n++}.git`);
      for (const remote of [slow, fast]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      // The project swept first is the slow one.
      await ctx.files.bind(project.id, "scoped-folder", { path: slow, directory: "" });
      const other = ctx.projects.create({ name: "Second", keyPrefix: "SEC" });
      await settle();
      await ctx.files.bind(other.id, "scoped-folder", { path: fast, directory: "" });
      const seed = path.join(root, `seed-${n++}`);
      execFileSync("git", ["clone", "-q", fast, seed]);
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.com");
      fs.writeFileSync(path.join(seed, "news.md"), "news\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "News from elsewhere");
      git(seed, "push", "-q", "origin", "HEAD:refs/heads/main");

      fs.writeFileSync(flag, "");
      const started = Date.now();
      const sweeping = ctx.files.syncAll();
      const arrived = async () => (await ctx.files.tree(other.id)).some((e) => e.path === "news.md");
      while (!(await arrived()) && Date.now() - started < bound) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await arrived()).toBe(true);
      expect(Date.now() - started).toBeLessThan(bound);
      fs.rmSync(flag);
      await sweeping;
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("rebinds a root cache to a directory without republishing code or losing pinned versions", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      const remote = path.join(root, `remote-${n++}.git`);
      const seed = path.join(root, `seed-${n++}`);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      execFileSync("git", ["init", "-q", "-b", "main", seed]);
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.com");
      fs.mkdirSync(path.join(seed, "code", "src"), { recursive: true });
      fs.mkdirSync(path.join(seed, "project-files"));
      fs.writeFileSync(path.join(seed, "code", "src", "index.ts"), "export const version = 1;\n");
      fs.writeFileSync(path.join(seed, "project-files", "brief.md"), "brief\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "Seed monorepo");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "-q", "origin", "main");
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "" })).state).toBe("synced");
      expect((await ctx.files.tree(id)).map((e) => e.path)).toContain("code/src/index.ts");
      // Create a pinned root version and a stale undo operation before changing scope.
      const saved = await ctx.files.write(id, "code/src/index.ts", "export const version = 2;\n");
      const ref = { fileId: saved.fileId!, versionId: saved.versionId! };
      expect(ref.fileId).toBeTruthy();
      expect(ref.versionId).toBeTruthy();
      const oldOp = (await ctx.oplog.timeline(id)).find((r) => r.provider === "files" && r.entityId === "code/src/index.ts")!;
      expect(oldOp).toBeDefined();
      expect((await ctx.files.sync(id)).state).toBe("synced");
      const codeBlob = git(remote, "rev-parse", "main:code/src/index.ts");

      const dir = (await ctx.files.info(id)).dir!;
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "project-files" })).state).toBe("synced");
      // The live store stays where people can see it; the root's copy is parked whole beside the project's text.
      expect((await ctx.files.info(id)).dir).toBe(dir);
      const projectDir = ctx.storage.entry(id)!.dir!;
      expect(fs.readdirSync(path.join(projectDir, ".tomrade", "files-archive"))).toHaveLength(1);
      expect(fs.readFileSync(path.join(projectDir, ".tomrade", ".gitignore"), "utf8")).toContain("files-archive/");
      expect((await ctx.files.tree(id)).map((e) => e.path)).toEqual(["brief.md"]);
      expect((await ctx.files.read(id, "brief.md"))?.body).toBe("brief\n");
      expect(await ctx.files.read(id, "code/src/index.ts")).toBeNull();
      expect(await ctx.files.resolveVersion(id, ref)).toEqual(ref);
      expect(await ctx.files.readVersion(id, ref)).toMatchObject({ path: "code/src/index.ts", body: "export const version = 2;\n" });
      await expect(ctx.oplog.revert(id, oldOp.ref)).rejects.toThrow();
      expect((await ctx.files.tree(id)).map((e) => e.path)).toEqual(["brief.md"]);
      expect((await ctx.files.read(id, "brief.md"))?.body).toBe("brief\n");

      await ctx.files.write(id, "brief.md", "scoped edit\n");
      expect((await ctx.files.sync(id)).state).toBe("synced");
      expect(git(remote, "rev-parse", "main:code/src/index.ts")).toBe(codeBlob);
      expect(git(remote, "show", "main:project-files/brief.md")).toBe("scoped edit");
      const published = git(remote, "ls-tree", "-r", "--name-only", "main").split("\n");
      expect(published.some((p) => p.startsWith("project-files/code/") || p.startsWith("project-files/project-files/"))).toBe(false);
      expect((await ctx.files.readVersion(id, ref))?.body).toBe("export const version = 2;\n");

      // Back to the root brings the parked store back as it was; to the folder again, the folder's.
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "" })).state).toBe("synced");
      expect((await ctx.files.read(id, "code/src/index.ts"))?.body).toBe("export const version = 2;\n");
      expect((await ctx.files.info(id)).dir).toBe(dir);
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "project-files" })).state).toBe("synced");
      expect((await ctx.files.tree(id)).map((e) => e.path)).toEqual(["brief.md"]);
      expect((await ctx.files.read(id, "brief.md"))?.body).toBe("scoped edit\n");
      expect(fs.readdirSync(path.join(projectDir, ".tomrade", "files-archive"))).toHaveLength(1);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("adopts a store that never shared into a folder scope, uploading its files there", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      const remote = path.join(root, `remote-${n++}.git`);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      await ctx.files.write(id, "docs/brief.md", "brief\n");
      await ctx.files.setSyncRules(id, ["private.md"], "local");
      await ctx.files.write(id, "private.md", "mine\n");
      const dir = (await ctx.files.info(id)).dir!;
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "project-files" })).state).toBe("synced");
      expect((await ctx.files.info(id)).dir).toBe(dir);
      expect(fs.existsSync(path.join(ctx.storage.entry(id)!.dir!, ".tomrade", "files-archive"))).toBe(false);
      expect(git(remote, "show", "main:project-files/docs/brief.md")).toBe("brief");
      expect(git(remote, "ls-tree", "-r", "--name-only", "main").split("\n")).not.toContain("project-files/private.md");
      expect((await ctx.files.read(id, "private.md"))?.body).toBe("mine\n");
      // Moving between folders keeps the files too: only the root is a different world.
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "docs-only" })).state).toBe("synced");
      expect((await ctx.files.read(id, "docs/brief.md"))?.body).toBe("brief\n");
      expect(git(remote, "show", "main:docs-only/docs/brief.md")).toBe("brief");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("syncs only the scoped docs directory and preserves remote code siblings", async () => {
    const { ctx, project } = await machine();
    const id = project.id;
    try {
      const remote = path.join(root, `remote-${n++}.git`);
      const seed = path.join(root, `seed-${n++}`);
      execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
      execFileSync("git", ["init", "-q", "-b", "main", seed]);
      git(seed, "config", "user.name", "Test");
      git(seed, "config", "user.email", "test@example.com");
      fs.mkdirSync(path.join(seed, "src"));
      fs.mkdirSync(path.join(seed, "docs"));
      fs.writeFileSync(path.join(seed, "src", "index.ts"), "export const version = 1;\n");
      fs.writeFileSync(path.join(seed, "package.json"), '{"name":"code"}\n');
      fs.writeFileSync(path.join(seed, "docs", "guide.md"), "remote guide\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "Seed code and docs");
      git(seed, "remote", "add", "origin", remote);
      git(seed, "push", "-q", "origin", "main");
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "docs" })).state).toBe("synced");
      expect((await ctx.files.tree(id)).map((e) => e.path)).toEqual(["guide.md"]);
      expect((await ctx.files.read(id, "guide.md"))?.body).toBe("remote guide\n");
      expect(await ctx.files.read(id, "src/index.ts")).toBeNull();
      expect(await ctx.files.read(id, "package.json")).toBeNull();

      await ctx.files.setSyncRules(id, ["private.md"], "local");
      await ctx.files.write(id, "private.md", "stays here");
      await ctx.files.write(id, "guide.md", "edited guide\n");
      await ctx.files.write(id, "new.md", "new doc\n");
      expect((await ctx.files.sync(id)).state).toBe("synced");
      expect(git(remote, "show", "main:docs/guide.md")).toBe("edited guide");
      expect(git(remote, "show", "main:docs/new.md")).toBe("new doc");
      expect(git(remote, "show", "main:src/index.ts")).toBe("export const version = 1;");
      expect(git(remote, "show", "main:package.json")).toBe('{"name":"code"}');
      expect(git(remote, "ls-tree", "-r", "--name-only", "main").split("\n")).not.toContain("docs/private.md");

      git(seed, "pull", "-q", "--ff-only", "origin", "main");
      fs.writeFileSync(path.join(seed, "src", "index.ts"), "export const version = 2;\n");
      fs.writeFileSync(path.join(seed, "docs", "incoming.md"), "incoming doc\n");
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "Update code and add a doc");
      git(seed, "push", "-q", "origin", "main");
      expect((await ctx.files.sync(id)).state).toBe("synced");
      expect((await ctx.files.tree(id)).map((e) => e.path).sort()).toEqual(["guide.md", "incoming.md", "new.md", "private.md"]);
      expect((await ctx.files.read(id, "incoming.md"))?.body).toBe("incoming doc\n");
      expect((await ctx.files.read(id, "private.md"))?.body).toBe("stays here");
      expect(git(remote, "show", "main:src/index.ts")).toBe("export const version = 2;");
    } finally {
      await ctx.fiber.dispose();
    }
  });
});

describe("the project's own repository", { timeout: 60_000 }, () => {
  const bare = () => {
    const remote = path.join(root, `own-${n++}.git`);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
    return remote;
  };

  it("knows the repository however its URL is spelled, and only its root and the store's folder collide", () => {
    const project = { url: "https://github.com/acme/Project.git", branch: "main", folder: "files" };
    const at = (url: string, directory = "", branch = "main") => collidesWithProject({ url, branch, directory }, project);
    expect(at("https://x-access-token:secret@github.com/acme/project")).toBe(true);
    expect(at("git@github.com:acme/project.git")).toBe(true);
    expect(at("ssh://git@github.com/acme/project.git/")).toBe(true);
    expect(at("https://github.com/acme/project.git", "files")).toBe(true);
    expect(at("https://github.com/acme/project.git", "Files/docs")).toBe(true);
    expect(at("https://github.com/acme/project.git", "project-files")).toBe(false);
    expect(at("https://github.com/acme/project.git", "docs/files")).toBe(false);
    expect(at("https://github.com/acme/project.git", "", "files")).toBe(false);
    expect(at("https://github.com/acme/other.git")).toBe(false);
    expect(collidesWithProject({ url: project.url, branch: "main" }, null)).toBe(false);
  });

  it("refuses its root and the store's folder before saving, and shares another folder in it", async () => {
    const { ctx, project } = await machine([storageGit]);
    const id = project.id;
    try {
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      const remote = bare();
      await ctx.files.write(id, "notes.md", "hello\n");
      await ctx.storage.bind(id, "git", { remote, branch: "main" });
      await expect(ctx.files.bind(id, "scoped-folder", { path: `${remote}/`, directory: "" })).rejects.toThrow(ProjectRepositoryError);
      await expect(ctx.files.bind(id, "scoped-folder", { path: remote, directory: "files" })).rejects.toThrow(/other than files\//);
      await expect(ctx.files.bind(id, "scoped-folder", { path: remote, directory: "Files/docs" })).rejects.toThrow(ProjectRepositoryError);
      expect(ctx.files.remoteOf(id)).toBeNull();
      expect(git(remote, "ls-tree", "--name-only", "main").split("\n")).toEqual([".tomrade"]);

      // The project publishes the new binding to the same branch at once; Files may have to push again.
      await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "project-files" });
      expect((await ctx.files.sync(id)).state).toBe("synced");
      expect(git(remote, "show", "main:project-files/notes.md")).toBe("hello");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("shares the root of another branch of it", async () => {
    const { ctx, project } = await machine([storageGit]);
    const id = project.id;
    try {
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      const remote = bare();
      await ctx.files.write(id, "notes.md", "hello\n");
      await ctx.storage.bind(id, "git", { remote, branch: "main" });
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "", branch: "files" })).state).toBe("synced");
      expect(git(remote, "show", "files:notes.md")).toBe("hello");
      expect(git(remote, "ls-tree", "--name-only", "main").split("\n")).not.toContain("notes.md");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("keeps the project on one branch and the files on another as both go on, and brings both back on another computer", async () => {
    const withFolder = { name: "scoped-folder-backend", inject: ["files"], apply: (c: { files: Files }) => void c.files.register(folderBackend) };
    const a = await machine([storageGit, withFolder]);
    const id = a.project.id;
    const remote = bare();
    try {
      expect((await a.ctx.storage.setLocalOnly(id, "data", true)).localOnly).toEqual(["data"]);
      expect((await a.ctx.storage.setLocalOnly(id, "files", true)).localOnly).toEqual(["data", "files"]);
      await a.ctx.files.write(id, "notes.md", "hello\n");
      await a.ctx.storage.bind(id, "git", { remote, branch: "main" });
      expect((await a.ctx.storage.info(id)).localOnly).toEqual(["files"]);
      await a.ctx.files.bind(id, "scoped-folder", { path: remote, directory: "", branch: "files" });
      expect((await a.ctx.storage.info(id)).localOnly).toEqual([]);

      a.ctx.items.create({ title: "Written later", projectId: id, boardId: a.board.id, by: "human" });
      await a.ctx.files.write(id, "more.md", "more\n");
      expect((await a.ctx.storage.sync(id)).state).toBe("synced");
      expect((await a.ctx.files.sync(id)).state).toBe("synced");
      expect((await a.ctx.storage.statusFor(id)).state).toBe("synced");
      expect(git(remote, "ls-tree", "--name-only", "main").split("\n").filter((name) => !name.startsWith("."))).toEqual([]);
      expect(git(remote, "ls-tree", "--name-only", "files").split("\n")).toEqual(expect.arrayContaining(["more.md", "notes.md"]));
      expect(git(remote, "ls-tree", "--name-only", "files").split("\n")).not.toContain(".tomrade");
    } finally {
      await a.ctx.fiber.dispose();
    }

    const b = await machine([storageGit, withFolder]);
    try {
      expect(await b.ctx.storage.attachRemote("git", { remote, branch: "main" })).toBe(id);
      expect(b.ctx.items.list({ projectId: id }).map((i) => i.title)).toContain("Written later");
      expect((await b.ctx.files.sync(id)).state).toBe("synced");
      expect((await b.ctx.files.read(id, "more.md"))?.body).toBe("more\n");
    } finally {
      await b.ctx.fiber.dispose();
    }
  });

  it("tells that the folder's history holds conversations once they were saved there, also after they no longer travel", async () => {
    const { ctx, project } = await machine([storageGit]);
    const id = project.id;
    try {
      ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, body TEXT)" }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      ctx.db.for(id).prepare("INSERT INTO plugin_talk_lines (id, project_id, body) VALUES ('t1', ?, 'between us')").run(id);
      await ctx.storage.setExports(id, []);
      await ctx.storage.bind(id, "git", { remote: bare(), branch: "main" });
      expect((await ctx.storage.setupCheck(id)).heldPrivate).toBe(false);
      await ctx.storage.setExports(id, ["talk"]);
      await ctx.storage.setExports(id, []);
      await ctx.storage.unbind(id);
      expect((await ctx.storage.setupCheck(id)).heldPrivate).toBe(true);
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("tells of what is only in the folder's index or history, on a merged side and under an old name too", async () => {
    const { ctx, project } = await machine([storageGit]);
    const id = project.id;
    try {
      const { dir } = await ctx.storage.info(id);
      const at = dir!;
      await ctx.storage.bind(id, "git", { remote: bare(), branch: "main" });
      expect((await ctx.storage.setupCheck(id)).others).toEqual([]);
      fs.writeFileSync(path.join(at, ".env"), "SECRET=1");
      git(at, "add", "-A");
      git(at, "commit", "-qm", "one");
      fs.appendFileSync(path.join(at, ".gitignore"), ".env\n");
      expect((await ctx.storage.setupCheck(id)).others).toEqual([".env"]);
      git(at, "rm", "-q", "--cached", ".env");
      fs.rmSync(path.join(at, ".env"));
      git(at, "add", "-A");
      git(at, "commit", "-qm", "gone");
      expect((await ctx.storage.setupCheck(id)).others).toEqual([".env"]);

      const talk = path.join(at, ".tomrade", "plugins", "talk");
      ctx.db.migrate("talk", [{ version: 1, up: "CREATE TABLE plugin_talk_lines (id TEXT PRIMARY KEY, project_id TEXT NOT NULL)" }], {
        tables: { plugin_talk_lines: { project: "project_id", export: { order: "id", private: true } } }
      });
      git(at, "checkout", "-qb", "side");
      fs.mkdirSync(talk, { recursive: true });
      fs.writeFileSync(path.join(talk, "old.jsonl"), "{}\n".repeat(20));
      git(at, "add", "-A");
      git(at, "commit", "-qm", "talk");
      git(at, "mv", ".tomrade/plugins/talk/old.jsonl", "moved.jsonl");
      git(at, "commit", "-qm", "renamed");
      git(at, "rm", "-q", "moved.jsonl");
      git(at, "commit", "-qm", "gone");
      git(at, "checkout", "-q", "main");
      git(at, "commit", "-q", "--allow-empty", "-m", "meanwhile");
      git(at, "merge", "-q", "--no-ff", "-m", "merged", "side");
      expect(await ctx.storage.setupCheck(id)).toMatchObject({ others: [".env", "moved.jsonl"], heldPrivate: true });

      // Committed as plain files once, a repository of its own since: the history still has them.
      fs.mkdirSync(path.join(at, "code"));
      fs.writeFileSync(path.join(at, "code", "secret"), "");
      git(at, "add", "-A");
      git(at, "commit", "-qm", "code");
      git(at, "init", "-q", path.join(at, "code"));
      expect((await ctx.storage.setupCheck(id)).others).toEqual([".env", "code", "moved.jsonl"]);

      // The other side of a merge under way goes out with the commit that ends it.
      git(at, "checkout", "-qb", "late");
      fs.writeFileSync(path.join(at, "passing.txt"), "");
      git(at, "add", "passing.txt");
      git(at, "commit", "-qm", "in");
      git(at, "rm", "-q", "passing.txt");
      git(at, "commit", "-qm", "out");
      git(at, "checkout", "-q", "main");
      git(at, "merge", "-q", "--no-ff", "--no-commit", "late");
      expect((await ctx.storage.setupCheck(id)).others).toContain("passing.txt");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("stops a root binding made before the project took the repository", async () => {
    const { ctx, project } = await machine([storageGit]);
    const id = project.id;
    try {
      ctx.plugin({ name: "scoped-folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
      await settle();
      const remote = bare();
      await ctx.files.write(id, "notes.md", "hello\n");
      expect((await ctx.files.bind(id, "scoped-folder", { path: remote, directory: "" })).state).toBe("synced");
      await ctx.storage.bind(id, "git", { remote, branch: "main" });
      const tip = git(remote, "rev-parse", "main");
      await ctx.files.write(id, "later.md", "not shared\n");
      const status = await ctx.files.sync(id);
      expect(status.state).toBe("error");
      expect(status.detail).toMatch(/holds the project itself/);
      expect(git(remote, "rev-parse", "main")).toBe(tip);
      expect((await ctx.files.read(id, "later.md"))?.body).toBe("not shared\n");
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
