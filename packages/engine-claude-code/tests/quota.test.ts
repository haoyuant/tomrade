import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { describe, expect, it } from "vitest";
import { claudeQuota, claudeQuotaOf } from "@tomradex/engine-claude-code";
import { fakeProgram } from "@tomradex/testkit";

const FAKE = path.resolve("packages/engine-claude-code/tests/fake-claude-lent.mjs");

function setup(usage: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-claude-quota-"));
  const log = path.join(dir, "log.jsonl");
  const bin = fakeProgram(path.join(dir, "claude"), `#!/bin/sh\nFAKE_USAGE='${usage}' TOMRADE_TEST_LOG='${log}' exec '${process.execPath}' '${FAKE}' "$@"\n`);
  const agent = { settingsOf: () => ({ engines: { "claude-code": { command: bin } } }) };
  const ctx = { get: (name: string) => (name === "agent" ? agent : undefined) } as unknown as Context;
  const records = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { spawn?: number; content?: string; usage?: { skip_behaviors?: boolean } });
  return { ctx, records };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const reset = "2026-12-27T04:00:00+00:00";
const plan = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 13, resets_at: reset }, seven_day: { utilization: 20, resets_at: null }, seven_day_opus: null, model_scoped: [{ display_name: "Fable", utilization: 91, resets_at: reset }] } };

describe("what is left of a Claude Code plan", () => {
  it("reads the plan's windows without sending a message, and ends the CLI", async () => {
    const { ctx, records } = setup(JSON.stringify(plan));
    expect(await claudeQuota(ctx)).toEqual({ ok: true, balances: [], windows: [
      { minutes: 300, usedPercent: 13, resetsAt: Date.parse(reset) },
      { minutes: 10080, usedPercent: 20, resetsAt: null },
      { minutes: 10080, scope: "Fable", usedPercent: 91, resetsAt: Date.parse(reset) }
    ] });
    expect(records().find((r) => r.usage)?.usage?.skip_behaviors).toBe(true);
    expect(records().some((r) => r.content)).toBe(false);
    const pid = records().find((r) => r.spawn)!.spawn!;
    await expect.poll(() => alive(pid), { timeout: 10_000, interval: 50 }).toBe(false);
  });

  it("says a CLI without the request cannot be asked, and gives up on one that never answers", async () => {
    expect(await claudeQuota(setup(JSON.stringify({ error: "Unsupported control request subtype: get_usage" })).ctx)).toMatchObject({ ok: false, why: "unsupported" });
    const { ctx, records } = setup("hang");
    expect(await claudeQuota(ctx, 3000)).toMatchObject({ ok: false, why: "failed" });
    const pid = records().find((r) => r.spawn)!.spawn!;
    await expect.poll(() => alive(pid), { timeout: 10_000, interval: 50 }).toBe(false);
  }, 30_000);

  it("has no plan to read on an API key, and does not guess at another shape", () => {
    expect(claudeQuotaOf({ rate_limits_available: false, rate_limits: null })).toEqual({ ok: false, why: "no-plan" });
    expect(claudeQuotaOf({ rate_limits_available: true, rate_limits: null })).toEqual({ ok: false, why: "withheld" });
    expect(claudeQuotaOf({ limits: 3 })).toMatchObject({ ok: false, why: "failed" });
    expect(claudeQuotaOf({ rate_limits_available: true, rate_limits: { five_hour: "soon" } })).toMatchObject({ ok: false, why: "failed" });
  });
});
