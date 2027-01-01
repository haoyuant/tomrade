/**
 * What a plugin wrote just before it is switched off goes out, and is there once it is on again.
 */
import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { spawnBudget } from "@tomradex/testkit";
import { readArtifact } from "@tomradex/storage";
import { bareRemote, bind, edit, everPushed, git, mate, owner, pushed, talkPlugin, tmp } from "./ticks-kit.js";

describe("data of a plugin that does not run here, not pushed yet when a teammate's news comes in", () => {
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
});
