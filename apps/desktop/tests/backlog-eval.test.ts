/** What a backlog eval says of its rows: the environment's failures apart from the agents', and one run against another. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
// @ts-expect-error a script, with no types of its own
import { compareRuns, comparisonLines, environmentCause, readRun, report, scrub, summarize } from "../scripts/backlog-eval-report.mjs";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-backlog-eval-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const row = (arm: string, caseId: string, rep: number, over: Record<string, unknown> = {}) => ({
  arm, caseId, rep, turn: 0, status: "done", error: null, pass: true, checks: { ok: over.pass ?? true }, elapsedMs: 1000, firstTextMs: 100,
  toolCalls: 1, toolFailures: 0, inputTokens: 10, outputTokens: 2, cacheReadTokens: null, cacheWriteTokens: null, costUsd: null, providerModel: null, text: "", judge: null, ...over
});
const stopped = (arm: string, caseId: string, rep: number, error: string, over = {}) => row(arm, caseId, rep, { status: "error", pass: false, error, ...over });
const cases = ["move", "count"].map((id) => ({ id, what: id, turns: [`${id} it`] }));
const manifest = (over: Record<string, unknown> = {}) => ({
  startedAt: "2026-12-24T00:00:00.000Z", app: { version: "v0.34.0-28-g92973625", commit: "92973625e1448b110d72d6ddec91b72e3553fd85", dirty: false },
  set: "release", reps: 2, judging: false, cases, model: { provider: "openai", model: "small" }, versions: {}, skipped: {}, notes: [], ...over
});

it("tells what the environment stopped from what the agent got wrong", () => {
  const cause = (error: string) => environmentCause(stopped("codex", "move", 0, error));
  // As the agents said it on 2026-10-16.
  expect(cause("You've hit your session limit · resets 7:40pm (Asia/Shanghai)")).toBe("limit");
  expect(cause("You’ve hit your usage limit. Upgrade to Pro")).toBe("limit");
  expect(cause("Not logged in · Please run /login")).toBe("sign-in");
  expect(cause("402 Insufficient Balance")).toBe("balance");
  expect(cause("401 invalid api key")).toBe("sign-in");
  expect(cause("fetch failed")).toBe("service");
  expect(cause("You're out of extra usage · resets 3pm")).toBe("limit");
  expect(cause("OAuth token has expired")).toBe("sign-in");
  expect(cause("API Error: 529 overloaded")).toBe("service");
  // A limit the app read off the agent's own signal, with no words to go by.
  expect(environmentCause(stopped("claude-code", "move", 0, "", { error: null, limited: true }))).toBe("limit");
  for (const error of ["API Error: Connection error.", "Internal server error", "Connection refused", "stream disconnected before completion: error sending request for url"]) expect(cause(error), error).toBe("service");
  expect(cause("Codex exited with 1: 401 Unauthorized")).toBe("sign-in");
  // Crashes, hanging tools and our own requests count against the engine.
  for (const error of [
    "The agent process exited with code 1",
    "Codex exited with 1: Error: EACCES: permission denied, mkdir '/x'",
    "Codex exited with 101: mcp server tomrade timed out after 10s",
    "MCP error -32001: Request timed out",
    "MCP error 401",
    "MCP session expired",
    "Codex exited with 1: Connection refused",
    "prompt is too long: 205,512 tokens > 200,000 maximum",
    "API Error: 400 invalid credit card tool"
  ]) expect(cause(error), error).toBeNull();
  // An answer that talks about limits is an answer.
  expect(environmentCause(row("codex", "move", 0, { pass: false, text: "usage limit" }))).toBeNull();
  expect(environmentCause(row("codex", "move", 0, { pass: false, status: "timeout" }))).toBeNull();
});

it("keeps the environment's failures out of the rates and in the report", () => {
  const rows = [
    row("codex", "move", 0, { providerModel: "gpt-x" }), row("codex", "move", 1, { pass: false }),
    stopped("codex", "count", 0, "usage limit reached"),
    // Failed on quality before the limit came: that stands.
    row("codex", "count", 1, { pass: false }), stopped("codex", "count", 1, "usage limit reached", { turn: 1 })
  ];
  const [codex] = summarize(rows, ["codex"]);
  expect(codex.quality).toMatchObject({ casesPassed: 1, casesJudged: 3, byCase: { move: { passed: 1, runs: 2, unjudged: 0 }, count: { passed: 0, runs: 1, unjudged: 1 } } });
  expect(codex.quality.turnPassRate).toBeCloseTo(1 / 3);
  expect(codex.stability).toMatchObject({ environment: { limit: 2 }, unjudgedCases: 1, errors: 0, flakyCases: ["move"] });
  const text = report(manifest(), [codex], rows);
  expect(text).toContain("Tomrade v0.34.0-28-g92973625 (commit 92973625e144) · cases release · repetitions 2");
  expect(text).toContain("codex gpt-x");
  expect(text).toContain("| codex | 1/3 (33%) | 33% | limit 2 |");
  expect(text).toContain("0/1 (+1 not judged)");
  expect(text.split("## Not judged")[0]).not.toContain("usage limit reached");
  const crashed = [stopped("codex", "move", 0, "Codex exited with 1: EACCES")];
  expect(report(manifest(), summarize(crashed, ["codex"]), crashed)).toContain("- **codex** move#0.0 (error): ok — Codex exited with 1: EACCES");
});

it("has no rate for an engine nothing could be judged of", () => {
  const rows = [stopped("codex", "move", 0, "Not logged in")];
  const summary = summarize(rows, ["codex"]);
  expect(summary[0].quality).toMatchObject({ turnPassRate: null, casePassRate: null });
  expect(report(manifest(), summary, rows)).toContain("| codex | – | – | sign-in 1 |");
});

it("compares the cases asked in the same words, where both runs could be judged", () => {
  const before = { manifest: manifest({ app: undefined, reps: 1, cases: [...cases, { id: "old", what: "old", turns: ["old"] }] }), rows: [row("loop", "move", 0), row("loop", "count", 0, { pass: false }), row("loop", "old", 0), row("codex", "move", 0), row("gone", "move", 0)] };
  const after = {
    manifest: manifest({ model: { provider: "openai", model: "large" }, cases: [...cases, { id: "old", what: "old", turns: ["other words"] }] }),
    rows: [row("loop", "move", 0, { pass: false }), row("loop", "move", 1), row("loop", "count", 0), row("loop", "old", 0), stopped("codex", "move", 0, "usage limit reached")]
  };
  const c = compareRuns(before, after);
  expect(c).toMatchObject({ before: { app: "unknown" }, cases: ["move", "count"], leftOut: ["old"] });
  expect(c.differs).toEqual([`loop and pi-builtin's model: "small" → "large"`, "repetitions: 1 → 2"]);
  const [loop, codex] = c.arms;
  expect(loop).toMatchObject({ arm: "loop", before: { passed: 1, runs: 2 }, after: { passed: 2, runs: 3 }, worse: [{ id: "move" }], better: [{ id: "count" }] });
  expect(c.absent).toEqual([{ arm: "gone", side: "after", why: null }]);
  // A limit is no regression.
  expect(codex).toMatchObject({ arm: "codex", worse: [], better: [], notCompared: ["move", "count"] });
  expect(comparisonLines(c).join("\n")).toContain("move 1/1 → 1/2");
});

it("leaves keys, addresses, organizations and the home folder out of what it writes", () => {
  const said = ["429 Rate limit reached in organization org-EXAMPLE12345", "401 invalid api key: sk-EXAMPLE1234567890", "403 permission denied for someone@example.com"];
  const rows = said.map((error, rep) => stopped("codex", "move", rep, error));
  // A limit told without words is reported all the same.
  const silent = [stopped("claude-code", "move", 0, "", { error: null, limited: true })];
  expect(report(manifest(), summarize(silent, ["claude-code"]), silent)).toContain("- **claude-code** move#0.0: limit — no message");
  // What a turn did to the tickets stays readable.
  expect(scrub({ created: [{ key: "DSN-12", title: "user-facing user-settings" }] })).toEqual({ created: [{ key: "DSN-12", title: "user-facing user-settings" }] });
  expect(scrub({ OPENROUTER_KEY: "a", accessKey: "b", key: "DSN-1" })).toEqual({ OPENROUTER_KEY: "…", accessKey: "…", key: "DSN-1" });
  const run = (command: string) => ({ manifest: manifest({ engineOptions: { codex: { command, env: { DEEPSEEK_API_KEY: "plain-secret" } } } }), rows: [row("codex", "move", 0)] });
  expect(compareRuns(scrub(run(`${os.homedir()}/bin/codex`)), run(`${os.homedir()}/bin/codex`)).differs).toEqual([]);
  expect(JSON.stringify(compareRuns(run("a"), run("b")).differs)).not.toContain("plain-secret");
  const text = report(manifest({ skipped: { pi: `no ${os.homedir()}/x` } }), summarize(rows, ["codex"]), rows) + JSON.stringify(scrub({ rows, options: { apiKey: "plain-secret", inputTokens: 5 } }));
  for (const secret of ["EXAMPLE1", "someone@", os.homedir(), "plain-secret"]) expect(text).not.toContain(secret);
  expect(text).toContain('"inputTokens":5');
});

it("reads a run by its folder or its file, and refuses anything else", () => {
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ manifest: manifest(), rows: [] }));
  fs.writeFileSync(path.join(dir, "other.json"), "{}");
  expect(readRun(path.basename(dir), path.dirname(dir)).rows).toEqual([]);
  expect(readRun(path.join(dir, "results.json")).rows).toEqual([]);
  expect(() => readRun(path.join(dir, "other.json"))).toThrow("not a backlog eval's results");
});
