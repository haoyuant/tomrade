import { Context } from "cordis";
import { describe, expect, it, vi } from "vitest";
import type { EngineSetupProgress } from "@tomradex/agent";
import { AgentSetup, brewLatest, isNewer, runsCli, updateSource, versionIn, type SetupHost, type UpdateSource } from "../src/index.js";

const PKG = "@anthropic-ai/claude-code";
const disk = (real: string, files: string[] = []) => ({ real: () => real, exists: (file: string) => files.includes(file) });
const at = (path: string, real = path, platform = "darwin", files: string[] = []) => updateSource({ path, source: "path", platform }, PKG, disk(real, files));

describe("where a CLI came from", () => {
  it("reads npm's prefix from the real file, whichever node it belongs to", () => {
    expect(at("/h/.nvm/versions/node/v25.9.0/bin/claude", `/h/.nvm/versions/node/v25.9.0/lib/node_modules/${PKG}/bin/claude.exe`)).toEqual({ kind: "npm", prefix: "/h/.nvm/versions/node/v25.9.0" });
    // npm under Homebrew's node is still npm's
    expect(at("/opt/homebrew/bin/claude", `/opt/homebrew/lib/node_modules/${PKG}/cli.js`)).toEqual({ kind: "npm", prefix: "/opt/homebrew" });
    const shim = "C:\\Users\\a\\AppData\\Roaming\\npm\\claude.cmd";
    expect(at(shim, shim, "win32", [`C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\package.json`])).toEqual({ kind: "npm", prefix: "C:\\Users\\a\\AppData\\Roaming\\npm" });
  });

  it("tells Homebrew's casks and formulae, the official installer, and Tomrade's own copy", () => {
    expect(at("/opt/homebrew/bin/codex", "/opt/homebrew/Caskroom/codex/0.167.1/bin/codex")).toEqual({ kind: "brew", name: "codex", cask: true });
    expect(at("/opt/homebrew/bin/opencode", "/opt/homebrew/Cellar/opencode/1.2.3/bin/opencode")).toEqual({ kind: "brew", name: "opencode", cask: false });
    expect(at("/h/.local/bin/claude", "/h/.local/share/claude/versions/2.1.357")).toEqual({ kind: "self", args: ["update"] });
    expect(at("C:\\Users\\a\\.local\\bin\\claude.exe", undefined, "win32")).toEqual({ kind: "self", args: ["update"] });
    expect(updateSource({ path: "/data/agents/x", source: "managed", platform: "darwin" }, PKG, disk("/data/agents/x"))).toEqual({ kind: "managed" });
  });

  it("only names a command for another package manager, and none for an unknown file", () => {
    expect(at("/h/Library/pnpm/claude")).toEqual({ kind: "manual", command: `pnpm add -g ${PKG}@latest` });
    expect(at("/h/.bun/bin/claude", `/h/.bun/install/global/node_modules/${PKG}/cli.js`)).toEqual({ kind: "manual", command: `bun add -g ${PKG}@latest` });
    expect(at("/h/.volta/bin/claude", "/h/.volta/bin/volta-shim")).toEqual({ kind: "manual", command: `volta install ${PKG}@latest` });
    expect(at("/h/.local/share/mise/installs/npm-claude/2/bin/claude", `/h/.local/share/mise/installs/npm-claude/2/lib/node_modules/${PKG}/cli.js`)).toMatchObject({ kind: "manual" });
    expect(at("/opt/tools/claude")).toEqual({ kind: "manual", command: null });
  });
});

it("compares the versions CLIs print, and says nothing about ones it cannot read", () => {
  expect(versionIn("2.1.357 (Claude Code)")).toBe("2.1.357");
  expect(versionIn("codex-cli 0.177.3")).toBe("0.177.3");
  expect(versionIn("unknown")).toBeNull();
  expect(isNewer("0.177.3", "0.99.10")).toBe(true);
  expect(isNewer("2.1.9", "2.1.10")).toBe(false);
  expect(isNewer("1.0.0", "1.0.0")).toBe(false);
  expect(isNewer("1.0.0", "1.0.0-beta.2")).toBe(true);
  expect(isNewer("1.0.0-beta.2", "1.0.0")).toBe(false);
  expect(isNewer("next", "1.0.0")).toBe(false);
});

it("knows a running CLI by its command, not by a mention of it", () => {
  expect(runsCli("claude --resume abc", "claude")).toBe(true);
  expect(runsCli("/opt/homebrew/bin/codex app-server", "codex")).toBe(true);
  expect(runsCli("node /h/bin/codex", "codex")).toBe(true);
  expect(runsCli("vim claude", "claude")).toBe(false);
  expect(runsCli("/Applications/Claude.app/Contents/MacOS/Claude", "claude")).toBe(false);
});

