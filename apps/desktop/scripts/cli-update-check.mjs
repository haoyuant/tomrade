/**
 * A newer version of an agent's CLI (TOM-1194): Settings says so on the agent's
 * row and updates nothing by itself; one press updates the copy where npm put
 * it. A scripted agent in an npm prefix of its own walks an update that breaks
 * it (the old version is put back), then one that goes in and ends on the
 * sign-in and the test message.
 *
 *   pnpm build:backend && pnpm dev:ui   then
 *   pnpm --filter @tomrade/desktop test:cli-update
 */
import { app, BrowserWindow } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { boot } from "../dist/boot.js";
import { quietStarters } from "./official-agents.mjs";

const dir = path.dirname(fileURLToPath(import.meta.url));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-cli-update-"));
app.setPath("userData", work);
quietStarters(work);
const shots = path.join(dir, "shots");
fs.mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, cond, detail) => {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}`);
  if (!cond && detail !== undefined) console.log(`  saw ${JSON.stringify(detail)}`);
};

// The scripted agent: not installed until the fake npm writes it; signed in once the flag says so;
// answers a prompt with "OK" only while its state flag says it works.
const signinFlag = path.join(work, "signin-state");
const stateFlag = path.join(work, "agent-state");
fs.writeFileSync(signinFlag, "out");
fs.writeFileSync(stateFlag, "works");
const prefix = path.join(work, "npm");
const pkgDir = path.join(prefix, "lib", "node_modules", "fake-agent");
const agentJs = path.join(work, "fake-agent.mjs");
fs.writeFileSync(
  agentJs,
  `import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("fake-agent " + process.env.FAKE_VERSION); process.exit(0); }
if (process.argv.includes("login")) {
  console.log("Open https://auth.example.test/device?code=XYZ in your browser to sign in");
  const until = Date.now() + 60_000;
  const poll = () => {
    if (fs.readFileSync(${JSON.stringify(signinFlag)}, "utf8").trim() === "in") process.exit(0);
    if (Date.now() > until) process.exit(1);
    setTimeout(poll, 100);
  };
  poll();
} else {
  const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\\n"); at >= 0; at = buffer.indexOf("\\n")) {
      const m = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1);
      if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
      else if (m.method === "session/new") {
        if (fs.readFileSync(${JSON.stringify(stateFlag)}, "utf8").trim() !== "works") send({ id: m.id, error: { code: -32603, message: "Model not found: default-model" } });
        else send({ id: m.id, result: { sessionId: "s1", configOptions: [{ id: "model", category: "model", type: "select", currentValue: "fast", options: [{ value: "fast", name: "Fast" }] }] } });
      } else if (m.method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } } });
        send({ id: m.id, result: { stopReason: "end_turn" } });
      } else if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: "not here" } });
    }
  });
  process.stdin.on("end", () => process.exit(0));
}
`
);
/** What npm lays down: the package, whose command says its own version. */
const cliOf = (version) => `#!/bin/sh\nFAKE_VERSION=${version} ELECTRON_RUN_AS_NODE=1 exec '${process.execPath}' '${agentJs}' "$@"\n`;
const bin = path.join(prefix, "bin", "fake-agent");
fs.mkdirSync(path.dirname(bin), { recursive: true });
fs.mkdirSync(pkgDir, { recursive: true });
fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "fake-agent", version: "1.0.0", bin: { "fake-agent": "cli.sh" } }));
fs.writeFileSync(path.join(pkgDir, "cli.sh"), cliOf("1.0.0"), { mode: 0o755 });
fs.symlinkSync("../lib/node_modules/fake-agent/cli.sh", bin);

