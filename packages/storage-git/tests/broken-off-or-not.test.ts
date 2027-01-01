/**
 * A folder that does not read, or changed, though Tomrade was not broken off there, and what is mended after it was.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Context } from "cordis";
import { spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, readArtifact } from "@tomradex/storage";
import { bareRemote, bind, boot, checkout, edit, git, notesPlugin, owner, pushed } from "./ticks-kit.js";
import { behind, cutAt, cuts, everThere, items, midway, page, someone, titles, tornWrite } from "./broken-off-kit.js";

describe("a folder something else changed, not read here yet", () => {
  describe("because Tomrade was broken off", () => {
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
});