it("asks Homebrew's index, and takes no answer as no update", async () => {
  const get = vi.fn(async (url: string) => (url.includes("/cask/codex") ? Response.json({ version: "0.178.0" }) : url.includes("/formula/opencode") ? Response.json({ versions: { stable: "1.3.0" } }) : new Response("", { status: 404 })));
  const fetching = get as unknown as typeof fetch;
  expect(await brewLatest("codex", true, fetching)).toBe("0.178.0");
  expect(await brewLatest("opencode", false, fetching)).toBe("1.3.0");
  expect(await brewLatest("tapped", false, fetching)).toBeNull();
  expect(await brewLatest("codex", true, (async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBeNull();
});

/** A machine with one agent at `version`; `exec` stands for the updater. */
async function machine(source: UpdateSource, exec: (args: string[], set: (version: string | null) => void) => { code: number; output: string }, opts: { latest?: string | null; running?: boolean; runs?: boolean } = {}) {
  let version: string | null = "1.0.0";
  const commands: string[][] = [];
  const engine = {
    id: "demo", title: "Demo", local: { setup: { installers: [{ kind: "npm", package: "demo" }] } },
    available: async () => ({ ok: !!version, cli: { name: "demo", path: "/p/bin/demo", platform: "darwin", ...(version ? { state: "ready", version } : { state: "broken", error: "bad" }) } })
  };
  const ctx = new Context();
  ctx.provide("agent", { engineOf: (id: string) => (id === "demo" ? engine : undefined), activeRuns: () => (opts.runs ? [{ run: { engine: "demo" } }] : []), settingsOf: () => ({ engines: {} }) } as never);
  await ctx.plugin(AgentSetup, {} as never);
  const setup = ctx.agentSetup;
  const npm = { file: "npm", argv: (args: string[]) => ({ command: "npm", args }), env: () => ({}) };
  setup.host = { platform: "darwin", env: { TOMRADE_NPM_PREFIX: "/own" }, answers: async () => true, npm: async () => npm } as SetupHost;
  const latest = opts.latest === undefined ? "1.1.0" : opts.latest;
  setup.managedOffer = async () => (latest ? { package: "demo", version: latest, bytes: null } : null);
  setup.updates = {
    source: () => source, brewLatest: async () => latest, running: async () => !!opts.running,
    exec: async (launch, args) => { commands.push([launch.file, ...args]); return exec(args, (next) => { version = next; }); }
  };
  const update = async (): Promise<EngineSetupProgress> => {
    setup.start("demo", "install", { update: true });
    await vi.waitFor(() => expect(["done", "failed"]).toContain(setup.state("demo")!.phase));
    return setup.state("demo")!;
  };
  return { setup, commands, update, version: () => version };
}
const NPM: UpdateSource = { kind: "npm", prefix: "/p" };

describe("an update", () => {
  it("is offered only when a newer version is known, and changes nothing by itself", async () => {
    const m = await machine(NPM, () => ({ code: 0, output: "" }), { running: true });
    expect(await m.setup.updateOf("demo")).toEqual({ current: "1.0.0", latest: "1.1.0", source: "npm", inUse: true });
    expect(m.commands).toEqual([]);
    expect(await (await machine(NPM, () => ({ code: 0, output: "" }), { runs: true })).setup.updateOf("demo")).toMatchObject({ inUse: true });
    expect(await (await machine(NPM, () => ({ code: 0, output: "" }), { latest: null })).setup.updateOf("demo")).toBeNull();
    expect(await (await machine(NPM, () => ({ code: 0, output: "" }), { latest: "1.0.0" })).setup.updateOf("demo")).toBeNull();
  });

  it("goes into the prefix the copy lies under", async () => {
    const m = await machine(NPM, (_args, set) => (set("1.1.0"), { code: 0, output: "added" }));
    expect(await m.update()).toMatchObject({ phase: "done", version: "1.1.0" });
    expect(m.commands).toEqual([["npm", "install", "-g", "--loglevel", "http", "--prefix", "/p", "demo@1.1.0"]]);
  });

  it("upgrades a cask through Homebrew", async () => {
    const m = await machine({ kind: "brew", name: "demo", cask: true }, (_args, set) => (set("1.1.0"), { code: 0, output: "" }));
    expect(await m.update()).toMatchObject({ phase: "done" });
    expect(m.commands).toEqual([["brew", "upgrade", "--cask", "demo"]]);
  });

  it("puts the old version back when npm left it broken, and still says why it failed", async () => {
    const m = await machine(NPM, (args, set) => (args.includes("demo@1.0.0") ? (set("1.0.0"), { code: 0, output: "" }) : (set(null), { code: 1, output: "ENOSPC" })));
    expect(await m.update()).toMatchObject({ phase: "failed", failure: { kind: "disk-full" } });
    expect(m.commands.map((c) => c.at(-1))).toEqual(["demo@1.1.0", "demo@1.0.0"]);
    expect(m.version()).toBe("1.0.0");
  });

  it("does not retry a refused folder in Tomrade's own prefix, and leaves a working copy alone", async () => {
    const m = await machine(NPM, () => ({ code: 1, output: "EACCES" }));
    expect(await m.update()).toMatchObject({ phase: "failed", failure: { kind: "permission" } });
    expect(m.commands).toHaveLength(1);
  });

  it("is a failure when the version did not move", async () => {
    const m = await machine(NPM, () => ({ code: 0, output: "" }));
    expect(await m.update()).toMatchObject({ phase: "failed", failure: { kind: "exit", message: "demo is still 1.0.0" } });
  });

  it("runs nothing for a copy it cannot place", async () => {
    const m = await machine({ kind: "manual", command: "pnpm add -g demo@latest" }, () => ({ code: 0, output: "" }));
    expect(await m.setup.updateOf("demo")).toMatchObject({ source: "manual", command: "pnpm add -g demo@latest" });
    expect(await m.update()).toMatchObject({ phase: "failed", failure: { kind: "unsupported" } });
    expect(m.commands).toEqual([]);
  });
});
