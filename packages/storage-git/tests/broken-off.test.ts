/**
 * Tomrade stopped anywhere on its way from the remote's news to a folder and a cache that have them.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, readArtifact } from "@tomradex/storage";
import { bareRemote, bind, boot, edit, git, inFolder, madeAnew, mate, notesPlugin, owner, pushed, talkPlugin } from "./ticks-kit.js";
import { afterLanding, behind, CUT, cutAt, cuts, everThere, items, logOf, midway, page, readme, someone, titles } from "./broken-off-kit.js";

describe("a folder something else changed, not read here yet", () => {
  describe("because Tomrade was broken off", () => {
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

    it("goes on with what no plugin here reads yet, and keeps here what somebody added in the folder meanwhile to what is not ticked here", async () => {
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
      expect(b.said()).toContain("by hand");
      for (const m of [a, b]) expect(inFolder(m.dir(), "talk")).toEqual(["a1", "a2"]);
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
  });
});
