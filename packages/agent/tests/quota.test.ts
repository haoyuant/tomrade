/** Asking an engine what is left of its plan: a sign-in made since the last look counts, and one engine's trouble is its own. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { Agent, type EngineAvailability } from "@tomradex/agent";
import type { QuotaReading } from "@tomradex/contracts";
import { Settings } from "@tomradex/settings";
import { fresh } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

it("reads each engine's plan on its own", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-quota-"));
  const { ctx } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  const left: QuotaReading = { ok: true, balances: [], windows: [{ minutes: 300, usedPercent: 10, resetsAt: null }] };
  let reads = 0;
  const add = (id: string, available: (opts?: { fresh?: boolean }) => EngineAvailability, read?: () => Promise<QuotaReading>) =>
    ctx.agent.engine({ id, title: id, author: `ai:${id}`, available: async (opts) => available(opts), turn: async () => ({ stop: "end" }), local: { ...(read ? { quota: { page: `https://${id}.example/usage`, read } } : {}) } });
  const count = async () => { reads += 1; return left; };
  try {
    add("ready", () => ({ ok: true }), count);
    add("signed-in-since", (opts) => (opts?.fresh ? { ok: true } : { ok: false, need: "sign-in" }), count);
    add("signed-out", () => ({ ok: false, need: "sign-in", reason: "run login" }), count);
    add("broken", () => ({ ok: true }), async () => { throw new Error("boom"); });
    add("mute", () => ({ ok: true }));

    expect(await ctx.agent.quota("ready")).toEqual({ reading: left, page: "https://ready.example/usage" });
    expect((await ctx.agent.quota("signed-in-since")).reading).toEqual(left);
    expect(reads).toBe(2);
    expect((await ctx.agent.quota("signed-out")).reading).toEqual({ ok: false, why: "sign-in", detail: "run login" });
    expect(reads).toBe(2);
    expect((await ctx.agent.quota("broken")).reading).toEqual({ ok: false, why: "failed", detail: "boom" });
    expect(await ctx.agent.quota("mute")).toEqual({ reading: { ok: false, why: "unsupported" } });
    expect(await ctx.agent.quota("nobody")).toEqual({ reading: { ok: false, why: "unsupported" } });
  } finally {
    await ctx.fiber.dispose();
  }
});
