import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import type {} from "@tomradex/mcp";
import type { CallIdentity } from "@tomradex/tools";
import type { Author } from "@tomradex/domain";
import { looksRateLimited, resetTime, type CliHookAnswer } from "@tomradex/agent";
import { parseBranch } from "./keys.js";
import { promptTitle } from "@tomradex/engine-kit";
import { recordOf } from "./titles.js";
import { CLI_HOOK_COVERAGE } from "@tomradex/plugin-sdk";
import { BRIDGED_BY_DSH, cliHookCall, cliHookEvent, hookReply, mergeAnswers, type HookSource } from "./cli-hooks.js";
import { hookCommand } from "./connect.js";
import { GEMINI_AGENT, geminiHookPayload, geminiHooks } from "./gemini-hooks.js";
import { classifyRemoteFailure, remoteFailureDetail } from "./remote.js";
import { EXITED_FILE, RUN_SCRIPT } from "./terminal.js";
import { CODE_WORDS } from "./words.js";
import type { CodeLinkStore, SessionAsk, SessionBlock, SessionState, SessionView } from "./store.js";
import { permissionAsk, questionAsk, sameAsk } from "./ask.js";
import { contract, errorMessage } from "@tomradex/contracts";

/** How long a session may be silent before it counts as idle, and how long idle before it is over. */
export const IDLE_AFTER_MS = 10 * 60 * 1000;
/** A terminal that opens runs its script within this. */
const START_WITHIN_MS = 5 * 60 * 1000;
export const END_AFTER_MS = 60 * 60 * 1000;
/** How often a pane herdr closed, still named by some process's hooks, is asked about again. */
const PANE_RECHECK_MS = 60_000;
/** How long after a hook spoke herdr's reading of the screen is left unsaid. */
export const HERDR_YIELD_MS = 30 * 1000;
/** How long a PreToolUse for claim_ticket (or work_without_ticket or create_item) vouches for the call that follows it. */
const CLAIM_HEARD_MS = 10 * 1000;
/** The same for edit_night_shift, whose whole input is matched: long enough to read it in the agent's own permission prompt first. */
const PLAN_HEARD_MS = 10 * 60 * 1000;
const CLAIM_TOOL = /(?:^|[_.:/])claim_ticket$/;
const NO_TICKET_TOOL = /(?:^|[_.:/])work_without_ticket$/;
/** `tomrade claim <KEY>` in a shell: the claim an agent makes when its MCP connection is missing. */
const CLAIM_COMMAND = /(?:^|[\s;&|(`/\\])tomrade(?:\.cmd)?["']?\s+claim\s+(?:-\S+\s+)*["']?((?:[A-Za-z][A-Za-z0-9]*-)?\d+)\b/g;
/** The same for a key held in a variable, as in a loop: which of the command's keys it is, the hook does not say. */
const CLAIM_VARIABLE = /\btomrade(?:\.cmd)?["']?\s+claim\s+(?:-\S+\s+)*["']?\$/;
const TICKET_KEY = /\b[A-Za-z][A-Za-z0-9]*-\d+\b/g;
const FILE_TOOL = /(?:^|[_.:/])create_item$/;
const EDIT_TOOL = /(?:^|[_.:/])update_item$/;
/** The same for update_item: longer, for the agent may first ask the person for leave to call it. A create_item is remembered as long, though it vouches for its call no longer than a claim does; so is a claim made from aside. */
const EDIT_HEARD_MS = 10 * 60 * 1000;
/** An id an agent gave a call, a conversation or a subagent. */
export const isAgentId = (value: unknown): value is string => typeof value === "string" && !!value.trim() && value.length <= 200;
/** How many of those are remembered of each kind. The person may take hours to allow a call. */
const IDS_KEPT = 1_000;
const keep = <T>(ids: Map<string, T>, id: string, value: T): void => {
  ids.delete(id);
  ids.set(id, value);
  if (ids.size > IDS_KEPT) ids.delete(ids.keys().next().value!);
};
/** The tools that hand over the ticket they name, its text with it, and the command that shows one. */
const TICKET_TOOL = /(?:^|[_.:/])(?:get_item|update_item|change_status|claim_ticket|submit_delivery|review_delivery|add_delivery_resource)$/;
const SHOW_COMMAND = /(?:^|[\s;&|(`/\\])tomrade(?:\.cmd)?["']?\s+(?:show|claim)\s+(?:-\S+\s+)*["']?([A-Za-z][A-Za-z0-9]*-\d+)\b/g;
const PLAN_TOOL = /(?:^|[_.:/])edit_night_shift$/;
const MEMORY_TOOL = /(?:^|[_.:/])(?:remember|propose_rule|record_decision|review_memory)$/;
/** The tools that change files, under every agent's names; the shell tools; and the shell commands that write git history. */
const WRITE_TOOL = /^(?:Edit|Write|MultiEdit|NotebookEdit|StrReplace|Delete|apply_patch|edit_file|write_file|create_file|str_replace_editor|str_replace_based_edit_tool)$/i;
const SHELL_TOOL = /^(?:Bash|Shell|exec|exec_command|run_command|run_terminal_cmd|terminal)$/i;
const GIT_WRITE = /\bgit\s+(?:commit|push|merge|rebase|cherry-pick|revert|am|apply)\b/;

/** The coding session a tool call belongs to, when it came in over a session's MCP token. */
export const sessionContext = new AsyncLocalStorage<{ projectId: string; sessionId: string }>();
/** The session whose terminal, kept open after its run ended, a call comes from. It owns no ticket any more; what it read it still knows. */
export const endedContext = new AsyncLocalStorage<{ projectId: string; sessionId: string }>();
/** The ticket whose branch is checked out where the `tomrade` command runs. */
export const folderContext = new AsyncLocalStorage<{ projectId: string; itemId: string }>();

/** What Claude Code's hooks post. Only the fields read here; the rest of the payload is the agent's business. */
interface HookPayload {
  /** The agent's own id of the call a PreToolUse is about. */
  tool_use_id?: string;
  /** The subagent it came from, whose `session_id` is the conversation's. */
  agent_id?: string;
  hook_event_name?: string;
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_error?: string;
  tool_output?: unknown;
  notification_type?: string;
  message?: string;
  last_assistant_message?: string;
  /** StopFailure: what kind of failure ("rate_limit", "authentication_failed"…) and its detail. */
  error?: string;
  error_details?: string;
  /** The same, as Pi's bridge names them. */
  error_type?: string;
  error_message?: string;
  reason?: string;
  /** The herdr pane the hook ran in, from the header or the script. */
  herdr_pane?: string;
  /** The terminal app it ran in (`TERM_PROGRAM`), from the header or the script. */
  terminal?: string;
  /** Which of Tomrade's own posts it came from, for an agent that reports twice (dsh: its hook bridge and its reporter). */
  tomrade_source?: HookSource;
  /** Not a hook at all: herdr's reading of the pane, shaped like one. */
  herdr?: boolean;
  /** Where the agent runs, and its own record of the conversation (Claude Code names both on every hook). */
  cwd?: string;
  transcript_path?: string;
  /** UserPromptSubmit: what the person said. */
  prompt?: string;
  /** What the agent itself calls the conversation, for agents that know a title before a transcript exists. */
  title?: string;
}

/** A pane title that is just the agent's name. */
const AGENT_NAME_TITLE = /^(claude( code)?|codex|gemini( cli)?|cursor( agent)?|opencode|hermes|workbuddy|codebuddy|pi|dsh|deepseek( harness)?|antigravity|agy)$/i;

/**
 * The Claude Code hook events a session listens to. Each says something about
 * the session; the ones that say nothing new still count as a sign of life.
 * `Stop` does not fire on a user interrupt — the process check covers that end.
 */
export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "Notification", "Stop", "StopFailure", "SubagentStop", "SessionEnd"] as const;

/**
 * A hook run inside a herdr pane says which one, so the ticket can find the
 * session there again; outside herdr the variable is empty and curl sends no
 * such header. Scripts that post from JavaScript add `herdr_pane` themselves.
 */
export const HERDR_PANE_HEADER = `-H "X-Tomrade-Herdr-Pane: $HERDR_PANE_ID"`;

/** The terminal app a hook runs in, the same way: empty, and no header, where the terminal does not set it. */
export const TERMINAL_HEADER = `-H "X-Tomrade-Terminal: $TERM_PROGRAM"`;

/** Windows Terminal sets no TERM_PROGRAM, only its session id: the header says the hook ran there. */
export const WT_HEADER = `-H "X-Tomrade-WT: $WT_SESSION"`;

/** The name a hook's terminal goes by when only Windows Terminal's session id says where it runs. */
export const WINDOWS_TERMINAL = "WindowsTerminal";

/** A moment worth a line in the ticket's thread, as the session's owner reports it. */
export interface SessionMoment {
  kind: "said" | "failed" | "ended";
  text: string;
}

/** What a change to a session touched: only what it is doing this moment, or where it stands (its state, ask, block, pane). */
export type SessionChange = "doing" | "moved";

/** Words for a session's agent, said once a session for each `key`. */
export interface PromptNote {
  key: string;
  text: string;
}

export interface SessionsOptions {
  /** A hook that may begin or end a turn of an outside session, awaited before the hook is answered: what is in `cwd` is read as it is now. */
  onBoundary?(session: SessionView, event: "prompt" | "pre-tool" | "stop" | "session-end", cwd: string | null): Promise<void>;
  /** Where a session's files (mcp.json, settings.json, pid) live. */
  dirOf(sessionId: string): string;
  onChange(projectId: string, change: SessionChange): void;
  /** Something the thread should hear about: what the agent said when it stopped, why it failed, that it ended. */
  onMoment?(session: SessionView, moment: SessionMoment): void;
  /** The process is over; code evidence may have changed while it was still counted as active. */
  onEnd?(session: SessionView): void;
  /** The session ended, however it ended — also when no scan follows (`end` called quiet). */
  onEnded?(session: SessionView): void;
  /** The session just turned to the person for something — an approval, an answer — and says what. */
  onWaiting?(session: SessionView, ask: SessionAsk): void;
  /** Its agent is about to read a ticket, by id or key, in the session's project unless another is named. */
  onRead?: (session: Speaker, id: string, projectId?: string) => void;
  /** The same of a conversation no session or thread is known for yet, by its agent's own id. */
  onReadAside?: (externalId: string, id: string, projectId?: string) => void;
  /** What a session the person drives is told as it begins, beside how to go about tickets. */
  opening?(session: SessionView): string[];
  /** What plugins want the agent of a session the person drives to know as they speak to it. */
  promptNotes?(session: SessionView): PromptNote[];
  /** The person spoke to the session for the first time, and said this. */
  onFirstPrompt?(session: SessionView, prompt: string): void;
  /** The agent stopped on a usage limit, lifting at `until` when it said; returns what the session's summary should say. */
  onLimit?(session: SessionView, until: number | null): string;
  /** The project's ticket key prefix (TOM), to read the ticket a branch names. */
  prefixOf?(projectId: string): string;
  /** herdr, through code-link's bridge: whether a pane still runs, and what it says of one. */
  panes?: {
    alive(pane: string): Promise<boolean | null>;
    info(pane: string): Promise<{ agent: string | null; title: string | null } | null>;
  };
}

export interface SessionFiles {
  dir: string;
  mcpConfig: string;
  settings: string;
  /** The extension a terminal pi session loads: the MCP server and hook-style reports in one. */
  piExtension: string;
  /** A Gemini CLI home for this session (`GEMINI_CLI_HOME`): the person's own ~/.gemini, with the server and hooks that report to it added to its settings. */
  geminiHome: string;
  /** OpenCode's own shape of the same MCP server. */
  opencodeConfig: string;
  /** DeepSeek Harness: a `--patch` overlay adding the server, and the script that shows its `--json` run and reports it. */
  dshPatch: string;
  dshReporter: string;
  prompt: string;
  mcpUrl: string;
  eventUrl: string;
  token: string;
}

/** What a tool call is doing, for the ticket: the tool, and the one argument a person recognises it by. */
export function describeTool(name: string, input: Record<string, unknown> | undefined): string {
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const v = input?.[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };
  const detail = name === "Bash" ? pick("command") : name === "Read" || name === "Edit" || name === "Write" || name === "MultiEdit" ? path.basename(pick("file_path", "path")) : name === "Grep" || name === "Glob" ? pick("pattern") : name === "Task" || name === "Agent" ? pick("description") : pick("description", "query", "url");
  const clipped = detail.replace(/\s+/g, " ").slice(0, 60) + (detail.length > 60 ? "…" : "");
  return clipped ? `${name} · ${clipped}` : name;
}

const firstLine = (text: string | undefined, max: number): string => {
  const t = (text ?? "").trim();
  if (!t) return "";
  const line = t.split("\n").find((l) => l.trim()) ?? t;
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
};

const REMOTE_COMMAND = /\bgit\s+(?:push|fetch|pull|ls-remote|clone)\b|^\s*gh\s/;
const BLOCKED_COMMAND = /\bgit\s+(?:push|fetch|pull)\b|^\s*gh\s/;
const MERGE_COMMAND = /(?:^|[;&|]\s*)gh\s+pr\s+merge\b/;
/** The branch no longer merges into the default branch: its agent brings it up to date, not the person. */
const MERGE_CONFLICT = /cannot be cleanly created|merge conflict|has conflicts|conflicts with|is behind|not up to date|out of date/i;
const CONFLICT_TEXT =
  "Tomrade: the pull request does not merge because its branch conflicts with or is behind the default branch. That is yours to settle: merge origin's default branch into your branch, resolve every conflict, run the tests, push, wait for the checks, then merge again. Call report_merge_blocked only if you cannot resolve it.";
/** A refusal, not a slip the agent can correct (a missing flag, a typo). */
const MERGE_REFUSED = /not (?:allowed|permitted|mergeable)|protected branch|required status check|review(?:s)? (?:is |are )?required|approving review|denied|permission|blocked|policy|merge conflict|not authorized|forbidden|\b403\b/i;
/**
 * A ticket a coding session files is a follow-up, not more of its own work: it waits in Backlog, says
 * which session filed it, and is not filed at all when the backlog already holds the same thing.
 */
async function followUp(args: unknown, filed: string, call: ((tool: string, input: unknown) => Promise<unknown>) | null): Promise<unknown> {
  const input = { ...(args as { title?: string; body?: string | null; status?: string }) };
  const title = input.title?.trim();
  if (title && call) {
    const similar = (await call("find_similar", { title, ...(input.body ? { body: input.body } : {}) }).catch(() => null)) as { verdict?: string; matches?: { key: string; title: string }[] } | null;
    const same = similar?.verdict === "duplicate" ? similar.matches?.[0] : undefined;
    if (same) throw new Error(`create_item: ${same.key} (${same.title}) already describes this — mention it when you sync instead of filing another ticket`);
  }
  return { ...input, status: input.status ?? "backlog", ...(filed ? { body: input.body ? `${input.body}\n\n${filed}` : filed } : {}) };
}

/** Backlog planning and status writes do not belong to a ticket's coding session; filing a follow-up does. */
const OUT_OF_SCOPE_TOOLS = new Set([
  "update_item",
  "change_status",
  "delete_item",
  "create_workstream",
  "update_workstream",
  "remove_workstream",
  "update_dossier",
  "plan_and_apply",
  "update_project_brief",
  "start_night_shift",
  "edit_night_shift",
  "stop_night_shift"
]);

/** The title and description an update_item gives, to tell one call from another. */
const wordsOf = (patch: unknown): string => {
  const { title, body } = (patch ?? {}) as { title?: unknown; body?: unknown };
  return JSON.stringify([title, body]);
};

const bashCommand = (p: HookPayload): string => (p.tool_name === "Bash" && typeof p.tool_input?.command === "string" ? p.tool_input.command : "");

/** What a shell tool runs, whichever agent's name the tool goes by. */
const shellCommand = (p: HookPayload): string => {
  if (!p.tool_name || !SHELL_TOOL.test(p.tool_name)) return "";
  for (const key of ["command", "cmd", "input"]) {
    const value = p.tool_input?.[key];
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(String).join(" ");
  }
  return "";
};

/** The file a tool changes, where its input names one. */
const fileOf = (input: Record<string, unknown> | undefined): string => {
  for (const key of ["file_path", "path", "filePath", "notebook_path"]) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
};

/** A tool's input as one text, whatever order its keys came in and whatever space surrounds its strings, which the tool trims: a hook and the call it announced are compared by it. */
export const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.trim() : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)) ?? "";

