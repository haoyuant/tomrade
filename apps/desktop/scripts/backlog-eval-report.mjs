/**
 * What a backlog eval's rows add up to: the summary, the report, and the
 * comparison with an earlier run. A turn that never got to work — a spent
 * quota, a lost sign-in, a service that did not answer — says nothing about
 * quality, so it is counted apart and never lowers a pass rate.
 *
 *   pnpm eval:compare <before> <after>    two results.json files, or their folders; runs no engine
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { looksOutOfBalance, looksRateLimited } from "@tomradex/agent";
import { redactSecrets } from "@tomradex/domain";

const SIGN_IN = /\bnot (?:logged|signed) in\b|\/login\b|\b(?:codex|claude) login\b|\b(?:log|sign) ?in again\b|\b(?:oauth )?(?:token|session|login)(?: has| is)? expired\b|\binvalid[ _-](?:x-)?api[ _-]?key\b|\bincorrect api key\b|\bauthentication_error\b|\b401 unauthori[sz]ed\b|(?:^|\b(?:status|code|http|error)\b\W*)401\b/i;
const SPENT = /\bout of (?:extra )?usage\b|\breached your (?:\w+ )?limit\b/i;
const CRASHED = /\bexited with\b|已退出/i;
// Tomrade serves the tools itself, so what they say is never the environment's.
const OUR_TOOLS = /\bMCP\b/i;
const NO_SERVICE = /\boverloaded\b|\bat capacity\b|\bbad gateway\b|\bservice unavailable\b|(?:^|\b(?:status|code|http|error)\b\W*)5\d\d\b|\bfetch failed\b|\bECONN(?:REFUSED|RESET)\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bETIMEDOUT\b|\bsocket hang up\b|^(?:api error:? *)?connection error\b|\binternal server error\b|\bconnection refused\b|\bstream disconnected before completion\b/i;

/**
 * Why a turn could not be judged; null when it can: `limit`, `balance`, `sign-in`, `service`. Narrow on purpose: an
 * engine that crashes or a tool that hangs may be the very regression a run is there to find, so what is not plainly
 * the environment's counts against the engine. `limited` is the app's own reading, for a limit told without words.
 */
export function environmentCause(row) {
  if (row.status !== "error") return null;
  const said = row.error ?? "";
  if (looksOutOfBalance(said)) return "balance";
  if (row.limited || looksRateLimited(said) || SPENT.test(said)) return "limit";
  if (OUR_TOOLS.test(said)) return null;
  if (SIGN_IN.test(said)) return "sign-in";
  return !CRASHED.test(said) && NO_SERVICE.test(said) ? "service" : null;
}

const HOME = os.homedir();
// Never a bare `key`: that is a ticket's.
const SECRET_NAME = /api[_-]?key|[_-]key$|(?:access|private)key$|token$|secret|password|authorization/i;
/** What a run leaves on disk or on screen names no account: keys, emails, organization ids and the home folder are taken out of every string. */
export function scrub(value) {
  if (typeof value === "string") return redactSecrets(value.replaceAll(HOME, "~")).replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>").replace(/\b(org|acct|user|proj)[-_](?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}/g, "$1-…");
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === "string" && SECRET_NAME.test(k) ? "…" : scrub(v)]));
  return value;
}

const numbers = (values) => values.filter((x) => typeof x === "number");
const pct = (values, p) => {
  const v = numbers(values).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)] : null;
};
const mean = (values) => {
  const v = numbers(values);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const sd = (values) => {
  const v = numbers(values);
  const m = mean(v);
  return v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1)) : null;
};

/** Each case run of an engine, `passed`, `failed` or `unjudged`: a turn that failed on quality counts, whatever stopped a later one. */
function caseRuns(rows) {
  const runs = new Map();
  for (const r of rows) {
    const key = `${r.caseId}#${r.rep}`;
    const was = runs.get(key)?.outcome;
    const now = environmentCause(r) ? "unjudged" : r.pass ? "passed" : "failed";
    const outcome = was === "failed" || now === "failed" ? "failed" : was === "unjudged" || now === "unjudged" ? "unjudged" : "passed";
    runs.set(key, { caseId: r.caseId, outcome });
  }
  return [...runs.values()];
}

/** Passed and judged per case, with the runs that could not be judged beside them. */
function byCaseOf(runs) {
  const byCase = {};
  for (const { caseId, outcome } of runs) {
    const c = (byCase[caseId] ??= { passed: 0, runs: 0, unjudged: 0 });
    if (outcome === "unjudged") c.unjudged++;
    else {
      c.runs++;
      if (outcome === "passed") c.passed++;
    }
  }
  return byCase;
}

