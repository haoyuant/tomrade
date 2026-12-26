/**
 * Usage regression: what runs spend is seen where a person looks for it — a
 * ticket's Cost as a column a table view sorts on and a row in the detail
 * pane, and Settings → Usage per engine, with worker calls apart by who
 * answered and what for. A stand-in engine and a stand-in lent model that
 * report their spend make it deterministic.
 *
 *   pnpm build:backend && pnpm dev:ui   then
 *   pnpm --filter @tomrade/desktop test:usage
 */
import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../dist/boot.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const shots = path.join(dir, "shots");
fs.mkdirSync(shots, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-usage-"));
app.setPath("userData", work);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, cond, detail) => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}`);
  if (!cond && detail !== undefined) console.log(`  saw ${JSON.stringify(detail)}`);
};

const run = async () => {
  const { ctx } = await boot({ configFile: path.join(dir, "../tomrade.yml"), vars: { userData: work }, patches: [[{ id: "mcp", config: { port: 0 } }, { id: "hub-cloud", disabled: true }, { id: "attention", config: { notify: false } }]] });
  ctx.hub.configure(path.join(work, "hub"));
  await ctx.storage.ready;
  for (const seeded of ctx.projects.list()) ctx.projects.remove(seeded.id);
  const project = ctx.projects.create({ name: "Alpha", keyPrefix: "AL" });
  await ctx.storage.ready;
  const settings = ctx.settings.get();
  ctx.settings.set({ ...settings, language: "en", onboarding: { seen: ["*"] } });
  const spend = [1.5, 0.25, 0.004];
  let n = 0;
  ctx.agent.engine({ id: "spender", title: "Spender", author: "ai:spender", available: async () => ({ ok: true }), async turn() {
    return { stop: "end", costUsd: spend[n++] ?? 0, usage: { inputTokens: 2000, outputTokens: 300 } };
  } });

  // what is left on each service: a plan near its end, a sign-in that ran out, a profile whose address is not its provider's own
  const cli = { state: "ready", name: "fake", path: "/fake", attempts: [], searched: [], platform: process.platform, arch: process.arch };
  let asked = 0;
  const planned = (id, title, read) => ctx.agent.engine({ id, title, author: `ai:${id}`, available: async () => ({ ok: true, cli }), local: { quota: { page: `https://${id}.example/usage`, read } }, async turn() { return { stop: "end" }; } });
  planned("fake-plan", "Fake Plan", async () => {
    asked++;
    return { ok: true, balances: [], windows: [{ minutes: 300, usedPercent: 12.4, resetsAt: Date.now() + 3_600_000 }, { minutes: 10080, usedPercent: 86, resetsAt: Date.now() + 3 * 86_400_000 }, { minutes: 10080, scope: "Large", usedPercent: 100, resetsAt: null }] };
  });
  planned("fake-expired", "Fake Expired", async () => ({ ok: false, why: "sign-in", detail: "401" }));
  planned("fake-balance", "Fake Balance", async () => ({ ok: true, windows: [], balances: [{ amount: 49.5, currency: "CNY" }] }));

  const board = ctx.boards.list(project.id)[0];
  const [big, small, none] = ["Rewrite the importer", "Fix a typo", "Never started"].map((title) => ctx.items.create({ projectId: project.id, boardId: board.id, title, by: "human" }));
  const spendOn = async (item, times) => {
    const thread = ctx.agent.newThread(project.id, "spender");
    for (let i = 0; i < times; i++) {
      ctx.agent.send(project.id, thread.id, { kind: "text", text: `go ${i}` });
      for (let w = 0; w < 100 && ctx.agent.store.runs(project.id, thread.id).some((r) => r.status === "running"); w++) await sleep(20);
      await sleep(50);
    }
    // the spend follows the ticket a thread stands for; a ticket's own coding thread needs a repository, which this check has none of
    ctx.db.for(project.id).prepare("UPDATE plugin_agent_threads SET item_id = ? WHERE id = ?").run(item.id, thread.id);
  };
  await spendOn(big, 1);
  await spendOn(small, 2);
  // worker calls on a lent model the person chose, as a signed-in CLI would answer them
  ctx.settings.set({ ...ctx.settings.get(), models: { profiles: [{ id: "proxied", title: "Proxied", provider: "deepseek", baseURL: "http://127.0.0.1:9/v1", apiKey: "sk-check", model: "m" }], roles: { worker: "lent:fake-cli" } } });
  ctx.llm.lend({ id: "fake-cli", title: "Fake CLI", ready: async () => true, model: { capabilities: { tools: false, streaming: false, json: false }, async *chat() {
    yield { type: "usage", inputTokens: 15000, cacheReadTokens: 14000, outputTokens: 40 };
    yield { type: "text", delta: '{"ok":true}' };
    yield { type: "stop", reason: "end" };
  } } });
  const anything = { safeParse: (data) => ({ success: true, data }) };
  for (const purpose of ["similar", "similar", "plan"]) await ctx.llm.completeJson(anything, { system: "s", user: "u", purpose });
  const view = ctx.views.create({ projectId: project.id, name: "Spend", icon: "i-bars", layout: "table", query: { filter: [], columnBy: "status", columns: [], groupBy: null, sortBy: [{ field: "cost", dir: "desc" }], fields: ["status", "cost"], wip: {}, graph: null } });

  const win = new BrowserWindow({ width: 1500, height: 900, show: !!process.env.TOMRADE_SHOW, webPreferences: { preload: path.join(dir, "../preload.cjs"), contextIsolation: true } });
  const base = process.env.TOMRADE_DEV_URL ?? "http://127.0.0.1:5173/";
  await win.loadURL(`${base}#/p/${project.id}/v/${view.id}`);
  const $ = (js) => win.webContents.executeJavaScript(js, true);
  const press = (expr) =>
    $(`(() => { const n = ${expr}; if (!n) return false; for (const type of ['pointerdown','mousedown','pointerup','mouseup','click']) n.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, detail: 1 })); return true; })()`);
  const shot = async (name) => fs.writeFileSync(path.join(shots, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  await sleep(2500);

  const rows = () => $(`[...document.querySelectorAll('.tbl-row')].map((r) => [r.querySelector('.tbl-title-text')?.textContent, r.querySelector('[data-field="cost"]')?.textContent])`);
  check("the table has a Cost column", (await $(`document.querySelector('th[data-field="cost"]')?.textContent ?? ''`)).includes("Cost"));
  check("sorted by spend, the dearest first and the never-run last", JSON.stringify(await rows()) === JSON.stringify([["Rewrite the importer", "$1.50"], ["Fix a typo", "$0.254"], ["Never started", "—"]]), await rows());
  await press(`document.querySelector('.tbl-row[data-id="${small.id}"] .tbl-title')`);
  await sleep(800);
  await shot("usage-01-table-cost");
  check("the ticket's detail shows what it cost", (await $(`document.querySelector('.fieldstrip [data-field="cost"] dd')?.textContent`)) === "$0.254");
  await press(`document.querySelector('.tbl-row[data-id="${none.id}"] .tbl-title')`);
  await sleep(800);
  check("and a ticket nobody ran has no Cost row", (await $(`!!document.querySelector('.fieldstrip [data-field="cost"]')`)) === false);
  // a write cannot set a computed value
  let refused = false;
  try { ctx.items.update(project.id, big.id, { fields: { cost: 0 } }, "human"); } catch { refused = true; }
  check("nobody can write a ticket's Cost", refused);

  // ── Settings → Usage ───────────────────────────────────────────────────
  await $(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, bubbles: true }));true`);
  await sleep(600);
  await press(`[...document.querySelectorAll('.dlg-nav button')].find((b) => b.textContent?.trim() === 'Usage')`);
  await sleep(800);
  await sleep(400);
  await shot("usage-02-settings-usage");
  const usage = await $(`[...document.querySelectorAll('[data-testid="usage-pane"] tr[data-engine="spender"]')].map((r) => [...r.querySelectorAll('td')].map((d) => d.textContent))`);
  check("Usage lists the engine once, over the chosen range", usage.length === 1, usage);
  check("with its runs, tokens and spend", usage[0]?.[0] === "Spender" && usage[0]?.[1] === "3" && usage[0]?.[2].startsWith("6,000") && usage[0]?.[3] === "read 0 · write 0" && usage[0]?.[4] === "900" && usage[0]?.[5] === "0%" && usage[0]?.[7]?.startsWith("$1.75"), usage[0]);

  // What is left, above it all: a row per service, each on its own.
  const quota = (id) => $(`(() => { const r = document.querySelector('[data-quota="${id}"]'); return r && { text: r.textContent, levels: [...r.querySelectorAll('[data-level]')].map((n) => n.dataset.level), why: r.querySelector('[data-why]')?.dataset.why ?? null, page: !!r.querySelector('button') }; })()`);
  const plan = await quota("fake-plan");
  check("a plan shows each limit, how full it is and when it starts over", plan?.levels.join() === "ok,low,out" && ["5 hours", "12% used", "Weekly", "86% used", "Weekly · Large", "100% used", "resets"].every((s) => plan.text.includes(s)), plan);
  check("and links to the service's own usage page", plan?.page, plan);
  check("a sign-in that ran out says so and holds up no other row", (await quota("fake-expired"))?.why === "sign-in", await quota("fake-expired"));
  check("a balance is written in its currency", (await quota("fake-balance"))?.text.includes("¥49.50"), await quota("fake-balance"));
  check("a profile at an address of the person's own is not asked", (await quota("proxied"))?.why === "address", await quota("proxied"));
  check("an engine without a CLI of its own has no row", (await quota("spender")) === null);
  await $(`document.querySelector('[data-testid="quota"]')?.scrollIntoView({ block: 'center' });true`);
  await sleep(300);
  await shot("usage-06-quota");
  const spills = await $(`[...document.querySelectorAll('[data-testid="quota"] .quota-reset, [data-testid="quota"] .quota-value')].filter((n) => n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline').map((n) => n.textContent)`);
  check("no figure runs out of its column", spills.length === 0, spills);
  const before = asked;
  await press(`[...document.querySelectorAll('.dlg-nav button')].find((b) => b.textContent?.trim() !== 'Usage')`);
  await sleep(300);
  await press(`[...document.querySelectorAll('.dlg-nav button')].find((b) => b.textContent?.trim() === 'Usage')`);
  await sleep(600);
  check("coming back within five minutes asks nothing again", asked === before, { before, asked });
  await press(`document.querySelector('[data-testid="quota-refresh"]')`);
  await sleep(600);
  check("Refresh does", asked === before + 1, { before, asked });

  // The dashboard itself: four KPIs, a bar per local day in both charts, and a share bar.
  const kpis = await $(`[...document.querySelectorAll('[data-testid="usage-pane"] .usage-kpi')].map((k) => [k.querySelector('.eyebrow')?.textContent, k.querySelector('.usage-kpi-value')?.textContent])`);
  check("four headline numbers lead the pane", kpis.length === 4 && kpis[0][1] === "$1.75" && kpis[2][1] === "3", kpis);
  check("a token bar and a spend bar per day of the range", (await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-plot .usage-col').length`)) === 14, await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-plot .usage-col').length`));
  check("the engine's share is drawn on both measures", (await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-share-seg').length`)) === 2, await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-share-seg').length`));
  const swatches = await $(`[...document.querySelectorAll('[data-testid="usage-pane"] .usage-chart-card .usage-legend .usage-swatch')].map((s) => getComputedStyle(s).backgroundImage)`);
  check("the four token swatches name four different colours", new Set(swatches).size === 4, swatches);
  const shareLefts = await $(`[...document.querySelectorAll('[data-testid="usage-pane"] .usage-share')].map((b) => Math.round(b.getBoundingClientRect().left))`);
  check("both share bars start on the same line", shareLefts.length === 2 && shareLefts[0] === shareLefts[1], shareLefts);
  // 30 days is one click away, and every zero day is still drawn.
  await press(`document.querySelector('[data-days="30"]')`);
  await sleep(900);
  check("the range switch reshapes the charts", (await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-plot .usage-col').length`)) === 60, await $(`document.querySelectorAll('[data-testid="usage-pane"] .usage-plot .usage-col').length`));
  const monthLabels = await $(`[...document.querySelectorAll('[data-testid="usage-pane"] .usage-chart-card .usage-labels span')].map((s) => s.textContent).filter((s) => s)`);
  check("month labels stay whole dates, not clipped initials", monthLabels.every((l) => l.length >= 4), monthLabels);
  await $(`document.querySelector('[data-testid="usage-pane"]')?.scrollIntoView({ block: 'start' });true`);
  await sleep(400);
  await shot("usage-05-month");
  await press(`document.querySelector('[data-days="7"]')`);
  await sleep(700);
  await $(`document.querySelector('[data-testid="usage-pane"] .usage-shares')?.scrollIntoView({ block: 'center' });true`);
  await sleep(400);
  await shot("usage-04-engine-share");
  const worker = await $(`[...document.querySelectorAll('[data-testid="worker-usage"] tr[data-source="lent:fake-cli"]')].map((r) => [...r.querySelectorAll('td')].map((d) => d.textContent))`);
  check("worker calls are listed apart by who answered and what for", worker.length === 2, worker);
  check("with calls, tokens and cache hit", worker[0]?.slice(0, 6).join("|") === "Fake CLI|Duplicate check|2|30,000|28,000|80" && worker[1]?.slice(0, 6).join("|") === "Fake CLI|Planning|1|15,000|14,000|40", worker);
  check("the purposes are drawn as bars", (await $(`document.querySelectorAll('[data-testid="worker-usage"] .usage-purpose-row').length`)) === 2, await $(`document.querySelectorAll('[data-testid="worker-usage"] .usage-purpose-row').length`));
  await $(`document.querySelector('[data-testid="worker-usage"]')?.scrollIntoView();true`);
  await sleep(300);
  await shot("usage-03-worker-calls");

  // ── Agent scorecard: merged pull requests by engine ───────────────────
  const db = ctx.db.for(project.id);
  const now = Date.now();
  const deliver = (item, sequence, completed) => db.prepare("INSERT OR REPLACE INTO deliveries (id, project_id, item_id, sequence, state, started_at, completed_at, updated_at, bases_json) VALUES (?, ?, ?, ?, ?, 0, ?, ?, '{}')").run(`${item.id}:delivery:${sequence}`, project.id, item.id, sequence, completed ? "completed" : "active", completed, completed ?? now);
  const pull = (item, sequence, number) => db.prepare("INSERT INTO plugin_code_link_links (id, project_id, item_id, repo_id, branch, pr_number, pr_url, pr_state, delivery, created_at, updated_at) VALUES (?, ?, ?, 'repo', ?, ?, ?, 'merged', ?, 0, ?)").run(`pr-${number}`, project.id, item.id, `al/${number}`, number, `https://example.test/pull/${number}`, sequence, now);
  deliver(big, 1, now); pull(big, 1, 11);
  deliver(small, 1, now - 1000); deliver(small, 2, now); pull(small, 2, 12);
  deliver(none, 1, now); pull(none, 1, 13);
  await press(`document.querySelector('[data-days="30"]')`);
  await sleep(900);
  const score = await $(`[...document.querySelectorAll('[data-testid="scorecard"] tbody tr[data-engine]')].map((r) => [r.dataset.engine, ...[...r.querySelectorAll('td')].map((d) => d.textContent)])`);
  check("the scorecard lists each engine's merged pull requests", score.length === 2 && score[0]?.[0] === "spender" && score[0]?.[2] === "2" && score[1]?.[0] === "" && score[1]?.[2] === "1", score);
  check("first-pass rate counts the reopened ticket out", score[0]?.[3]?.startsWith("50%"), score[0]);
  check("spend per pull request comes from the engine's priced runs", score[0]?.[4]?.startsWith("$0.877"), score[0]);
  check("an engine with no reported spend reads No data, not a zero", score[1]?.[4]?.startsWith("No data") && !score[1]?.[4]?.includes("$"), score[1]);
  const basis = await $(`document.querySelectorAll('[data-testid="scorecard"] details tbody tr').length`);
  check("every counted pull request is listed for recounting", basis === 3, basis);
  const cardText = await $(`document.querySelector('.score-card')?.textContent ?? ''`);
  check("the share image names no project, ticket or code", cardText.includes("Agent scorecard") && !/Alpha|AL-|importer|typo|Never started|example\.test|#1[123]/.test(cardText), cardText);
  await $(`(() => { const s = document.querySelector('.score-card-stage'); s.style.left = '24px'; s.style.top = '24px'; s.style.zIndex = '9999'; return true; })()`);
  await sleep(300);
  await shot("usage-06-share-card");
  await $(`(() => { document.querySelector('.score-card-stage').style.left = ''; return true; })()`);
  await $(`document.querySelector('[data-testid="scorecard"]')?.scrollIntoView({ block: 'start' });true`);
  await sleep(300);
  await shot("usage-07-scorecard");
  check("harness reached the end", true);
};

app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    console.log("HARNESS ERROR: " + (err && err.stack ? err.stack : String(err)));
    check("harness ran to completion", false);
  }
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) console.log("failed: " + failed.map((f) => f.name).join(" | "));
  app.exit(failed.length ? 1 : 0);
});