/**
 * What is told of whoever speaks for a conversation: all of a session's row, or as much as a thread without one has.
 * `aside`: from a folder its session does not work in, so what it has done since may be on no row of its own.
 */
export type Speaker = Pick<SessionView, "id" | "projectId" | "threadId" | "externalId" | "state" | "endedAt" | "itemIds" | "worked" | "marks"> & { aside?: true };

/** Who hooks said a call is from: a session, or a thread that has none; with its agent's own id when it speaks from `aside`. */
interface Announcer {
  projectId: string;
  sessionId: string;
  aside?: string;
}

/** Whether a hook tells of a call that files, changes or reads a ticket. */
export function namesTicket(payload: unknown): boolean {
  const p = payload as HookPayload;
  if (p.hook_event_name !== "PreToolUse") return false;
  return (!!p.tool_name && (FILE_TOOL.test(p.tool_name) || TICKET_TOOL.test(p.tool_name))) || !shellCommand(p).matchAll(SHOW_COMMAND).next().done;
}

/** Whether a hook announces something its conversation is about to have kept for later ones. */
export function writesMemory(payload: unknown): boolean {
  const p = payload as HookPayload;
  return p.hook_event_name === "PreToolUse" && !!p.tool_name && MEMORY_TOOL.test(p.tool_name);
}

const within = (file: string, root: string): boolean => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

const writtenAt = (file: string): number | null => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? null;

/** The branch a checkout (or a worktree) is on, read from .git without running git; null when it cannot be told. */
export function branchAt(dir: string): string | null {
  try {
    let at = path.resolve(dir);
    for (;;) {
      const dotGit = path.join(at, ".git");
      if (fs.existsSync(dotGit)) {
        const gitDir = fs.statSync(dotGit).isDirectory() ? dotGit : path.resolve(at, /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? "");
        const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
        return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1] ?? null;
      }
      const up = path.dirname(at);
      if (up === at) return null;
      at = up;
    }
  } catch {
    return null;
  }
}

/** Where an outside session stands: its folder's name, the branch its checkout is on, and the ticket that branch names, if any. */
export interface Standing {
  repo: string;
  branch: string | null;
  key: string | null;
}

const WAYS_ON =
  "Decide first: a new piece of work the person asked for gets a ticket of its own — create_item (or the key they named), then claim_ticket — and goes on the branch the claim returns; when it is unclear a ticket is wanted (a tiny fix, an experiment, something they may want kept out of the backlog), ask the person; if they want it done here without one, call work_without_ticket with their words, then go on. Never edit or commit on the default branch, or on another ticket's branch, without one of these; reading, searching and explaining need nothing.";

/** Hooks reach Tomrade even when the agent's MCP connection does not; the `tomrade` command then makes the same calls. */
const CLI_WAY = "Without the tomrade MCP tools in this session, the `tomrade` command makes the same calls in a shell: `tomrade claim <KEY>`, `tomrade create <title>` (`tomrade --help` lists the rest).";

/** What an outside session is told at its first code change without a ticket: the ticket its branch already names, else the ways on. */
export const noTicketText = (at: Standing): string =>
  `Tomrade: this session holds no ticket, so it does not change code in ${at.repo} yet.${
    at.key ? ` The checkout is on branch ${at.branch}, which names ${at.key}: if this goes on with that work, call claim_ticket("${at.key}") and continue there.` : at.branch ? ` The checkout is on branch ${at.branch}.` : ""
  } ${WAYS_ON} ${CLI_WAY}`;

/** What an outside session hears as it starts in a project repository, so the choice is made before the first change, not at it. */
export const openingText = (at: Standing): string =>
  `Tomrade follows this session in ${at.repo}; it holds no ticket${at.branch ? `, and the checkout is on branch ${at.branch}` : ""}.${
    at.key ? ` That branch names ${at.key}: to go on with that work, claim_ticket("${at.key}") once and continue there — no new ticket or branch per request.` : ""
  } Before changing code here: a new piece of work the person asked for gets a ticket (create_item, then claim_ticket, and the work goes on its branch); when unsure a ticket is wanted, ask them; on their word to go without one, call work_without_ticket. Reading and explaining need nothing. ${CLI_WAY}`;

const outputText = (output: unknown): string => {
  if (typeof output === "string") return output;
  if (!output || typeof output !== "object") return String(output ?? "");
  const value = output as Record<string, unknown>;
  const text = [value.stderr, value.stdout, value.output, value.content].filter((part): part is string => typeof part === "string").join("\n");
  return text || JSON.stringify(output);
};

const showsNonzeroExit = (output: unknown): boolean => {
  if (output && typeof output === "object") {
    const value = output as Record<string, unknown>;
    for (const key of ["exit_code", "exitCode", "code", "status"]) {
      const code = value[key];
      if ((typeof code === "number" && code !== 0) || (typeof code === "string" && /^[1-9]\d*$/.test(code))) return true;
    }
  }
  return /\b(?:exit(?:ed)?(?: with)?(?: code| status)?|code)\s*[:=]?\s*[1-9]\d*\b/i.test(outputText(output));
};

