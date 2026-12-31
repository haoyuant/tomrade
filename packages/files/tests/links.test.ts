import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { fresh, settle, spawnBudget } from "@tomradex/testkit";
import { Settings } from "@tomradex/settings";
import { Storage } from "@tomradex/storage";
import { Files, createGitBackend } from "@tomradex/files";
import { FolderFileStore } from "../src/folder-store.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-files-links-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
let n = 0;

const folderBackend = createGitBackend({
  id: "folder",
  title: "A folder",
  configSchema: z.object({ path: z.string().min(1), branch: z.string().default("main") }),
  defaults: { path: "", branch: "main" },
  remote: (c) => ({ url: c.path, branch: c.branch })
});

/** A project whose files are shared, by a binding that came with it, in the person's own checkout or beside the project. */
async function machine(git: "shared" | "dedicated", files: Record<string, unknown> = {}) {
  const hubDir = path.join(root, `hub-${n++}`);
  fs.mkdirSync(hubDir, { recursive: true });
  const bag = await fresh({
    hubDir,
    plugins: [
      [Settings, { path: path.join(hubDir, "settings.json") }],
      [Storage, { snapshotIdleMs: 60_000, snapshotMaxMs: 60_000, watch: false, reconcileMs: 0 }],
      [Files, { watch: false, autoSyncMs: 0, ...files }]
    ]
  });
  await settle();
  await bag.ctx.storage.ready;
  bag.ctx.plugin({ name: "folder-backend", inject: ["files"], apply: (c) => void c.files.register(folderBackend) });
  await settle();
  const id = bag.project.id;
  bag.hub.catalog.patchProject(id, { git });
  const dir = bag.ctx.storage.entry(id)!.dir!;
  const place = git === "shared" ? path.join(dir, ".tomrade", "files") : path.join(dir, "files");
  const remote = path.join(root, `remote-${n++}.git`);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const outside = path.join(root, `outside-${n++}`);
  fs.mkdirSync(path.join(outside, "deep"), { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
  fs.writeFileSync(path.join(outside, "deep", "more.txt"), "more");
  const untouched = () => {
    expect((fs.readdirSync(outside, { recursive: true }) as string[]).map((f) => f.split(path.sep).join("/")).sort()).toEqual(["deep", "deep/more.txt", "secret.txt"]);
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("secret");
  };
  const sent = () => execFileSync("git", ["-C", remote, "log", "--all", "--name-only", "--format="], { encoding: "utf8" });
  return { ...bag, files: bag.ctx.files, id, dir, place, remote, outside, untouched, sent };
}

const link = (to: string, at: string) => {
  fs.rmSync(at, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(to, at, "junction");
};

describe("a link where the files' folder should be", { timeout: spawnBudget(30_000) }, () => {
  for (const git of ["shared", "dedicated"] as const) {
    it(`shares, saves and deletes nothing of what it leads to (${git})`, async () => {
      const a = await machine(git);
      try {
        link(a.outside, a.place);
        a.files.remotes.set(a.id, "folder", { path: a.remote, branch: "main" });
        await a.files.syncAll();
        await expect(a.files.sync(a.id)).rejects.toThrow(/is a link/);
        await expect(a.files.write(a.id, "new.md", "new")).rejects.toThrow(/is a link/);
        await expect(a.files.remove(a.id, "secret.txt")).rejects.toThrow(/is a link/);
        await expect(a.files.tree(a.id)).rejects.toThrow(/is a link/);
        expect((await a.files.info(a.id)).status).toMatchObject({ state: "unavailable", detail: expect.stringContaining(a.place) });
        a.untouched();
        expect(a.sent()).toBe("");
        // Gone, the files work again.
        fs.rmSync(a.place);
        await a.files.write(a.id, "mine.md", "mine");
        expect((await a.files.sync(a.id)).state).toBe("synced");
        expect(a.sent()).toContain("mine.md");
        a.untouched();
      } finally {
        await a.ctx.fiber.dispose();
      }
    });
  }

  it("is noticed while the files are open, by the store's own timers too", async () => {
    const a = await machine("dedicated", { pushMs: 50, settleMs: 50 });
    try {
      expect((await a.files.bind(a.id, "folder", { path: a.remote, branch: "main" })).state).toBe("synced");
      const store = await a.files.store(a.id);
      await a.files.write(a.id, "mine.md", "mine");
      // With its repository along, or the store would only fail for want of one.
      fs.cpSync(path.join(a.place, ".git"), path.join(a.outside, ".git"), { recursive: true });
      link(a.outside, a.place);
      const before = execFileSync("git", ["-C", a.outside, "rev-parse", "HEAD"], { encoding: "utf8" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect((await store.sync().catch(() => ({ state: "refused" }))).state).not.toBe("synced");
      await expect(store.write("new.md", Buffer.from("new"))).rejects.toThrow(/is a link/);
      await expect(a.files.sync(a.id)).rejects.toThrow(/is a link/);
      expect(execFileSync("git", ["-C", a.outside, "rev-parse", "HEAD"], { encoding: "utf8" })).toBe(before);
      fs.rmSync(path.join(a.outside, ".git"), { recursive: true });
      a.untouched();
      expect(a.sent()).not.toContain("secret.txt");
    } finally {
      await a.ctx.fiber.dispose();
    }
  });

  it("is refused for the files kept aside", async () => {
    const a = await machine("dedicated");
    try {
      link(a.outside, path.join(a.dir, ".tomrade", "files-archive"));
      await a.files.write(a.id, "mine.md", "mine");
      await expect(a.files.readVersion(a.id, { fileId: "x", versionId: "0".repeat(40) })).rejects.toThrow(/is a link/);
      a.untouched();
    } finally {
      await a.ctx.fiber.dispose();
    }
  });
});

describe("a link among the files", { timeout: spawnBudget(30_000) }, () => {
  for (const how of ["with git", "without git"]) {
    it(`leads no read, write or delete out of the folder (${how})`, async () => {
      const a = await machine("dedicated");
      try {
        await a.files.write(a.id, "mine.md", "mine");
        link(a.outside, path.join(a.place, "out"));
        const store = how === "with git" ? await a.files.store(a.id) : new FolderFileStore(a.place, { detail: "", onChange: () => {} });
        const body = Buffer.from("new");
        for (const step of [
          () => store.write("out/new.md", body),
          () => store.write("out/secret.txt", body),
          () => store.mkdir("out/folder"),
          () => store.move("mine.md", "out/mine.md"),
          () => store.move("out/secret.txt", "taken.txt"),
          () => store.copy("mine.md", "out/mine.md"),
          () => store.copy("out/secret.txt", "taken.txt"),
          () => store.remove("out/secret.txt")
        ]) await expect(step()).rejects.toThrow(/is a link/);
        expect(await store.read("out/secret.txt")).toBeNull();
        expect((await store.read("mine.md"))?.body).toBe("mine");
        a.untouched();
        // The link itself may go: that is what the message asks for.
        await store.remove("out");
        expect(fs.existsSync(path.join(a.place, "out"))).toBe(false);
        a.untouched();
      } finally {
        await a.ctx.fiber.dispose();
      }
    });
  }

  it("takes no imported folder out, and gives an agent no title from outside", async () => {
    const a = await machine("dedicated");
    try {
      await a.files.write(a.id, "notes/plan.md", "# Plan");
      link(a.outside, path.join(a.place, "out"));
      const source = path.join(root, `source-${n++}`);
      fs.mkdirSync(source);
      fs.writeFileSync(path.join(source, "f.txt"), "f");
      await expect(a.files.importFiles(a.id, "out", [source])).rejects.toThrow(/is a link/);
      a.untouched();
      if (process.platform === "win32") return;
      const elsewhere = path.join(root, `elsewhere-${n++}.md`);
      fs.writeFileSync(elsewhere, "# SECRET-TITLE");
      fs.symlinkSync(elsewhere, path.join(a.place, "notes", "README.md"));
      expect(JSON.stringify(await a.files.agentIndex(a.id))).not.toContain("SECRET-TITLE");
    } finally {
      await a.ctx.fiber.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("hides that file alone from the tickets, and a ledger names nothing outside", async () => {
    const a = await machine("dedicated");
    try {
      const one = await a.files.write(a.id, "a.md", "a");
      const two = await a.files.write(a.id, "b.md", "b");
      fs.rmSync(path.join(a.place, "b.md"));
      fs.symlinkSync(path.join(a.outside, "secret.txt"), path.join(a.place, "b.md"));
      const rel = path.relative(fs.realpathSync(a.place), fs.realpathSync(path.join(a.outside, "secret.txt"))).split(path.sep).join("/");
      fs.appendFileSync(path.join(a.place, ".tomrade-files", "ids.jsonl"), `${JSON.stringify({ id: "evil", path: rel, at: 1 })}\n`);
      expect((await a.files.describeFiles(a.id, [one.fileId!, two.fileId!, "evil"])).map((f) => f.path)).toEqual(["a.md"]);
    } finally {
      await a.ctx.fiber.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("is not followed by the marker of an empty folder", async () => {
    const a = await machine("dedicated");
    try {
      await a.files.write(a.id, "docs/a.md", "a");
      fs.symlinkSync(path.join(a.outside, "made"), path.join(a.place, "docs", ".keep"));
      await a.files.mkdir(a.id, "docs");
      a.untouched();
    } finally {
      await a.ctx.fiber.dispose();
    }
  });

  it.skipIf(process.platform === "win32")("is not followed by what a new store writes first, nor by .gitignore beside it", async () => {
    const a = await machine("dedicated");
    try {
      const made = path.join(a.outside, "made.txt");
      fs.mkdirSync(a.place, { recursive: true });
      for (const name of [".gitattributes", ".gitignore"]) fs.symlinkSync(made, path.join(a.place, name));
      await a.files.write(a.id, "mine.md", "mine");
      a.untouched();
      a.files.close(a.id);

      fs.rmSync(path.join(a.dir, ".gitignore"), { force: true });
      fs.symlinkSync(path.join(a.outside, "secret.txt"), path.join(a.dir, ".gitignore"));
      expect((await a.files.info(a.id)).status).toMatchObject({ state: "unavailable", detail: expect.stringContaining(".gitignore") });
      a.untouched();
    } finally {
      await a.ctx.fiber.dispose();
    }
  });
});
