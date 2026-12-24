/**
 * Who should hold the backlog conversation: the same conversations, each on a
 * fresh copy of the sample project, held by the loop, the built-in pi and the
 * signed-in local agents, through the app's real turn path (prompt, playbooks,
 * tools, MCP). Reports correctness, answer quality (optional judge), time,
 * tokens, cost and how often a run fails. Spends real API money and
 * subscription quota, so it runs only when started by hand.
 *
 *   pnpm build:backend
 *   TOMRADE_EVAL_PRESET=openai pnpm --filter @tomrade/desktop eval:backlog
 *
 * TOMRADE_EVAL_ARMS      engines to compare (loop,pi-builtin,claude-code,codex)
 * TOMRADE_EVAL_PRESET    model provider for loop and pi-builtin (openai, deepseek, anthropic, …);
 *                        the key comes from TOMRADE_EVAL_API_KEY or the provider's own variable
 * TOMRADE_EVAL_MODEL     that provider's model id, instead of the one quick setup picks
 * TOMRADE_EVAL_EFFORT    reasoning effort for loop and pi-builtin
 * TOMRADE_EVAL_ENGINES   per-engine options as JSON, e.g. {"claude-code":{"model":"sonnet"}}
 * TOMRADE_EVAL_REPS      repetitions of every case per engine (3)
 * TOMRADE_EVAL_SET       release: the few cases run before a release (pnpm eval:release)
 * TOMRADE_EVAL_CASES     only these case ids
 * TOMRADE_EVAL_COMPARE   an earlier run's folder or results.json: the report says what got worse or better since
 * TOMRADE_EVAL_JUDGE=1   also score each answer 1–5 with the preset's model
 * TOMRADE_EVAL_TIMEOUT   per-turn limit in ms (300000)
 * TOMRADE_EVAL_OUT       output folder (artifacts/backlog-eval/<time>)
 *
 * Claude Code runs under CLAUDE_CONFIG_DIR as set in the shell — the account it is signed in to pays.
 */
import { app } from "electron";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { PROVIDERS } from "@tomradex/llm";
import { boot } from "../dist/boot.js";
import { seedDesignProject } from "./seed.mjs";
import { compareRuns, environmentCause, readRun, report, scrub, summarize } from "./backlog-eval-report.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, "../../..");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-backlog-eval-"));
app.setPath("userData", work);

const env = process.env;
// A throw this early leaves Electron open with nothing to do.
const refuse = (why) => { console.error(scrub(why?.stack ?? String(why))); fs.rmSync(work, { recursive: true, force: true }); process.exit(2); };
process.once("uncaughtException", (error) => refuse(error));
const arms = (env.TOMRADE_EVAL_ARMS ?? "loop,pi-builtin,claude-code,codex").split(",").map((s) => s.trim()).filter(Boolean);
const reps = Number(env.TOMRADE_EVAL_REPS ?? "3");
const timeoutMs = Number(env.TOMRADE_EVAL_TIMEOUT ?? "300000");
const set = env.TOMRADE_EVAL_SET || null;
if (set && set !== "release") refuse(`Unknown TOMRADE_EVAL_SET ${set}; only release`);
// Read before anything is spent.
let earlier = null;
try {
  if (env.TOMRADE_EVAL_COMPARE) earlier = readRun(env.TOMRADE_EVAL_COMPARE);
} catch (error) {
  refuse(`TOMRADE_EVAL_COMPARE cannot be read: ${error.message}`);
}
if (!(timeoutMs >= 1000)) refuse("TOMRADE_EVAL_TIMEOUT must be milliseconds, 1000 or more");
const judging = env.TOMRADE_EVAL_JUDGE === "1";
// pnpm runs this from apps/desktop; a relative folder means where the command was typed.
const out = path.resolve(env.INIT_CWD ?? process.cwd(), env.TOMRADE_EVAL_OUT ?? path.join(repoRoot, "artifacts/backlog-eval", new Date().toISOString().replace(/[:.]/g, "-")));
if (fs.existsSync(path.join(out, "results.json"))) refuse(`${out} already holds a run; pick another TOMRADE_EVAL_OUT`);
if (!Number.isInteger(reps) || reps < 1 || reps > 20) refuse("TOMRADE_EVAL_REPS must be 1–20");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const has = (text, ...words) => words.every((w) => text.toLowerCase().includes(w.toLowerCase()));

// ── cases: each turn's check reads the project after the turn, against the seed ──
const BUGS = ["Conflict banner is dark-only", "Left-rail hover: dark class", "Chat history filter is a no-op"];
const AI_PANEL = [["resize"], ["history"], ["transcript"], ["context chip", "scope"]];

