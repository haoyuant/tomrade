import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";
import { ProjectDb } from "@tomradex/db";
import { ARTIFACT_DIR, Storage } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";
import { disposeFresh, fresh, settle } from "@tomradex/testkit";
import type { Channels } from "@tomradex/ipc";
import { PERSON, deskOf, type Caller, type LessonInput } from "@tomradex/memory";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-memory-"));
afterAll(async () => {
  await disposeFresh();
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
let n = 0;
export const tmp = (name: string): string => {
  const dir = path.join(root, `${name}-${n++}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
export const git = (args: string[], cwd: string): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
export const bare = (): string => {
  const dir = tmp("remote");
  git(["init", "--bare", "-b", "main", "."], dir);
  // Git packs in the background after a push, and a clone by path may copy a file as it goes.
  git(["config", "receive.autogc", "false"], dir);
  return dir;
};

const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0 };

/** One computer with its own Tomrade. `memory: false` is one from before there were entries. */
export async function machine(device = "first", opts: { memory?: boolean; plugins?: unknown[] } = {}) {
  const dir = tmp("private");
  const bag = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, memory: opts.memory === false ? false : { dir, copyPauseMs: 20 }, plugins: [[Storage, QUIET], storageGit, ...(opts.plugins ?? [])] as never });
  const { ctx } = bag;
  await ctx.storage.ready;
  const on = (id: string) => {
    const artifact = () => path.join(ctx.storage.entry(id)!.dir!, ARTIFACT_DIR);
    const at = (rel: string) => path.join(artifact(), rel);
    /** Its files follow in storage's own time; here they are waited for. */
    const out = async <T>(done: Promise<T>): Promise<T> => {
      const result = await done;
      await ctx.storage.wrote(id);
      return result;
    };
    return {
      ...bag,
      id,
      storage: ctx.storage,
      memory: ctx.memory,
      desk: opts.memory === false ? (null as never) : deskOf(ctx),
      dir: () => ctx.storage.entry(id)!.dir!,
      /** What stays on this computer, as another program would open it. */
      withOwn: <T>(run: (db: ProjectDb) => T): T => {
        const db = new ProjectDb("test", path.join(dir, "memory.db"));
        try {
          return run(db);
        } finally {
          db.close();
        }
      },
      read: (rel: string) => (fs.existsSync(at(rel)) ? fs.readFileSync(at(rel), "utf8") : null),
      write: (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
        fs.writeFileSync(at(rel), text);
      },
      remove: (rel: string) => fs.rmSync(at(rel)),
      /** The files below `docs/decisions`, by name. */
      notes: () => (fs.existsSync(at("docs/decisions")) ? fs.readdirSync(at("docs/decisions")).sort() : []),
      sync: () => ctx.storage.sync(id),
      publish: () => ctx.storage.publish(id),
      refresh: () => ctx.storage.refresh(id),
      told: () => ctx.memory.deliver({ projectId: id }, "turn")[0]!,
      waiting: () => deskOf(ctx).ledger.waiting(id),
      setRules: (text: string) => out(deskOf(ctx).editRules(id, text, PERSON)),
      /** The person's answer to something that waits. */
      answer: (waiting: string, yes: boolean) => out(deskOf(ctx).settle(id, waiting, yes)),
      propose: (text: string, caller: Partial<Caller> = {}) => out(ctx.memory.remember({ kind: "rule", projectId: id, text }, { by: "ai:test", via: "propose_rule", connection: "terminal", ...caller })),
      leave: (title: string, body = title, more: Partial<LessonInput> = {}, caller: Partial<Caller> = {}) =>
        out(ctx.memory.remember({ kind: "lesson", projectId: id, input: { title, body, from: "found", ...more } }, { by: "ai:test", via: "remember", run: { id: "r", projectId: id, threadId: "terminal" }, ...caller })),
      lessonsTold: () => ctx.memory.deliver({ projectId: id }, "session").find((section) => section.kind === "lesson")?.text.split("\n").filter(Boolean) ?? [],
      decide: (title: string, caller: Partial<Caller> = {}, more: Record<string, unknown> = {}) =>
        out(ctx.memory.remember({ kind: "decision", projectId: id, input: { title, context: "Why.", decision: "What.", ...more } }, { by: "ai:test", via: "record_decision", connection: "terminal", ...caller }))
    };
  };
  await settle();
  /** The app's screens, called as they call. */
  const screens = async () => {
    const handlers = new Map<string, (...args: never[]) => unknown>();
    ctx.provide("ipc", { handle: (name: string, handler: (...args: never[]) => unknown) => void handlers.set(name, handler), send: () => {} } as never);
    await settle();
    return async <K extends Extract<keyof Channels, `memory.${string}`>>(name: K, ...args: Parameters<Channels[K]>): Promise<Awaited<ReturnType<Channels[K]>>> => (await handlers.get(name)!(...(args as never[]))) as Awaited<ReturnType<Channels[K]>>;
  };
  return { ...on(bag.project.id), on, screens };
}
export type Machine = Awaited<ReturnType<typeof machine>>;
export type Seat = ReturnType<Machine["on"]>;

/** Two computers sharing one project over a remote. `before` works on the first before the second joins. */
export async function pair(before: (a: Seat) => unknown = () => {}, opts: { first?: { memory?: boolean; plugins?: unknown[] }; second?: { memory?: boolean; plugins?: unknown[] } } = {}) {
  const remote = bare();
  const a: Seat = await machine("first", opts.first);
  await before(a);
  await a.storage.bind(a.id, "git", { remote, branch: "main" });
  await a.sync();
  const second = await machine("second", opts.second);
  await second.storage.attachRemote("git", { remote, branch: "main" });
  await settle();
  const b = second.on(a.id);
  /** Each committed on its own, then both heard of the other. */
  const meet = async () => {
    await a.publish();
    await b.publish();
    await a.sync();
    await b.sync();
    await a.sync();
  };
  return { a, b, remote, meet };
}
