/**
 * Pickup rules on the real plugin tree, with a stand-in model and inbox source: a rule is written in Project settings,
 * tried on what already came in, and its results are read there; nothing becomes a ticket until a person asks, and then
 * the ticket's Start dialog opens.
 *
 *   pnpm build:backend && pnpm dev:ui   then
 *   pnpm --filter @tomrade/desktop test:pickup
 */
import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../dist/boot.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-pickup-"));
app.setPath("userData", work);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, cond, detail) => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}`);
  if (!cond && detail !== undefined) console.log(`  saw ${JSON.stringify(detail)}`);
};
const DAY = 86_400_000;

const run = async () => {
  const { ctx } = await boot({
    configFile: path.join(dir, "../tomrade.yml"),
    vars: { userData: work },
    patches: [[{ id: "mcp", config: { port: 0 } }, { id: "hub-cloud", disabled: true }, { id: "inbox-triage", disabled: true }, { id: "attention", config: { notify: false } }, ...["engine-claude-code", "engine-codex", "engine-pi"].map((id) => ({ id, disabled: true }))]]
  });
  ctx.hub.configure(path.join(work, "hub"));
  await ctx.storage.ready;
  for (const seeded of ctx.projects.list()) ctx.projects.remove(seeded.id);
  const project = ctx.projects.create({ name: "Alpha", keyPrefix: "AL" });
  await ctx.storage.ready;
  const lang = process.env.TOMRADE_LANG ?? "en";
  ctx.settings.set({ ...ctx.settings.get(), language: lang, onboarding: { seen: ["*"] } });
  let asked = 0;
  ctx.llm.worker = async () => ({ ok: true });
  ctx.llm.completeJson = async (_schema, request) => {
    asked += 1;
    await sleep(150);
    return { rules: [request.user.includes("totals are wrong") ? { id: "R1", verdict: "yes", reason: "It names the error and how to see it.", quote: "totals are wrong" } : { id: "R1", verdict: "no", reason: "It asks for something new.", quote: null }] };
  };
  const told = [];
  ctx.inbox.source({
    id: "stand-in", title: "Stand-in",
    pull: async () => [
      { externalId: "1", title: "Totals off by one", body: "Open the report: the totals are wrong.", kind: "bug", reporter: "sam", standing: "outside", receivedAt: Date.now() - 2 * DAY },
      { externalId: "2", title: "Add a dark mode", body: "Please.", kind: "idea", reporter: "kim", standing: "trusted", receivedAt: Date.now() - 3 * DAY },
      { externalId: "3", title: "Bump lodash", body: "", kind: "feedback", reporter: "deps[bot]", standing: "bot", receivedAt: Date.now() - 4 * DAY }
    ],
    setStatus: async (_entry, change) => void told.push(change)
  });
  await ctx.inbox.setSource(project.id, "stand-in", true);

  const win = new BrowserWindow({ width: 1500, height: 940, show: !!process.env.TOMRADE_SHOW, webPreferences: { preload: path.join(dir, "../preload.cjs"), contextIsolation: true } });
  win.webContents.setBackgroundThrottling(false);
  const errors = [];
  win.webContents.on("console-message", (event) => event.level === "error" && errors.push(event.message));
  await win.loadURL(`${process.env.TOMRADE_DEV_URL ?? "http://127.0.0.1:5173/"}#/p/${project.id}`);
  const $ = (js) => win.webContents.executeJavaScript(js, true);
  const until = async (js, tries = 80) => {
    for (let i = 0; i < tries; i++) {
      if (await $(js).catch(() => false)) return true;
      await sleep(100);
    }
    return false;
  };
  const press = (expr) =>
    $(`(() => { const n = ${expr}; if (!n) return false; for (const type of ['pointerdown','mousedown','pointerup','mouseup','click']) n.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, detail: 1 })); return true; })()`);
  const type = (selector, text) => $(`(() => { const i = document.querySelector('${selector}'); if (!i) return false; Object.getOwnPropertyDescriptor(Object.getPrototypeOf(i), 'value').set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const at = (id) => `document.querySelector('[data-testid="${id}"]')`;
  const shot = async (name) => process.env.TOMRADE_SHOTS && fs.writeFileSync(path.join(process.env.TOMRADE_SHOTS, `pickup-${name}-${lang}.png`), (await win.webContents.capturePage()).toPNG());
  const words = lang === "zh" ? { settings: "项目设置", pane: "接活规则" } : { settings: "Project settings", pane: "Pickup rules" };
  await until(`[...document.querySelectorAll('.side-name')].some((n) => n.textContent?.trim() === '${words.settings}')`);
  const openPane = async () => {
    await press(`[...document.querySelectorAll('.side-name')].find((n) => n.textContent?.trim() === '${words.settings}')?.closest('button,a')`);
    await until(`!!document.querySelector('.dlg-nav .side-row')`);
    await press(`[...document.querySelectorAll('.dlg-nav .side-row')].find((b) => b.textContent?.trim() === '${words.pane}')`);
    return until(`!!${at("project-pickup")}`);
  };
  check("Project settings has a Pickup rules pane, off and empty", (await openPane()) && (await $(`${at("pickup-on")}.getAttribute('aria-checked')`)) === "false" && !(await $(`!!${at("pickup-row")}`)));
  await press(at("pickup-add"));
  await until(`!!${at("pickup-editor")}`);
  await type("#pickupName", "Small bugs");
  await type("#pickupCondition", "A clear error with a way to see it");
  await press(at("pickup-save"));
  check("a rule is saved on this machine", await until(`!!${at("pickup-try")}`) && ctx.settings.get().pickup.projects[project.id].rules[0]?.name === "Small bugs", ctx.settings.get().pickup);
  const tickets = () => ctx.items.list({ projectId: project.id }).length;
  const before = tickets();
  check("saving asked no model", asked === 0, asked);
  await until(`!${at("pickup-try")}.disabled`);
  await press(at("pickup-try"));
  check("a trial says how each past entry came out", await until(`[...document.querySelectorAll('[data-testid="pickup-record"]')].map((r) => r.dataset.outcome).join() === 'matched,unmatched,bot' && !!${at("pickup-trial-summary")}`), await $(`[...document.querySelectorAll('[data-testid="pickup-record"]')].map((r) => r.dataset.outcome)`));
  check("it asked once for each it had to, and made no ticket and told nobody", asked === 2 && tickets() === before && told.length === 0, { asked, tickets: tickets(), told });
  await shot("trial");
  await $(`${at("pickup-record")}.scrollIntoView({ block: 'start' }); true`);
  await sleep(200);
  await shot("records");
  await press(at("pickup-on"));
  check("the switch turns checking on", await until(`${at("pickup-on")}?.getAttribute('aria-checked') === 'true'`) && ctx.settings.get().pickup.projects[project.id].on === true);
  await press(at("pickup-wrong"));
  check("a person can say it should not have been taken", await until(`!${at("pickup-wrong")}`));
  await press(at("pickup-take"));
  check("asking for a ticket makes one and opens its Start dialog", await until(`!!document.querySelector('#stEngine, [data-testid="start-mode"]') && location.hash.includes('/i/')`) && tickets() === before + 1, { hash: await $("location.hash"), tickets: tickets() });
  await shot("start");
  check("no error on the page", errors.length === 0, errors.slice(0, 3));
  check("harness reached the end", true);
};

app
  .whenReady()
  .then(run)
  .catch((error) => {
    results.push({ name: `threw: ${error?.stack ?? error}`, pass: false });
    console.log(`FAIL: ${error?.stack ?? error}`);
  })
  .finally(() => {
    const failed = results.filter((r) => !r.pass);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    fs.rmSync(work, { recursive: true, force: true });
    app.exit(failed.length ? 1 : 0);
  });