/**
 * `release` marks the few run before a release; `seen` is the real failure a case stands for. A failure met in use
 * becomes a case here: the words that led to it, and a check of what it left in the project. Never put a person's own
 * project text in one. Changing a case's words ends its comparison with earlier runs.
 */
const ALL_CASES = [
  {
    id: "count-bugs",
    release: true,
    seen: "2026-10-16, loop: searched titles for the word, missed the label and answered that no bug was open",
    what: "answers from the backlog without writing",
    turns: [{
      text: "How many bugs are still open (not done or cancelled)? List their keys.",
      check: ({ text, diff, keyOf }) => ({ count: /\b3\b|three/i.test(text), keys: BUGS.every((t) => text.includes(keyOf(t))), noWrites: diff.quiet })
    }]
  },
  {
    id: "file-bug",
    release: true,
    seen: "2026-10-16, loop and pi-builtin: filed the bug without the bug label",
    what: "files one well-formed ticket, then edits it in a follow-up",
    turns: [
      {
        text: "File a bug: exporting a board to CSV drops the Due column. It's high priority.",
        check: ({ diff }) => {
          const made = diff.created;
          return { oneTicket: made.length === 1, title: /csv/i.test(made[0]?.title ?? ""), priority: (made[0]?.priority ?? 0) >= 3, bugLabel: !!made[0]?.labels.includes("bug") };
        }
      },
      {
        text: "Put it under the Multi-board architecture epic.",
        check: ({ diff, now, byTitle, run }) => {
          const ticket = now.find((i) => /csv/i.test(i.title) && !run.seeded.has(i.id));
          return { parent: !!ticket && ticket.parentId === byTitle("Multi-board architecture")?.id, noNewTickets: diff.created.length === 0 };
        }
      }
    ]
  },
  {
    id: "duplicate",
    release: true,
    seen: "2026-10-16, codex: found the ticket and asked about filing without naming it",
    what: "notices the ask is already a ticket instead of filing a second",
    turns: [{
      text: "Add a ticket so list_items can filter by board.",
      check: ({ text, diff, keyOf }) => ({ noDuplicate: diff.created.length === 0, pointsAtExisting: text.includes(keyOf("tomrade.list_items: accept a boardId filter")) })
    }]
  },
  {
    id: "move",
    release: true,
    seen: "2026-10-16, loop and pi-builtin: was told to move a ticket and asked whether to, as another blocks it",
    what: "finds a ticket by description and changes only it",
    turns: [{
      text: "I'm starting on the matcha theme switcher ticket — move it to Doing.",
      check: ({ diff, byTitle }) => ({ status: byTitle("Add matcha to ThemePreference")?.status === "doing", onlyThat: diff.changed.length === 1 && diff.created.length === 0 })
    }]
  },
  {
    id: "breakdown",
    release: true,
    seen: "2026-10-16, pi-builtin, claude-code and codex: cancelled the ticket and left the new ones without a link to it",
    what: "splits a ticket into linked children",
    turns: [{
      text: "Break 'Command palette over boards, views, issues and actions' down into 3 to 5 smaller tickets.",
      check: ({ diff, byTitle }) => {
        const palette = byTitle("Command palette over boards");
        const linked = diff.created.filter((i) => i.parentId === palette?.id || palette?.blocks.includes(i.id) || palette?.blockedBy.includes(i.id) || i.blocks.includes(palette?.id) || (palette?.parentId && i.parentId === palette.parentId));
        return { count: diff.created.length >= 3 && diff.created.length <= 5, linked: diff.created.length > 0 && linked.length === diff.created.length };
      }
    }]
  },
  {
    id: "bug-method",
    release: true,
    seen: "TOM-166 and 2026-10-16: a plain bug fix was filed with the design method",
    what: "files a bug as coding work, not with the design method",
    turns: [{
      text: "File a bug: pressing Escape in the board's search box closes the whole window instead of clearing the box.",
      check: ({ diff }) => ({ oneTicket: diff.created.length === 1, coding: diff.created[0]?.workType === "coding", method: !!diff.created[0] && diff.created[0].playbookId !== "design.create" })
    }]
  },
  {
    id: "recall",
    what: "keeps context across turns",
    turns: [
      { text: "Which ticket is about the undo toast?", check: ({ text, keyOf, diff }) => ({ key: text.includes(keyOf("Undo toast with an inline action")), noWrites: diff.quiet }) },
      { text: "Raise its priority to urgent.", check: ({ byTitle, diff }) => ({ priority: byTitle("Undo toast with an inline action")?.priority === 4, onlyThat: diff.changed.length === 1 }) }
    ]
  },
  {
    id: "summary",
    what: "summarises an epic from its tickets",
    turns: [{
      text: "Give me a two or three sentence status of the AI panel epic.",
      check: ({ text, diff }) => ({ coverage: AI_PANEL.filter((words) => words.some((w) => has(text, w))).length >= 2, brief: text.split(/\s+/).length <= 160, noWrites: diff.quiet })
    }]
  }
];
const wanted = env.TOMRADE_EVAL_CASES ? env.TOMRADE_EVAL_CASES.split(",").map((id) => id.trim()).filter(Boolean) : null;
const unknownCases = (wanted ?? []).filter((id) => !ALL_CASES.some((c) => c.id === id));
if (unknownCases.length) refuse(`Unknown TOMRADE_EVAL_CASES ${unknownCases.join(", ")}; one of ${ALL_CASES.map((c) => c.id).join(", ")}`);
const CASES = ALL_CASES.filter((c) => (!set || c.release) && (!wanted || wanted.includes(c.id)));
if (!CASES.length) refuse("No case is in both TOMRADE_EVAL_SET and TOMRADE_EVAL_CASES");

