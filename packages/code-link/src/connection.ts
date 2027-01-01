import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { GitFolder, type Git } from "@tomradex/git";
import type { McpProjectApproval } from "@tomradex/agent";
import type { PortClash } from "@tomradex/mcp";
import { inside, LARGEST_TEXT } from "@tomradex/contracts";
import { cursorHookScripts } from "./cursor-hooks.js";
import { configuredMcpUrl } from "./opencode-files.js";
import { anyHost, CLAUDE_LOCAL_SETTINGS, CODEX_HOOK_EVENTS, connectFiles, hasHooks, hasTomradeSection, hookCommands, instructionsAt, linkIn, namesEndpoint, OPENCODE_PLUGIN, NO_CONNECTORS, PI_EXTENSION, type ConnectAgent, type Connectors } from "./connect.js";
import { HOOK_EVENTS, stripJsonComments } from "./sessions.js";

export interface AgentConnectionView {
  id: ConnectAgent;
  title: string;
  tools: boolean;
  tracking: "hooks" | "none";
  instructions: boolean;
  reviewHooks: boolean;
  /** Chosen for this repository: Connect writes its files, and only chosen agents decide whether it is connected. */
  chosen: boolean;
  /** When this machine last received the agent's hooks from this repository; absent until it has. */
  lastEventAt?: number;
}

export interface ConnectionView {
  state: "unconnected" | "connected" | "pending" | "other-instance" | "no-checkout" | "unavailable";
  mcpUrl: string | null;
  /** The address the repository's files name; on another host or port with the same project id, it is still connected — to that Tomrade. */
  configuredUrl: string | null;
  instance: "packaged" | "dev";
  branch: string;
  url: string | null;
  agents: AgentConnectionView[];
  /** Connected only through files on this machine, kept out of git; the committed files alone do not connect it. */
  local?: boolean;
  /** Once connected: whether Claude Code in the checkout loads the committed `.mcp.json` server, which it asks about once. */
  claudeApproval?: "approved" | "rejected" | "pending";
  /** The same for each Claude Code config folder in use here, with the command that starts Claude Code under it. */
  claudeApprovals?: McpProjectApproval[];
  /** This Tomrade's port was taken, so `mcpUrl` changes at every restart and Connect refuses to write it. */
  clash?: PortClash;
}

/** Agents whose committed hooks a connected repository carries; a connector that declares `tracks` joins them. */
const HOOKED = new Set<string>(["claude-code", "codex", "workbuddy", "pi", "opencode", "cursor"]);

/** The agents that report their sessions through hooks: the built-in ones, and a plugin agent whose connector says it tracks. */
function hookedAgents(connectors: Connectors): Set<string> {
  const hooked = new Set<string>(HOOKED);
  for (const id of connectors.agents?.() ?? []) if (connectors(id)?.tracks) hooked.add(id);
  return hooked;
}

/**
 * The chosen agents a repository still needs files for: no MCP entry reaching
 * this Tomrade, or no hooks where that agent reports its sessions. An agent
 * with nothing to report (Gemini CLI) is finished once its server is there.
 */
export function agentsNeedingFiles(agents: readonly AgentConnectionView[], connectors: Connectors = NO_CONNECTORS): ConnectAgent[] {
  const hooked = hookedAgents(connectors);
  return agents.filter((agent) => agent.chosen && (!agent.tools || (hooked.has(agent.id) && agent.tracking !== "hooks"))).map((agent) => agent.id);
}
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
function json(text: string | undefined): Record<string, unknown> {
  try { return object(JSON.parse(stripJsonComments(text ?? ""))); } catch { return {}; }
}
const serverUrl = (config: Record<string, unknown>, key = "url") => object(object(config.mcpServers).tomrade)[key];
const asUrl = (value: unknown): string | null => (typeof value === "string" ? value : null);
/** The same project on any Tomrade: a dev build or a teammate on another port is not another instance to reconnect to. */
const sameProject = (configured: string | null, mcpUrl: string) => configured !== null && anyHost(configured) === anyHost(mcpUrl);

function opencodeUrl(text: string | undefined): string | null {
  try { return configuredMcpUrl(stripJsonComments(text || "{}")); } catch { return null; }
}

