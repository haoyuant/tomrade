import { parse as parseToml } from "smol-toml";
import { NotInsideError, inside } from "@tomradex/contracts";
import { inspectConnectFiles, type AgentConnectionView } from "./connection.js";
import { CURSOR_HOOK_POWERSHELL, CURSOR_HOOK_SCRIPT, LEGACY_CURSOR_HOOK_SCRIPT, cursorHookPowerShell, cursorHookScript, withCursorHooks } from "./cursor-hooks.js";
import { opencodePlugin, withMcpEntry } from "./opencode-files.js";
import { HERDR_PANE_HEADER, HOOK_EVENTS, TERMINAL_HEADER, WT_HEADER, stripJsonComments } from "./sessions.js";
import { syncPrompt, syncSteps } from "./sync.js";

/** The agents a repository is connected for, in the order they are shown; a plugin agent may add its own. */
export const CONNECT_AGENTS = ["claude-code", "codex", "workbuddy", "pi", "opencode", "cursor", "gemini"] as const;
export type ConnectAgent = string;

/**
 * Why Connect left an agent out: its file has comments or trailing commas a
 * rewrite would lose, cannot be read at all, (Codex) holds hooks Tomrade
 * cannot add to without rewriting the whole file, is tracked by git while
 * the connection is for this machine only or would show up there, is a link or lies in another repository, or
 * (Pi) is written by an engine that is turned off.
 */
export type SkipReason = "comments" | "invalid" | "codex-hooks" | "tracked" | "shown" | "linked" | "no-connector";
export interface SkippedAgent {
  agent: ConnectAgent;
  file: string;
  reason: SkipReason;
  /** The reason in the person's words, for "no-connector": the app's own strings name the others. */
  message?: string;
}

export interface ConnectInput {
  projectName: string;
  /** The project-scoped MCP endpoint every developer's Claude Code connects to. */
  mcpUrl: string;
  /** Where committed hooks post their lifecycle events (tokenless). */
  eventUrl: string;
  prefix: string;
  branchTemplate: string;
}

const SECTION_HEADING = "## Tomrade";
const SECTION_BEGIN = "<!-- BEGIN TOMRADE -->";
const SECTION_END = "<!-- END TOMRADE -->";
// The BEGIN nearest its END: a BEGIN that lost its END stays the person's text, as does all that follows it.
const MARKED_SECTION = /^<!-- BEGIN TOMRADE -->[ \t]*\r?$(?:(?!^<!-- BEGIN TOMRADE -->)[\s\S])*?^<!-- END TOMRADE -->[ \t]*\r?(?:\n|$)/m;
// Written before the markers: only a heading line that is exactly `## Tomrade`, never `### Tomrade tips`.
const LEGACY_HEADING = /^## Tomrade[ \t]*\r?$/m;
const CODEX_START = "# BEGIN TOMRADE MCP";
const CODEX_END = "# END TOMRADE MCP";
export const CODEX_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "SessionEnd"] as const;

/** Agents whose committed hooks name themselves; Claude Code's carry no header. */
export type HookAgent = "codex" | "workbuddy" | "cursor";

/** Pi has no command hooks: a project extension registers the server and reports instead. */
export const PI_EXTENSION = ".pi/extensions/tomrade.ts";

/**
 * A file Connect lays down for an agent whose engine knows its format best:
 * the engine registers it (`ctx.codeLink.registerConnector`) and code-link
 * imports no engine. The writer names the file, its agent and how to read it.
 */
export interface ConnectFileWriter {
  /** The file, relative to the repository root. */
  file: string;
  /** The agent's name in the connection view; its id when absent. */
  title?: string;
  /** The file's text for this project's MCP endpoint and the hooks' event endpoint. */
  write(mcpUrl: string, eventUrl: string): string;
  /** The MCP endpoint a written file names, or null when it names none. */
  url(text: string): string | null;
  /** Whether the written file reports lifecycle events to `eventUrl`; named endpoints count when absent. */
  tracks?(text: string, eventUrl: string): boolean;
}

/** The agents whose connection file an engine writes; any plugin agent may register one. */
export type ConnectorAgent = string;
/** The writer registered for an agent, read when Connect runs; `agents` lists every one registered. */
export type Connectors = ((agent: ConnectorAgent) => ConnectFileWriter | undefined) & { agents?: () => readonly ConnectorAgent[] };
export const NO_CONNECTORS: Connectors = Object.assign(() => undefined, { agents: () => [] as const });
/** OpenCode loads a project plugin from here by itself. */
export const OPENCODE_PLUGIN = ".opencode/plugins/tomrade.js";
/** Claude Code's personal settings for one checkout: a machine-only connection keeps its hooks there. */
export const CLAUDE_LOCAL_SETTINGS = ".claude/settings.local.json";
const CODEX_SYNC_SKILL = ".agents/skills/tomrade-sync/SKILL.md";
/** Every file a connection may write, committed or for this machine only, and the Cursor script an older Tomrade wrote. */
export const CONNECT_FILES = [".mcp.json", ".claude/settings.json", CLAUDE_LOCAL_SETTINGS, ".codebuddy/settings.json", ".codex/config.toml", CODEX_SYNC_SKILL, PI_EXTENSION, "opencode.json", OPENCODE_PLUGIN, ".cursor/mcp.json", ".cursor/hooks.json", CURSOR_HOOK_SCRIPT, CURSOR_HOOK_POWERSHELL, LEGACY_CURSOR_HOOK_SCRIPT, ".gemini/settings.json", "CLAUDE.md", "AGENTS.md"] as const;