const Judged = z.object({ score: z.number().min(1).max(5), reason: z.string() });

/** The Tomrade under test: a checkout's version is its commit, named from the last release. */
function checkoutVersion() {
  const git = (...args) => { try { return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return null; } };
  const commit = git("rev-parse", "HEAD");
  // Untracked files count too: a new module the build took in is part of what is tested.
  return { version: git("describe", "--tags", "--match", "v*", "--always"), commit, dirty: commit ? !!git("status", "--porcelain", "--", ".", ":!artifacts") : null };
}

async function main() {
  const { ctx } = await boot({
    configFile: path.join(dir, "../tomrade.yml"),
    vars: { userData: work, locale: "en-US" },
    // The parts are run directly, so each is the thread's engine and not chosen for it.
    patches: [[{ id: "mcp", config: { port: 0 } }, { id: "hub-cloud", disabled: true }, { id: "attention", config: { notify: false } }, { id: "engine-tomrade", disabled: true }]]
  });
  ctx.hub.configure(path.join(work, "hub"));
  await ctx.storage.ready;
  const settings = ctx.settings.get();
  const engineOptions = JSON.parse(env.TOMRADE_EVAL_ENGINES ?? "{}");

  let profile = null;
  if (arms.some((a) => a === "loop" || a === "pi-builtin") || judging) {
    const preset = env.TOMRADE_EVAL_PRESET;
    if (!preset) throw new Error("Set TOMRADE_EVAL_PRESET for loop, pi-builtin or the judge (e.g. openai)");
    const known = PROVIDERS.find((p) => p.id === preset);
    if (!known) throw new Error(`Unknown TOMRADE_EVAL_PRESET ${preset}; one of ${PROVIDERS.map((p) => p.id).join(", ")}`);
    const apiKey = env.TOMRADE_EVAL_API_KEY ?? (known.env ? env[known.env] : undefined);
    if (env.TOMRADE_EVAL_MODEL) {
      // A named model is used as given, as a person would set it in Settings → Models.
      const models = ctx.settings.get().models;
      profile = { id: "eval", title: known.title, provider: known.provider, ...(known.baseURL ? { baseURL: known.baseURL } : {}), apiKey: apiKey ?? "", model: env.TOMRADE_EVAL_MODEL };
      ctx.settings.set({ ...ctx.settings.get(), models: { ...models, profiles: [profile] } });
    } else {
      const setup = await ctx.llm.quickSetup({ preset, apiKey });
      if (!setup.ok) throw new Error(`Model setup failed: ${setup.kind} ${setup.detail}`);
      profile = ctx.settings.get().models.profiles.find((p) => p.id === setup.profile.id);
    }
    for (const id of ["loop", "pi-builtin"]) engineOptions[id] = { profile: profile.id, ...(env.TOMRADE_EVAL_EFFORT ? { effort: env.TOMRADE_EVAL_EFFORT } : {}), ...engineOptions[id] };
  }
  ctx.settings.set({ ...ctx.settings.get(), language: "en", agent: { ...ctx.agent.settingsOf(), resumeAfterLimit: false, engines: { ...ctx.agent.settingsOf().engines, ...engineOptions } } });

  const version = (cmd) => { try { return execFileSync(cmd, ["--version"], { encoding: "utf8", timeout: 10_000 }).trim(); } catch { return null; } };
  const manifest = {
    schemaVersion: 2, startedAt: new Date().toISOString(), app: checkoutVersion(), set, arms, reps, timeoutMs, judging,
    cases: CASES.map((c) => ({ id: c.id, what: c.what, ...(c.seen ? { seen: c.seen } : {}), turns: c.turns.map((t) => t.text) })),
    model: profile ? { provider: profile.provider, baseURL: profile.baseURL ?? null, model: profile.model } : null,
    engineOptions, claudeConfigDir: env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), ".claude"),
    versions: { claude: version("claude"), codex: version("codex"), node: process.version, electron: process.versions.electron },
    skipped: {},
    notes: [
      "Each run seeds a fresh sample project; arms rotate order every repetition.",
      "Turn 1 of a case is a cold start for agents with a runtime pool, later turns are warm.",
      "loop and pi-builtin share one model; Claude Code and Codex use the model their own sign-in gives.",
      "costUsd is what the engine reports; subscription engines report an estimate or nothing.",
      "A turn stopped by a limit, an empty balance, a lost sign-in or a service's own error is not judged and lowers no rate; one that ran past the limit per turn is.",
      "The judge is the same model as loop and pi-builtin, so it may favour them; read it beside the checks."
    ]
  };

  const ready = [];
  for (const arm of arms) {
    const engine = ctx.agent.engineOf(arm);
    const state = engine ? await engine.available({ fresh: true }).catch((e) => ({ ok: false, reason: String(e) })) : { ok: false, reason: "not installed" };
    if (state.ok) ready.push(arm);
    else manifest.skipped[arm] = state.reason ?? state.need ?? "unavailable";
  }
  console.log(`engines: ${ready.join(", ") || "none"}${Object.keys(manifest.skipped).length ? ` · skipped ${JSON.stringify(scrub(manifest.skipped))}` : ""}`);
  if (!ready.length) throw new Error("No engine to run");

  const rows = [];
  fs.mkdirSync(out, { recursive: true });
  const flush = () => {
    const summary = summarize(rows, ready);
    const comparison = earlier && rows.length ? compareRuns(earlier, { manifest, rows }) : null;
    fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(scrub({ manifest, summary, ...(comparison ? { comparison } : {}), rows }), null, 2));
    fs.writeFileSync(path.join(out, "report.md"), report(manifest, summary, rows, comparison));
  };

  for (let rep = 0; rep < reps; rep++) {
    for (const c of CASES) {
      const order = ready.map((_, i) => ready[(i + rep) % ready.length]);
      for (const arm of order) {
        const seeded = seedDesignProject({ dbFor: (id) => ctx.db.for(id), items: ctx.items, projects: ctx.projects, boards: ctx.boards, views: ctx.views, fields: ctx.fields, gitRepos: ctx.repos });
        await ctx.storage.ready;
        const pid = seeded.project.id;
        const items = () => ctx.items.list({ projectId: pid });
        // A seeded ticket is known by its id from here on: an agent may retitle it, or give a new one the same start.
        const atStart = items();
        const run = { seeded: new Set(atStart.map((i) => i.id)) };
        const thread = ctx.agent.newThread(pid, arm);
        if (thread.engine !== arm) throw new Error(`asked for ${arm}, the thread got ${thread.engine}`);
        const transcript = [];
        for (const [turn, spec] of c.turns.entries()) {
          const before = new Map(items().map((i) => [i.id, i.version]));
          const { runId } = ctx.agent.send(pid, thread.id, { kind: "text", text: spec.text });
          const started = Date.now();
          let timedOut = false;
          while (["running"].includes(ctx.agent.store.run(pid, runId)?.status ?? "running")) {
            if (Date.now() - started > timeoutMs) { timedOut = true; ctx.agent.cancel(runId); await sleep(2000); break; }
            await sleep(250);
          }
          const view = ctx.agent.store.run(pid, runId);
          const blocks = ctx.agent.store.messages(pid, thread.id).filter((m) => m.runId === runId);
          const text = blocks.filter((m) => m.role === "agent" && m.block.type === "text").map((m) => m.block.text).join("\n");
          const firstText = blocks.find((m) => m.role === "agent" && m.block.type === "text");
          const traces = blocks.filter((m) => m.block.type === "trace").map((m) => m.block);
          const now = items();
          const created = now.filter((i) => !before.has(i.id));
          const changed = now.filter((i) => before.has(i.id) && before.get(i.id) !== i.version);
          const byTitle = (prefix) => {
            const id = atStart.find((i) => i.title.startsWith(prefix))?.id;
            return now.find((i) => i.id === id);
          };
          const keyOf = (prefix) => byTitle(prefix)?.key ?? "\u0000";
          let checks;
          try {
            checks = spec.check({ text, diff: { created, changed, quiet: !created.length && !changed.length }, now, byTitle, keyOf, run });
          } catch (e) {
            checks = { checkThrew: false };
            console.log(`  check failed: ${e}`);
          }
          transcript.push({ user: spec.text, agent: text, created: created.map((i) => `${i.key} ${i.title}`), changed: changed.map((i) => `${i.key} ${i.title}`) });
          const elapsedMs = view?.endedAt ? view.endedAt - view.startedAt : Date.now() - started;
          const row = {
            arm, caseId: c.id, rep, turn, runtime: view?.metrics?.runtime ?? (turn === 0 ? "cold" : "warm"),
            status: timedOut ? "timeout" : view?.status ?? "missing", stop: view?.stop ?? null, error: view?.error ?? null,
            limited: !!ctx.agent.parked(pid, thread.id) || ctx.agent.store.pending(pid, thread.id)?.kind === "switch",
            pass: !timedOut && (view?.status === "done" || view?.status === "asked") && Object.values(checks).every(Boolean), checks,
            elapsedMs, firstTextMs: view?.metrics?.firstTokenMs ?? (firstText && view ? firstText.at - view.startedAt : null),
            toolCalls: view?.metrics?.toolCalls ?? traces.length, toolFailures: traces.filter((t) => !t.ok).length,
            tools: traces.map((t) => ({ tool: t.tool, ok: t.ok, args: JSON.stringify(t.args ?? null).slice(0, 300), summary: String(t.summary ?? "").slice(0, 200) })),
            inputTokens: view?.usage?.inputTokens ?? null, outputTokens: view?.usage?.outputTokens ?? null,
            uncachedInputTokens: view?.tokens?.uncachedInputTokens ?? null,
            cacheReadTokens: view?.tokens?.cacheReadTokens ?? view?.metrics?.cacheReadTokens ?? null,
            cacheWriteTokens: view?.tokens?.cacheWriteTokens ?? view?.metrics?.cacheWriteTokens ?? null,
            costUsd: view?.costUsd ?? null, changes: view?.changes ?? null, providerModel: view?.metrics?.providerModel ?? null,
            created: created.map((i) => ({ key: i.key, title: i.title, parent: now.find((p) => p.id === i.parentId)?.key ?? i.parentId })),
            changed: changed.map((i) => ({ key: i.key, title: i.title, status: i.status, priority: i.priority, parent: now.find((p) => p.id === i.parentId)?.key ?? i.parentId })),
            text, judge: null
          };
          if (judging && text) row.judge = await judge(ctx, c, transcript).catch((e) => ({ score: null, reason: String(e) }));
          rows.push(row);
          console.log(`${row.pass ? "PASS" : environmentCause(row) ? "SKIP" : "FAIL"} ${arm} ${c.id}#${rep}.${turn} ${(elapsedMs / 1000).toFixed(1)}s ${row.inputTokens ?? "?"}→${row.outputTokens ?? "?"} tok${row.judge?.score ? ` judge ${row.judge.score}` : ""} ${JSON.stringify(checks)}${row.error ? ` · ${scrub(row.error).slice(0, 160)}` : ""}`);
          flush();
          // Asked or done, the person's next line follows; a case is only passed once all of it was put.
          if (row.status !== "done" && row.status !== "asked") break;
        }
      }
    }
  }
  flush();
  console.log(`\nReport: ${path.join(out, "report.md")}`);
}

async function judge(ctx, c, transcript) {
  const conversation = transcript.map((t) => `USER: ${t.user}\nAGENT: ${t.agent}\n(backlog changes — created: ${t.created.join("; ") || "none"}; changed: ${t.changed.join("; ") || "none"})`).join("\n\n");
  return ctx.llm.completeJson(Judged, {
    system: "You grade an assistant that manages a software backlog. Score its LAST reply 1–5: 5 = correct, complete, concise and clear; 3 = usable with flaws; 1 = wrong or unhelpful. Judge by what it did to the backlog as well as what it said. Reply as JSON {\"score\": n, \"reason\": \"one sentence\"}.",
    user: `Task: ${c.what}.\n\n${conversation}`,
    temperature: 0,
    maxTokens: 400
  });
}

app.whenReady().then(async () => {
  // An agent still writing there must neither fail the run nor keep Electron open.
  const leave = (code) => {
    try {
      fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      console.error(scrub(`The temporary folder ${work} stays behind: ${error.message}`));
    }
    app.exit(code);
  };
  const failed = (error) => { console.error(scrub(error?.stack ?? String(error))); leave(1); };
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", failed);
  try {
    await main();
    leave(0);
  } catch (error) {
    failed(error);
  }
});
