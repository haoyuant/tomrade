/**
 * A project's settings, against the real shell, a stand-in for api.github.com
 * and local bare repositories git reaches in place of github.com: what has no
 * remote is counted on the sidebar and named on the page; setting up in one go
 * makes one private repository with a branch each for the project's data and
 * its files, and leaves conversations behind; a repository that is already
 * there is never written into; "only on this computer" ends the reminder; and
 * a new project is asked once.
 *
 *   pnpm --filter @tomrade/desktop test:project-settings      (needs the dev server up)
 */
import { app, BrowserWindow, shell } from "electron";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boot } from "../dist/boot.js";
import { registerExtensionResolution } from "../dist/extension-resolve.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEV_URL = process.env.TOMRADE_DEV_URL || "http://127.0.0.1:5173/";
const WORK = "/tmp/tomrade-project-settings-check";
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });
app.setPath("userData", path.join(WORK, "userData"));
registerExtensionResolution([path.resolve(__dirname, "../../..")]);

const REMOTES = path.join(WORK, "remotes");
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
process.env.GIT_CONFIG_COUNT = "1";
process.env.GIT_CONFIG_KEY_0 = `url.${REMOTES}/.insteadOf`;
process.env.GIT_CONFIG_VALUE_0 = "https://github.com/";
const bare = (repo) => path.join(REMOTES, "me", `${repo}.git`);
const tree = (repo, branch) => {
  try {
    return git(["ls-tree", "-r", "--name-only", branch], bare(repo)).split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

const results = [];
const check = (name, cond, extra = "") => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond || !extra ? "" : ` — ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
shell.openExternal = async () => {};

/** api.github.com for one account, "me", who makes repositories; each made one is a bare repository on disk. */
const repos = new Map();
const made = [];
const makeRepo = (name, isPrivate) => {
  fs.mkdirSync(bare(name), { recursive: true });
  git(["init", "-q", "--bare", "-b", "main", "."], bare(name));
  repos.set(name, isPrivate);
};
async function fakeGitHub() {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      const view = (name) => ({ full_name: `me/${name}`, name, owner: { login: "me" }, default_branch: "main", private: repos.get(name), pushed_at: null });
      if ((req.headers.authorization ?? "") !== "Bearer ghp_e2e") return json(401, { message: "Requires authentication" });
      const url = new URL(req.url, "http://api");
      if (url.pathname === "/user") return json(200, { login: "me" });
      if (url.pathname === "/user/repos" && req.method === "POST") {
        const asked = JSON.parse(body);
        if (repos.has(asked.name)) return json(422, { message: "name already exists on this account" });
        makeRepo(asked.name, asked.private);
        made.push(asked);
        return json(201, view(asked.name));
      }
      if (url.pathname === "/user/repos") return json(200, [...repos.keys()].map(view));
      const repo = /^\/repos\/me\/([\w.-]+)$/.exec(url.pathname)?.[1];
      if (repo && repos.has(repo)) return json(200, view(repo));
      json(404, { message: "Not Found" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

const run = async () => {
  const api = await fakeGitHub();
  const userData = path.join(WORK, "userData");
  const { ctx } = await boot({
    configFile: path.join(__dirname, "../tomrade.yml"),
    vars: { userData, locale: "en-US", pluginsRoot: path.join(WORK, "plugins"), pluginsDevRoot: path.join(WORK, "plugins-dev") },
    patches: [[
      { id: "mcp", config: { port: 0 } },
      { id: "hub-cloud", disabled: true },
      { id: "github", config: { userData, clientId: "", apiUrl: api, webUrl: api } }
    ]]
  });
  ctx.hub.configure(path.join(WORK, "hub"));
  for (const seeded of ctx.projects.list()) ctx.projects.remove(seeded.id);
  ctx.settings.set({ ...ctx.settings.get(), language: "en", onboarding: { seen: ["*"] }, github: { token: "ghp_e2e" } });
  const harbor = ctx.projects.create({ name: "Harbor", keyPrefix: "HAR" });
  const quiet = ctx.projects.create({ name: "Quiet", keyPrefix: "QUI" });
  await ctx.storage.ready;
  const pier = ctx.projects.create({ name: "Pier", keyPrefix: "PIE" });
  const dock = ctx.projects.create({ name: "Dock", keyPrefix: "DOC" });
  const quay = ctx.projects.create({ name: "Quay", keyPrefix: "QUA" });
  for (const p of [harbor, quiet, pier, dock, quay]) await ctx.storage.materialize(p.id);
  fs.writeFileSync(path.join(ctx.hub.catalog.project(quay.id).dir, "taxes.txt"), "");
  fs.writeFileSync(path.join(ctx.hub.catalog.project(dock.id).dir, ".env"), "SECRET=1\n");
  fs.mkdirSync(path.join(ctx.hub.catalog.project(harbor.id).dir, "files"), { recursive: true });
  fs.writeFileSync(path.join(ctx.hub.catalog.project(harbor.id).dir, "files", "plan.md"), "# Plan\n");

  const win = new BrowserWindow({ width: 1400, height: 900, show: !!process.env.TOMRADE_SHOW, webPreferences: { preload: path.join(__dirname, "../preload.cjs"), contextIsolation: true } });
  win.webContents.on("console-message", (event) => {
    if (event.level === "error" || String(event.level) === "3") console.log(`[renderer] ${event.message}`);
  });
  await win.loadURL(`${DEV_URL}#/p/${harbor.id}`);
  const $ = (js) => win.webContents.executeJavaScript(js, true);
  const press = (expr) =>
    $(`(() => { const n = ${expr}; if (!n) return false; for (const type of ['pointerdown','mousedown','pointerup','mouseup','click']) n.dispatchEvent(new (type.startsWith('pointer') ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0, detail: 1 })); return true; })()`);
  const typeInto = (selector, text) =>
    $(`(() => { const i = document.querySelector(${JSON.stringify(selector)}); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const until = async (js, ms = 10_000) => {
    for (let waited = 0; waited < ms; waited += 150) {
      if (await $(js)) return true;
      await sleep(150);
    }
    return false;
  };
  const text = (selector) => $(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`);
  const state = (kind) => $(`document.querySelector('.places [data-place="${kind}"][data-state]')?.dataset.state ?? null`);
  // TOMRADE_SHOTS=<dir> keeps a picture of each state, for a look by eye.
  const shot = async (name) => {
    if (!process.env.TOMRADE_SHOTS) return;
    await sleep(450);
    fs.writeFileSync(path.join(process.env.TOMRADE_SHOTS, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };
  const escape = async () => {
    await $(`document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`);
    await sleep(500);
  };
  const go = async (project) => {
    await $(`location.hash = '#/p/${project.id}'; true`);
    await until(`!!document.querySelector('.side-project-settings')`);
    await sleep(500);
  };
  const openSettings = async (pane) => {
    await press(`document.querySelector('.side-project-settings')`);
    await until(`!!document.querySelector('.sheet-project-settings .dlg-nav')`);
    if (pane) await press(`document.querySelector('.dlg-nav [data-pane="${pane}"]')`);
    await sleep(400);
  };
  const badge = `document.querySelector('.side-project-settings .side-badge')?.textContent ?? ''`;

  // ── what is missing is seen from outside ────────────────────────────────
  check("the sidebar counts what has no remote yet: the data and the files", await until(`(${badge}) === '2'`, 15_000), await $(badge));
  check("and says so to a screen reader", /Project settings.*2 to look at/.test(await $(`document.querySelector('.side-project-settings')?.getAttribute('aria-label')`)));
  await openSettings();
  check("the menu is grouped, the project first and the end of it last", (await $(`[...document.querySelectorAll('.dlg-nav [data-pane]')].map(n => n.dataset.pane).join()`)) === "overview,storage,brief,rules,roles,pickup,review,closed,lifecycle");
  check("Storage & sync carries the same count", (await text('.dlg-nav [data-pane="storage"] .side-badge')) === "2");
  await shot("settings-01-overview");
  await press(`document.querySelector('.places--short [data-place="files"]')`);
  check("the overview's line leads to its row, unfolded", await until(`document.querySelector('[data-place="files"] .places__row')?.getAttribute('aria-expanded') === 'true'`));
  await press(`document.querySelector('[data-place="files"] .places__row')`);
  check("the page says which have no remote", (await state("data")) === "unset" && (await state("files")) === "unset" && (await state("code")) === "none", [await state("data"), await state("files"), await state("code")]);
  await shot("settings-02-places");

  // ── a name that is taken ────────────────────────────────────────────────
  makeRepo("mine-already", true);
  await press(`document.querySelector('.places-set-up')`);
  check("one repository for both is suggested, and named after the project", (await until(`!!document.querySelector('.setup-places__plan[data-plan="one"] input')?.checked`)) && (await $(`document.querySelector('#setupRepo')?.value`)) === "harbor-tomrade");
  check("conversations stay behind unless switched on", (await $(`document.querySelector('.setup-conversations')?.getAttribute('aria-checked')`)) === "false");
  check("the brief, which goes along unasked, is named", (await text(".setup-places")).includes("“Project brief” is pushed too") && !(await text(".setup-places")).includes("earlier versions"), await text(".setup-places"));
  await shot("settings-03-setup");
  await typeInto("#setupRepo", "mine-already");
  await until(`!document.querySelector('.setup-submit').disabled`);
  await press(`document.querySelector('.setup-submit')`);
  check("a repository that is already there is refused", await until(`(document.querySelector('.setup-places [role="alert"]')?.textContent ?? '').includes('me/mine-already is already there')`), await text(".setup-places"));
  check("and nothing was made, bound or pushed", !made.length && !ctx.hub.catalog.project(harbor.id)?.remote && !tree("mine-already", "main").length);
  await shot("settings-04-taken");

  // ── one repository, a branch each ───────────────────────────────────────
  await typeInto("#setupRepo", "harbor-tomrade");
  await sleep(200);
  await press(`document.querySelector('.setup-submit')`);
  check("done, it is back on the page with both synced", await until(`document.querySelector('.places [data-place="data"][data-state="synced"]') && document.querySelector('.places [data-place="files"][data-state="synced"]') && true`, 30_000), [await state("data"), await state("files"), await text(".toast")]);
  check("one private repository was made", made.length === 1 && made[0].name === "harbor-tomrade" && made[0].private === true, made);
  check("the project's data is on main", tree("harbor-tomrade", "main").includes(".tomrade/project.json"), tree("harbor-tomrade", "main"));
  check("the files are on a branch of their own", tree("harbor-tomrade", "files").includes("plan.md") && !tree("harbor-tomrade", "files").some((f) => f.startsWith(".tomrade/")), tree("harbor-tomrade", "files"));
  check("no conversation went up", !(ctx.hub.catalog.project(harbor.id)?.exports ?? []).includes("agent") && !tree("harbor-tomrade", "main").some((f) => f.startsWith(".tomrade/plugins/agent/")));
  check("and the brief goes on travelling", (ctx.hub.catalog.project(harbor.id)?.exports ?? []).includes("brief"), ctx.hub.catalog.project(harbor.id)?.exports);
  await ctx.storage.rebuild(harbor.id);
  check("nothing is left to look at", (await until(`(${badge}) === ''`)) && !(await $(`!!document.querySelector('[data-testid="places-unset"]')`)));
  await shot("settings-05-synced");
  for (const kind of ["data", "code", "files"]) {
    await press(`document.querySelector('[data-place="${kind}"] .places__row')`);
    await sleep(500);
    await shot(`settings-06-${kind}`);
  }
  check("one row is unfolded at a time", (await $(`document.querySelectorAll('.places__row[aria-expanded="true"]').length`)) === 1);

  // ── ignored here until someone else's push changed the rules ────────────
  const harborDir = ctx.hub.catalog.project(harbor.id).dir;
  fs.writeFileSync(path.join(harborDir, ".gitignore"), ".env\nsecrets/\n");
  fs.writeFileSync(path.join(harborDir, ".env"), "KEY=1\n");
  fs.mkdirSync(path.join(harborDir, "secrets"));
  fs.writeFileSync(path.join(harborDir, "secrets", "token"), "t");
  await ctx.storage.sync(harbor.id);
  const mate = path.join(WORK, "mate");
  git(["clone", "-q", bare("harbor-tomrade"), mate], WORK);
  fs.writeFileSync(path.join(mate, ".gitignore"), "x\n");
  git(["-c", "user.name=Mate", "-c", "user.email=mate@localhost", "commit", "-qam", "rules"], mate);
  git(["push", "-q", "origin", "HEAD:main"], mate);
  await ctx.storage.sync(harbor.id);
  await ctx.storage.sync(harbor.id);
  check("files someone else's push stopped ignoring stay here and are counted", (await until(`(${badge}) === '1' && document.querySelector('.places [data-place="data"][data-state="held"]') && true`)) && !tree("harbor-tomrade", "main").some((f) => /env|secrets/.test(f)), [await $(badge), await state("data"), tree("harbor-tomrade", "main")]);
  await press(`document.querySelector('[data-place="data"] .places__row')`);
  check("and are named, none of them ticked", (await until(`document.querySelectorAll('.stg-held-file').length === 2`)) && (await $(`[...document.querySelectorAll('.stg-held-file')].map(n => n.textContent.trim()).join()`)) === ".env,secrets/token" && (await $(`document.querySelector('.stg-held-commit').disabled && !document.querySelector('.stg-held-file input:checked')`)), await text(".stg-held"));
  await sleep(400);
  await $(`document.querySelector('.stg-held').scrollIntoView({ block: 'center' }); true`);
  await shot("settings-15-held");
  await $(`document.querySelector('.stg-held-file input').click(); true`);
  await until(`!document.querySelector('.stg-held-commit').disabled`);
  await press(`document.querySelector('.stg-held-commit')`);
  check("the one that is ticked is committed and pushed", (await until(`document.querySelectorAll('.stg-held-file').length === 1`, 20_000)) && tree("harbor-tomrade", "main").includes(".env") && !tree("harbor-tomrade", "main").some((f) => f.startsWith("secrets")), tree("harbor-tomrade", "main"));
  await until(`!document.querySelector('.stg-held-keep').disabled`);
  await press(`document.querySelector('.stg-held-keep')`);
  check("the other, kept here, is asked about no more and can be again", (await until(`(${badge}) === '' && !document.querySelector('.stg-held') && (document.querySelector('.stg-kept')?.textContent ?? '').includes('secrets/')`)) && !tree("harbor-tomrade", "main").some((f) => f.startsWith("secrets")), await $(badge));
  await shot("settings-16-kept");

  // ── each field is written as it is left ─────────────────────────────────
  await press(`document.querySelector('.dlg-nav [data-pane="overview"]')`);
  await until(`!!document.querySelector('#psDesc')`);
  await typeInto("#psDesc", "Where the ships are");
  await press(`document.querySelector('.dlg-nav [data-pane="brief"]')`);
  await sleep(600);
  check("changing pane keeps what was typed", ctx.projects.get(harbor.id)?.description === "Where the ships are", ctx.projects.get(harbor.id));
  await press(`document.querySelector('.dlg-nav [data-pane="lifecycle"]')`);
  await until(`!!document.querySelector('.del-proj')`);
  await press(`document.querySelector('.cfg-row .switch')`);
  await until(`document.querySelector('.cfg-row .switch')?.getAttribute('aria-checked') === 'true'`);
  check("the archive switch is written at once", ctx.projects.get(harbor.id)?.archived === true);
  await press(`document.querySelector('.cfg-row .switch')`);
  await until(`document.querySelector('.cfg-row .switch')?.getAttribute('aria-checked') === 'false'`);
  check("and taken back the same way", ctx.projects.get(harbor.id)?.archived === false);
  await press(`document.querySelector('.del-proj')`);
  await until(`!document.querySelector('.dlg-nav')`);
  await escape();
  check("Escape on the delete question returns to where it was asked", await until(`!!document.querySelector('.del-proj')`));
  await escape();
  await $(`location.hash = '#/p/${harbor.id}/f/'; true`);
  await until(`!!document.querySelector('.files-open-sharing')`);
  await press(`document.querySelector('.files-open-sharing')`);
  check("the files page leads to the files' own row", await until(`document.querySelector('[data-place="files"] .places__row')?.getAttribute('aria-expanded') === 'true'`));
  await escape();
  await go(harbor);

  // ── a remote taken away is missed again ─────────────────────────────────
  await ctx.files.unbind(harbor.id);
  check("files without their remote are counted again", await until(`(${badge}) === '1'`), await $(badge));
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  check("a branch that is there already is not written into: a new repository is offered instead", await until(`!document.querySelector('.setup-places__plan[data-plan="beside"]') && document.querySelector('.setup-places__plan[data-plan="single"] input')?.checked && document.querySelector('.setup-submit')?.disabled === false`), await text(".setup-places__plans"));
  await escape();
  check("Escape steps back to the settings", await until(`!!document.querySelector('.places')`));
  await escape();

  // ── files beside the project's data ─────────────────────────────────────
  const pierRepo = { owner: "me", repo: "pier-tomrade", branch: "main" };
  await ctx.storage.create("github", pierRepo);
  await ctx.storage.bind(pier.id, "github", pierRepo);
  await go(pier);
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  check("the project's own repository is offered for the files first", await until(`!!document.querySelector('.setup-places__plan[data-plan="beside"] input')?.checked && document.querySelector('.setup-submit')?.disabled === false`), await text(".setup-places__plans"));
  await shot("settings-07-beside");
  await press(`document.querySelector('.setup-submit')`);
  check("and takes them on a branch of their own, with no repository made", (await until(`!!document.querySelector('.places [data-place="files"][data-state="synced"]')`, 20_000)) && tree("pier-tomrade", "files").length > 0 && !repos.has("pier-files"), [...repos.keys()]);
  await escape();

  // ── a folder that holds something else ──────────────────────────────────
  await go(dock);
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  check("what else lies in the folder is named, and waits for a yes", (await until(`(document.querySelector('.setup-others')?.textContent ?? '').includes('.env')`)) && (await $(`document.querySelector('.setup-submit').disabled`)) === true, await text(".setup-places"));
  await $(`document.querySelector('.setup-others').scrollIntoView(); true`);
  await shot("settings-13-others");
  await $(`document.querySelector('.setup-others input').click(); true`);
  await until(`!document.querySelector('.setup-submit').disabled`);
  await press(`document.querySelector('.setup-submit')`);
  // Before the repository is made, closing calls it off.
  for (let i = 0; i < 400 && ![...repos.keys()].some((r) => r.startsWith("dock")); i++) await sleep(10);
  await escape();
  await escape();
  await go(quiet);
  const done = async () => (await ctx.storage.info(dock.id)).remote && (await ctx.files.info(dock.id)).remote;
  for (let i = 0; i < 100 && !(await done()); i++) await sleep(150);
  await sleep(1500);
  check("closed while it works, it finishes and pulls nobody back", !!(await done()) && (await $(`location.hash.includes('${quiet.id}') && !document.querySelector('.sheet-project-settings')`)) === true, await $(`location.hash`));

  // ── the same, with a remote chosen by hand ──────────────────────────────
  await go(quay);
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  await until(`!!document.querySelector('.setup-places__plan[data-plan="own"] input')`);
  await $(`document.querySelector('.setup-places__plan[data-plan="own"] input').click(); true`);
  await press(`document.querySelector('.setup-submit')`);
  await until(`!!document.querySelector('#stgProvider')`);
  await $(`(() => { const s = document.querySelector('#stgProvider'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'github'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  check("a remote chosen by hand names what else would go up, and waits as well", (await until(`(document.querySelector('.setup-others')?.textContent ?? '').includes('taxes.txt')`)) && (await $(`document.querySelector('.stg-publish').disabled`)) === true, await text("[data-place=data]"));
  await $(`document.querySelector('.setup-others').scrollIntoView(); true`);
  await shot("settings-14-by-hand");
  await escape();

  // ── conversations let in and taken out again ───────────────────────────
  await ctx.storage.unbind(harbor.id);
  await go(harbor);
  await openSettings("storage");
  await press(`document.querySelector('[data-place="data"] .places__row')`);
  await until(`!!document.querySelector('.place-choose')`);
  await press(`document.querySelector('.place-choose')`);
  await until(`!!document.querySelector('#stgProvider')`);
  await $(`(() => { const s = document.querySelector('#stgProvider'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'github'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  const include = `document.querySelector('.stg-include[data-namespace="agent"] input')`;
  const earlier = `(document.querySelector('[data-place="data"]')?.textContent ?? '').includes("git history holds conversations")`;
  await until(`!!${include}`);
  await sleep(500);
  const before = await $(earlier);
  for (const on of [true, false]) {
    await $(`${include}.click(); true`);
    await until(`${include}.checked === ${on} && !${include}.disabled`);
  }
  check("conversations ticked and unticked again are in the history by then, and it says so", before === false && (await until(earlier)), before);
  await escape();
  await ctx.storage.bind(harbor.id, "github", { owner: "me", repo: "harbor-tomrade", branch: "main" });

  // ── only on this computer ───────────────────────────────────────────────
  await go(quiet);
  check("the other project is counted on its own", await until(`(${badge}) === '2'`), await $(badge));
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  await until(`!!document.querySelector('.setup-places__plan[data-plan="local"] input')`);
  await $(`document.querySelector('.setup-places__plan[data-plan="local"] input').click(); true`);
  await sleep(200);
  await press(`document.querySelector('.setup-submit')`);
  check("the choice to stay here is shown as one", await until(`document.querySelector('.places [data-place="data"][data-state="local"]') && document.querySelector('.places [data-place="files"][data-state="local"]') && true`));
  check("it ends the reminder and makes nothing", (await until(`(${badge}) === ''`)) && ![...repos.keys()].some((r) => r.startsWith("quiet")));
  await shot("settings-08-local");
  await escape();

  // ── a new project is asked once ─────────────────────────────────────────
  await $(`location.hash = '#/'; true`);
  await until(`!!document.querySelector('.proj-grid')`);
  await press(`document.querySelector('[data-testid="new-project"]') ?? [...document.querySelectorAll('button')].find(b => /New project/.test(b.textContent))`);
  await until(`!!document.querySelector('#npName')`);
  await typeInto("#npName", "Lantern");
  await sleep(300);
  await press(`[...document.querySelectorAll('.dlg-foot .btn-secondary, .dlg-foot .btn-primary')].pop()`);
  check("making a project asks where it syncs to", await until(`!!document.querySelector('.setup-places')`), await text(".dlg-body"));
  await shot("settings-09-new-project");
  // Left while the folder is still being asked about: nothing may be made after that.
  const asked = ctx.storage.setupCheck;
  let askedLate = 0;
  ctx.storage.setupCheck = async (...args) => {
    askedLate++;
    await sleep(1500);
    return asked.apply(ctx.storage, args);
  };
  await until(`document.querySelector('.setup-submit')?.disabled === false`);
  await press(`document.querySelector('.setup-submit')`);
  await sleep(300);
  await press(`document.querySelector('.setup-leave')`);
  const lantern = ctx.projects.list().find((p) => p.name === "Lantern");
  check("Later opens the project, with the count to remind of it", !!lantern && (await until(`location.hash.includes('${lantern?.id}')`)) && (await until(`(${badge}) === '2'`)), await $(`location.hash`));
  await sleep(2500);
  delete ctx.storage.setupCheck;
  check("Later, pressed while the folder is being asked about, makes nothing", askedLate > 0 && ![...repos.keys()].some((r) => /lantern/i.test(r)), { askedLate, repos: [...repos.keys()] });

  // Closed a step later, while the repository's name is looked up: still nothing.
  const looked = ctx.storage.exists;
  let lookedUp = 0;
  ctx.storage.exists = async (...args) => {
    lookedUp++;
    await sleep(1500);
    return looked.apply(ctx.storage, args);
  };
  await openSettings("storage");
  await press(`document.querySelector('.places-set-up')`);
  await until(`document.querySelector('.setup-submit')?.disabled === false`);
  await press(`document.querySelector('.setup-submit')`);
  for (let i = 0; i < 50 && !lookedUp; i++) await sleep(100);
  await escape();
  const closed = await until(`!document.querySelector('.setup-places')`);
  await sleep(2500);
  delete ctx.storage.exists;
  check("closed while the repository's name is looked up, it makes nothing", closed && lookedUp > 0 && ![...repos.keys()].some((r) => /lantern/i.test(r)) && !ctx.hub.catalog.project(lantern.id)?.remote, { closed, lookedUp, repos: [...repos.keys()] });

  // ── in Chinese, dark, narrow ────────────────────────────────────────────
  ctx.settings.set({ ...ctx.settings.get(), language: "zh", theme: "dark" });
  win.webContents.reload();
  await until(`(${badge}) === '2'`, 15_000);
  await openSettings("storage");
  check("中文：页面说明缺什么", (await text('[data-testid="places-unset"]')).includes("项目数据和文件还没有远端"), await text(".dlg-body"));
  await shot("settings-10-zh");
  await press(`document.querySelector('.places-set-up')`);
  await until(`!!document.querySelector('.setup-places')`);
  await shot("settings-11-zh-setup");
  await escape();
  win.setSize(720, 800);
  await shot("settings-12-narrow");
  await escape();

  // ── a repository of the person's own, claimed for the project ───────────
  const own = path.join(WORK, "own-repository");
  const inOwn = (...args) => git(["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], own);
  fs.mkdirSync(own);
  inOwn("init", "-q");
  fs.writeFileSync(path.join(own, ".env"), "SECRET=1");
  inOwn("add", "-A");
  inOwn("commit", "-qm", "in");
  fs.rmSync(path.join(own, ".env"));
  inOwn("commit", "-qam", "out");
  await ctx.storage.setExports(quiet.id, ["agent"]);
  await ctx.storage.setFolder(quiet.id, own);
  await go(quiet);
  await openSettings("storage");
  await press(`document.querySelector('[data-place="data"] .places__row')`);
  await until(`!!document.querySelector('.stg-claim')`);
  await press(`document.querySelector('.stg-claim')`);
  const named = await until(`(document.querySelector('.stg-claiming .setup-others__names')?.textContent ?? '').includes('.env') && !!document.querySelector('.stg-claim-back')`);
  check("claiming a repository names what its history would send and what was ticked before, and waits for a yes", named && (await $(`document.querySelector('.stg-claim-yes').disabled`)), await text(".stg-claiming"));
  await shot("settings-17-claim");
  await $(`document.querySelector('.stg-claiming .setup-others input').click(); true`);
  await until(`document.querySelector('.stg-claim-yes')?.disabled === false`);
  await press(`document.querySelector('.stg-claim-yes')`);
  await until(`!document.querySelector('.stg-claiming')`);
  check("agreed to, it is the project's, with what was ticked", ctx.hub.catalog.project(quiet.id)?.git === "dedicated" && ctx.hub.catalog.project(quiet.id)?.exports.includes("agent"), ctx.hub.catalog.project(quiet.id));
};

app.whenReady().then(async () => {
  try {
    await run();
  } catch (error) {
    console.error(error);
    results.push({ name: "run", pass: false });
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  app.exit(passed === results.length ? 0 : 1);
});