/** The same list plus the file of every connector an engine registered: what a connection may read, write and track. */
export function connectFiles(connectors: Connectors = NO_CONNECTORS): string[] {
  const extra = (connectors.agents?.() ?? []).flatMap((agent) => {
    const file = connectors(agent)?.file;
    return file && !(CONNECT_FILES as readonly string[]).includes(file) ? [file] : [];
  });
  return [...CONNECT_FILES, ...extra];
}

/**
 * The committed hook's command, read alike by every shell these agents run
 * hooks in: sh, bash, zsh and Git Bash, and PowerShell (Codex's on Windows,
 * Claude Code's where Windows has no Git Bash). Each `set tomrade "$(…)"`
 * keeps a command's output in a variable — Set-Variable, to PowerShell — so
 * nothing reaches the agent, and the hook exits 0 whether Tomrade answered or
 * not. Windows PowerShell's `curl` alias goes first, so curl.exe answers;
 * other shells find no such command, quietly.
 *
 * `reply` leaves Tomrade's answer (a denied tool, context to add) on stdout for
 * the agent to read: the hooks of a session Tomrade started, and the committed
 * hooks of the agents that act on an answer (Claude Code, Codex, WorkBuddy).
 * With Tomrade down, curl says nothing and the agent goes on.
 */
