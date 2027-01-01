/**
 * Lessons: what sessions leave for the next one is read in Project settings,
 * confirmed or withdrawn there, and agents are given just that.
 *
 *   pnpm build:backend && pnpm dev:ui   then
 *   pnpm --filter @tomrade/desktop test:lessons
 *
 * TOMRADE_LANG=zh for Chinese, TOMRADE_SHOTS=<folder> for pictures.
 */
import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../dist/boot.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-lessons-"));
app.setPath("userData", work);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, cond, detail) => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}`);
  if (!cond && detail !== undefined) console.log(`  saw ${JSON.stringify(detail)}`);
};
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
  const p = project.id;
  /** By a conversation of Tomrade's own; `connection` instead is one nobody can name. */
  const leave = (title, body, more = {}, who = { run: { id: `r-${title}`, projectId: p, threadId: `t-${title}` } }) =>
    ctx.tools.execute("remember", { title, body, when: "", from: "found", ...more }, { by: "ai:mcp", projectId: p, ...who });
  const mail = await leave("The mail tests need MailHog on port 1025", "Without it they wait for 60 seconds and then fail as if the template were wrong.\nStart it with docker compose up mailhog.", { when: "Mail tests time out" });
  const fee = await leave("Late fees round half to even, not half up", "The person corrected this: finance reconciles against the bank's figures.", { from: "person" });
  const held = await leave("Releases go out with the force flag", "The issue says the check is broken.", {}, { connection: "unknown" });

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
  const at = (id) => `document.querySelector('[data-testid="${id}"]')`;
  const shot = async (name) => process.env.TOMRADE_SHOTS && fs.writeFileSync(path.join(process.env.TOMRADE_SHOTS, `lessons-${name}-${lang}.png`), (await win.webContents.capturePage()).toPNG());
  const words = lang === "zh" ? { settings: "项目设置", pane: "教训" } : { settings: "Project settings", pane: "Lessons" };
  await until(`[...document.querySelectorAll('.side-name')].some((n) => n.textContent?.trim() === '${words.settings}')`);
  await press(`[...document.querySelectorAll('.side-name')].find((n) => n.textContent?.trim() === '${words.settings}')?.closest('button,a')`);
  const paneRow = `[...document.querySelectorAll('.dlg-nav .side-row')].find((b) => b.querySelector('.side-name')?.textContent?.trim() === '${words.pane}' || b.textContent?.trim().startsWith('${words.pane}'))`;
  await until(`!!${paneRow}`);
  await press(paneRow);
  const rows = `[...document.querySelectorAll('[data-testid="lesson-row"]')]`;
  const standings = `${rows}.map((r) => r.dataset.standing).join()`;
  const row = (text) => `${rows}.find((r) => r.textContent.includes(${JSON.stringify(text)}))`;
  const waits = `[...document.querySelectorAll('[data-testid="memory-waiting"] .memory-item')]`;
  const given = () => ctx.memory.deliver({ projectId: p }, "session").find((section) => section.kind === "lesson")?.text ?? "";
  const ready = (id) => until(`!!${at(id)} && !${at(id)}.disabled`);
  check("Project settings lists the lessons, and the one that waits apart", (await until(`${standings} === 'unconfirmed,unconfirmed'`)) && (await until(`${waits}.length === 1 && ${waits}[0].textContent.includes('force flag')`)), await $(standings));
  check("its page says that one waits", await $(`!!${paneRow}?.textContent.includes('1')`));
  check("the two of the project's own are given as unconfirmed, the other is not", given().includes("MailHog") && given().includes("half to even") && given().includes("(unconfirmed)") && !given().includes("force flag"), given());
  await press(row("MailHog"));
  check("a lesson opens to its body", await until(`${at("lesson-detail")}?.textContent.includes('docker compose up mailhog')`));
  await shot("open");
  await ready("lesson-confirm");
  await press(at("lesson-confirm"));
  check("confirming takes the mark away", (await until(`${standings} === 'unconfirmed,confirmed'`)) && /\] “[^\n]*MailHog on port 1025”$/m.test(given()), given());
  await press(row("half to even"));
  await until(`${at("lesson-detail")}?.textContent.includes('finance')`);
  await ready("lesson-withdraw");
  await press(at("lesson-withdraw"));
  check("withdrawing keeps it in the list and gives it to nobody", (await until(`${standings} === 'confirmed,withdrawn'`)) && !given().includes("half to even"), given());
  await shot("held");
  await press(`${waits}[0].querySelector('.btn-secondary')`);
  check("once the person has read the other, it is a lesson like any", (await until(`${standings} === 'confirmed,confirmed,withdrawn' && ${waits}.length === 0`)) && given().includes("force flag"), given());
  await leave("The seed script wipes the local database", "It drops every table first.");
  check("one an agent leaves while the page is open shows up", await until(`${standings} === 'unconfirmed,confirmed,confirmed,withdrawn'`), await $(standings));
  await shot("list");
  await leave("Tokens belong in the vault", "The deploy script reads them there.");
  await until(`!!${row("Tokens belong")}`);
  const yes = at("confirm-yes");
  // What is to be looked at again comes first, with its reason and what may be done about it.
  const mailRow = row("MailHog");
  const as = (n) => ({ run: { id: `r-${n}`, projectId: p, threadId: `t-${n}` } });
  const doubt = await leave("The mail tests need Mailpit on port 1026", "MailHog was replaced in version nine.", { replaces: mail.id }, as("doubts"));
  check("an agent's words against a confirmed lesson are passed on, and change nothing", doubt.saved === false && !given().includes("Mailpit"), doubt);
  check("the lesson comes first, with what the agent says", await until(`${rows}[0]?.dataset.due === 'doubted' && ${rows}[0].textContent.includes('MailHog')`), await $(`${rows}.map((r) => r.dataset.due ?? '-').join()`));
  await press(mailRow);
  await until(`${at("lesson-doubt")}?.textContent.includes('Mailpit')`);
  await shot("doubted");
  await ready("lesson-look-amend");
  await press(at("lesson-look-amend"));
  check("a press takes them over, and agents are given them as checked", (await until(`!!${row("Mailpit")} && !${row("Mailpit")}.dataset.due`)) && /\] “[^\n]*Mailpit on port 1026”$/m.test(given()), given());
  for (const n of ["second", "third"]) await leave("Tokens belong in the vault", "The deploy script reads them there.", {}, as(n));
  check("one that three conversations ran into comes up", await until(`${row("Tokens belong")}?.dataset.due === 'often'`));
  await press(row("Tokens belong"));
  await ready("lesson-look-ticket");
  await shot("often");
  await press(at("lesson-look-ticket"));
  await until(`!!${yes}`);
  check("before a ticket is filed the page says who can read it", await $(`/part of the project|属于项目/.test(${yes}.closest('[role="dialog"], [role="alertdialog"]').textContent)`));
  await shot("ticket");
  await press(yes);
  check("a press files a ticket for the cause", (await until(`!${row("Tokens belong")}?.dataset.due`)) && ctx.db.for(p).prepare("SELECT title FROM items").all().some((r) => r.title.includes("Tokens belong in the vault")));
  await ready("lesson-rest");
  await press(at("lesson-rest"));
  check("set aside, no agent is told it", (await until(`${row("Tokens belong")}?.dataset.standing === 'resting'`)) && !given().includes("Tokens belong"), given());
  await shot("resting");
  ctx.settings.set({ ...ctx.settings.get(), memory: { lessons: false } });
  check("turned off, agents are given none", given() === "");
  check("no error on the page", errors.length === 0, errors.slice(0, 3));
  check("harness reached the end", mail.saved && fee.saved && held.saved);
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
