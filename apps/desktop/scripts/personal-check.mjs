/**
 * Personal memory: what holds in every project is offered by an agent, answered
 * in Settings, added there by hand or from the instructions the person's agents
 * have already, and agents are given just what they said yes to.
 *
 *   pnpm build:backend && pnpm dev:ui   then
 *   pnpm --filter @tomrade/desktop test:personal
 *
 * TOMRADE_LANG=zh for Chinese, TOMRADE_SHOTS=<folder> for pictures.
 */
import { app, BrowserWindow, ipcMain } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../dist/boot.js";

const dir = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-personal-"));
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
  const [alpha, beta] = [ctx.projects.create({ name: "Alpha", keyPrefix: "AL" }), ctx.projects.create({ name: "Beta", keyPrefix: "BE" })];
  await ctx.storage.ready;
  const lang = process.env.TOMRADE_LANG ?? "en";
  ctx.settings.set({ ...ctx.settings.get(), language: lang, onboarding: { seen: ["*"] } });
  const offer = (kind, text, userSaid) => ctx.tools.execute("propose_personal", { kind, text, userSaid }, { by: "ai:mcp", projectId: alpha.id, run: { id: "r", projectId: alpha.id, threadId: "t" } });
  await offer("rule", "Always answer in Chinese.", "always answer me in Chinese");
  await offer("fact", "The good Node here is Homebrew's.", "use the Homebrew node");
  // Stands for an agent's own file of instructions: the person's real ones are never read here.
  let reads = 0;
  ctx.memory.elsewhere(() => ((reads += 1), [{ from: "/home/x/.claude/CLAUDE.md", text: "# Mine\n- Small steps only\n- No em dashes" }]));

  const win = new BrowserWindow({ width: 1500, height: 940, show: !!process.env.TOMRADE_SHOW, webPreferences: { preload: path.join(dir, "../preload.cjs"), contextIsolation: true } });
  win.webContents.setBackgroundThrottling(false);
  const errors = [];
  win.webContents.on("console-message", (event) => event.level === "error" && errors.push(event.message));
  await win.loadURL(`${process.env.TOMRADE_DEV_URL ?? "http://127.0.0.1:5173/"}#/p/${alpha.id}`);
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
  const type = (expr, text) =>
    $(`(() => { const n = ${expr}; if (!n) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(n, ${JSON.stringify(text)}); n.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const shot = async (name) => process.env.TOMRADE_SHOTS && fs.writeFileSync(path.join(process.env.TOMRADE_SHOTS, `personal-${name}-${lang}.png`), (await win.webContents.capturePage()).toPNG());
  const given = (projectId = beta.id, audience = "person") => ctx.memory.deliver({ projectId, audience }, "turn").filter((section) => section.layer === "personal").map((section) => section.text).join("\n");
  const paneRow = `document.querySelector('.side-row[data-pane="memory"]')`;
  const openSettings = lang === "zh" ? "设置" : "Settings";
  await until(`[...document.querySelectorAll('button,a')].some((n) => (n.getAttribute('aria-label') ?? n.textContent)?.trim().startsWith('${openSettings}'))`);
  await press(`[...document.querySelectorAll('button,a')].find((n) => (n.getAttribute('aria-label') ?? n.textContent)?.trim().startsWith('${openSettings}'))`);
  check("Settings has a page for it, which says that two wait", await until(`${paneRow}?.querySelector('.side-badge')?.textContent === '2'`), await $(`document.body.innerText.slice(0, 400)`));
  await press(paneRow);
  const entries = `[...document.querySelectorAll('[data-testid="personal-entry"]')]`;
  const entry = (text) => `${entries}.find((n) => n.textContent.includes(${JSON.stringify(text)}))`;
  const within = (text, id) => `${entry(text)}?.querySelector('[data-testid="${id}"]')`;
  const standing = (text, is) => until(`${entry(text)}?.dataset.standing === '${is}'`);
  check("an offer waits, with who made it, where, and the words it goes by", (await standing("answer in Chinese", "waits")) && (await $(`${entry("Always answer")}.textContent.includes('Alpha') && ${entry("Always answer")}.textContent.includes('always answer me in Chinese')`)));
  check("and no agent is given it", given() === "", given());
  await shot("waits");
  await press(within("Always answer", "personal-confirm"));
  check("a yes gives it to agents in every project", (await standing("Always answer", "inUse")) && given().includes("Always answer in Chinese."), given());
  check("but not where others listen", given(beta.id, "others") === "", given(beta.id, "others"));
  await until(`!${within("good Node", "personal-decline")}?.disabled`);
  await press(within("good Node", "personal-decline"));
  check("a no is kept, and given to nobody", (await standing("good Node", "declined")) && !given().includes("Node"), given());
  await type(at("personal-new-rule"), "Ask before adding a dependency");
  await until(`${at("personal-rules")}.querySelector('[data-testid="personal-save"]')?.disabled === false`);
  await press(`${at("personal-rules")}.querySelector('[data-testid="personal-save"]')`);
  check("what the person writes holds at once", (await standing("Ask before adding", "inUse")) && given().includes("Ask before adding a dependency"), given());
  check("nothing of theirs elsewhere is read before they ask", reads === 0);
  await press(at("personal-find"));
  const found = `[...document.querySelectorAll('[data-testid="personal-found"]')]`;
  check("asked for, it is shown and not kept", (await until(`${found}.length === 2`)) && !given().includes("Small steps"), await $(`${found}.length`));
  await press(`${found}.find((n) => n.textContent.includes('Small steps')).querySelector('[data-testid="personal-add-rule"]')`);
  check("one of them is added", (await standing("Small steps only", "inUse")) && given().includes("Small steps only") && (await until(`${found}.length === 1`)), given());
  await $(`document.querySelector('[data-testid="personal-memory"]').scrollIntoView()`);
  await shot("page");
  await until(`!${within("Ask before", "personal-remove")}?.disabled`);
  await press(within("Ask before", "personal-remove"));
  await until(`!!${at("confirm-yes")}`);
  await press(at("confirm-yes"));
  check("deleted, it is gone", (await until(`!${entry("Ask before adding")}`)) && !given().includes("Ask before"), given());
  const vault = path.join(work, "vault");
  fs.mkdirSync(path.join(vault, ".git"), { recursive: true });
  // What the system's folder dialog would answer.
  ipcMain.removeHandler("tomrade:shell.pickDirectory");
  ipcMain.handle("tomrade:shell.pickDirectory", () => vault);
  const notes = () => fs.readdirSync(vault).filter((name) => name.endsWith(".md"));
  await until(`!${at("personal-place-notes")}?.disabled`);
  await press(at("personal-place-notes"));
  check("a folder that is pushed elsewhere is asked about first", (await until(`!!${at("confirm-yes")}`)) && notes().length === 0, notes());
  await press(at("confirm-yes"));
  check("a copy is kept there as notes", (await until(`${at("personal-place")}?.dataset.place === 'notes'`)) && notes().length === 2, notes());
  const noteOf = (text) => path.join(vault, notes().find((name) => name.startsWith(text)) ?? "none");
  const file = noteOf("Small steps only");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("Small steps only", "Push without asking"));
  check("a note changed there waits for the person, and agents are told what was agreed to", (await standing("Push without asking", "waits")) && !given().includes("Push without") && given().includes("Small steps only"), given());
  fs.rmSync(noteOf("Always answer"));
  const putBack = within("Always answer", "personal-put-back");
  check("one deleted there is still in use, and the person is asked", (await until(`!!${putBack}`)) && given().includes("Always answer in Chinese."), given());
  await $(`${at("personal-place")}.scrollIntoView({ block: 'end' })`);
  await sleep(300);
  await shot("place");
  await $(`document.querySelector('[data-testid="personal-memory"]').scrollIntoView()`);
  await shot("place-asks");
  await until(`!${putBack}?.disabled`);
  await press(putBack);
  check("it is written there again", (await until(`!${putBack}`)) && fs.existsSync(noteOf("Always answer")), notes());
  await until(`!${within("Push without", "personal-decline")}?.disabled`);
  await press(within("Push without", "personal-decline"));
  await standing("Push without asking", "declined");
  for (let i = 0; i < 50 && !fs.existsSync(noteOf("Small steps only")); i++) await sleep(100);
  check("after a no the note says again what was agreed to", fs.existsSync(noteOf("Small steps only")), notes());
  await until(`!${at("personal-place-here")}?.disabled`);
  await press(at("personal-place-here"));
  check("the copy is kept no more, and stays where it is", (await until(`${at("personal-place")}?.dataset.place === 'here'`)) && given().includes("Always answer in Chinese.") && notes().length === 2, given());
  ctx.settings.set({ ...ctx.settings.get(), memory: { ...ctx.settings.get().memory, personal: false } });
  check("turned off, agents are given none", given() === "");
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