export function summarize(rows, arms) {
  return arms.map((arm) => {
    const mine = rows.filter((r) => r.arm === arm);
    const judged = mine.filter((r) => !environmentCause(r));
    const cold = judged.filter((r) => r.turn === 0);
    const warm = judged.filter((r) => r.turn > 0);
    const runs = caseRuns(mine);
    const decided = runs.filter((r) => r.outcome !== "unjudged");
    const byCase = byCaseOf(runs);
    const environment = {};
    for (const cause of mine.map(environmentCause)) if (cause) environment[cause] = (environment[cause] ?? 0) + 1;
    const elapsed = judged.map((r) => r.elapsedMs);
    const toolCalls = judged.reduce((a, r) => a + r.toolCalls, 0);
    return {
      arm, turns: mine.length, models: [...new Set(mine.map((r) => r.providerModel).filter(Boolean))],
      quality: {
        turnPassRate: judged.length ? judged.filter((r) => r.pass).length / judged.length : null,
        casePassRate: decided.length ? decided.filter((r) => r.outcome === "passed").length / decided.length : null,
        casesPassed: decided.filter((r) => r.outcome === "passed").length, casesJudged: decided.length,
        byCase,
        judgeMean: mean(judged.map((r) => r.judge?.score))
      },
      time: {
        coldP50Ms: pct(cold.map((r) => r.elapsedMs), 0.5), coldP95Ms: pct(cold.map((r) => r.elapsedMs), 0.95),
        warmP50Ms: pct(warm.map((r) => r.elapsedMs), 0.5), warmP95Ms: pct(warm.map((r) => r.elapsedMs), 0.95),
        firstTextP50Ms: pct(judged.map((r) => r.firstTextMs), 0.5),
        elapsedCv: mean(elapsed) ? sd(elapsed) / mean(elapsed) : null
      },
      tokens: {
        inputMean: mean(judged.map((r) => r.inputTokens)), outputMean: mean(judged.map((r) => r.outputTokens)),
        cacheReadMean: mean(judged.map((r) => r.cacheReadTokens)), cacheWriteMean: mean(judged.map((r) => r.cacheWriteTokens)),
        costUsdTotal: mine.some((r) => r.costUsd !== null) ? mine.reduce((a, r) => a + (r.costUsd ?? 0), 0) : null,
        toolCallsMean: mean(judged.map((r) => r.toolCalls))
      },
      stability: {
        /** Turns the environment stopped, by cause; left out of every rate above. */
        environment, unjudgedCases: runs.length - decided.length,
        errors: judged.filter((r) => r.status === "error").length,
        timeouts: judged.filter((r) => r.status === "timeout").length,
        asked: judged.filter((r) => r.status === "asked").length,
        toolFailureRate: toolCalls ? judged.reduce((a, r) => a + r.toolFailures, 0) / toolCalls : null,
        // A case that passed in one repetition and failed in another.
        flakyCases: Object.entries(byCase).filter(([, v]) => v.passed > 0 && v.passed < v.runs).map(([id]) => id)
      }
    };
  });
}

const appOf = (manifest) => (manifest.app?.version ? `${manifest.app.version}${manifest.app.dirty ? " with uncommitted changes" : ""}` : "unknown");
const armsOf = (rows) => [...new Set(rows.map((r) => r.arm))];
const modelsOf = (rows, arm) => [...new Set(rows.filter((r) => r.arm === arm).map((r) => r.providerModel).filter(Boolean))].sort();
const asked = (manifest) => new Map(manifest.cases.map((c) => [c.id, JSON.stringify(c.turns)]));

/**
 * The cases both runs put in the same words, engine by engine, over the runs
 * that could be judged. What else differed between the runs is said, since a
 * change of model is no change of Tomrade's.
 */
