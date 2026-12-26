import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CliLaunch } from "@tomradex/engine-kit";
import { codexQuotaOf, readCodexQuota } from "@tomradex/engine-codex";
import { fakeProgram } from "@tomradex/testkit";

const FAKE = path.resolve("packages/engine-codex/tests/fake-account-server.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-codex-quota-"));

function launch(mode: string): CliLaunch {
  const file = fakeProgram(path.join(dir, `codex-${mode}`), `#!/bin/sh\nFAKE_MODE=${mode} exec '${process.execPath}' '${FAKE}' "$@"\n`);
  return { file, argv: (args) => ({ command: file, args }), env: (base = process.env) => base };
}

describe("what is left of a Codex plan", () => {
  it("reads both windows of the plan it is signed in to", async () => {
    expect(await readCodexQuota(launch("chatgpt"))).toEqual({ ok: true, balances: [], windows: [
      { minutes: 300, usedPercent: 42, resetsAt: 1798300000000 }, { minutes: 10080, usedPercent: 81, resetsAt: 1798800000000 }
    ] });
  });

  it("asks for a new sign-in when the service turns the stored one down", async () => {
    expect(await readCodexQuota(launch("chatgpt-expired"))).toMatchObject({ ok: false, why: "sign-in" });
  });

  it("asks for a sign-in when there is none, unless a key in the environment runs it", async () => {
    const { CODEX_API_KEY: _, ...env } = process.env;
    expect(await readCodexQuota(launch("openai-none"), env)).toEqual({ ok: false, why: "sign-in" });
    expect(await readCodexQuota(launch("openai-none"), { ...env, CODEX_API_KEY: "k" })).toEqual({ ok: false, why: "no-plan" });
  });

  it("has no plan to read with an API key or a provider of the person's own", async () => {
    expect(await readCodexQuota(launch("openai-signed"))).toEqual({ ok: false, why: "no-plan" });
    expect(await readCodexQuota(launch("custom"))).toEqual({ ok: false, why: "no-plan" });
  });

  it("says an older Codex cannot be asked, and gives up on one that never answers", async () => {
    expect(await readCodexQuota(launch("old"))).toMatchObject({ ok: false, why: "unsupported" });
    // the same words about the service's reply are a failure, not a missing method
    expect(await readCodexQuota(launch("chatgpt-undecoded"))).toMatchObject({ ok: false, why: "failed" });
    expect(await readCodexQuota(launch("hang"), process.env, 300)).toMatchObject({ ok: false, why: "failed" });
  });

  it("names the other meters, puts the plan's own first, and reads credits", () => {
    const window = (usedPercent: number) => ({ usedPercent, windowDurationMins: 300, resetsAt: null });
    const main = { limitName: null, primary: window(1), secondary: null, credits: { hasCredits: true, unlimited: false, balance: "12.5" } };
    expect(codexQuotaOf({ rateLimits: main, rateLimitsByLimitId: { spark: { limitName: "Spark", primary: window(2), secondary: null }, codex: main } })).toEqual({
      ok: true, balances: [{ amount: 12.5, currency: "credits" }],
      windows: [{ minutes: 300, usedPercent: 1, resetsAt: null }, { minutes: 300, scope: "Spark", usedPercent: 2, resetsAt: null }]
    });
  });

  it("does not guess at an answer in another shape", () => {
    expect(codexQuotaOf({ limits: [] })).toMatchObject({ ok: false, why: "failed" });
    expect(codexQuotaOf({ rateLimits: { primary: { percentUsed: 97 }, secondary: null } })).toMatchObject({ ok: false, why: "failed" });
  });

  it("has no limit to show for a sign-in that names none", () => {
    expect(codexQuotaOf({ rateLimits: { primary: null, secondary: null, credits: { hasCredits: true, unlimited: true, balance: null } } })).toEqual({ ok: false, why: "no-plan" });
  });
});