function inspect(files: Record<string, string>, mcpUrl: string, eventUrl: string, chosen: readonly ConnectAgent[], connectors: Connectors) {
  const mcp = json(files[".mcp.json"]);
  const settings = json(files[".claude/settings.json"]);
  const localSettings = json(files[CLAUDE_LOCAL_SETTINGS]);
  let codex: Record<string, unknown> = {};
  try { codex = parseToml(files[".codex/config.toml"] ?? ""); } catch { /* Invalid config is not connected. */ }
  const urls = {
    mcp: asUrl(serverUrl(mcp)),
    codex: asUrl(object(object(codex.mcp_servers).tomrade).url),
    pi: connectors("pi")?.url(files[PI_EXTENSION] ?? "") ?? null,
    opencode: opencodeUrl(files["opencode.json"]),
    cursor: asUrl(serverUrl(json(files[".cursor/mcp.json"]))),
    gemini: asUrl(serverUrl(json(files[".gemini/settings.json"]), "httpUrl"))
  };
  const claudeHooks = hasHooks(settings, HOOK_EVENTS, hookCommands(eventUrl), true) || hasHooks(localSettings, HOOK_EVENTS, hookCommands(eventUrl), true);
  // Each script the hooks run posts here as Cursor: the sh one names the header as curl does, the PowerShell one as a table.
  const cursorScripts = cursorHookScripts(stripJsonComments(files[".cursor/hooks.json"] ?? ""));
  const cursorHooks = cursorScripts.length > 0 && cursorScripts.every((file) => namesEndpoint(files[file], eventUrl) && /X-Tomrade-Agent(?::|' =) '?cursor\b/.test(files[file] ?? ""));
  const agents: Omit<AgentConnectionView, "chosen">[] = [
    { id: "claude-code", title: "Claude Code", tools: sameProject(urls.mcp, mcpUrl), tracking: claudeHooks ? "hooks" : "none", instructions: hasTomradeSection(files["CLAUDE.md"]), reviewHooks: false },
    { id: "codex", title: "Codex", tools: sameProject(urls.codex, mcpUrl), tracking: object(codex.features).hooks !== false && hasHooks(codex, CODEX_HOOK_EVENTS, hookCommands(eventUrl, "codex"), true) ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: true },
    { id: "workbuddy", title: "WorkBuddy", tools: sameProject(urls.mcp, mcpUrl), tracking: hasHooks(json(files[".codebuddy/settings.json"]), HOOK_EVENTS, hookCommands(eventUrl, "workbuddy"), true) ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: false },
    { id: "pi", title: "Pi", tools: sameProject(urls.pi, mcpUrl), tracking: namesEndpoint(files[PI_EXTENSION], eventUrl) ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: false },
    { id: "opencode", title: "OpenCode", tools: sameProject(urls.opencode, mcpUrl), tracking: namesEndpoint(files[OPENCODE_PLUGIN], eventUrl) ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: false },
    { id: "cursor", title: "Cursor", tools: sameProject(urls.cursor, mcpUrl), tracking: cursorHooks ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: false },
    { id: "gemini", title: "Gemini CLI", tools: sameProject(urls.gemini, mcpUrl), tracking: "none", instructions: false, reviewHooks: false }
  ];
  // Each connector's file names its own endpoint, read the same way; one whose file is absent still gets a row,
  // so a chosen agent cannot count as connected on the others' word.
  const plugin = (connectors.agents?.() ?? []).flatMap((id) => {
    const writer = connectors(id);
    if (!writer || agents.some((agent) => agent.id === id)) return [];
    const text = files[writer.file] ?? "";
    const url = writer.url(text);
    const tracks = url !== null && (writer.tracks ? writer.tracks(text, eventUrl) : namesEndpoint(text, eventUrl));
    return [{ id, url, tracks: !!tracks, title: writer.title ?? id }];
  });
  const configuredUrl = urls.mcp ?? urls.codex ?? urls.pi ?? urls.opencode ?? urls.cursor ?? urls.gemini ?? plugin.find((p) => p.url)?.url ?? null;
  for (const { id, url, tracks, title } of plugin) {
    agents.push({ id, title, tools: url !== null && sameProject(url, mcpUrl), tracking: tracks ? "hooks" : "none", instructions: hasTomradeSection(files["AGENTS.md"]), reviewHooks: false });
  }
  const views = agents.map((agent): AgentConnectionView => ({ ...agent, chosen: chosen.includes(agent.id) }));
  const hooked = hookedAgents(connectors);
  const counted = views.filter((agent) => agent.chosen);
  return { agents: views, configuredUrl, sameProject: sameProject(configuredUrl, mcpUrl), connected: counted.length > 0 && counted.every((agent) => agent.tools) && counted.filter((agent) => hooked.has(agent.id)).every((agent) => agent.tracking === "hooks") };
}

export function inspectConnectFiles(root: string, mcpUrl: string, eventUrl: string, chosen: readonly ConnectAgent[], connectors: Connectors = NO_CONNECTORS, elsewhere: readonly string[] = []) {
  const files = Object.fromEntries(connectFiles(connectors).map((file) => {
    try { return [file, inside.read(root, instructionsAt(file, linkIn(root, elsewhere))) ?? ""]; } catch { return [file, ""]; }
  }));
  return inspect(files, mcpUrl, eventUrl, chosen, connectors);
}

/** The files of `list` git tracks, however the disk has them spelled, and what of them, or on the way to them, git has as a link or a submodule. */
export async function trackedFiles(git: Git, cwd: string, list: readonly string[]): Promise<{ tracked: Set<string>; elsewhere: string[] }> {
  const folders = list.flatMap((file) => file.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/")));
  const spelled = new Map([...new Set([...list, ...folders])].map((name) => [name, [...new Set([name, inside.spelled(cwd, name) ?? name])]] as const));
  // Asked of the disk, not of git's settings, which a copied clone brings from another one.
  const ignoresCase = fs.existsSync(path.join(cwd, ".GIT"));
  const listed = await git(["ls-files", "-s", "-z", "--", ...[...spelled.values()].flat().map((name) => `:(${ignoresCase ? "icase" : "literal"})${name}`)], { cwd, ok: true });
  if (listed.code !== 0) return { tracked: new Set(list), elsewhere: [] };
  const folded = (name: string) => (ignoresCase ? name.toLowerCase() : name);
  const modes = new Map(listed.stdout.split("\0").filter(Boolean).map((entry) => [folded(entry.slice(entry.indexOf("\t") + 1)), entry.slice(0, 6)]));
  const modeOf = (name: string) => spelled.get(name)!.map((each) => modes.get(folded(each))).find(Boolean);
  return { tracked: new Set(list.filter(modeOf)), elsewhere: [...spelled.keys()].filter((name) => ["120000", "160000"].includes(modeOf(name) ?? "")) };
}

/** The files of `list` that a .gitignore takes back in: it goes before this clone's own exclude file. */
export async function shownAnyway(git: Git, cwd: string, list: readonly string[]): Promise<Set<string>> {
  // Four fields a file: where the deciding rule is, its line, the rule, the file.
  const spelled = new Map(list.map((file) => [file, inside.spelled(cwd, file) ?? file]));
  const asked = await git(["check-ignore", "--no-index", "-v", "-z", "--stdin"], { cwd, ok: true, stdin: [...spelled.values()].map((file) => `${file}\0`).join("") });
  // One behind a link or in a submodule ends git's answer for all; it is not written to anyway.
  if (asked.code > 1) return list.length > 1 ? new Set((await Promise.all(list.map((file) => shownAnyway(git, cwd, [file])))).flatMap((each) => [...each])) : new Set();
  const fields = asked.stdout.split("\0");
  return new Set(list.filter((file) => {
    const at = fields.findIndex((field, i) => i % 4 === 3 && field === spelled.get(file)) - 3;
    return at >= 0 && fields[at + 2]!.startsWith("!") && !path.isAbsolute(fields[at]!) && path.basename(fields[at]!) === ".gitignore";
  }));
}

/**
 * Inspect committed configuration, never the currently checked-out ticket's
 * files — plus the files a machine-only connection keeps untracked in the
 * checkout. `local` says the committed files alone would not connect it.
 */
export async function inspectConnection(git: Git, cwd: string, ref: string, mcpUrl: string, eventUrl: string, chosen: readonly ConnectAgent[], connectors: Connectors = NO_CONNECTORS) {
  const list = connectFiles(connectors);
  const [{ tracked }, found] = await Promise.all([trackedFiles(git, cwd, list), new GitFolder(git, cwd).showMany(ref, list)]);
  // A link's text is where it leads.
  const linkOf = (name: string) => { const text = found.get(name); return text && text.length < 32 ? text : null; };
  const held = (name: string) => { const text = found.get(name) ?? ""; return text.length > LARGEST_TEXT ? "" : text; };
  const committed: Record<string, string> = {};
  const untracked: Record<string, string> = {};
  for (const file of list) {
    committed[file] = held(instructionsAt(file, linkOf));
    if (typeof found.get(file) === "string" || tracked.has(file)) continue;
    const at = instructionsAt(file, linkIn(cwd, []));
    if (tracked.has(at)) untracked[file] = held(at);
    else try { untracked[file] = inside.read(cwd, at) ?? ""; } catch { /* Not to be read: nothing local for it. */ }
  }
  const whole = inspect({ ...committed, ...untracked }, mcpUrl, eventUrl, chosen, connectors);
  const local = whole.connected && !inspect(committed, mcpUrl, eventUrl, chosen, connectors).connected;
  return { ...whole, local };
}