export function compareRuns(before, after) {
  // Both alike: an earlier run was cleaned when it was written.
  [before, after] = [before, after].map(scrub);
  const [was, is] = [asked(before.manifest), asked(after.manifest)];
  const cases = [...is].filter(([id, turns]) => was.get(id) === turns).map(([id]) => id);
  const arms = armsOf(after.rows).filter((arm) => armsOf(before.rows).includes(arm)).map((arm) => {
    const side = (run) => byCaseOf(caseRuns(run.rows.filter((r) => r.arm === arm && cases.includes(r.caseId))));
    const [b, a] = [side(before), side(after)];
    // A case one side never judged compares with nothing.
    const both = cases.filter((id) => b[id]?.runs && a[id]?.runs);
    const total = (counts) => ({ passed: both.reduce((n, id) => n + counts[id].passed, 0), runs: both.reduce((n, id) => n + counts[id].runs, 0) });
    const rate = (c) => c.passed / c.runs;
    return {
      arm, before: total(b), after: total(a),
      models: { before: modelsOf(before.rows, arm), after: modelsOf(after.rows, arm) },
      worse: both.filter((id) => rate(a[id]) < rate(b[id])).map((id) => ({ id, before: b[id], after: a[id] })),
      better: both.filter((id) => rate(a[id]) > rate(b[id])).map((id) => ({ id, before: b[id], after: a[id] })),
      notCompared: cases.filter((id) => !both.includes(id))
    };
  });
  const differs = [];
  const say = (what, x, y) => JSON.stringify(x ?? null) !== JSON.stringify(y ?? null) && differs.push(`${what}: ${JSON.stringify(x ?? null)} → ${JSON.stringify(y ?? null)}`);
  say("loop and pi-builtin's model", before.manifest.model?.model, after.manifest.model?.model);
  say("their service", before.manifest.model?.baseURL ?? before.manifest.model?.provider, after.manifest.model?.baseURL ?? after.manifest.model?.provider);
  say("repetitions", before.manifest.reps, after.manifest.reps);
  say("limit per turn", before.manifest.timeoutMs, after.manifest.timeoutMs);
  for (const { arm } of arms) say(`${arm}'s options`, before.manifest.engineOptions?.[arm], after.manifest.engineOptions?.[arm]);
  for (const { arm, models } of arms) if (models.before.length || models.after.length) say(`${arm}'s model`, models.before, models.after);
  for (const tool of ["claude", "codex"]) if (arms.some((a) => a.arm.startsWith(tool))) say(tool, before.manifest.versions?.[tool], after.manifest.versions?.[tool]);
  return {
    before: { startedAt: before.manifest.startedAt, app: appOf(before.manifest) }, after: { startedAt: after.manifest.startedAt, app: appOf(after.manifest) },
    absent: [["before", before], ["after", after]].flatMap(([side, run]) => armsOf([...before.rows, ...after.rows]).filter((arm) => !armsOf(run.rows).includes(arm)).map((arm) => ({ arm, side, why: run.manifest.skipped?.[arm] ?? null }))),
    cases, leftOut: [...new Set([...is.keys(), ...was.keys()])].filter((id) => !cases.includes(id)), differs, arms
  };
}

const p = (x) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const share = (c) => (c.runs ? `${c.passed}/${c.runs} (${p(c.passed / c.runs)})` : "–");

export function comparisonLines(c) {
  const list = (cases) => cases.map((x) => `${x.id} ${x.before.passed}/${x.before.runs} → ${x.after.passed}/${x.after.runs}`).join(", ") || "–";
  return [
    `Before: Tomrade ${c.before.app}, ${c.before.startedAt}  `,
    `After: Tomrade ${c.after.app}, ${c.after.startedAt}`,
    "",
    ...(c.arms.length
      ? ["| engine | before | after | worse | better | not judged on both sides |", "|---|---|---|---|---|---|",
        ...c.arms.map((a) => `| ${a.arm} | ${share(a.before)} | ${share(a.after)} | ${list(a.worse)} | ${list(a.better)} | ${a.notCompared.join(", ") || "–"} |`)]
      : ["No engine ran in both."]),
    "",
    ...(c.absent.length ? [`Engines in only one run: ${c.absent.map((a) => `${a.arm} missing ${a.side}${a.why ? ` (${a.why})` : ""}`).join("; ")}`, ""] : []),
    ...(c.leftOut.length ? [`Not compared, only in one run or asked in other words: ${c.leftOut.join(", ")}`, ""] : []),
    ...(c.differs.length ? [`Also different between the runs: ${c.differs.join("; ")}`, ""] : []),
    "> A few repetitions say little: read the failed turns of a worse case before calling it a regression."
  ];
}