// The fake npm: takes the old package away first, as npm does, then runs out of disk or writes the new one.
const npmJs = path.join(work, "fake-npm.mjs");
const npmRuns = path.join(work, "npm-runs");
const npmFlag = path.join(work, "npm-state");
fs.writeFileSync(npmRuns, "");
fs.writeFileSync(npmFlag, "full");
fs.writeFileSync(
  npmJs,
  `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(npmRuns)}, process.argv.slice(2).join(" ") + "\\n");
const cli = ${JSON.stringify(path.join(pkgDir, "cli.sh"))};
fs.rmSync(cli);
await new Promise((resolve) => setTimeout(resolve, 1500));
if (fs.readFileSync(${JSON.stringify(npmFlag)}, "utf8") === "full") { console.error("npm ERR! code ENOSPC"); process.exit(1); }
fs.writeFileSync(cli, ${JSON.stringify(cliOf("1.1.0"))}, { mode: 0o755 });
console.log("changed 1 package");
`
);
const fakeNpm = path.join(work, "fake-npm");
fs.writeFileSync(fakeNpm, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '${process.execPath}' '${npmJs}' "$@"\n`, { mode: 0o755 });

const run = async () => {
  const { ctx } = await boot({
    configFile: path.join(dir, "../tomrade.yml"),
    vars: { userData: work, locale: "en-US" },
    // Only the scripted agents can answer: this machine's own stay out.
    patches: [[{ id: "mcp", config: { port: 0 } }, { id: "hub-cloud", disabled: true }, ...["engine-claude-code", "engine-codex", "engine-pi", "engine-pi-builtin"].map((id) => ({ id, disabled: true }))]]
  });
  ctx.hub.configure(path.join(work, "hub"));
  await ctx.storage.ready;
  const project = ctx.projects.create({ name: "Updates", keyPrefix: "UP" });
  const item = ctx.items.create({ projectId: project.id, boardId: ctx.boards.list(project.id)[0].id, title: "Write the release notes", workType: "general", status: "todo", by: "human" });
  const settings = ctx.settings.get();
  ctx.settings.set({ ...settings, language: "en", onboarding: { seen: ["*"] }, agent: { ...settings.agent, engines: { ...settings.agent?.engines, "fake-agent": { command: bin } } } });
  // Installers run through the fake npm, never the machine's.
  ctx.agentSetup.host = {
    platform: process.platform,
    env: process.env,
    answers: async () => false,
    npm: async () => ({ file: fakeNpm, argv: (args) => ({ command: fakeNpm, args }), env: (base = process.env) => base })
  };
  // The registry's answer; where the copy lies and how it is kept are the real thing.
  ctx.agentSetup.managedOffer = async () => ({ package: "fake-agent", version: "1.1.0", bytes: null });
  const signedIn = () => fs.readFileSync(signinFlag, "utf8").trim() === "in";
  ctx.localAgents.register({
    id: "fake-agent",
    title: "Fake Agent",
    cli: { name: "fake-agent" },
    install: "install Fake Agent",
    setup: { install: [{ npm: "fake-agent" }], signIn: "fake-agent login", signInRun: { args: ["login"] }, suggested: true },
    signedIn: { ask: () => (signedIn() ? true : false), reason: "Fake Agent is not signed in — run `fake-agent login`" },
    options: z.object({ command: z.string().optional() }),
    acp: { permissionModes: { default: "ask", choices: [{ value: "ask", label: "Ask" }] }, args: () => ["--acp"] },
    lend: { ask: async () => ({ text: "OK", inputTokens: 1, outputTokens: 1 }) }
  });
  const win = new BrowserWindow({ width: 1280, height: 900, show: !!process.env.TOMRADE_SHOW, webPreferences: { preload: path.join(dir, "../preload.cjs"), contextIsolation: true } });
  win.webContents.on("console-message", (event) => {
    if (event.level === "error" || String(event.level) === "3") console.log(`[renderer] ${event.message} (${event.sourceId}:${event.lineNumber})`);
  });
  await win.loadURL(process.env.TOMRADE_DEV_URL ?? "http://127.0.0.1:5173/");
  const $ = (js) => win.webContents.executeJavaScript(js, true);
  const has = (selector) => $(`!!document.querySelector(${JSON.stringify(selector)})`);
  const text = (selector) => $(`document.querySelector(${JSON.stringify(selector)})?.textContent.trim() ?? null`);
  const click = (selector) => $(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const wait = async (cond, what, tries = 150) => {
    for (let i = 0; i < tries; i++) {
      if (await cond()) return true;
      await sleep(100);
    }
    console.log(`timed out waiting for ${what}`);
    return false;
  };
  const row = '[data-testid="cli-update-fake-agent"]';
  const stepState = (step) => $(`document.querySelector('${row} [data-step="${step}"]')?.dataset.state ?? null`);
  const runs = () => fs.readFileSync(npmRuns, "utf8").trim().split("\n").filter(Boolean);
  const version = async () => (await ctx.agent.engines.get("fake-agent").local.checkCli(bin)).version;
  const shot = async (name) => {
    await sleep(600);
    fs.writeFileSync(path.join(shots, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  };

  // ── Settings, on the agent's row ───────────────────────────────────────
  await $(`location.hash = '#/p/${project.id}/i/${item.id}';true`);
  await wait(() => has('[data-testid="start-ticket"]'), "start button");
  await click('[data-testid="start-ticket"]');
  await wait(() => has("#stEngine"), "start dialog");
  await $(`(() => { const s = document.querySelector('#stEngine'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, 'fake-agent'); s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await wait(() => has('[data-testid="start-engine-configure"]'), "configure");
  await click('[data-testid="start-engine-configure"]');
  check("the row says both versions", await wait(async () => /1\.1\.0.*1\.0\.0/.test((await text(row)) ?? ""), "update row"), await text(row));
  check("the agent's line carries a short word of it", /1\.1\.0/.test((await text('[data-testid="cli-update-badge-fake-agent"]')) ?? ""));
  await sleep(1000);
  check("nothing is updated by itself", runs().length === 0 && /1\.0\.0/.test(await version()), runs());
  await $(`document.querySelector('${row}').scrollIntoView({ block: "center" })`);
  await shot("cli-update-01-offered");

  // ── an update that breaks the CLI ──────────────────────────────────────
  await click('[data-testid="cli-update-run-fake-agent"]');
  check("the update shows its step running", await wait(async () => (await stepState("install")) === "active", "update running"), await stepState("install"));
  await shot("cli-update-02-running");
  check("a failed update says why", await wait(async () => /disk/i.test((await text(`${row} [data-testid="chain-error-install"]`)) ?? ""), "update failed"), await text(row));
  check("npm was pointed at the prefix the copy lies in", runs()[0] === `install -g --loglevel http --prefix ${fs.realpathSync(prefix)} fake-agent@1.1.0`, runs());
  check("and the old version runs again", /1\.0\.0/.test((await version()) ?? ""), await version());
  check("still offering the update", await has('[data-testid="cli-update-run-fake-agent"]'));
  await shot("cli-update-03-failed");

  // ── one that goes in, then the sign-in and the test ────────────────────
  fs.writeFileSync(npmFlag, "ok");
  await click('[data-testid="cli-update-run-fake-agent"]');
  check("the next one goes in", await wait(async () => (await stepState("install")) === "done", "update done"), await text(row));
  check("the CLI is the new version", /1\.1\.0/.test((await version()) ?? ""), await version());
  check("then it asks for the sign-in it lacks", await wait(async () => (await stepState("sign-in")) === "waiting", "sign-in waiting"), await stepState("sign-in"));
  fs.writeFileSync(signinFlag, "in");
  check("and tests that the new version answers", await wait(async () => (await stepState("test")) === "done", "test done", 300), await text(row));
  check("the offer and the short word are gone", await wait(async () => !(await has('[data-testid="cli-update-run-fake-agent"]')) && !(await has('[data-testid="cli-update-badge-fake-agent"]')), "offer gone"), await text(row));
  check("no backup is left", fs.readdirSync(path.join(prefix, "lib", "node_modules")).join() === "fake-agent", fs.readdirSync(path.join(prefix, "lib", "node_modules")));
  await shot("cli-update-04-done");
  console.log(`screenshots in ${shots}`);
};

app.whenReady().then(async () => {
  try {
    await run();
  } catch (err) {
    console.error(err);
    check("the check ran to the end", false);
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} checks passed`);
  if (passed < results.length) console.log(`failed: ${results.filter((r) => !r.pass).map((r) => r.name).join(" | ")}`);
  app.exit(passed === results.length ? 0 : 1);
});
