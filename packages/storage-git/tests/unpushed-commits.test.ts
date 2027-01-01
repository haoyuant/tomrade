/**
 * What was committed here while the remote was out of reach, or never to be sent there.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { settle, spawnBudget } from "@tomradex/testkit";
import { ARTIFACT_DIR, digestState, readArtifact, type RemoteVisibility } from "@tomradex/storage";
import { bareRemote, bind, boot, checkout, edit, everPushed, git, host, manifestOf, mate, owner, pushed, talkPlugin, tmp } from "./ticks-kit.js";

describe("commits never pushed", () => {
  async function offline() {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const away = `${remote}.away`;
    fs.renameSync(remote, away);
    a.say("a2", "said offline");
    await a.storage.publish(a.id);
    return { a, remote, back: () => fs.renameSync(away, remote) };
  }

  it("do not take along what was unticked since", async () => {
    const { a, remote, back } = await offline();
    await a.tick("notes");
    a.ticket("Made offline");
    await a.storage.publish(a.id);
    back();
    await a.sync();
    expect(pushed(remote)).toEqual(["notes"]);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made offline");
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  });

  it("stay where they are when somebody's own are among them, and the status says why", async () => {
    const { a, remote, back } = await offline();
    fs.writeFileSync(path.join(a.dir(), "mine.md"), "mine");
    git(["add", "mine.md"], a.dir());
    git(["commit", "-q", "-m", "My own"], a.dir());
    await a.tick("notes");
    back();
    await a.sync();
    expect(everPushed(remote)).not.toContain("said offline");
    expect(git(["log", "--format=%s"], a.dir())).toContain("My own");
    expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("never pushed") });
  });

  it("do not take a private past to a public remote", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    await a.storage.unbind(a.id);
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  });

  it("do not take along what a teammate unticked before the news of it came", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await b.sync();
    await a.sync();
    await a.tick("notes");
    b.say("b1", "not sent yet");
    b.ticket("From the mate");
    await b.storage.publish(b.id);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From the mate");
    expect(everPushed(remote)).not.toContain("not sent yet");
  }, spawnBudget(20_000));

  it("do not go to a new remote for what the last one had", async () => {
    const a = await owner("owner", { remoteFreshMs: 60_000 });
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    a.ticket("Sent there");
    await a.sync();
    // Asked just now: that answer is still fresh when the address changes.
    await a.sync();
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  });

  it("do not take along what was unticked here and ticked again elsewhere", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const b = await mate(remote);
    fs.renameSync(remote, `${remote}.away`);
    a.say("a2", "said offline");
    await a.storage.publish(a.id);
    await a.tick("notes");
    fs.renameSync(`${remote}.away`, remote);
    await b.sync();
    await b.tick("notes");
    await b.tick("notes", "talk");
    b.say("b1");
    await b.sync();
    await a.sync();
    expect(pushed(remote)).toEqual(["notes", "talk"]);
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it("take nothing back that was fetched just before they became one", async () => {
    const { a, remote, back } = await offline();
    await a.tick("notes");
    back();
    const b = await mate(remote);
    const storage = a.storage as unknown as { clearToPush(...args: unknown[]): Promise<unknown> };
    const clear = storage.clearToPush.bind(a.storage);
    let came = false;
    storage.clearToPush = async (...args) => {
      if (!came) {
        came = true;
        b.ticket("From the mate");
        await b.sync();
        git(["fetch", "-q", "origin", "main"], a.dir());
      }
      return clear(...args);
    };
    await a.sync();
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From the mate");
    expect(everPushed(remote)).not.toContain("said offline");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it("go to a new remote with somebody's own among them where nothing was unticked", async () => {
    const a = await owner();
    await bind(a, bareRemote());
    const old = path.join(a.dir(), ARTIFACT_DIR, "plugins", "notes", "plugin_notes_old.jsonl");
    fs.writeFileSync(old, "{\"id\":\"o1\"}\n");
    git(["add", "-A"], a.dir());
    git(["commit", "-q", "-m", "My own"], a.dir());
    fs.rmSync(old);
    a.ticket("Another");
    await a.sync();
    const next = bareRemote();
    await a.storage.unbind(a.id);
    await bind(a, next);
    expect(pushed(next)).toEqual(["notes", "talk"]);
    expect(git(["log", "--format=%s"], next)).toContain("My own");
  });

  it("wait for a plugin that is off and has not said here whether it is private, where anyone can read them", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    a.say("a2", "said since");
    fs.renameSync(remote, `${remote}.away`);
    await a.storage.publish(a.id);
    fs.renameSync(`${remote}.away`, remote);
    await a.unload(talkPlugin);
    delete (a.ctx.hub.catalog as unknown as { data: { declared: Record<string, unknown> } }).data.declared.talk;
    host.visibility = "public";
    await a.sync();
    expect(everPushed(remote)).not.toContain("said since");
    expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("talk") });
    await a.load(talkPlugin);
    await a.sync();
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said since");
  });

  it("go where they were judged for when the project gets another remote meanwhile", async () => {
    const a = await owner();
    const [first, next] = [bareRemote(), bareRemote()];
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: first, branch: "main" });
    a.say("a2", "said since");
    const storage = a.storage as unknown as { clearToPush(...args: unknown[]): Promise<unknown> };
    const clear = storage.clearToPush.bind(a.storage);
    let bound: Promise<unknown> | null = null;
    storage.clearToPush = async (...args) => {
      const said = await clear(...args);
      if (!bound) {
        host.visibility = "public";
        bound = a.storage.bind(a.id, "hosted", { remote: next, branch: "main" });
        // Long enough for it to get where it waits for this push, or, waiting for none, past it.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      return said;
    };
    await a.storage.publish(a.id);
    await bound;
    expect(everPushed(first)).toContain("said since");
    expect(pushed(next)).toEqual(["notes"]);
    expect(everPushed(next)).not.toContain("talk_lines.jsonl");
  }, spawnBudget(20_000));

  it("are not judged by who could read the remote before this one", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const storage = a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } };
    const provider = storage.get("hosted");
    const ask = provider.visibility;
    let answer = (_: RemoteVisibility) => {};
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    provider.visibility = ask;
    host.visibility = "public";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    answer("private");
    await syncing;
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes"]);
  });

  it("go on to a branch the project was not cloned from, and what others put there comes in", async () => {
    const a = await owner();
    const [first, next] = [bareRemote(), bareRemote()];
    await bind(a, first);
    const b = await mate(first);
    await b.storage.bind(b.id, "git", { remote: next, branch: "trunk" });
    const c = await boot("third");
    const there = c.on(await c.ctx.storage.attachRemote("git", { remote: next, branch: "trunk" }));
    b.ticket("Made after the first push");
    await b.sync();
    expect(git(["show", `trunk:${ARTIFACT_DIR}/state/items.jsonl`], next)).toContain("Made after the first push");
    await there.sync();
    there.ticket("From the third");
    await there.sync();
    await b.sync();
    expect(b.items.list({ projectId: b.id }).map((i) => i.title)).toContain("From the third");
    b.ticket("Made just before quitting");
    await b.storage.flushAll();
    expect(git(["show", `trunk:${ARTIFACT_DIR}/state/items.jsonl`], next)).toContain("Made just before quitting");
  }, spawnBudget(20_000));

  it("are those that were judged, whatever is committed or undone in the folder meanwhile", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    const storage = a.storage as unknown as { sameOrigin(...args: unknown[]): Promise<boolean> };
    const same = storage.sameOrigin.bind(a.storage);
    const meanwhile = async (act: () => void) => {
      storage.sameOrigin = async (...args) => (act(), same(...args));
      a.ticket("Another");
      await a.storage.publish(a.id);
      storage.sameOrigin = same;
    };
    await meanwhile(() => {
      fs.writeFileSync(path.join(a.dir(), "mine.md"), "unjudged");
      git(["add", "mine.md"], a.dir());
      git(["commit", "-q", "-m", "My own"], a.dir());
    });
    expect(git(["log", "--format=%s"], remote)).not.toContain("My own");
    await a.sync();
    const tip = git(["rev-parse", "main"], remote);
    await meanwhile(() => git(["reset", "-q", "--soft", "HEAD~2"], a.dir()));
    expect(git(["merge-base", "--is-ancestor", tip, "main"], remote)).toBe("");
  }, spawnBudget(20_000));

  describe("where the remote was taken away and made again, for anyone to read", () => {
    /** `holds`: empty, with a first commit of its own, or with a copy of the project from before. */
    async function remade(holds: Holds = "nothing") {
      const { a, remote, remake } = await sent();
      remake(holds);
      return { a, remote };
    }

    type Holds = "nothing" | "a readme" | "an older copy";
    async function sent() {
      const a = await owner();
      host.visibility = "private";
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      const older = git(["rev-parse", "main"], remote);
      a.ticket("Sent before");
      await a.sync();
      expect(pushed(remote)).toEqual(["notes", "talk"]);
      const remake = (holds: Holds) => {
        const copy = `${remote}.before`;
        fs.renameSync(remote, copy);
        fs.mkdirSync(remote);
        git(["init", "--bare", "-b", "main", "."], remote);
        if (holds === "a readme") {
          const work = checkout();
          fs.writeFileSync(path.join(work, "README.md"), "made again");
          git(["add", "-A"], work);
          git(["commit", "-q", "-m", "Initial commit"], work);
          git(["push", "-q", remote, "main"], work);
        }
        if (holds === "an older copy") git(["push", "-q", remote, `${older}:refs/heads/main`], copy);
        host.visibility = "public";
        a.say("a2", "said since");
        a.ticket("Made since");
      };
      return { a, remote, remake };
    }

    it("stay here when Tomrade quits", async () => {
      const { a, remote } = await remade();
      await a.storage.flushAll();
      expect(everPushed(remote)).toBe("");
    });

    it("stay here when Tomrade quits and somebody's git has forgotten that remote", async () => {
      const { a, remote } = await remade();
      git(["fetch", "-q", "--prune", "origin"], a.dir());
      await a.storage.flushAll();
      expect(everPushed(remote)).toBe("");
    });

    it.each(["nothing", "a readme"] as const)("go there without what is private when it holds %s", async (holds) => {
      const { a, remote } = await remade(holds);
      await a.storage.publish(a.id);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));

    it("add nothing private to an older copy of the project", async () => {
      const { a, remote } = await remade("an older copy");
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("said since");
    }, spawnBudget(20_000));

    it.each([
      ["a look at the status", (a: Awaited<ReturnType<typeof owner>>) => a.storage.statusFor(a.id)],
      ["somebody's own git", (a: Awaited<ReturnType<typeof owner>>) => git(["fetch", "-q", "origin"], a.dir())]
    ] as const)("nor is that missed when %s fetched it first", async (_, fetch) => {
      const { a, remote } = await remade("a readme");
      await fetch(a);
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("nor when somebody's own git fetches it just after Tomrade asked", async () => {
      const { a, remote, remake } = await sent();
      a.ticket("On its way");
      const storage = a.storage as unknown as { askRemote(...args: unknown[]): Promise<unknown> };
      const ask = storage.askRemote.bind(a.storage);
      storage.askRemote = async (...args) => {
        storage.askRemote = ask;
        const probe = await ask(...args);
        a.say("a3", "said meanwhile");
        remake("an older copy");
        git(["fetch", "-q", "origin"], a.dir());
        return probe;
      };
      await a.storage.publish(a.id);
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toMatch(/said (since|meanwhile)/);
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));

    it.each(["connected again", "disconnected first", "connected by another spelling", "connected by its file address"] as const)("wait for the host when that remote is %s", async (how) => {
      const { a, remote } = await remade("a readme");
      host.visibility = null;
      const tip = git(["rev-parse", "main"], remote);
      await a.storage.publish(a.id);
      if (how === "disconnected first") {
        await a.storage.unbind(a.id);
        expect((await a.storage.statusFor(a.id)).state).not.toBe("error");
      }
      const spelled = { "connected by another spelling": `${remote}/`, "connected by its file address": `file://${remote}` }[how as string] ?? remote;
      await a.storage.bind(a.id, "hosted", { remote: spelled, branch: "main" });
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("Who can read it") });
      host.visibility = "public";
      await a.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("are not let out by an answer asked for before that was noticed, the first one there is", async () => {
      const a = await owner();
      host.visibility = null;
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      expect(a.storage.entry(a.id)!.visibility).toBeNull();
      const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
      const ask = provider.visibility;
      let answer: ((_: RemoteVisibility) => void) | null = null;
      provider.visibility = () => new Promise((resolve) => (answer = resolve));
      const syncing = a.sync();
      await vi.waitFor(() => expect(answer).not.toBeNull());
      provider.visibility = ask;
      host.visibility = "public";
      fs.rmSync(remote, { recursive: true, force: true });
      fs.mkdirSync(remote);
      git(["init", "--bare", "-b", "main", "."], remote);
      a.say("a2", "said since");
      await a.storage.statusFor(a.id);
      answer!("private");
      await syncing;
      await a.storage.publish(a.id);
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    }, spawnBudget(20_000));

    it("wait until it is known who can read it, a quit too, and the status says so", async () => {
      const { a, remote } = await remade("a readme");
      host.visibility = null;
      const tip = git(["rev-parse", "main"], remote);
      await a.storage.publish(a.id);
      expect(await a.storage.statusFor(a.id)).toMatchObject({ state: "error", detail: expect.stringContaining("Who can read it") });
      await a.storage.publish(a.id);
      await a.storage.flushAll();
      expect(git(["rev-parse", "main"], remote)).toBe(tip);
      host.visibility = "public";
      await a.sync();
      expect(pushed(remote)).toEqual(["notes"]);
      expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
      expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    }, spawnBudget(20_000));
  });

  describe("when Tomrade quits long after it was told who can read the remote", () => {
    async function dayOld(at = Date.now() - 86_400_000) {
      const a = await owner();
      host.visibility = "private";
      const remote = bareRemote();
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      a.ctx.hub.catalog.patchProject(a.id, { visibilityAt: at });
      host.visibility = "public";
      return { a, remote };
    }

    it("stay here if something private is among them", async () => {
      const { a, remote } = await dayOld();
      a.say("a2", "said since");
      await a.storage.flushAll();
      expect(everPushed(remote)).not.toContain("said since");
    });

    it("stay here too if the clock was set back since", async () => {
      const { a, remote } = await dayOld(Date.now() + 86_400_000);
      a.say("a2", "said since");
      await a.storage.flushAll();
      expect(everPushed(remote)).not.toContain("said since");
    });

    it("go if nothing private is", async () => {
      const { a, remote } = await dayOld();
      a.ticket("Made since");
      await a.storage.flushAll();
      expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
    });
  });

  it("are not pushed when it is unticked while the push is about to start", async () => {
    const a = await owner();
    const remote = bareRemote();
    await bind(a, remote);
    a.say("a2", "said just now");
    const storage = a.storage as unknown as { askRemote(...args: unknown[]): Promise<unknown> };
    const ask = storage.askRemote.bind(a.storage);
    let unticked: Promise<unknown> | null = null;
    storage.askRemote = (...args) => {
      unticked ??= a.tick("notes");
      return ask(...args);
    };
    await a.storage.publish(a.id);
    await unticked;
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said just now");
  });

  it("are judged by the latest answer on who can read the remote, not by a late one to an earlier question", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const ask = provider.visibility;
    let answer = (_: RemoteVisibility) => {};
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    provider.visibility = ask;
    host.visibility = "public";
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    answer("private");
    await syncing;
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes"]);
  });

  it("are judged by what the host says of a new remote, not by a doubt about the last one that comes in meanwhile", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    type Probing = { probe(...args: (string | undefined)[]): Promise<unknown> };
    const folder = Object.getPrototypeOf((a.storage as unknown as { git(dir: string): Probing }).git(a.dir())) as Probing;
    const real = folder.probe;
    let held = false;
    const probe = vi.spyOn(folder, "probe").mockImplementation(async function (this: Probing, ...args) {
      if (!held && (args[1] ?? "origin") === "origin") {
        held = true;
        await vi.waitFor(() => expect(git(["remote", "get-url", "origin"], a.dir())).toBe(remote), { timeout: 10_000 });
      }
      return real.apply(this, args);
    });
    try {
      const looking = a.storage.statusFor(a.id);
      await vi.waitFor(() => expect(held).toBe(true));
      const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
      const ask = provider.visibility;
      provider.visibility = async () => {
        host.visibility = null;
        provider.visibility = ask;
        return "public";
      };
      await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
      await looking;
    } finally {
      probe.mockRestore();
    }
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it.each(["the same, known to be public", "another"] as const)("wait for the host when the remote connected after the last was taken off is %s", async (which) => {
    const a = await owner();
    const same = which !== "another";
    host.visibility = same ? "public" : "private";
    let remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.storage.unbind(a.id);
    if (!same) remote = bareRemote();
    a.say("a2", "said since");
    expect((await a.tick("notes", "talk")).exports).toEqual(["notes", "talk"]);
    host.visibility = null;
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    expect(everPushed(remote)).not.toContain("said since");
    host.visibility = "public";
    await a.sync();
    await a.storage.publish(a.id);
    expect(pushed(remote)).toEqual(["notes"]);
    expect(everPushed(remote)).not.toContain("said since");
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  }, spawnBudget(20_000));

  it.each(["the same", "another"] as const)("are judged by what the host says of %s repository, not by an answer from before it was connected", async (which) => {
    const a = await owner();
    let remote = bareRemote();
    await bind(a, remote);
    if (which === "another") remote = bareRemote();
    a.say("a2", "said since");
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const answers: ((_: RemoteVisibility) => void)[] = [];
    provider.visibility = () => new Promise((resolve) => answers.push(resolve));
    const binding = a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await vi.waitFor(() => expect(answers.length).toBeGreaterThan(0));
    const syncing = a.sync();
    await settle();
    const answering = setInterval(() => answers.splice(0).forEach((answer) => answer("public")), 50);
    await Promise.all([binding, syncing]).finally(() => clearInterval(answering));
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("are not let out by an answer to a question from before the remote was connected again", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const ask = provider.visibility;
    let answer: ((_: RemoteVisibility) => void) | null = null;
    provider.visibility = () => new Promise((resolve) => (answer = resolve));
    const syncing = a.sync();
    await vi.waitFor(() => expect(answer).not.toBeNull());
    provider.visibility = ask;
    host.visibility = null;
    await a.storage.unbind(a.id);
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    a.say("a2", "said since");
    answer!("private");
    await syncing;
    await a.storage.publish(a.id);
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("wait for the host when another remote takes the last one's place", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("error");
    expect(git(["branch", "--list"], remote)).toBe("");
    host.visibility = "private";
    await a.sync();
    expect(pushed(remote)).toEqual(["notes", "talk"]);
  }, spawnBudget(20_000));

  it.each(["changes", "deletes"] as const)("stay as they are here when a remote now public is connected again, whatever a teammate %s there", async (does) => {
    const a = await owner();
    a.say("a2");
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    await a.storage.unbind(a.id);
    if (does === "changes") b.say("a1", "changed by the mate");
    else b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a2'").run();
    b.ticket("From the mate");
    await b.sync();
    host.visibility = "public";
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.sync();
    expect(a.said()).toEqual(["a1", "a2"]);
    expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("From the mate");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it.each(["changes", "deletes"] as const)("stay as they are here while the host is silent, whatever a teammate %s there", async (does) => {
    const a = await owner();
    a.say("a2");
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    await b.tick("notes", "talk");
    await a.sync();
    if (does === "changes") b.say("a1", "changed by the mate");
    else b.ctx.db.for(b.id).prepare("DELETE FROM plugin_talk_lines WHERE id = 'a2'").run();
    b.ticket("From the mate");
    await b.sync();
    host.visibility = null;
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    expect(a.said()).toEqual(["a1", "a2"]);
    host.visibility = "public";
    await a.sync();
    expect(a.said()).toEqual(["a1", "a2"]);
    expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("From the mate");
    expect(pushed(remote)).toEqual(["notes"]);
  }, spawnBudget(20_000));

  it("go on by themselves, and the status says no more of it, once the settings have asked who can read the remote", async () => {
    const a = await owner("owner", { snapshotIdleMs: 50 });
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("error");
    host.visibility = "private";
    await a.storage.setupCheck(a.id, "beside");
    await vi.waitFor(() => expect(pushed(remote)).toEqual(["notes", "talk"]), { timeout: 10_000 });
    await vi.waitFor(async () => expect((await a.storage.statusFor(a.id)).state).toBe("synced"), { timeout: 10_000 });
  }, spawnBudget(20_000));

  it("are judged by the answer there is when a remote is connected twice at once", async () => {
    const a = await owner();
    host.visibility = "private";
    await a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" });
    const remote = bareRemote();
    const provider = (a.storage as unknown as { get(id: string): { visibility(): Promise<RemoteVisibility> } }).get("hosted");
    const answers: (RemoteVisibility | null)[] = [null, "public"];
    provider.visibility = async () => {
      const said = answers.shift();
      if (!said) throw new Error("no answer");
      return said;
    };
    await Promise.all([1, 2].map(() => a.storage.bind(a.id, "hosted", { remote, branch: "main" })));
    expect(a.storage.entry(a.id)!.visibility).toBe("public");
    expect(everPushed(remote)).not.toContain("talk_lines.jsonl");
  }, spawnBudget(20_000));

  it("are no error while the host is silent and there are none to push", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    host.visibility = null;
    expect((await a.storage.bind(a.id, "hosted", { remote, branch: "main" })).state).toBe("synced");
    a.say("a2", "said since");
    await a.storage.publish(a.id);
    expect((await a.storage.statusFor(a.id)).state).toBe("error");
    expect(everPushed(remote)).not.toContain("said since");
  }, spawnBudget(20_000));

  it("go to a branch named within the last one's name", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    git(["branch", "-m", "main", "other"], remote);
    await a.storage.bind(a.id, "hosted", { remote, branch: "main/x" });
    a.ticket("Made since");
    await a.sync();
    expect((await a.storage.statusFor(a.id)).state).toBe("synced");
    expect(git(["show", `main/x:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("Made since");
  }, spawnBudget(20_000));

  it("are not held up by what others push in the ordinary way", async () => {
    const a = await owner();
    host.visibility = "private";
    const remote = bareRemote();
    await a.storage.bind(a.id, "hosted", { remote, branch: "main" });
    const b = await mate(remote);
    host.asked = 0;
    b.ticket("From the mate");
    await b.sync();
    a.ticket("From here");
    await a.storage.publish(a.id);
    expect(git(["show", `main:${ARTIFACT_DIR}/state/items.jsonl`], remote)).toContain("From here");
    expect(host.asked).toBe(0);
  }, spawnBudget(20_000));
});

it("a list that is no list is taken for an empty one", async () => {
  const a = await owner();
  a.ticket("Gone there");
  await a.storage.publish(a.id);
  edit(a.dir(), (state) => {
    (state.manifest as { exports: unknown }).exports = { notes: true };
    state.tables.items = [];
  });
  await a.storage.refresh(a.id);
  await a.storage.publish(a.id);
  expect(Array.isArray(manifestOf(a.dir()).exports)).toBe(true);
});

it.each(["bind", "claim"] as const)("a %s that waited while the project moved to somebody's code changes nothing there", async (what) => {
  const a = await owner();
  const from = a.dir();
  const code = checkout();
  if (what === "claim") git(["init", "-b", "main", "."], from);
  host.visibility = "private";
  const storage = a.storage as unknown as { inTurn(...args: unknown[]): Promise<unknown> };
  const inTurn = storage.inTurn.bind(a.storage);
  storage.inTurn = async (...args) => {
    storage.inTurn = inTurn;
    await a.storage.setFolder(a.id, code);
    return inTurn(...args);
  };
  await expect(what === "bind" ? a.storage.bind(a.id, "hosted", { remote: bareRemote(), branch: "main" }) : a.storage.claim(a.id)).rejects.toThrow(/moved/);
  expect(a.storage.entry(a.id)).toMatchObject({ dir: code, git: "shared", remote: null });
});

it("a rebuild that waited while the project moved does not take the folder it left for the one it is in", async () => {
  const a = await owner();
  const first = a.dir();
  await a.storage.setFolder(a.id, tmp("second"));
  a.ticket("Made in the second");
  a.note("p2");
  await a.storage.publish(a.id);
  const moving = a.storage.setFolder(a.id, first);
  const storage = a.storage as unknown as { inTurn(...args: unknown[]): Promise<unknown> };
  const inTurn = storage.inTurn.bind(a.storage);
  let rebuilt: Promise<unknown> | null = null;
  // Asked for once the move has its turn, so that it waits right behind it.
  storage.inTurn = (...args) => {
    storage.inTurn = inTurn;
    const turn = inTurn(...args);
    rebuilt = a.storage.rebuild(a.id).then(() => "rebuilt", (error: Error) => error.message);
    return turn;
  };
  await moving;
  expect(await rebuilt).toMatch(/moved/);
  expect(a.items.list({ projectId: a.id }).map((i) => i.title)).toContain("Made in the second");
  expect(a.noted()).toEqual(["p1", "p2"]);
});

it("tags on the remote stay there, and do not stop a project syncing", async () => {
  const a = await owner();
  const remote = bareRemote();
  await bind(a, remote);
  const b = await mate(remote);
  git(["tag", "release"], a.dir());
  a.ticket("Tagged");
  await a.sync();
  for (const tag of ["release/1", "origin/main"]) git(["update-ref", `refs/tags/${tag}`, "refs/heads/main"], remote);
  git(["tag", "release"], b.dir());
  await b.sync();
  a.ticket("Made after the tags");
  await a.sync();
  b.ticket("From the mate");
  await b.sync();
  await a.sync();
  expect(git(["tag", "--list"], b.dir())).toBe("release");
  for (const m of [a, b]) expect(m.items.list({ projectId: m.id }).map((i) => i.title)).toEqual(expect.arrayContaining(["Made after the tags", "From the mate"]));
}, spawnBudget(20_000));

it("a folder's files with names no plugin has are left out, and do not stop it syncing", async () => {
  const a = await owner();
  const state = readArtifact(a.dir())!;
  for (const ns of ["no-name", path.join("deep", "notes")]) {
    fs.mkdirSync(path.join(a.dir(), ARTIFACT_DIR, "plugins", ns), { recursive: true });
    fs.writeFileSync(path.join(a.dir(), ARTIFACT_DIR, "plugins", ns, "plugin_notes_pages.jsonl"), "{}\n");
    state.plugins[ns] = { plugin_notes_pages: [{}] };
  }
  state.manifest.snapshot!.digest = digestState(state);
  fs.writeFileSync(path.join(a.dir(), ARTIFACT_DIR, "project.json"), JSON.stringify(state.manifest));
  await a.storage.refresh(a.id);
  expect(a.storage.loadPublished(a.id)).not.toBeNull();
  expect(a.noted()).toEqual(["p1"]);
  a.ticket("Goes on");
  await a.storage.publish(a.id);
  expect((await a.storage.statusFor(a.id)).state).toBe("synced");
  expect(readArtifact(a.dir())!.tables.items.map((i) => i.title)).toContain("Goes on");
});
