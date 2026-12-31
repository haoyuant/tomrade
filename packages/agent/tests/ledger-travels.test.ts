/** The record of the tools a run called travels with the conversation, from every machine that ran one. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { disposeFresh, fresh, settle, spawnBudget } from "@tomradex/testkit";
import { Storage, readArtifact } from "@tomradex/storage";
import storageGit from "@tomradex/storage-git";
import { AgentStore, BRIEF_MIGRATIONS, BRIEF_TABLES, MIGRATIONS, TABLES } from "../src/store.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-ledger-travels-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(root, { recursive: true, force: true });
});
const tmp = (name: string) => fs.mkdtempSync(path.join(root, `${name}-`));
const QUIET = { snapshotIdleMs: 3_600_000, snapshotMaxMs: 3_600_000, watch: false, reconcileMs: 0, remoteFreshMs: 0, remoteRetryMs: 0, visibilityMs: 0 };

async function boot(device: string) {
  const agent = {
    name: "agent-tables",
    inject: ["db"],
    apply(ctx: { db: { migrate(ns: string, up: unknown, opts: unknown): void } }) {
      ctx.db.migrate("agent", MIGRATIONS, { tables: TABLES });
      ctx.db.migrate("brief", BRIEF_MIGRATIONS, { tables: BRIEF_TABLES });
    }
  };
  const { ctx } = await fresh({ hubDir: tmp("hub"), cacheDir: tmp("cache"), device, plugins: [[Storage, QUIET], storageGit, agent as never] });
  await settle();
  await ctx.storage.ready;
  const store = new AgentStore(ctx.db);
  const on = (id: string) => ({
    ctx,
    id,
    store,
    sync: () => ctx.storage.sync(id),
    /** A run in the thread that called two tools. */
    ran: (threadId: string, what: string) => {
      const run = store.beginRun(id, threadId, "claude-code");
      store.appendLedger(id, run.id, 1, "read", { what }, true, `${what} 1`, 5);
      store.appendLedger(id, run.id, 2, "write", { what }, true, `${what} 2`, 5);
    },
    called: () => (ctx.db.for(id).prepare("SELECT summary FROM plugin_agent_ledger ORDER BY summary").all() as { summary: string }[]).map((r) => r.summary)
  });
  return { ctx, on };
}

/** Two machines with the conversation in step, and one run of an earlier Tomrade in it, numbered from 1. */
async function pair() {
  const remote = tmp("remote");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  const first = await boot("one");
  const a = first.on(first.ctx.projects.create({ name: "Shop" }).id);
  await a.ctx.storage.publish(a.id);
  const thread = a.store.createThread(a.id, "claude-code", "Tea").id;
  const old = a.store.beginRun(a.id, thread, "claude-code");
  const count = a.ctx.db.for(a.id).prepare("INSERT INTO plugin_agent_ledger (run_id, seq, tool, args_json, ok, summary, ms) VALUES (?, ?, 'read', '{}', 1, ?, 5)");
  count.run(old.id, 1, "old 1");
  count.run(old.id, 2, "old 2");
  await a.ctx.storage.setExports(a.id, ["agent"]);
  await a.ctx.storage.bind(a.id, "git", { remote, branch: "main" });
  const second = await boot("two");
  const b = second.on(await second.ctx.storage.attachRemote("git", { remote, branch: "main" }));
  await b.ctx.storage.setExports(b.id, ["agent"]);
  await b.sync();
  await a.sync();
  return { a, b, thread };
}

it("both machines have the calls of both after each ran an agent, and those from before once", async () => {
  const { a, b, thread } = await pair();
  expect(b.called()).toEqual(["old 1", "old 2"]);
  a.ran(thread, "a");
  b.ran(thread, "b");
  await a.sync();
  await b.sync();
  await a.sync();
  const all = ["a 1", "a 2", "b 1", "b 2", "old 1", "old 2"];
  expect(a.called()).toEqual(all);
  expect(b.called()).toEqual(all);
  const written = readArtifact(a.ctx.storage.entry(a.id)!.dir!)!.plugins!.agent!.plugin_agent_ledger!;
  expect(written.map((r) => r.summary).sort()).toEqual(all);
}, spawnBudget(30_000));

it("an earlier Tomrade goes on counting from there with numbers that are held exactly", async () => {
  const { ctx, on } = await boot("alone");
  const a = on(ctx.projects.create({ name: "Shop" }).id);
  const thread = a.store.createThread(a.id, "claude-code", "Tea").id;
  a.ran(thread, "a");
  const db = a.ctx.db.for(a.id);
  const run = a.store.beginRun(a.id, thread, "claude-code");
  // Its own insert, which leaves the number to SQLite.
  for (const seq of [1, 2]) db.prepare("INSERT INTO plugin_agent_ledger (run_id, seq, tool, args_json, ok, summary, ms) VALUES (?, ?, 'read', '{}', 1, 'theirs', 5)").run(run.id, seq);
  const ids = (db.prepare("SELECT id FROM plugin_agent_ledger").all() as { id: number }[]).map((r) => r.id);
  expect(new Set(ids).size).toBe(4);
  expect(ids.every((id) => Number.isSafeInteger(id))).toBe(true);
});