const credentialStopText = (detail: string): string =>
  `Tomrade: origin is not reachable from this worktree with the credentials git has here (${detail}). Credentials are the human's to fix — do not switch accounts, edit credential helpers, or change the remote. Commit your work locally, call note_progress with one line starting 'blocked: push', and stop.`;

/**
 * A coding agent's session as Tomrade follows it: a token that binds its MCP
 * calls and hook events to one ticket, and a state read from those signals —
 * plus the process itself, when Tomrade launched it, because a hook can only
 * report what the agent lived to report. Nothing here owns the process.
 *
 * When a terminal session is live, ended or back:
 * - Live (running / waiting / idle / error) from its first hook or Start. Running goes idle after IDLE_AFTER_MS
 *   without a word; waiting stays waiting however long the person is away.
 * - Ended when its agent says so (a SessionEnd hook), when herdr says its pane closed, when the process Tomrade
 *   launched exited (or, idle past END_AFTER_MS, is gone), when its tickets are done, when its conversation was
 *   deleted or went to a terminal, when another session took over from it, or (one known only by its MCP
 *   connection) when that connection closed. A headless session left over from before a restart is lost.
 *   A session Tomrade did not launch and herdr does not hold ends only by its agent's word: it may stay idle.
 * - Back (Connections.continueEnded) when a hook of the same conversation arrives within a day of its end and no
 *   session of it is live, unless its tickets are finished. A pane herdr said closed is not taken back with it.
 * Saying an ended session ended again changes nothing.
 */
export class Sessions {
  private readonly live = new Map<string, { token: string; unbind: () => void }>();
  /** When each session's own hooks last spoke, which herdr's reading of the screen defers to. */
  private readonly heardAt = new Map<string, number>();
  /** Each claim_ticket a session's hooks announced, waiting for the call itself. */
  private readonly claiming = new Map<string, Announcer & { key: string; at: number; /** The project the call names. */ project?: string; /** What it announced: a call, by an id or not, or a command. */ via: "use" | "tool" | "command" }>();
  /** A work_without_ticket each session's hooks announced, the same way. */
  private readonly excusing = new Map<string, Announcer & { at: number; project?: string; use: boolean }>();
  /** Whose hooks named each claim_ticket and work_without_ticket call by its id, as the agent's own id of the conversation. */
  private readonly uses = new Map<string, string>();
  /** The conversation each subagent is of: the shell of a Codex one names itself. */
  private readonly subagents = new Map<string, string>();
  /** Each create_item the sessions' hooks announced, by the title it files, and whether a call has come for it. */
  private filing: (Announcer & { title: string; at: number; spent?: true })[] = [];
  /** Each update_item of a title or description the sessions' hooks announced: agents make several at once. */
  private editing: (Announcer & { id: string; words: string; at: number })[] = [];
  /** Each write to the project's memory the sessions' hooks announced, by all it says. */
  private recording: (Announcer & { input: string; at: number })[] = [];
  /** An edit_night_shift each session's hooks announced, by all it asks for. */
  private readonly planning = new Map<string, { sessionId: string; projectId: string; input: string; at: number }>();
  /** The notes each session has heard with a prompt, by key, so each is said once. */
  private readonly noted = new Map<string, Set<string>>();
  /** The herdr panes each session's hooks spoke from and did not end in, the latest last: one conversation can run in two. */
  private readonly panes = new Map<string, Set<string>>();
  /**
   * Panes herdr said closed. A long-lived process started in one (Codex's app server, say) keeps HERDR_PANE_ID after
   * the pane is gone: its hooks must not bind a session to that pane again, or herdr ends the session as soon as it
   * is watched there and the next hook brings it back, every few seconds. Forgotten once herdr shows the pane again.
   */
  private readonly closedPanes = new Set<string>();
  /** When each closed pane was last asked about, so a stream of hooks asks herdr once a PANE_RECHECK_MS. */
  private readonly paneRechecked = new Map<string, number>();
  /** What Tomrade has to tell each session's agent, said with the next answer its hooks can carry. */
  private readonly told = new Map<string, string>();

  constructor(
    private readonly ctx: Context,
    private readonly store: CodeLinkStore,
    private readonly options: SessionsOptions
  ) {}

  /** What a session's token does when it is used: attribute the call, note the sign of life, hear the hooks. */
  private binding(session: SessionView, author: Author) {
    // Cordis service access through `ctx.tools` is scoped to the synchronous
    // inject callback. MCP invokes this function later, after that scope has
    // gone, so retain the concrete service while the binding is created.
    const tools = this.ctx.get("tools");
    if (!tools) throw new Error("the tools plugin is not loaded");
    const items = this.ctx.get("items");
    const settings = this.ctx.get("settings");
    return {
      author,
      projectId: session.projectId,
      // The person often keeps talking to the agent after its run: it goes on as a session without a ticket.
      outlive: <T>(call: () => Promise<T>) => endedContext.run({ projectId: session.projectId, sessionId: session.id }, call),
      execute: async (name: string, args: unknown, signal?: AbortSignal) => {
        if (OUT_OF_SCOPE_TOOLS.has(name)) {
          throw new Error(`${name}: a coding session cannot edit the backlog or another ticket — finish the current ticket, then use a separate planning or coding session`);
        }
        this.touch(session.projectId, session.id, { state: "running", tool: true });
        const call = (tool: string, input: unknown) => sessionContext.run({ projectId: session.projectId, sessionId: session.id }, () => tools.execute(tool, input, { by: author, projectId: session.projectId, signal }));
        if (name !== "create_item") return call(name, args);
        const owner = this.store.session(session.projectId, session.id)?.itemIds[0];
        const key = owner ? items?.get(session.projectId, owner)?.key : undefined;
        const filed = key ? CODE_WORDS(settings?.locale?.())("filedFrom", { key }) : "";
        return call(name, await followUp(args, filed, tools.has("find_similar") ? call : null));
      },
      event: async (payload: unknown) => {
        // Gemini CLI posts its own hook payloads; they are read as Claude Code's.
        const p = session.agent === GEMINI_AGENT ? geminiHookPayload(payload) : payload;
        return p ? this.hook(session.projectId, session.id, p, true) : {};
      }
    };
  }