export function report(manifest, summary, rows, comparison = null) {
  [manifest, rows, comparison] = [manifest, rows, comparison].map(scrub);
  const s = (ms) => (ms === null ? "–" : `${(ms / 1000).toFixed(1)}s`);
  const n = (x, d = 0) => (x === null || x === undefined ? "–" : Number(x).toFixed(d));
  const arms = summary.map((a) => a.arm);
  const stopped = (a) => Object.entries(a.stability.environment).map(([cause, count]) => `${cause} ${count}`).join(", ") || "–";
  const inCase = (c) => (c ? `${c.passed}/${c.runs}${c.unjudged ? ` (+${c.unjudged} not judged)` : ""}` : "–");
  const environment = rows.filter((r) => environmentCause(r));
  const lines = [
    `# Backlog engines — ${manifest.startedAt}`,
    "",
    `Tomrade ${appOf(manifest)}${manifest.app?.commit ? ` (commit ${manifest.app.commit.slice(0, 12)})` : ""} · cases ${manifest.set ?? "all"} · repetitions ${manifest.reps} · judge ${manifest.judging ? "on" : "off"}`,
    "",
    `Model for loop / pi-builtin: ${manifest.model ? `${manifest.model.model} (${manifest.model.baseURL ?? manifest.model.provider})` : "–"} · reported by the engines: ${summary.map((a) => `${a.arm} ${a.models.join(", ") || "not said"}`).join("; ") || "–"}`,
    ...(Object.keys(manifest.skipped).length ? ["", `Skipped: ${Object.entries(manifest.skipped).map(([a, r]) => `${a} (${r})`).join(", ")}`] : []),
    "",
    "| engine | cases passed | turns passed | not judged: environment | judge | cold p50 / p95 | warm p50 / p95 | first text p50 | time CV | input tok | output tok | cache read | tools / turn | cost | errors | timeouts | flaky |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...summary.map((a) => `| ${a.arm} | ${share({ passed: a.quality.casesPassed, runs: a.quality.casesJudged })} | ${p(a.quality.turnPassRate)} | ${stopped(a)} | ${n(a.quality.judgeMean, 1)} | ${s(a.time.coldP50Ms)} / ${s(a.time.coldP95Ms)} | ${s(a.time.warmP50Ms)} / ${s(a.time.warmP95Ms)} | ${s(a.time.firstTextP50Ms)} | ${n(a.time.elapsedCv, 2)} | ${n(a.tokens.inputMean)} | ${n(a.tokens.outputMean)} | ${n(a.tokens.cacheReadMean)} | ${n(a.tokens.toolCallsMean, 1)} | ${a.tokens.costUsdTotal === null ? "–" : `$${a.tokens.costUsdTotal.toFixed(3)}`} | ${a.stability.errors} | ${a.stability.timeouts} | ${a.stability.flakyCases.join(", ") || "–"} |`),
    "",
    ...(comparison ? ["## Against the earlier run", "", ...comparisonLines(comparison), ""] : []),
    "## Cases",
    "",
    `| case | ${arms.join(" | ")} |`,
    `|---|${arms.map(() => "---").join("|")}|`,
    ...manifest.cases.map((c) => `| ${c.id} — ${c.what} | ${summary.map((a) => inCase(a.quality.byCase[c.id])).join(" | ")} |`),
    "",
    "## Failed turns",
    "",
    ...rows.filter((r) => !r.pass && !environmentCause(r)).map((r) => `- **${r.arm}** ${r.caseId}#${r.rep}.${r.turn} (${r.status}): ${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(", ") || "stopped"}${r.error ? ` — ${r.error.replace(/\s+/g, " ").slice(0, 200)}` : ""}${r.text ? ` — “${r.text.replace(/\s+/g, " ").slice(0, 200)}”` : ""}`),
    "",
    ...(environment.length ? ["## Not judged", "", ...environment.map((r) => `- **${r.arm}** ${r.caseId}#${r.rep}.${r.turn}: ${environmentCause(r)} — ${(r.error || "no message").replace(/\s+/g, " ").slice(0, 200)}`), ""] : []),
    ...manifest.notes.map((note) => `> ${note}`)
  ];
  return lines.join("\n") + "\n";
}

/** An earlier run, from its results.json or the folder that holds it; a path as typed reads from `from`. */
export function readRun(where, from = process.env.INIT_CWD ?? process.cwd()) {
  const at = path.resolve(from, where);
  const file = fs.statSync(at).isDirectory() ? path.join(at, "results.json") : at;
  const run = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(run.rows) || !Array.isArray(run.manifest?.cases)) throw new Error(`${file} is not a backlog eval's results`);
  return run;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [before, after] = process.argv.slice(2).filter((a) => a !== "--");
  if (!before || !after) {
    console.error("usage: pnpm eval:compare <before> <after>");
    process.exit(2);
  }
  try {
    console.log(comparisonLines(scrub(compareRuns(readRun(before), readRun(after)))).join("\n"));
  } catch (error) {
    console.error(scrub(error.message));
    process.exit(2);
  }
}