export function hookCommand(eventUrl: string, agent?: HookAgent, options: { reply?: boolean; seconds?: number; source?: "dsh-hooks"; terminal?: boolean; wt?: boolean } = {}): string {
  // Within double quotes sh or PowerShell would expand these; a URL carries them percent-encoded.
  const url = eventUrl.replace(/["$`\\]/g, encodeURIComponent);
  const curl = `curl -s -m ${options.seconds ?? 2} -X POST -H "Content-Type: application/json" ${HERDR_PANE_HEADER}${options.terminal === false ? "" : ` ${TERMINAL_HEADER}`}${options.terminal === false || options.wt === false ? "" : ` ${WT_HEADER}`}${agent ? ` -H "X-Tomrade-Agent: ${agent}"` : ""}${options.source ? ` -H "X-Tomrade-Source: ${options.source}"` : ""} --data-binary "@-" "${url}"`;
  return `set tomrade "$(Remove-Item Alias:curl -Force -ErrorAction Ignore 2>&1)"; ${options.reply ? curl : `set tomrade "$(${curl} 2>&1)"`}; exit 0`;
}

/**
 * The POSIX-only command: Cursor's script runs it under sh, and an older
 * Tomrade committed it as the hook itself — `pane: false` from before hooks
 * named their herdr pane — which still counts as connected. `reply` leaves
 * Tomrade's answer on stdout for Cursor to read, in Cursor's own fields;
 * with Tomrade down, curl says nothing and Cursor goes on.
 */
export function posixHookCommand(eventUrl: string, agent?: HookAgent, options: { pane?: boolean; terminal?: boolean; wt?: boolean; reply?: boolean } = {}): string {
  const url = eventUrl.replace(/'/g, "'\\''");
  return `curl -s -m 2 -X POST -H 'Content-Type: application/json'${options.pane === false ? "" : ` ${HERDR_PANE_HEADER}`}${options.pane === false || options.terminal === false ? "" : ` ${TERMINAL_HEADER}`}${options.pane === false || options.terminal === false || options.wt === false ? "" : ` ${WT_HEADER}`}${agent ? ` -H 'X-Tomrade-Agent: ${agent}'` : ""} --data-binary @- '${url}' ${options.reply ? "2>/dev/null" : ">/dev/null 2>&1"} || true`;
}

/** Every command of ours a hook may carry: today's, the one from before hooks carried an answer back, the ones from before hooks named their terminal or Windows Terminal, and the POSIX ones an older Tomrade committed. */
export const hookCommands = (eventUrl: string, agent?: HookAgent): string[] => [
  hookCommand(eventUrl, agent, { reply: true }),
  hookCommand(eventUrl, agent),
  hookCommand(eventUrl, agent, { wt: false }),
  hookCommand(eventUrl, agent, { terminal: false }),
  posixHookCommand(eventUrl, agent),
  posixHookCommand(eventUrl, agent, { wt: false }),
  posixHookCommand(eventUrl, agent, { terminal: false }),
  posixHookCommand(eventUrl, agent, { pane: false })
];

/** The same report in PowerShell, for a script that gets the payload piped in (or on stdin); it gives up after 2 s and exits 0. `reply` writes Tomrade's answer to stdout. */
function powershellHook(eventUrl: string, agent: HookAgent, options: { reply?: boolean } = {}): string {
  const request = `Invoke-WebRequest -UseBasicParsing -Method Post -Uri '${eventUrl.replace(/'/g, "''")}' -TimeoutSec 2 -ContentType 'application/json' -Headers $headers -Body $body -ErrorAction Stop`;
  return [
    '$body = [Text.Encoding]::UTF8.GetBytes((@($input) -join "`n"))',
    "if (-not $body.Length -and [Console]::IsInputRedirected) { $stdin = New-Object IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($stdin); $body = $stdin.ToArray() }",
    `$headers = @{ 'X-Tomrade-Agent' = '${agent}' }`,
    "if ($env:HERDR_PANE_ID) { $headers['X-Tomrade-Herdr-Pane'] = $env:HERDR_PANE_ID }",
    "if ($env:TERM_PROGRAM) { $headers['X-Tomrade-Terminal'] = $env:TERM_PROGRAM } elseif ($env:WT_SESSION) { $headers['X-Tomrade-WT'] = $env:WT_SESSION }",
    options.reply ? `try { $response = ${request}; [Console]::Out.Write([string]$response.Content) } catch { }` : `try { ${request} | Out-Null } catch { }`,
    "exit 0"
  ].join("\n");
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** A URL, or text naming URLs, with every host and port taken out: the project id in the path is what tells two Tomrades' addresses apart. */
export const anyHost = (text: string): string => text.replace(/https?:\/\/[^/\s"']+/g, "");

/** Whether `text` names `url` on any host and port. */
export function namesEndpoint(text: string | undefined, url: string): boolean {
  return !!text && [...text.matchAll(/https?:\/\/[^\s"']+/g)].some((match) => anyHost(match[0]) === anyHost(url));
}

/**
 * Whether every event runs one of `commands` among its hooks, in Claude
 * Code's (and Codex's) hook format; `loose` takes the same command posting
 * to another host or port as well.
 */
export function hasHooks(config: Record<string, unknown>, events: readonly string[], commands: string | string[], loose = false): boolean {
  const ours = Array.isArray(commands) ? commands : [commands];
  const same = (found: unknown) => typeof found === "string" && ours.some((command) => found === command || (loose && anyHost(found) === anyHost(command)));
  return events.every((event) => {
    const entries = object(config.hooks)[event];
    return Array.isArray(entries) && entries.some((entry) => {
      const hooks = object(entry).hooks;
      return Array.isArray(hooks) && hooks.some((hook) => same(object(hook).command));
    });
  });
}

/**
 * Tomrade's hooks between their markers, everything else as it was — or null
 * when that cannot be done without rewriting the file: inline hook arrays take
 * no array-of-table entries, and Tomrade hooks outside the markers (an older
 * Tomrade serialised the whole file) cannot be replaced in place.
 */
function withCodexHooks(existing: string, eventUrl: string): string | null {
  const start = "# BEGIN TOMRADE HOOKS";
  const end = "# END TOMRADE HOOKS";
  const command = hookCommand(eventUrl, "codex", { reply: true });
  const block = [start, ...CODEX_HOOK_EVENTS.flatMap((event) => [
    `[[hooks.${event}]]`, `[[hooks.${event}.hooks]]`, 'type = "command"', `command = ${JSON.stringify(command)}`, "timeout = 3", ""
  ]), end].join("\n");
  const ours = between(existing, start, end);
  const clean = (ours ? existing.slice(0, ours[0]) + existing.slice(ours[1]).replace(/^\n/, "") : existing).trimEnd();
  try {
    if (clean.includes("X-Tomrade-Agent: codex")) return hasHooks(parseToml(clean), CODEX_HOOK_EVENTS, hookCommands(eventUrl, "codex")) ? existing : null;
    const candidate = `${clean}\n\n${block}\n`;
    parseToml(candidate);
    return candidate;
  } catch {
    return null;
  }
}

/** What a folder's connection files give each agent: the `tomrade` server, and its lifecycle reports where it sends them. */
export type ConnectedAgents = readonly Pick<AgentConnectionView, "id" | "title" | "tools" | "tracking">[];

/** "A", "A and B", "A, B and C". */
export const andList = (items: readonly string[]): string => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : (items[0] ?? ""));

/**
 * The CLAUDE.md section that tells any coding agent how this repository and
 * Tomrade stay in step — when the work has a ticket at all, and only where
 * the `tomrade` server is reachable: the file is committed, Tomrade is one
 * developer's. Claude Code reads the project's rules in the MCP server's
 * instructions; agents that read AGENTS.md (Codex) take those for tool
 * notes, so `fetchRules` has them ask. It names only the agents whose files
 * `agents` found reaching the server, and as reporting only those that do.
 */
export function tomradeSection(input: ConnectInput, agents: ConnectedAgents, options: { fetchRules?: boolean } = {}): string {
  const example = `${input.prefix}-42`;
  const reach = agents.filter((agent) => agent.tools);
  const report = reach.filter((agent) => agent.tracking === "hooks");
  const has = (list: ConnectedAgents, id: string) => list.some((agent) => agent.id === id);
  const titles = (list: ConnectedAgents) => andList(list.map((agent) => agent.title));
  const servers = ([[".mcp.json", ["claude-code", "workbuddy"]], [".codex/config.toml", ["codex"]], [PI_EXTENSION, ["pi"]], ["opencode.json", ["opencode"]]] as const).flatMap(([file, ids]) => {
    const who = reach.filter((agent) => (ids as readonly string[]).includes(agent.id));
    return who.length ? [`\`${file}\` for ${titles(who)}`] : [];
  });
  const hooked = report.filter((agent) => ["claude-code", "codex", "workbuddy", "cursor"].includes(agent.id));
  const routes = [
    ...(hooked.length ? [{ who: titles(hooked), many: hooked.length > 1, how: "through repository hooks" }] : []),
    ...(has(report, "pi") ? [{ who: "Pi", many: false, how: "through that extension" }] : []),
    ...(has(report, "opencode") ? [{ who: "OpenCode", many: false, how: `through \`${OPENCODE_PLUGIN}\`` }] : [])
  ];
  const reporting = [
    ...(routes.length ? [`${andList(routes.map((route, i) => (i ? `${route.who} ${route.how}` : `${route.who} ${route.many ? "report" : "reports"} session lifecycle ${route.how}`)))}.`] : []),
    ...(hooked.length ? [`The hooks also carry Tomrade's answer${has(hooked, "cursor") ? " (Cursor's in its own fields)" : ""}: a code change made before this session claimed a ticket, or recorded the person's word to go without one, is refused with the way on.`] : []),
    ...(has(report, "codex") ? ["In Codex, trust the project and review the new hooks with `/hooks`, then start a new session; older Codex versions without hooks must be upgraded."] : []),
    ...(has(reach, "pi") ? ["Pi loads the extension once you trust the project."] : []),
    ...(has(reach, "codex") ? ["No `notify` setting is changed."] : [])
  ];
  const others = [
    ...(has(reach, "cursor") ? [`Cursor uses \`.cursor/mcp.json\`${has(report, "cursor") ? `, and \`.cursor/hooks.json\` runs \`${CURSOR_HOOK_SCRIPT}\` (\`${CURSOR_HOOK_POWERSHELL}\` on Windows)` : ""}.`] : []),
    ...(has(reach, "gemini") ? ["Gemini CLI uses `.gemini/settings.json` and does not report its lifecycle, but once it calls `claim_ticket` Tomrade follows the session through its MCP connection: later calls on that connection need no key."] : []),
    "Use `note_progress` only when the claim's result says `tracking.tracked` is true."
  ];
  return [
    SECTION_BEGIN,
    SECTION_HEADING,
    "",
    `The backlog for this repository lives in Tomrade (project "${input.projectName}"), reachable as the \`tomrade\` MCP server${servers.length ? ` (${servers.join(", ")})` : ""}.`,
    `This section applies only when Tomrade answers in your session: through the \`tomrade\` MCP server or, when that server is missing or its tools fail to connect, through the \`tomrade\` command in a shell, which calls the same tools (\`tomrade claim ${example}\`, \`tomrade note "<one line>"\`, \`tomrade link --pr <url> --scope-checked\`, \`tomrade create "<title>"\`, \`tomrade list --search <words>\`, \`tomrade show ${example}\`; \`tomrade --help\` lists them). Tomrade runs on one developer's machine; when neither answers (no such server or command, or the command says Tomrade is not running) everything below is void: work as usual, never try to reach Tomrade another way, and never mention tickets you cannot read.`,
    ...(reporting.length ? [reporting.join(" ")] : []),
    others.join(" "),
    `For other MCP-capable agents, add a Streamable HTTP server named \`tomrade\` with URL ${input.mcpUrl} in that agent's own settings. No configuration is generated for other tools; reading AGENTS.md alone supplies instructions, not MCP tools or session tracking.`,
    "Not every session works on a ticket, and not every ticket involves code: never invent one. Work without a ticket is fine.",
    ...(options.fetchRules ? ["When the `tomrade` MCP server is available, call its tool `get_project_rules` before your first reply in every session and follow what it returns throughout: the person keeps rules there for every agent in this project."] : []),
    "",
    "### Before changing this repository",
    "",
    "Before changing code here, look where you are: the checkout's branch, and whether this session holds a ticket. A session that holds a ticket goes on with it turn after turn; when the checkout is already on a ticket's branch (its name carries a key) and the request continues that work, `claim_ticket` that key once and go on there — no new ticket or branch per request. A new piece of work the person asked for gets a ticket of its own — `create_item` (or the key they named), then `claim_ticket` — and is made on the branch the claim returns, every commit message naming the key; do not ask first for that: the person can change or drop the ticket, and the sidebar shows what this session works on from the moment it claims. When it is unclear a ticket is wanted (a tiny fix, an experiment, something they may want kept out of the backlog), ask them first; if they want it done here without one, call `work_without_ticket` with their words and go on. Never edit or commit on the default branch, or on another ticket's branch, without one of these. Reading, searching, explaining and answering questions need nothing.",
    "",
    `### When the work is a ticket (the user or the branch names a key such as \`${example}\`) and the \`tomrade\` server is available`,
    "",
    `- Call \`claim_ticket("${example}")\` before starting: it returns the ticket and the branch to use, and marks it Doing. A session that claimed a ticket owns only that ticket.`,
    "- Implement only its stated outcome and acceptance criteria; neighboring tickets are context, not extra work. Work you find for another ticket stays untouched — mention it when you sync.",
    `- Branch names follow \`${input.branchTemplate}\` (for example \`${example.toLowerCase()}/short-slug\`); every commit message names the key (\`${example}: …\`).`,
    "- Before pushing, inspect the complete diff against the default branch and remove models, screens, flows, APIs, refactors, and cleanup that the ticket does not require. Then call `link_code` with the pull request URL and `scopeChecked: true`. Never mark a ticket done yourself — merging does that.",
    "- When `claim_ticket` returns `tracking.tracked: true`, call `note_progress` with one line at milestones; otherwise follow its connection instructions first.",
    "",
    "### Syncing back",
    "",
    "When the user asks to sync with Tomrade (in Claude Code: `/tomrade:sync`; in Codex: `$tomrade-sync`) and the `tomrade` server is available:",
    "",
    ...syncSteps(),
    "",
    "When a meaningful piece of work looks like it belongs to a ticket, you may offer once to sync it back; drop it if the user declines.",
    SECTION_END,
    ""
  ].join("\n");
}

/** Codex reads no MCP prompts; a repository skill is its `/tomrade:sync`, invoked as `$tomrade-sync`. */
export function codexSyncSkill(input: ConnectInput): string {
  return [
    "---",
    "name: tomrade-sync",
    // A JSON string is a valid YAML scalar whatever the project is called.
    `description: ${JSON.stringify(`Bring this session's work back into the Tomrade backlog (project "${input.projectName}") when the user asks to sync with Tomrade — match it to tickets, link code, update status, file follow-ups.`)}`,
    "---",
    "",
    syncPrompt({ projectName: input.projectName, prefix: input.prefix }),
    "",
    "Without the `tomrade` MCP tools in this session, the `tomrade` command makes the same calls in a shell for the steps it covers: `tomrade list --search <words>`, `tomrade show <KEY>`, `tomrade link --key <KEY> --pr <url> --scope-checked`, `tomrade note --key <KEY> \"<one line>\"`, `tomrade create \"<title>\"`.",
    ""
  ].join("\n");
}

/** Whether agent instructions carry the Tomrade section, marked or from before the markers. */
export function hasTomradeSection(text: string | undefined): boolean {
  return !!text && (MARKED_SECTION.test(text) || LEGACY_HEADING.test(text));
}

const INSTRUCTIONS = ["CLAUDE.md", "AGENTS.md"];

/** The file an agent's instructions are in: many a repository has one of the two as a link to the other. Any other link is left alone. */
export function instructionsAt(name: string, linkOf: (name: string) => string | null): string {
  const to = linkOf(name)?.trim().replace(/^\.\//, "");
  return to && to !== name && INSTRUCTIONS.includes(to) && linkOf(to) === null ? to : name;
}

/** Where a link leads, also one that a checkout without links holds as a file with that text; `elsewhere` is what git has as one. */
export const linkIn = (root: string, elsewhere: readonly string[]) => (name: string): string | null => {
  try {
    return inside.link(root, name) ?? (elsewhere.includes(name) ? inside.read(root, name) : null);
  } catch {
    return null;
  }
};

/** Where the first `start` and the `end` after it lie, both included. */
function between(text: string, start: string, end: string): [number, number] | null {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  return to < 0 ? null : [from, to + end.length];
}

/** Tomrade owns only what lies between its markers; everything around them is the person's. */
function withTomradeSection(existing: string, projectName: string, section: string): string {
  const marked = MARKED_SECTION.exec(existing);
  if (marked) return existing.slice(0, marked.index) + section + existing.slice(marked.index + marked[0].length);
  // An unmarked section ends at the next heading of its level or above; reconnecting marks it.
  const legacy = LEGACY_HEADING.exec(existing);
  if (legacy) {
    const body = legacy.index + legacy[0].length;
    const next = /^ {0,3}#{1,2}(?:[ \t]|\r?$)/m.exec(existing.slice(body));
    return existing.slice(0, legacy.index) + section + (next ? `\n${existing.slice(body + next.index)}` : "");
  }
  return existing ? `${existing.trimEnd()}\n\n${section}` : `# ${projectName}\n\n${section}`;
}

/**
 * The header that names the herdr pane an agent was started in, from the
 * variable Tomrade's terminal sets, in each agent's own spelling of a
 * variable: unset outside Tomrade's terminal, it arrives empty or as written,
 * and Tomrade reads either as no pane.
 */
export const PANE_HEADER = "X-Tomrade-Herdr-Pane";
const PANE_VARIABLE = "HERDR_PANE_ID";
/** Claude Code's `.mcp.json` and Gemini CLI's settings expand `${VAR}`; Cursor's mcp.json `${env:VAR}`. */
export const paneHeaders = (spelling: "${VAR}" | "${env:VAR}" = "${VAR}"): Record<string, string> => ({ [PANE_HEADER]: spelling === "${env:VAR}" ? `\${env:${PANE_VARIABLE}}` : `\${${PANE_VARIABLE}}` });

/** Preserve unrelated Codex config while owning one clearly marked MCP table; `env_http_headers` names the pane from the variable. */
function withCodexMcp(existing: string, url: string): string {
  const block = `${CODEX_START}\n[mcp_servers.tomrade]\nurl = ${JSON.stringify(url)}\nenv_http_headers = { ${JSON.stringify(PANE_HEADER)} = ${JSON.stringify(PANE_VARIABLE)} }\n${CODEX_END}`;
  const marked = between(existing, CODEX_START, CODEX_END);
  if (marked) return existing.slice(0, marked[0]) + block + existing.slice(marked[1]);

  // Adopt an unmarked table written by an older/manual setup, up to the next table.
  const table = /^[ \t]*\[mcp_servers(?:\.tomrade|\."tomrade")\][ \t]*(?:#.*)?$/m.exec(existing);
  if (table?.index !== undefined) {
    const rest = existing.slice(table.index + table[0].length);
    const next = /^[ \t]*\[[^\n]+\][ \t]*(?:#.*)?$/m.exec(rest);
    const end = next?.index === undefined ? existing.length : table.index + table[0].length + next.index;
    return `${existing.slice(0, table.index)}${block}\n${existing.slice(end).replace(/^\s*/, "")}`;
  }
  return existing ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`;
}

class Unwritable extends Error {
  constructor(readonly file: string, readonly reason: SkipReason) {
    super(`Cannot update ${file}: ${reason}`);
  }
}

/** The checkout's file, or null. */
function readFileOf(root: string, name: string): string | null {
  try {
    return inside.read(root, name);
  } catch (error) {
    throw new Unwritable(name, error instanceof NotInsideError && error.why === "elsewhere" ? "linked" : "invalid");
  }
}

/** Whatever else goes wrong over what a file holds is that file's doing, and only costs the agent it is for. */
function orInvalid<T>(name: string, run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw error instanceof Unwritable ? error : new Unwritable(name, "invalid");
  }
}

function isJsonObject(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown;
    return !!parsed && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

const sameJson = (a: string, b: string) => JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));

/**
 * A JSON config's next text, or null when it already says what it should. One
 * with comments or trailing commas is read but never rewritten, which would
 * drop them, and one that is no JSON object is left as it is. `satisfied`
 * says when such a file is close enough to leave alone, short of the exact
 * text the change would write.
 */
function nextJson(name: string, found: string | null, change: (json: string) => string, satisfied?: (json: string) => boolean): string | null {
  const text = found ?? "";
  if (!text.trim()) return change("");
  if (isJsonObject(text)) {
    const next = change(text);
    return sameJson(next, text) ? null : next;
  }
  const loose = stripJsonComments(text);
  if (!isJsonObject(loose)) throw new Unwritable(name, "invalid");
  if (sameJson(change(loose), loose) || satisfied?.(loose)) return null;
  throw new Unwritable(name, "comments");
}

const withServer = (server: Record<string, unknown>) => (json: string) => {
  const config = object(json ? JSON.parse(json) : {});
  return JSON.stringify({ ...config, mcpServers: { ...object(config.mcpServers), tomrade: server } }, null, 2) + "\n";
};

/** A config that already names the server at this address, with or without the pane header, is connected; one with comments is left as it is. */
const namesServer = (url: string) => (json: string) => {
  const server = object(object(object(JSON.parse(json)).mcpServers).tomrade);
  return server.url === url || server.httpUrl === url;
};

/** One lifecycle hook per event after the person's own, replacing any Tomrade hook from before. */
const withSessionHooks = (command: string) => (json: string) => {
  const settings = object(json ? JSON.parse(json) : {});
  const hooks = { ...((settings.hooks as Record<string, unknown[]> | undefined) ?? {}) };
  for (const event of HOOK_EVENTS) {
    const entries = Array.isArray(hooks[event]) ? [...(hooks[event] as unknown[])] : [];
    const kept = entries.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || !Array.isArray((entry as { hooks?: unknown }).hooks)) return [entry];
      const row = entry as { hooks: unknown[] };
      const unrelated = row.hooks.filter((hook) => !String(object(hook).command ?? "").includes("/sessions/event"));
      return unrelated.length ? [{ ...row, hooks: unrelated }] : [];
    });
    kept.push({ hooks: [{ type: "command", command }] });
    hooks[event] = kept;
  }
  return JSON.stringify({ ...settings, hooks }, null, 2) + "\n";
};

/** Claude Code loads the checkout's `.mcp.json` server without asking once its settings list it; a rejection from before gives way. */
const withApprovedServer = (json: string) => {
  const settings = object(json ? JSON.parse(json) : {});
  const list = (key: string) => (Array.isArray(settings[key]) ? settings[key] as unknown[] : []);
  const enabled = list("enabledMcpjsonServers").includes("tomrade") ? list("enabledMcpjsonServers") : [...list("enabledMcpjsonServers"), "tomrade"];
  const disabled = list("disabledMcpjsonServers").filter((name) => name !== "tomrade");
  return JSON.stringify({ ...settings, enabledMcpjsonServers: enabled, ...(settings.disabledMcpjsonServers === undefined ? {} : { disabledMcpjsonServers: disabled }) }, null, 2) + "\n";
};

/**
 * A connection for this machine only: the files go into the checkout
 * untracked, so one git already tracks cannot be changed, and the agent
 * instruction files stay the team's.
 */
export interface LocalConnect {
  tracked: ReadonlySet<string>;
  /** What the repository's own ignore rules take back in: no exclude of ours would keep it out of git. */
  shown?: ReadonlySet<string>;
  /** Told each file as it is written, so that one stopped halfway is known to be there. */
  wrote?: (name: string) => void;
}

/**
 * Lay the chosen agents' connection files down in a worktree: Claude and Codex
 * each gain a project-scoped `tomrade` MCP server; CLAUDE.md and AGENTS.md
 * gain or replace their marked Tomrade section; Codex gains the
 * `tomrade-sync` skill; `.claude/settings.json` and WorkBuddy's
 * `.codebuddy/settings.json` gain one hook per lifecycle event that posts to
 * Tomrade; WorkBuddy reads `.mcp.json` and AGENTS.md as they are; Pi gains a
 * project extension that does both, and OpenCode a `tomrade` server in
 * opencode.json and a reporting plugin; Cursor's `.cursor/hooks.json` runs a
 * script that posts the same way. Everything else in each file is kept as it
 * was. An agent whose file cannot be changed without losing what is in it is
 * skipped whole and reported, never failing the others.
 *
 * For this machine only (`local`), the same files go into the checkout
 * itself: Claude Code's hooks and its approval of the `.mcp.json` server in
 * `.claude/settings.local.json`, the instruction section in CLAUDE.md and
 * AGENTS.md only where git does not track them, and no change to a file git
 * tracks — that agent is skipped and says so. `elsewhere` are the links and
 * submodules git has, which a checkout may hold as ordinary files and folders.
 */
export function writeConnectFiles(root: string, input: ConnectInput, agents: readonly ConnectAgent[] = CONNECT_AGENTS, local?: LocalConnect, connectors: Connectors = NO_CONNECTORS, elsewhere: readonly string[] = []): { files: string[]; skipped: SkippedAgent[] } {
  interface Write { name: string; text: string | null; mode?: number; section?: boolean }
  const read = (name: string) => {
    if (elsewhere.some((at) => name === at || name.startsWith(`${at}/`))) throw new Unwritable(name, "linked");
    return readFileOf(root, name);
  };
  const kept = (name: string) => (local?.tracked.has(name) ? "tracked" : local?.shown?.has(name) ? "shown" : null);
  const exact = (name: string, text: string, mode?: number): Write => ({ name, text: read(name) === text ? null : text, ...(mode ? { mode } : {}) });
  const json = (name: string, change: (json: string) => string, satisfied?: (json: string) => boolean): Write => ({ name, text: orInvalid(name, () => nextJson(name, read(name), change, satisfied)) });
  // This machine only: a file git does not track is ours to write, so the agent reads the rules; one the team
  // tracks stays the team's, and the MCP server's instructions speak instead. Its text waits for the other files.
  const fetchRules = new Set<string>();
  const section = (agent: ConnectAgent, asked: "CLAUDE.md" | "AGENTS.md"): Write[] => {
    const name = instructionsAt(asked, linkIn(root, elsewhere));
    try {
      read(name);
      if (asked === "AGENTS.md") fetchRules.add(name);
      return kept(name) ? [] : [{ name, text: null, section: true }];
    } catch (error) {
      if (!(error instanceof Unwritable)) throw error;
      // The MCP server speaks for the instructions here too.
      skipped.push({ agent, file: name, reason: error.reason });
      return [];
    }
  };
  const skipped: SkippedAgent[] = [];
  const codex = (): Write => {
    const name = ".codex/config.toml";
    const existing = read(name) ?? "";
    const withMcp = withCodexMcp(existing, input.mcpUrl);
    try {
      parseToml(existing);
      parseToml(withMcp);
    } catch {
      throw new Unwritable(name, "invalid");
    }
    const text = withCodexHooks(withMcp, input.eventUrl);
    // Its MCP server still goes in; only the hooks wait for the person.
    if (text === null) skipped.push({ agent: "codex", file: name, reason: "codex-hooks" });
    const next = text ?? withMcp;
    return { name, text: next === existing ? null : next };
  };
  const mcp = () => json(".mcp.json", withServer({ type: "http", url: input.mcpUrl, headers: paneHeaders() }), namesServer(input.mcpUrl));
  // The agents that act on a hook's answer get it on stdout; Cursor's scripts below do too, and Tomrade answers them in Cursor's own fields.
  const claudeHooks = withSessionHooks(hookCommand(input.eventUrl, undefined, { reply: true }));
  // Without its engine's writer (the engine is off), Pi gets the instructions alone, and is told why.
  const pi = connectors("pi");
  const plans: Record<string, () => Write[]> = {
    "claude-code": () => [mcp(), local ? json(CLAUDE_LOCAL_SETTINGS, (text) => withApprovedServer(claudeHooks(text))) : json(".claude/settings.json", claudeHooks), ...section("claude-code", "CLAUDE.md")],
    codex: () => [codex(), ...section("codex", "AGENTS.md"), exact(CODEX_SYNC_SKILL, codexSyncSkill(input))],
    // WorkBuddy's CLI takes Claude Code's hook format in its own settings file.
    workbuddy: () => [mcp(), json(".codebuddy/settings.json", withSessionHooks(hookCommand(input.eventUrl, "workbuddy", { reply: true }))), ...section("workbuddy", "AGENTS.md")],
    pi: () => {
      if (!pi) skipped.push({ agent: "pi", file: PI_EXTENSION, reason: "no-connector" });
      return [...(pi ? [exact(PI_EXTENSION, pi.write(input.mcpUrl, input.eventUrl))] : []), ...section("pi", "AGENTS.md")];
    },
    opencode: () => [json("opencode.json", (text) => withMcpEntry(text, input.mcpUrl)), exact(OPENCODE_PLUGIN, opencodePlugin(input.eventUrl)), ...section("opencode", "AGENTS.md")],
    cursor: () => [json(".cursor/mcp.json", withServer({ url: input.mcpUrl, headers: paneHeaders("${env:VAR}") }), namesServer(input.mcpUrl)), json(".cursor/hooks.json", withCursorHooks), exact(CURSOR_HOOK_SCRIPT, cursorHookScript(posixHookCommand(input.eventUrl, "cursor", { reply: true })), 0o755), exact(CURSOR_HOOK_POWERSHELL, cursorHookPowerShell(powershellHook(input.eventUrl, "cursor", { reply: true }))), ...section("cursor", "AGENTS.md")],
    gemini: () => [json(".gemini/settings.json", withServer({ httpUrl: input.mcpUrl, headers: paneHeaders() }), namesServer(input.mcpUrl))]
  };
  // A plugin agent's own file: its engine registered the writer, so Connect needs no knowledge of its format.
  const planFor = (agent: ConnectAgent): Write[] => {
    const plan = plans[agent];
    if (plan) return plan();
    const writer = connectors(agent);
    if (!writer) {
      skipped.push({ agent, file: agent, reason: "no-connector" });
      return [];
    }
    return [exact(writer.file, writer.write(input.mcpUrl, input.eventUrl)), ...section(agent, "AGENTS.md")];
  };

  // Every file an agent needs is worked out before anything is written, so one it cannot have leaves that agent out whole.
  const writes = new Map<string, Write>();
  for (const agent of agents) {
    try {
      const planned = planFor(agent);
      for (const write of planned) {
        const why = write.text === null ? null : kept(write.name);
        if (why) throw new Unwritable(write.name, why);
      }
      for (const write of planned) writes.set(write.name, write);
    } catch (error) {
      if (!(error instanceof Unwritable)) throw error;
      skipped.push({ agent, file: error.file, reason: error.reason });
    }
  }
  const files: string[] = [];
  const put = (name: string, text: string, mode?: number) => {
    inside.write(root, name, text, mode ? { mode } : {});
    files.push(name);
    local?.wrote?.(name);
  };
  for (const { name, text, mode } of writes.values()) if (text !== null) put(name, text, mode);
  // The instructions name what the folder now holds, written now or before, never an agent that was left out.
  const sections = [...writes.values()].filter((write) => write.section);
  if (sections.length) {
    const found = inspectConnectFiles(root, input.mcpUrl, input.eventUrl, [], connectors, elsewhere).agents;
    for (const { name } of sections) {
      const existing = read(name) ?? "";
      const body = withTomradeSection(existing, input.projectName, tomradeSection(input, found, { fetchRules: fetchRules.has(name) }));
      if (body !== existing) put(name, body);
    }
  }
  return { files, skipped };
}