  /** Bind a token for the session and lay down the files its agent starts from. Null when the MCP server is not running. */
  bind(session: SessionView, author: Author, dir: string, prompt: string): SessionFiles | null {
    const mcp = this.ctx.get("mcp");
    if (!mcp?.url) return null;
    const existing = this.live.get(session.id);
    if (existing) existing.unbind();
    const token = randomUUID();
    const unbind = mcp.bindRun(token, this.binding(session, author));
    this.live.set(session.id, { token, unbind });

    const mcpUrl = mcp.urlFor(session.projectId)!;
    const eventUrl = mcp.eventUrlFor(token)!;
    fs.mkdirSync(dir, { recursive: true });
    const mcpConfig = path.join(dir, "mcp.json");
    const settings = path.join(dir, "settings.json");
    const piFile = path.join(dir, "pi-extension.ts");
    const geminiHome = path.join(dir, "gemini-home");
    const opencodeConfig = path.join(dir, "opencode.json");
    const dshPatch = path.join(dir, "dsh-patch.yml");
    const dshHooks = path.join(dir, "dsh-hooks.json");
    const dshReporter = path.join(dir, "dsh-report.mjs");
    const promptFile = path.join(dir, "prompt.md");
    fs.writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { tomrade: { type: "http", url: mcpUrl, headers: { "X-Tomrade-Run": token } } } }, null, 2));
    fs.writeFileSync(settings, JSON.stringify(hooksSettings(eventUrl), null, 2));
    fs.writeFileSync(piFile, piExtension(mcpUrl, token, eventUrl));
    writeGeminiHome(geminiHome, { servers: { tomrade: { httpUrl: mcpUrl, headers: { "X-Tomrade-Run": token } } }, eventUrl });
    fs.writeFileSync(opencodeConfig, JSON.stringify({ $schema: "https://opencode.ai/config.json", mcp: { tomrade: { type: "remote", url: mcpUrl, enabled: true, headers: { "X-Tomrade-Run": token } } } }, null, 2));
    fs.writeFileSync(dshHooks, JSON.stringify(dshHooksSettings(eventUrl), null, 2));
    fs.writeFileSync(dshPatch, dshMcpPatch(mcpUrl, token, dshHooks));
    fs.writeFileSync(dshReporter, dshReport(eventUrl));
    fs.writeFileSync(promptFile, prompt);
    fs.rmSync(path.join(dir, "pid"), { force: true });
    fs.rmSync(path.join(dir, EXITED_FILE), { force: true });
    return { dir, mcpConfig, settings, piExtension: piFile, geminiHome, opencodeConfig, dshPatch, dshReporter, prompt: promptFile, mcpUrl, eventUrl, token };
  }

  token(sessionId: string): string | null {
    return this.live.get(sessionId)?.token ?? null;
  }

  /**
   * After Tomrade restarts, a terminal the user still has open goes on calling
   * with the token it was given. The token is in the session's own mcp.json;
   * read it back and bind it again, so the calls and the hooks land where they did.
   */
  rebind(session: SessionView, author: Author, dir: string): boolean {
    if (this.live.has(session.id)) return true;
    const mcp = this.ctx.get("mcp");
    if (!mcp?.url) return false;
    let token: string | null = null;
    try {
      const config = JSON.parse(fs.readFileSync(path.join(dir, "mcp.json"), "utf8")) as { mcpServers?: { tomrade?: { headers?: Record<string, string> } } };
      token = config.mcpServers?.tomrade?.headers?.["X-Tomrade-Run"] ?? null;
    } catch {
      return false;
    }
    if (!token) return false;
    this.live.set(session.id, { token, unbind: mcp.bindRun(token, this.binding(session, author)) });
    return true;
  }

  release(sessionId: string): void {
    const bound = this.live.get(sessionId);
    if (!bound) return;
    bound.unbind();
    this.live.delete(sessionId);
  }

  /** A remote authentication failure is a human-owned stop, whether a hook or a headless run reported it. */
  blockCredentials(projectId: string, sessionId: string, errorText: string, patch: { externalId?: string; tool?: boolean } = {}): Record<string, unknown> {
    const session = this.store.session(projectId, sessionId);
    if (!session) return {};
    const detail = remoteFailureDetail(errorText) ?? "credential failure";
    const summary = `cannot reach origin from this worktree: ${detail}`;
    this.touch(projectId, sessionId, { ...patch, state: "error", summary, activity: null, blocked: "credentials" });
    this.options.onMoment?.(this.store.session(projectId, sessionId) ?? session, { kind: "failed", text: summary });
    return { additionalContext: credentialStopText(detail) };
  }

  /** The agent was not let merge its pull request: a stop only the person clears, by merging it. */
  blockMerge(projectId: string, sessionId: string, reason: string, patch: { externalId?: string; tool?: boolean } = {}): void {
    const session = this.store.session(projectId, sessionId);
    if (!session) return;
    const summary = `merge blocked: ${firstLine(reason, 200) || "refused"}`;
    this.touch(projectId, sessionId, { ...patch, state: "error", summary, activity: null, blocked: "merge" });
    this.options.onMoment?.(this.store.session(projectId, sessionId) ?? session, { kind: "failed", text: summary });
  }

  /** Whether the session reports through a token of its own: one Tomrade started, or bound again after a restart. */
  tokened(sessionId: string): boolean {
    return this.live.has(sessionId);
  }

  /** Whose hooks just announced a work_without_ticket call, a session in its place before one from aside; the announcement is used up. `known`: as for `claimer`. */
  excuser(projectId: string, known?: string | null): Announcer | null {
    for (const [slot, c] of this.excusing) if (Date.now() - c.at > CLAIM_HEARD_MS) this.excusing.delete(slot);
    const [best] = [...this.excusing].filter(([, c]) => (c.project ? c.project === projectId : c.aside || c.projectId === projectId) && (known ? this.idOf(c) === known : known !== null || !c.use))
      .sort(([, a], [, b]) => Number(!!a.aside) - Number(!!b.aside) || b.at - a.at);
    if (best) this.excusing.delete(best[0]);
    return best?.[1] ?? (known ? { projectId: "", sessionId: known, aside: known } : null);
  }

  /**
   * Whose hooks announced filing an item with this title: `all` who may have, and of those the ones `just` heard, the
   * latest of each project, who vouch for one call.
   */
  filers(title: string): { all: Speaker[]; just: Speaker[] } {
    const same = this.filing.filter((f) => f.title === title.trim() && Date.now() - f.at <= EDIT_HEARD_MS);
    const just = same.filter((f) => !f.spent && Date.now() - f.at <= CLAIM_HEARD_MS).filter((f, i, fresh) => !fresh.slice(i + 1).some((o) => o.projectId === f.projectId));
    for (const f of just) f.spent = true;
    const speakers = (from: Announcer[]) => from.flatMap((f) => this.speaker(f) ?? []);
    return { all: speakers(same), just: speakers(just) };
  }

  private speaker({ projectId, sessionId, aside }: Announcer): Speaker | null {
    if (!this.ctx.db.has(projectId)) return null;
    const row = this.store.session(projectId, sessionId);
    if (!aside) return row;
    return { ...(row ?? { id: sessionId, projectId, threadId: sessionId, state: "ended", endedAt: null, itemIds: [], worked: [], marks: [] }), externalId: aside, aside: true };
  }

  /** Keeps a hook's word of the ticket its conversation is about to file, change or read. */
  hearTickets(from: Announcer, payload: unknown): void {
    const p = payload as HookPayload;
    if (p.hook_event_name !== "PreToolUse") return;
    if (p.tool_name && FILE_TOOL.test(p.tool_name) && typeof p.tool_input?.title === "string") {
      const title = p.tool_input.title.trim();
      this.filing = [...this.filing.filter((f) => Date.now() - f.at <= EDIT_HEARD_MS && (f.sessionId !== from.sessionId || f.title !== title)), { ...from, title, at: Date.now() }];
    }
    if (writesMemory(p)) this.recording = [...this.recording.filter((l) => Date.now() - l.at <= EDIT_HEARD_MS), { ...from, input: canonical(p.tool_input ?? {}), at: Date.now() }];
    this.hearEdit(from.projectId, from.sessionId, p, from.aside);
    if (from.aside) this.hearClaims(from, p);
    const speaker = this.options.onRead && namesTicket(p) ? this.speaker(from) : null;
    if (speaker) this.readsOf(p, (id, projectId) => this.options.onRead?.(speaker, id, projectId));
  }

  /** A read announced by a conversation nobody knows yet: its session may begin later, elsewhere. */
  hearReadAside(externalId: string, payload: unknown): void {
    if (namesTicket(payload)) this.readsOf(payload as HookPayload, (id, projectId) => this.options.onReadAside?.(externalId, id, projectId));
  }

  private readsOf(p: HookPayload, read: (id: string, projectId?: string) => void): void {
    if (p.tool_name && TICKET_TOOL.test(p.tool_name)) {
      const named = p.tool_input?.id ?? p.tool_input?.key;
      if (typeof named === "string") read(named, typeof p.tool_input?.projectId === "string" ? p.tool_input.projectId : undefined);
    }
    for (const [, key] of shellCommand(p).matchAll(SHOW_COMMAND)) read(key!);
  }

  /** Keeps a hook's word of the tickets its conversation is about to claim. One of a conversation nobody knows is from aside, of no project. */
  hearClaims(from: Announcer, payload: unknown): void {
    const p = payload as HookPayload;
    if (p.hook_event_name !== "PreToolUse") return;
    for (const [slot, c] of this.claiming) if (Date.now() - c.at > EDIT_HEARD_MS) this.claiming.delete(slot);
    const claims = !!p.tool_name && CLAIM_TOOL.test(p.tool_name);
    const excuses = !!p.tool_name && NO_TICKET_TOOL.test(p.tool_name);
    for (const [slot, c] of this.excusing) if (Date.now() - c.at > CLAIM_HEARD_MS) this.excusing.delete(slot);
    const command = shellCommand(p);
    const use = isAgentId(p.tool_use_id);
    if (isAgentId(p.session_id)) {
      if ((claims || excuses) && isAgentId(p.tool_use_id)) keep(this.uses, p.tool_use_id, p.session_id);
      if (isAgentId(p.agent_id)) keep(this.subagents, p.agent_id, p.session_id);
      // A subagent's conversation opened as one of its own.
      else this.subagents.delete(p.session_id);
    }
    const tool = claims && typeof p.tool_input?.key === "string" ? [p.tool_input.key] : [];
    const project = typeof p.tool_input?.projectId === "string" ? p.tool_input.projectId : undefined;
    if (excuses) this.excusing.set(from.aside ?? from.sessionId, { ...from, at: Date.now(), use, ...(project ? { project } : {}) });
    const listed = from.aside && CLAIM_VARIABLE.test(command) ? command.match(TICKET_KEY) ?? [] : [];
    const via = !claims ? "command" : use ? "use" : "tool";
    for (const named of [...tool, ...[...command.matchAll(CLAIM_COMMAND)].map(([, key]) => key!), ...listed]) {
      const key = named.trim().toUpperCase();
      this.claiming.set(`${from.aside ?? from.sessionId}\0${key}`, { ...from, key, at: Date.now(), via, ...(project ? { project } : {}) });
    }
  }

  /**
   * The conversation a call says it is of, by its agent's own id: null when it names a call no hook told of, undefined
   * when it says nothing, as a command's does not for sure (see `shellOf`).
   */
  conversationOf(identity: CallIdentity | undefined): string | null | undefined {
    if (!identity || "shell" in identity) return undefined;
    return "conversation" in identity ? identity.conversation : (this.uses.get(identity.use) ?? null);
  }

  /** The conversation the shell of a command says it is of, which may be inherited or set by hand: it counts where no hook announced the claim. */
  shellOf(identity: CallIdentity | undefined): string | null {
    return identity && "shell" in identity ? (this.subagents.get(identity.shell) ?? identity.shell) : null;
  }

  private idOf(from: Announcer): string | null {
    return from.aside ?? (this.ctx.db.has(from.projectId) ? this.store.session(from.projectId, from.sessionId)?.externalId : null) ?? null;
  }

  /** Keeps a hook's word that its session is about to change a ticket's title or description. */
  hearEdit(projectId: string, sessionId: string, payload: unknown, aside?: string): void {
    const { hook_event_name: event, tool_name: tool, tool_input: input } = payload as { hook_event_name?: string; tool_name?: string; tool_input?: { id?: unknown; patch?: unknown } };
    if (event !== "PreToolUse" || !tool || !EDIT_TOOL.test(tool) || typeof input?.id !== "string") return;
    const patch = input.patch;
    if (patch && typeof patch === "object" && !("title" in patch) && !("body" in patch)) return;
    this.editing = [...this.editing.filter((e) => Date.now() - e.at <= EDIT_HEARD_MS), { projectId, sessionId, aside, id: input.id.trim(), words: wordsOf(patch), at: Date.now() }];
  }

  /**
   * The sessions whose hooks announced giving this ticket this title or description, else any on this ticket, which
   * is not `sure`: it may be left over from a call that never came. One announcement of each is used up: a
   * conversation may have two calls on a ticket under way.
   */
  editors(item: { id: string; key: string }, patch: unknown): { sessions: Speaker[]; sure: boolean } {
    const heard = this.editing.filter((e) => Date.now() - e.at <= EDIT_HEARD_MS);
    const named = heard.filter((e) => e.id === item.id || e.id.toUpperCase() === item.key.toUpperCase());
    const same = named.filter((e) => e.words === wordsOf(patch));
    const used = (same.length ? same : named).filter((e, i, all) => all.findIndex((o) => o.sessionId === e.sessionId) === i);
    this.editing = heard.filter((e) => !used.includes(e));
    const sessions = used.flatMap((e) => this.speaker(e) ?? []);
    return { sessions, sure: same.length > 0 };
  }

  /** The conversations whose hooks announced having this very thing kept, in whichever project, the latest first; that one's announcement is used up. */
  recorders(input: unknown): Speaker[] {
    const wanted = canonical(input);
    const heard = this.recording.filter((l) => Date.now() - l.at <= EDIT_HEARD_MS && l.input === wanted).reverse();
    this.recording = this.recording.filter((l) => l !== heard[0]);
    return heard.flatMap((l) => this.speaker(l) ?? []);
  }

  /** A run of Tomrade's makes the change its own hooks announced: that announcement is nobody else's to be judged by. */
  ranEdit(item: { id: string; key: string }, patch: unknown, threadId: string): void {
    const own = this.editing.findIndex((e) => (e.id === item.id || e.id.toUpperCase() === item.key.toUpperCase()) && e.words === wordsOf(patch) && this.isOf(e, threadId));
    if (own >= 0) this.editing.splice(own, 1);
  }

  /** The same for a ticket the run claims, which may be before its agent's own id is known: the session in its place that announced it, if one did. */
  ranClaim(key: string, threadId: string): Announcer | null {
    let placed: Announcer | null = null;
    for (const [slot, c] of this.claiming) {
      if (c.key !== key.trim().toUpperCase() || (c.projectId && !this.isOf(c, threadId))) continue;
      this.claiming.delete(slot);
      if (!c.aside) placed = c;
    }
    return placed;
  }

  private isOf(from: Announcer, threadId: string): boolean {
    const speaker = this.speaker(from);
    return !!speaker && (speaker.threadId === threadId || (!!speaker.externalId && !!this.ctx.get("agent")?.store.threadsOfExternal(from.projectId, speaker.externalId).includes(threadId)));
  }

  /** The session whose hooks just announced this very edit_night_shift call, if one did; the announcement is used up. */
  planner(projectId: string, input: unknown): string | null {
    const wanted = canonical(input);
    let best: { sessionId: string; at: number; key: string } | null = null;
    for (const [key, c] of this.planning) {
      if (Date.now() - c.at > PLAN_HEARD_MS) this.planning.delete(key);
      else if (c.projectId === projectId && c.input === wanted && (!best || c.at > best.at)) best = { sessionId: c.sessionId, at: c.at, key };
    }
    if (best) this.planning.delete(best.key);
    return best?.sessionId ?? null;
  }

  /** What a session announced and never called, refused in its own prompt say, vouches for nothing once its turn is over. */
  private unplanned(sessionId: string): void {
    for (const [key, c] of this.planning) if (c.sessionId === sessionId) this.planning.delete(key);
  }

  /**
   * An outside session in a project repository changes code only on a ticket it claimed, or on the person's word
   * (work_without_ticket): an edit or a commit before either is refused, with the two ways on. A session Tomrade
   * started has its ticket; a file outside the folder the agent runs in (scratch, a home config) is not this
   * repository's code.
   */
  private ticketGate(session: SessionView, p: HookPayload): string | null {
    if (session.threadId !== null || session.itemIds.length || session.withoutTicket || !session.repoId) return null;
    const command = shellCommand(p);
    if (!(p.tool_name && WRITE_TOOL.test(p.tool_name)) && !(command && GIT_WRITE.test(command))) return null;
    const target = fileOf(p.tool_input);
    const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : session.cwd;
    const roots = [cwd, session.worktree].filter((root): root is string => !!root).map((root) => path.resolve(root));
    if (target && path.isAbsolute(target) && roots.length && !roots.some((root) => within(path.resolve(target), root))) return null;
    return noTicketText(this.standing(session, p));
  }

  /** Where an outside session stands, read only when there is something to say: the folder, its branch, the ticket the branch names. */
  private standing(session: SessionView, p: HookPayload): Standing {
    const cwd = typeof p.cwd === "string" && p.cwd ? p.cwd : session.cwd;
    const branch = cwd ? branchAt(cwd) : null;
    const prefix = this.options.prefixOf?.(session.projectId);
    const number = branch && prefix ? parseBranch(branch, prefix) : null;
    return { repo: path.basename(cwd ?? "") || "this repository", branch, key: number === null ? null : `${prefix}-${number}` };
  }

  /**
   * Whose hooks announced a claim of this ticket, by its key or as the call `named` it: the connection's own
   * conversation (`preferred`) first, then a session in its place, of this project before another's, then the latest.
   * Another project's counts by the ticket's full key alone. One from aside may be older, unless the connection is known for another's; a session in its place that announced it
   * since is likelier. It stands until `claimed` uses it up.
   *
   * `known`: the conversation the call itself says it is of (see `conversationOf`), and then nobody else's. With null,
   * only one whose hook gave the call no id. `overMcp`: a command's announcement is not of this call. `shell`: see
   * `shellOf`; with one, an announcement made longer ago goes before it too. `sure` when the call said so, or came as
   * soon as it was announced.
   */
  claimer(projectId: string, key: string, named: string, preferred: readonly string[] = [], known?: string | null, overMcp = false, shell: string | null = null): (Announcer & { slot: string | null; sure: boolean }) | null {
    const keys = [key, named].map((k) => k.trim().toUpperCase());
    const place = (c: Announcer) => (c.aside ? 0 : c.projectId === projectId ? 2 : 1);
    const heard = [...this.claiming].map(([slot, c]) => ({ ...c, slot, age: Date.now() - c.at, ours: preferred.includes(c.sessionId) || (!!c.aside && preferred.includes(c.aside)) }))
      .filter((c) => c.age <= EDIT_HEARD_MS && (!c.project || c.project === projectId) && (known || ((known !== null || c.via === "tool") && (!overMcp || c.via !== "command"))) && (place(c) === 1 && c.project !== projectId ? c.key === keys[0] : keys.includes(c.key)))
      .sort((a, b) => Number(b.ours) - Number(a.ours) || place(b) - place(a) || b.at - a.at);
    if (known) return { ...(heard.find((c) => this.idOf(c) === known) ?? { projectId: "", sessionId: known, aside: known, slot: null }), sure: true };
    const best = heard.find((c) => c.age <= CLAIM_HEARD_MS || (c.aside && (c.ours || !preferred.length)));
    const chosen = (best?.aside && !best.ours ? heard.find((c) => !c.aside && c.at > best.at) : null) ?? best;
    const who = chosen ?? (shell ? (heard.find((c) => this.idOf(c) === shell) ?? heard[0]) : null);
    if (who) return { ...who, sure: who.age <= CLAIM_HEARD_MS || (!!shell && this.idOf(who) === shell) };
    return shell ? { projectId: "", sessionId: shell, aside: shell, slot: null, sure: true } : null;
  }

  /** The claim an announcement was of is made, or refused for another's: so is any its conversation announced by another spelling of the key. */
  claimed(slot: string, key: string, named: string): void {
    const [who] = slot.split("\0");
    for (const k of [key, named, key.split("-").pop()!]) this.claiming.delete(`${who}\0${k.trim().toUpperCase()}`);
  }

  /** A hook fired in the agent's process: what it says about the session, and Tomrade's answer as the agent reads it. */
  event(projectId: string, sessionId: string, payload: unknown): Record<string, unknown> {
    const p = (payload ?? {}) as HookPayload;
    return hookReply(p.hook_event_name ?? "", this.observe(projectId, sessionId, p));
  }

  /**
   * The same, with plugins asked as well (`agent/cli-hook`). Their answer reaches the
   * agent when it can answer: a session Tomrade started (`replies`), by an agent that
   * acts on this event. A connected repository's hooks for a session that also reports
   * through its token are left to that token.
   */
  async hook(projectId: string, sessionId: string, payload: unknown, replies: boolean): Promise<Record<string, unknown>> {
    const p = (payload ?? {}) as HookPayload;
    const name = p.hook_event_name ?? "";
    const event = cliHookEvent(name);
    const turn = event === "prompt" || event === "pre-tool" || event === "stop" || event === "session-end" ? event : null;
    // A turn's ends are read from the post that tells the session's story: not herdr's, not dsh's bridge, not a repository's hooks doubling a token's.
    const told = turn && !p.herdr && p.tomrade_source !== "dsh-hooks" && (replies || !this.live.has(sessionId)) ? this.store.session(projectId, sessionId) : null;
    if (turn && told) await this.options.onBoundary?.(told, turn, typeof p.cwd === "string" ? p.cwd : told.cwd);
    // dsh's bridge carries answers only; its reporter has told the session's story already.
    const own = p.tomrade_source === "dsh-hooks" ? {} : this.observe(projectId, sessionId, p);
    const bridged = !!event && BRIDGED_BY_DSH.has(event);
    const skip = !event || p.herdr || (!replies && this.live.has(sessionId)) || (p.tomrade_source === "dsh-report" && bridged);
    const session = skip ? null : this.store.session(projectId, sessionId);
    if (!event || !session) return hookReply(name, own);
    const ticketId = session.itemIds[0];
    const ticket = ticketId ? (contract(this.ctx, "items")?.get(projectId, ticketId)?.key ?? null) : null;
    const answerable = replies && CLI_HOOK_COVERAGE[event].answers.includes(session.agent);
    const call = cliHookCall(event, p as Record<string, unknown>, { agent: session.agent, answerable, projectId, sessionId, ticket });
    let answer: CliHookAnswer | undefined;
    try {
      answer = (await this.ctx.serial("agent/cli-hook", call)) ?? undefined;
    } catch (error) {
      this.ctx.logger("code-link").warn(`agent/cli-hook: ${errorMessage(error)}`);
    }
    return hookReply(name, answerable ? mergeAnswers(own, answer) : own);
  }

  /** What a hook says about the session, recorded; and what Tomrade itself answers the agent. */
  /**
   * What keeps a conversation findable once it ends: its folder, its transcript, that it was spoken to, and its title —
   * the agent's own (its transcript), else the one it set on its herdr pane, else the first thing it was asked.
   */
  private remember(projectId: string, session: SessionView, p: HookPayload): void {
    const patch: { cwd?: string; transcript?: string; prompted?: boolean; title?: string } = {};
    if (typeof p.cwd === "string" && p.cwd && p.cwd !== session.cwd) patch.cwd = p.cwd;
    if (typeof p.transcript_path === "string" && p.transcript_path && p.transcript_path !== session.transcript) patch.transcript = p.transcript_path;
    // An agent that names its conversation itself is the best source there is — unless it only says its own name.
    const said = typeof p.title === "string" ? p.title.trim() : "";
    const named = said && !AGENT_NAME_TITLE.test(said) ? said : null;
    if (named && named !== session.title) patch.title = named;
    if (p.hook_event_name === "UserPromptSubmit") {
      if (!session.prompted) {
        patch.prompted = true;
        if (typeof p.prompt === "string") this.options.onFirstPrompt?.(session, p.prompt);
      }
      const first = !session.title && !patch.title ? promptTitle(p.prompt) : null;
      if (first) patch.title = first;
    }
    const ending = p.hook_event_name === "Stop" || p.hook_event_name === "SessionEnd";
    const transcript = patch.transcript ?? session.transcript;
    const own = !named && ending && transcript ? (recordOf(this.ctx, session.agent)?.title?.(transcript) ?? null) : null;
    if (own && own !== session.title) patch.title = own;
    if (Object.keys(patch).length) this.store.patchSession(projectId, session.id, patch);
    // No title of the agent's own: the one it set on its pane, while herdr still has it.
    if (ending && !named && !own && session.herdrPane) {
      const pane = session.herdrPane;
      void this.options.panes
        ?.info(pane)
        .then((info) => {
          const now = this.store.session(projectId, session.id);
          // An agent's own name on its pane says nothing about the conversation.
          if (info?.agent && info.title && !AGENT_NAME_TITLE.test(info.title) && now && now.title !== info.title) this.store.patchSession(projectId, session.id, { title: info.title });
        })
        .catch(() => undefined);
    }
  }

  /** Whether herdr said this pane closed: a hook naming it speaks from a process that outlived its pane. */
  paneClosed(pane: string | null): boolean {
    return !!pane && this.closedPanes.has(pane);
  }

  private observe(projectId: string, sessionId: string, p: HookPayload): CliHookAnswer {
    const session = this.store.session(projectId, sessionId);
    if (!session) return {};
    // Ended already: another word of its end changes nothing — no write, no notice, no line in the log.
    if (p.hook_event_name === "SessionEnd" && session.state === "ended") {
      if (!p.herdr) this.remember(projectId, session, p);
      return {};
    }
    // herdr reads the screen; a hook that spoke a moment ago knows better. The pane closing is the end whatever was said.
    if (p.herdr) {
      if (p.hook_event_name !== "SessionEnd" && Date.now() - (this.heardAt.get(sessionId) ?? 0) < HERDR_YIELD_MS) return {};
    } else this.heardAt.set(sessionId, Date.now());
    const named = typeof p.herdr_pane === "string" ? p.herdr_pane.trim() : "";
    if (p.herdr && p.hook_event_name === "SessionEnd" && named) this.closedPanes.add(named);
    // A hook naming a pane herdr closed runs somewhere else now: the session goes on without a pane.
    const stale = !p.herdr && this.closedPanes.has(named);
    if (stale) this.recheckPane(projectId, sessionId, named);
    const pane = stale ? "" : named;
    if (stale && session.herdrPane === named) this.store.patchSession(projectId, sessionId, { herdrPane: null });
    if (p.hook_event_name === "SessionEnd" && this.goesOn(projectId, session, pane)) return {};
    if (pane && !p.herdr) {
      const heard = this.panes.get(sessionId) ?? new Set<string>();
      heard.delete(pane);
      this.panes.set(sessionId, heard.add(pane));
    }
    const patch: Parameters<Sessions["touch"]>[2] = {};
    if (typeof p.session_id === "string" && p.session_id) patch.externalId = p.session_id;
    if (pane && !p.herdr) patch.herdrPane = pane;
    else if (p.herdr && named) patch.herdrPane = named;
    if (typeof p.terminal === "string" && p.terminal.trim() && p.terminal.trim() !== session.terminal) patch.terminal = p.terminal.trim().slice(0, 64);
    if (!p.herdr) this.remember(projectId, session, p);
    const command = bashCommand(p);
    if (p.hook_event_name === "PreToolUse" && session.blocked === "credentials" && BLOCKED_COMMAND.test(command)) {
      this.touch(projectId, sessionId, { ...patch, state: "error", activity: null });
      const detail = session.summary?.replace(/^cannot reach origin from this worktree:\s*/, "") || "credential failure";
      return { deny: credentialStopText(detail) };
    }
    const failedOutput = p.hook_event_name === "PostToolUseFailure" ? p.tool_error ?? "" : p.hook_event_name === "PostToolUse" && showsNonzeroExit(p.tool_output) ? outputText(p.tool_output) : "";
    if (command && REMOTE_COMMAND.test(command) && classifyRemoteFailure(failedOutput) === "credentials") {
      const said = this.blockCredentials(projectId, sessionId, failedOutput, { ...(patch.externalId ? { externalId: patch.externalId } : {}), tool: true }).additionalContext;
      return typeof said === "string" ? { context: said } : {};
    }
    if (command && MERGE_COMMAND.test(command) && MERGE_CONFLICT.test(failedOutput)) return { context: CONFLICT_TEXT };
    if (command && MERGE_COMMAND.test(command) && MERGE_REFUSED.test(failedOutput)) {
      this.blockMerge(projectId, sessionId, failedOutput, { ...(patch.externalId ? { externalId: patch.externalId } : {}), tool: true });
      return { context: "Tomrade: the merge was refused and the person has been handed it. Do not try to merge another way — stop here." };
    }
    let moment: SessionMoment | null = null;
    let deny: string | null = null;
    let context: string | null = null;
    switch (p.hook_event_name) {
      case "SessionStart":
      case "UserPromptSubmit":
        Object.assign(patch, { state: "running", activity: null });
        // the person went on by hand: a limit it waited for is no longer anyone's to announce
        if (session.threadId) this.ctx.get("agent")?.unpark(projectId, session.threadId);
        if (p.hook_event_name === "SessionStart" && session.threadId === null) {
          const free = session.repoId && !session.itemIds.length && !session.withoutTicket;
          context = [...(free ? [openingText(this.standing(session, p))] : []), ...(this.options.opening?.(session) ?? [])].join("\n\n") || null;
        }
        if (p.hook_event_name === "UserPromptSubmit" && session.threadId === null && !p.herdr) context = this.promptNotes(session);
        break;
      case "PreToolUse":
        Object.assign(patch, { state: "running", activity: p.tool_name ? describeTool(p.tool_name, p.tool_input) : null });
        this.hearClaims({ projectId, sessionId }, p);
        this.hearTickets({ projectId, sessionId }, p);
        if (p.tool_name && PLAN_TOOL.test(p.tool_name)) {
          const input = canonical(p.tool_input ?? {});
          this.planning.set(`${sessionId}\0${input}`, { sessionId, projectId, input, at: Date.now() });
        }
        deny = this.ticketGate(session, p);
        break;
      case "PostToolUse":
        Object.assign(patch, { state: "running", tool: true, activity: null });
        break;
      case "PostToolUseFailure":
        Object.assign(patch, { state: "running", tool: true, activity: null, failedTool: p.tool_name?.trim() ?? "" });
        break;
      case "PermissionRequest":
        // herdr's read of a blocked pane names no tool: what a hook said of the same ask (a question too) stays
        Object.assign(patch, { state: "waiting", activity: null, ask: p.tool_name ? permissionAsk(p.tool_name, p.tool_input) : session.ask ?? permissionAsk(null, undefined) });
        break;
      case "Notification":
        if (p.notification_type === "permission_prompt") Object.assign(patch, { state: "waiting", activity: null, ask: session.ask ?? permissionAsk(null, undefined) });
        else if (p.notification_type === "idle_prompt") Object.assign(patch, { state: "waiting", activity: null });
        else if (p.notification_type === "agent_needs_input" || p.notification_type === "elicitation_dialog") Object.assign(patch, { state: "waiting", activity: null, ask: questionAsk() });
        break;
      case "Stop": {
        const said = firstLine(p.last_assistant_message, 200);
        Object.assign(patch, { state: "waiting", activity: null, ...(said ? { summary: said } : {}) });
        if (p.last_assistant_message?.trim()) moment = { kind: "said", text: p.last_assistant_message.trim().slice(0, 600) };
        break;
      }
      case "StopFailure": {
        const kind = p.error ?? p.error_type;
        const detail = p.error_details ?? p.error_message ?? p.last_assistant_message;
        const why = [kind, firstLine(detail, 160)].filter(Boolean).join(" — ");
        const limited = kind === "rate_limit" || looksRateLimited(detail) ? this.options.onLimit?.(session, resetTime(detail)) : undefined;
        Object.assign(patch, { state: "error", activity: null, summary: limited ?? `stopped: ${why || "unknown error"}` });
        moment = { kind: "failed", text: limited ?? (why || "unknown error") };
        break;
      }
      case "SessionEnd":
        Object.assign(patch, { state: "ended", activity: null, endedAt: Date.now() });
        moment = { kind: "ended", text: p.reason ?? "" };
        this.said(session, `ended: ${p.herdr ? "herdr" : "its hook"} said ${p.reason ?? "SessionEnd"}${pane ? ` in pane ${pane}` : ""}`);
        break;
      default:
        break;
    }
    if (session.blocked && patch.state !== "ended") {
      patch.state = "error";
      delete patch.summary;
    }
    if (["UserPromptSubmit", "Stop", "StopFailure", "SessionEnd"].includes(p.hook_event_name ?? "")) this.unplanned(sessionId);
    const turned = patch.state === "waiting" && !!patch.ask && !(session.state === "waiting" && sameAsk(session.ask, patch.ask));
    this.touch(projectId, sessionId, patch);
    if (turned) this.options.onWaiting?.(this.store.session(projectId, sessionId) ?? session, patch.ask!);
    if (moment) this.options.onMoment?.(this.store.session(projectId, sessionId) ?? session, moment);
    if (patch.state === "ended") {
      this.release(sessionId);
      this.panes.delete(sessionId);
      this.told.delete(sessionId);
      this.noted.delete(sessionId);
      const ended = this.store.session(projectId, sessionId);
      if (ended) this.options.onEnded?.(ended);
      if (ended) this.options.onEnd?.(ended);
    }
    const told = deny || p.herdr ? undefined : this.toldNow(sessionId, p.hook_event_name);
    if (told) context = context ? `${context}\n\n${told}` : told;
    return deny ? { deny } : context ? { context } : {};
  }

  /** Something for the session's agent from the person's side, said with its next answer that can carry words. */
  tell(sessionId: string, text: string): void {
    this.told.set(sessionId, text);
  }

  /** What plugins have for the agent of a session the person drives, beside their prompt: each note once a session. */
  private promptNotes(session: SessionView): string | null {
    // These drop what a prompt's hook answers; the MCP instructions tell them what a note would.
    if (["cursor", "opencode", "pi"].includes(session.agent)) return null;
    const heard = this.noted.get(session.id) ?? new Set<string>();
    const fresh = (this.options.promptNotes?.(session) ?? []).filter((note) => !heard.has(note.key));
    if (!fresh.length) return null;
    for (const note of fresh) heard.add(note.key);
    this.noted.set(session.id, heard);
    return fresh.map((note) => note.text).join("\n\n");
  }

  /** What waits to be told, used up by an event whose answer carries context (a start, a prompt, after a tool). */
  private toldNow(sessionId: string, event: string | undefined): string | undefined {
    const text = this.told.get(sessionId);
    if (!text || !["SessionStart", "UserPromptSubmit", "PostToolUse", "PostToolUseFailure"].includes(event ?? "")) return undefined;
    this.told.delete(sessionId);
    return text;
  }

  /**
   * One conversation can run in two processes at once (`claude --continue` in another pane). One ending in a pane
   * while the session's hooks also spoke from another leaves the session to that one, as long as herdr still has it.
   */
  private goesOn(projectId: string, session: SessionView, pane: string): boolean {
    const heard = this.panes.get(session.id);
    if (!pane || !heard) return false;
    heard.delete(pane);
    const other = [...heard].at(-1);
    if (!other) return false;
    if (session.herdrPane !== other) this.store.patchSession(projectId, session.id, { herdrPane: other });
    this.said(session, `goes on in pane ${other}: another process of its conversation ended in ${pane}`);
    void this.options.panes
      ?.alive(other)
      .then((alive) => {
        if (alive !== false || !this.panes.get(session.id)?.has(other)) return;
        this.panes.delete(session.id);
        this.end(projectId, session.id, "ended", false, `pane ${other} is gone too`);
      })
      .catch(() => undefined);
    return true;
  }

  /**
   * A closed pane a hook still names may be open again: herdr numbers panes afresh after its server restarts. Asked
   * now and then; once herdr has it, it is forgotten as closed and the session takes it back.
   */
  private recheckPane(projectId: string, sessionId: string, pane: string): void {
    const now = Date.now();
    if (now - (this.paneRechecked.get(pane) ?? 0) < PANE_RECHECK_MS) return;
    this.paneRechecked.set(pane, now);
    void this.options.panes
      ?.alive(pane)
      .then((alive) => {
        if (alive !== true) return;
        this.closedPanes.delete(pane);
        this.paneRechecked.delete(pane);
        const current = this.store.session(projectId, sessionId);
        if (current && current.state !== "ended" && current.state !== "lost" && !current.herdrPane) this.touch(projectId, sessionId, { herdrPane: pane });
      })
      .catch(() => undefined);
  }

  /** Why a session's life changed, in the log: the trail when a session ends that should not have. */
  private said(session: SessionView, what: string): void {
    this.ctx.logger("code-link").info(`session ${session.id} (${session.agent}${session.externalId ? ` ${session.externalId}` : ""}) ${what}`);
  }

  /** Any sign of life, with what it says about the session. */
  touch(projectId: string, sessionId: string, patch: { state?: SessionState; externalId?: string; herdrPane?: string; terminal?: string; endedAt?: number; tool?: boolean; summary?: string; activity?: string | null; failedTool?: string; ask?: SessionAsk | null; blocked?: SessionBlock | null } = {}): void {
    const session = this.store.session(projectId, sessionId);
    if (!session) return;
    const now = Date.now();
    // An ended session stays ended; a late hook does not resurrect it.
    const blocked = patch.blocked === undefined ? session.blocked : patch.blocked;
    const requestedState = blocked && patch.state !== "ended" ? "error" : patch.state;
    const state = session.state === "ended" && requestedState !== "ended" ? undefined : requestedState;
    // Turning to the person with something to answer counts as asking once; the same ask repeated by another hook does not.
    const asks = patch.state === "waiting" && !!patch.ask && !(session.state === "waiting" && sameAsk(session.ask, patch.ask));
    // An ask lasts until the session moves on: any other word of where it stands takes it down.
    const ask = patch.ask !== undefined ? patch.ask : patch.state !== undefined || patch.activity !== undefined ? null : undefined;
    this.store.patchSession(projectId, sessionId, {
      lastEventAt: now,
      ...(patch.tool ? { lastToolAt: now } : {}),
      ...(state ? { state } : {}),
      ...(asks ? { asked: session.asked + 1 } : {}),
      ...(patch.externalId ? { externalId: patch.externalId } : {}),
      ...(patch.herdrPane ? { herdrPane: patch.herdrPane } : {}),
      ...(patch.terminal ? { terminal: patch.terminal } : {}),
      ...(patch.endedAt ? { endedAt: patch.endedAt } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.activity !== undefined ? { activity: patch.activity } : {}),
      ...(patch.failedTool !== undefined ? { failedTool: patch.failedTool } : {}),
      ...(ask !== undefined ? { ask } : {}),
      ...(patch.blocked !== undefined ? { blocked: patch.blocked } : {})
    });
    const moved = (!!state && state !== session.state) || asks || (ask !== undefined && (ask === null ? session.ask !== null : !sameAsk(ask, session.ask))) || (patch.blocked !== undefined && patch.blocked !== session.blocked) || (!!patch.herdrPane && patch.herdrPane !== session.herdrPane) || (!!patch.terminal && patch.terminal !== session.terminal);
    this.options.onChange(projectId, moved ? "moved" : "doing");
    if (patch.herdrPane && patch.herdrPane !== session.herdrPane) this.leavePane(sessionId, patch.herdrPane, patch.externalId ?? session.externalId);
  }

  /**
   * A pane runs one agent at a time: another conversation there now means the one before left it without its end
   * being heard, so its sessions end as that end would have ended them.
   */
  private leavePane(sessionId: string, pane: string, conversation: string | null): void {
    if (!conversation) return;
    for (const projectId of this.ctx.db.openIds()) {
      for (const s of this.store.sessions(projectId, { live: true })) {
        if (s.id === sessionId || s.herdrPane !== pane || !s.externalId || s.externalId === conversation || s.state === "lost") continue;
        this.end(projectId, s.id, "ended", false, `pane ${pane} now runs conversation ${conversation}`);
      }
    }
  }

  /** `quiet` skips the follow-up rescan, for sessions closed because their tickets are already done; `why` goes to the log. */
  end(projectId: string, sessionId: string, state: "ended" | "lost" = "ended", quiet = false, why = "code link ended it"): void {
    const session = this.store.session(projectId, sessionId);
    if (!session || session.state === "ended") return;
    this.store.patchSession(projectId, sessionId, { state, endedAt: Date.now(), activity: null, ask: null });
    this.said(session, `${state}: ${why}`);
    this.release(sessionId);
    this.panes.delete(sessionId);
    this.options.onChange(projectId, "moved");
    if (state === "ended") this.options.onEnded?.(this.store.session(projectId, sessionId)!);
    if (state === "ended" && !quiet) this.options.onEnd?.(this.store.session(projectId, sessionId)!);
  }

  /** The process Tomrade launched for the session: gone once its script said it ended, else whether the pid it left still answers. */
  private processAlive(sessionId: string): boolean | null {
    if (fs.existsSync(path.join(this.options.dirOf(sessionId), EXITED_FILE))) return false;
    const file = path.join(this.options.dirOf(sessionId), "pid");
    let pid: number;
    try {
      pid = Number(fs.readFileSync(file, "utf8").trim());
    } catch {
      return null;
    }
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "EPERM" ? true : false;
    }
  }

  /**
   * Whether the agent of a terminal session may be there still, whatever its row says: a row ends with its ticket, or at
   * a word of the agent's own, and the process goes on. One somebody else started is known by its row alone.
   */
  isThere(s: SessionView, now = Date.now()): boolean {
    if (s.mode !== "terminal") return false;
    const alive = this.processAlive(s.id);
    if (alive !== null) return alive && !this.isReused(s.id);
    if (s.state === "ended" || s.state === "lost") return false;
    const written = writtenAt(path.join(this.options.dirOf(s.id), RUN_SCRIPT));
    // Long after its script was written and never begun: its terminal did not open.
    return written === null || now - written < START_WITHIN_MS;
  }

  /** Whether the pid a session left is another process's by now, as after a power cut: that one began after it was written. */
  private isReused(sessionId: string): boolean {
    const file = path.join(this.options.dirOf(sessionId), "pid");
    const written = writtenAt(file);
    if (written === null || process.platform === "win32") return false;
    try {
      const began = Date.parse(execFileSync("ps", ["-o", "lstart=", "-p", fs.readFileSync(file, "utf8").trim()], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" } }).trim());
      return began > written + 2_000;
    } catch {
      return false;
    }
  }

  /**
   * A terminal session whose launched process exited ends now rather than at the next sweep: its agent left the pane
   * for the shell (at a folder's trust, say) with no hook to tell. True when it ended. The pane stays; its closing is
   * herdr's to tell (TOM-765).
   */
  endIfExited(projectId: string, sessionId: string): boolean {
    const s = this.store.session(projectId, sessionId);
    if (!s || s.mode !== "terminal" || s.state === "ended" || s.state === "lost" || this.processAlive(s.id) !== false) return false;
    const ended = this.closeExited(projectId, s, Date.now());
    this.options.onChange(projectId, "moved");
    this.options.onEnded?.(ended);
    this.options.onEnd?.(ended);
    return true;
  }

  private closeExited(projectId: string, s: SessionView, now: number): SessionView {
    this.store.patchSession(projectId, s.id, { state: "ended", endedAt: now, activity: null, ask: null });
    this.said(s, "ended: the process Tomrade launched exited");
    this.release(s.id);
    this.options.onMoment?.(this.store.session(projectId, s.id)!, { kind: "ended", text: "process exited" });
    return this.store.session(projectId, s.id)!;
  }

  /**
   * The clock's verdict on quiet sessions — idle after a while, over after a
   * long while — and the process's: a terminal Tomrade launched whose pid is
   * gone ended, however it ended, hook or no hook.
   */
  sweep(projectId: string, now = Date.now()): void {
    let changed = false;
    const ended: SessionView[] = [];
    for (const s of this.store.sessions(projectId, { live: true })) {
      if (s.state === "lost") continue;
      if (s.mode === "terminal" && this.processAlive(s.id) === false) {
        ended.push(this.closeExited(projectId, s, now));
        changed = true;
        continue;
      }
      const quiet = now - (s.lastEventAt ?? s.startedAt);
      // Silence means the hooks stopped reaching us while it ran; a session waiting for
      // the person stays waiting however long they are away (a dead process ends it above).
      if (s.state === "running" && quiet >= IDLE_AFTER_MS) {
        this.store.patchSession(projectId, s.id, { state: "idle" });
        changed = true;
      } else if (s.state === "idle" && s.mode === "terminal" && quiet >= END_AFTER_MS && this.processAlive(s.id) === false) {
        this.store.patchSession(projectId, s.id, { state: "ended", endedAt: now, activity: null });
        this.said(s, "ended: quiet, and the process Tomrade launched is gone");
        this.release(s.id);
        ended.push(this.store.session(projectId, s.id)!);
        changed = true;
      }
    }
    if (changed) this.options.onChange(projectId, "moved");
    for (const session of ended) {
      this.options.onEnded?.(session);
      this.options.onEnd?.(session);
    }
  }

  /** After a restart no headless process is left; the row says so, and the ticket still offers Continue. */
  reconcile(projectId: string): void {
    let changed = false;
    for (const s of this.store.sessions(projectId)) {
      if (s.mode === "headless" && s.state !== "ended" && s.state !== "lost") {
        this.store.patchSession(projectId, s.id, { state: "lost", activity: null });
        changed = true;
        continue;
      }
      // The app may restart while the terminal wrapper (and its agent) keeps
      // running. Preserve that session so a startup scan cannot call its
      // ticket merged merely because the old process lost its in-memory hook.
      if (s.mode === "terminal" && s.state === "ended" && this.processAlive(s.id) === true) {
        this.store.patchSession(projectId, s.id, { state: "running", endedAt: null });
        changed = true;
      }
    }
    if (changed) this.options.onChange(projectId, "moved");
  }
}

/** Plain JSON from JSON with comments and trailing commas, as Gemini CLI and OpenCode read their settings. */
export function stripJsonComments(text: string): string {
  const out: string[] = [];
  // Where in `out` a comma stands that only blanks have followed so far.
  let comma = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out.push(text.slice(start, i + 1));
      comma = -1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out.push("\n");
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2);
      if (i < 0) break;
      i++;
    } else {
      if ((c === "}" || c === "]") && comma >= 0) out[comma] = "";
      if (c === ",") comma = out.length;
      else if (c.trim()) comma = -1;
      out.push(c);
    }
  }
  return out.join("");
}

/**
 * A Gemini CLI home for one terminal session. Gemini 0.64 skips a system
 * defaults file that root does not own, so the session's server goes into
 * user settings instead: a copy of the person's own with the server added,
 * and with `eventUrl` the hooks that report the session there after their
 * own. Every other entry of their ~/.gemini (sign-in, extensions, history,
 * trust) is linked, so the session reads and writes those as always. A file
 * Gemini replaces whole stays in the copy: a settings change made during the
 * session, and its project list, whose folders it finds again by their marker.
 */
export function writeGeminiHome(home: string, add: { servers: Record<string, unknown>; eventUrl?: string }, source = path.join(process.env.GEMINI_CLI_HOME || os.homedir(), ".gemini")): void {
  const own = path.join(home, ".gemini");
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(own, { recursive: true });
  const link = (target: string, at: string) => {
    try {
      fs.symlinkSync(target, at, process.platform === "win32" && fs.statSync(target).isDirectory() ? "junction" : undefined);
    } catch {
      // Windows without the right to make file links: a copy still signs the session in.
      try { if (fs.statSync(target).isFile()) fs.copyFileSync(target, at); } catch { /* a link to nothing is left out */ }
    }
  };
  let settings: Record<string, unknown> = {};
  for (const name of fs.existsSync(source) ? fs.readdirSync(source) : []) {
    if (name !== "settings.json") link(path.join(source, name), path.join(own, name));
  }
  try {
    const parsed = JSON.parse(stripJsonComments(fs.readFileSync(path.join(source, "settings.json"), "utf8"))) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) settings = parsed as Record<string, unknown>;
  } catch {
    // None, or one Gemini could not read either: the session starts from the server alone.
  }
  // Gemini looks for ~/.env last, under the home it was given.
  const dotenv = path.join(path.dirname(source), ".env");
  if (fs.existsSync(dotenv)) link(dotenv, path.join(home, ".env"));
  const mcpServers = { ...((settings.mcpServers as Record<string, unknown> | undefined) ?? {}), ...add.servers };
  fs.writeFileSync(path.join(own, "settings.json"), JSON.stringify({ ...settings, mcpServers, ...(add.eventUrl ? { hooks: geminiHooks(add.eventUrl, settings.hooks) } : {}) }, null, 2));
}

/**
 * Claude Code settings that make every lifecycle event a POST to Tomrade. Loaded with `--settings`, so the repository is left alone.
 * The command is the committed hooks' own, so it runs in the same shells, Windows' included; Tomrade's answer is left for the agent.
 */
export function hooksSettings(eventUrl: string): Record<string, unknown> {
  const post = { type: "command", command: hookCommand(eventUrl, undefined, { reply: true, seconds: 5 }) };
  const hooks: Record<string, unknown> = {};
  for (const event of HOOK_EVENTS) hooks[event] = [{ hooks: [post] }];
  return { hooks };
}

/**
 * The hooks DeepSeek Harness's own Claude Code bridge runs in a session Tomrade
 * started: the events it can answer, posted with Tomrade's answer read back, so
 * plugins' hooks reach dsh as they reach Claude Code. They carry answers only —
 * the reporter still tells the session's story.
 */
export function dshHooksSettings(eventUrl: string): Record<string, unknown> {
  const post = { type: "command", command: hookCommand(eventUrl, undefined, { reply: true, seconds: 5, source: "dsh-hooks" }) };
  return { hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"].map((event) => [event, [{ hooks: [post] }]])) };
}

/**
 * Pi has neither an MCP flag nor command hooks, so its terminal session loads
 * this extension instead: it registers Tomrade's server for the session and
 * posts the same events Claude's hooks do, under Claude's tool names, so the
 * session reads alike. A deny or extra context in the reply is honoured.
 */
export function piExtension(mcpUrl: string, token: string, eventUrl: string): string {
  const server = { url: mcpUrl, headers: { "X-Tomrade-Run": token }, exposure: "direct", timeout: 600 };
  return `const server = ${JSON.stringify(server)};
const eventUrl = ${JSON.stringify(eventUrl)};
const names = { bash: "Bash", read: "Read", edit: "Edit", write: "Write", grep: "Grep", find: "Glob", ls: "LS" };
const textOf = (content) => (content ?? []).filter((part) => part.type === "text").map((part) => part.text).join("\\n");
const pane = { ...(process.env.HERDR_PANE_ID ? { herdr_pane: process.env.HERDR_PANE_ID } : {}), ...(process.env.TERM_PROGRAM || process.env.WT_SESSION ? { terminal: process.env.TERM_PROGRAM || "WindowsTerminal" } : {}) };
const titleOf = (ctx) => {
  const manager = ctx?.sessionManager;
  const title = manager?.getSessionName?.() ?? manager?.getSessionTitle?.() ?? manager?.getTitle?.();
  return typeof title === "string" && title.trim() ? title : undefined;
};
const promptOf = (event, ctx) => {
  const direct = event?.prompt ?? event?.message;
  if (typeof direct === "string" && direct.trim()) return direct;
  const messages = event?.messages ?? ctx?.sessionManager?.getMessages?.() ?? [];
  const last = [...messages].reverse().find((message) => message?.role === "user");
  const text = typeof last?.content === "string" ? last.content : textOf(last?.content);
  return typeof text === "string" && text.trim() ? text : undefined;
};

export default function (pi) {
  pi.registerMcpServer("tomrade", server);
  let sessionId;
  let cwd;
  const post = (payload) => fetch(eventUrl, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session_id: sessionId, cwd, ...pane, ...payload }), signal: AbortSignal.timeout(5000) })
    .then((response) => response.json()).catch(() => ({}));
  pi.on("session_start", async (_event, ctx) => {
    sessionId = ctx.sessionManager.getSessionId();
    cwd = ctx.cwd;
    const title = titleOf(ctx);
    await post({ hook_event_name: "SessionStart", ...(title ? { title } : {}) });
  });
  pi.on("agent_start", (event, ctx) => {
    const prompt = promptOf(event, ctx);
    const title = titleOf(ctx);
    void post({ hook_event_name: "UserPromptSubmit", ...(prompt ? { prompt } : {}), ...(title ? { title } : {}) });
  });
  pi.on("tool_call", async (event) => {
    const reply = await post({ hook_event_name: "PreToolUse", tool_name: names[event.toolName] ?? event.toolName, tool_input: event.input });
    const decision = reply.hookSpecificOutput;
    if (decision?.permissionDecision === "deny") return { block: true, reason: decision.permissionDecisionReason };
  });
  pi.on("tool_result", async (event) => {
    const text = textOf(event.content);
    const reply = await post({ hook_event_name: event.isError ? "PostToolUseFailure" : "PostToolUse", tool_name: names[event.toolName] ?? event.toolName,
      tool_input: event.input, ...(event.isError ? { tool_error: text } : { tool_output: text }) });
    if (reply.additionalContext) return { content: [...event.content, { type: "text", text: reply.additionalContext }] };
  });
  pi.on("agent_end", (event, ctx) => {
    const last = [...event.messages].reverse().find((message) => message.role === "assistant");
    const title = titleOf(ctx);
    if (last?.stopReason === "error") void post({ hook_event_name: "StopFailure", error_message: last.errorMessage, ...(title ? { title } : {}) });
    else if (last) void post({ hook_event_name: "Stop", last_assistant_message: textOf(last.content), ...(title ? { title } : {}) });
  });
  pi.on("session_shutdown", async (event) => {
    if (event.reason === "quit") await post({ hook_event_name: "SessionEnd", reason: "exit" });
  });
}
`;
}

/**
 * DeepSeek Harness takes extra configuration as a `--patch` overlay: this one
 * adds Tomrade's server, with the session's token, for that run alone — and,
 * given a hooks file, dsh's own Claude Code hook bridge running it.
 */
function dshMcpPatch(mcpUrl: string, token: string, hooksFile?: string): string {
  return [
    "- insert:",
    "    - id: tomrade-mcp",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: tomrade",
    "        transport: streamable-http",
    `        url: ${JSON.stringify(mcpUrl)}`,
    "        headers:",
    `          X-Tomrade-Run: ${JSON.stringify(token)}`,
    // Compound tools call a worker model and can outlast the 60s default.
    "        toolCallTimeoutMs: 600000",
    ...(hooksFile ? ["    - id: tomrade-hooks", "      name: '@deepseek-ai/dsh-hooks-claude-code'", "      config:", `        configPath: ${JSON.stringify(hooksFile)}`] : []),
    ""
  ].join("\n");
}

/**
 * DeepSeek Harness has no interactive terminal of its own: a ticket runs as
 * `dsh --profile headless --json`, piped through this script, which prints the
 * run for the person and posts the events Claude's hooks would — the session
 * id first, so Continue can resume it with `--session-id`.
 */
function dshReport(eventUrl: string): string {
  return `import fs from "node:fs";
import readline from "node:readline";
const eventUrl = ${JSON.stringify(eventUrl)};
const names = { bash: "Bash", read: "Read", edit: "Edit", write: "Write", grep: "Grep", glob: "Glob" };
const prompt = process.env.TOMRADE_PROMPT_FILE ? fs.readFileSync(process.env.TOMRADE_PROMPT_FILE, "utf8") : undefined;
let sessionId;
const sent = [];
const pane = { ...(process.env.HERDR_PANE_ID ? { herdr_pane: process.env.HERDR_PANE_ID } : {}), ...(process.env.TERM_PROGRAM || process.env.WT_SESSION ? { terminal: process.env.TERM_PROGRAM || "WindowsTerminal" } : {}) };
const post = (payload) => { sent.push(fetch(eventUrl, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ session_id: sessionId, cwd: process.cwd(), ...pane, ...payload, tomrade_source: "dsh-report" }), signal: AbortSignal.timeout(5000) }).catch(() => {})); };
const brief = (input) => { const text = typeof input === "string" ? input : JSON.stringify(input ?? {}); return text.length > 120 ? text.slice(0, 117) + "..." : text; };
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let event;
  try { event = JSON.parse(line); } catch { console.log(line); return; }
  if (event.type === "session") {
    sessionId = event.sessionId;
    console.log("DeepSeek Harness session " + sessionId);
    post({ hook_event_name: "SessionStart" });
    post({ hook_event_name: "UserPromptSubmit", ...(prompt ? { prompt } : {}) });
  } else if (event.type === "tool_call") {
    console.log("> " + event.tool + " " + brief(event.input?.command ?? event.input));
    post({ hook_event_name: "PreToolUse", tool_name: names[event.tool] ?? event.tool, tool_input: event.input ?? {} });
  } else if (event.type === "tool_result") {
    const failed = event.status !== "completed";
    post({ hook_event_name: failed ? "PostToolUseFailure" : "PostToolUse", tool_name: names[event.tool] ?? event.tool,
      ...(failed ? { tool_error: brief(event.result) } : { tool_output: String(event.result ?? "").slice(0, 2000) }) });
  } else if (event.type === "text") console.log(event.text);
  else if (event.type === "final") post({ hook_event_name: "Stop", last_assistant_message: event.text });
  else if (event.type === "error") {
    console.error(event.message);
    post({ hook_event_name: "StopFailure", error_message: event.message });
  }
});
lines.on("close", async () => {
  await Promise.all(sent);
  post({ hook_event_name: "SessionEnd", reason: "exit" });
  await Promise.all(sent);
});
`;
}
