import type { Caller as MemoryCaller, Standing } from "@tomradex/memory";
import { Remembered } from "./remembered.js";
import { CLI_HOOK_COVERAGE } from "@tomradex/plugin-sdk";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context, Service } from "cordis";
import { z } from "zod";
import type {} from "@tomradex/agent";
import type { Asker, Engine, EngineCapability, RecordRead, RecordUsage, RecordUsageCount, ThreadSummary } from "@tomradex/agent";
import { untilLabel, windowStart } from "@tomradex/agent";
import type {} from "@tomradex/boards";
import type {} from "@tomradex/contributions";
import type {} from "@tomradex/db";
import type {} from "@tomradex/hub";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/items";
import type {} from "@tomradex/mcp";
import type {} from "@tomradex/repos";
import { normalizeRemote } from "@tomradex/repos";
import type {} from "@tomradex/settings";
import type { CallIdentity, ToolCall } from "@tomradex/tools";
import type {} from "@tomradex/write";
import { repoSubfolder, type Item } from "@tomradex/domain";
import { GitFolder, gitRunner, type Git } from "@tomradex/git";
import { readPull, type ForgePull } from "./forge.js";
import { agentsNeedingFiles, type ConnectionView } from "./connection.js";
import { CONNECT_AGENTS, type ConnectFileWriter, type ConnectorAgent, type Connectors } from "./connect.js";
import { RepoConnect, type ConnectMode, type ConnectResult } from "./connect-repo.js";
import { Connections, MCP_AGENT, RESUME_WITHIN_MS } from "./connections.js";
import { contribute } from "./contrib.js";
import { StartDefaultsStore, type StartDefaultsView } from "./defaults.js";
import { FollowOnStore, type FollowOn } from "./follow-ons.js";
import { Claims, type ClaimResult } from "./claim.js";
import { Handoff, type HandoffResult, type HandoffView } from "./handoff.js";
import { HerdrBridge, type HerdrInstall } from "./herdr-bridge.js";
import { SessionPanel, type AnswerResult, type SessionGlance, type SessionPanelView } from "./panel.js";
import type { ChangedFile, ChangeFileOptions, ChangeReviewed, ChangesOptions, ChangesSummary, ChangesView } from "./changes.js";
import { fileInside, findEditor, openInEditor, type EditorOpened } from "./editor.js";
import { Changes } from "./changes-read.js";
import { WORKTREE_SECTION, Worktrees, type LeftBranch, type WorktreeOverview, type WorktreeRemoval, type WorktreeView } from "./worktrees.js";
import { Landing, type MergeCause, type MergeCheckView, type MergeLocalResult, type MergeOptions, type OpenPrResult, type PrChecks, type PrStanding } from "./landing.js";
import { Orientation } from "./orientation.js";
import { SYNC_PROMPT, syncInstructions, syncPrompt, type SyncScope } from "./sync.js";
import { serveTicketCli } from "./ticket-cli.js";
import { githubHttps } from "@tomradex/github";
import { PLAYBOOKS } from "./playbooks.js";
import { classifyRemoteFailure, probeRemote, readRemoteIdentity, type RemoteIdentity } from "./remote.js";
import { AUTHOR, currentLinks, deliveryMerged, GitScan, LANDED_ELSEWHERE, primaryOf, type ScanSummary, type UnlinkedBranch, type UnmergedBranch } from "./scan/absorb.js";
import { Sessions, END_AFTER_MS, endedContext, folderContext, sessionContext, type PromptNote, type SessionChange, type SessionMoment, type Speaker } from "./sessions.js";
import { firstWords, guessable, similarIds, type TicketGuess } from "./guess.js";
import { CODE_WORDS, type CodeWords } from "./words.js";
import { Starter, type GuestChoice, type StartGate, type StartOptions, type StartResult, type StartMode } from "./start.js";
import { ticketTimeline, type TicketTimeline } from "./timeline.js";
import { isMergedPr, scorecardPrs, summarizeScorecard, type Scorecard, type ScorecardPr } from "./scorecard.js";
import { CodeLinkStore, MIGRATIONS, TABLES, type CodeLinkView, type DeliveryView, type ProposalView, type Readiness, type RepoStatePatch, type RepoStateView, type SessionFilter, type SessionView } from "./store.js";
import { readSnapshot, saveSnapshot, snapshotFile } from "./snapshots.js";
import { askLine, doingLine, permissionAsk, questionAsk } from "./ask.js";
import { digestSource } from "./digest.js";
import { Relay } from "./relay.js";
import { Review, type ReviewCursor, type ReviewPage, type ReviewSaid, type ReviewTicket, type ReviewView, type SessionOutcome } from "./review.js";
import { recordOf, resumeCommand } from "./titles.js";
import { AUTO_TERMINAL, TerminalSettings, commandOk, exec, locatedCommand, terminalApps, terminalPath } from "./terminal.js";
import { registerTools } from "./tools.js";
import { type CodeLinkReader, contract, errorMessage, type InboxReader } from "@tomradex/contracts";
import { ghRow, probeGh, type GhStatus } from "./gh.js";
import { tellDeviceSessions } from "./device-activity.js";

export { AUTHOR, deliveryMerged, primaryOf, type ScanSummary, type UnlinkedBranch, type UnmergedBranch } from "./scan/absorb.js";
export { compareUrl, MERGE_COMMAND, rollupChecks, type MergeCause, type MergeCheckView, type MergeLocalResult, type MergeResult, type OpenPrResult, type PrChecks, type PrStanding } from "./landing.js";
export type { ConnectMode, ConnectResult } from "./connect-repo.js";
export { MCP_AGENT } from "./connections.js";
export { lastSaid } from "./herdr-bridge.js";

declare module "cordis" {
  interface Context {
    codeLink: CodeLink;
  }
  interface Events {
    /** Links or sessions of a project changed — for main-process observers; the renderer hears codeLink.changed. `session` is set when only a session changed: "doing" for its activity alone. */
    "codeLink/changed"(projectId: string, session?: SessionChange): void;
    /** A start was remembered: the next one-click Start goes this way. The renderer hears codeLink.startDefaultsChanged. */
    "codeLink/start-defaults"(): void;
    /** From the desktop shell: whether any of the app's windows can be seen. Not heard, everything counts as seen. */
    "desktop/seen"(seen: boolean): void;
    /** Asked: a window inside Tomrade can show this project's herdr sessions. Its plugin answers true. */
    "codeLink/terminal-window"(projectId: string): Promise<boolean | void> | boolean | void;
    /** Asked: show this session's herdr terminal inside Tomrade. True once a window has. */
    "codeLink/show-session"(projectId: string, sessionId: string): Promise<boolean | void> | boolean | void;
    /** Asked: open a new terminal inside Tomrade that takes this ended session's conversation up again. True once a window has. */
    "codeLink/resume-session"(projectId: string, sessionId: string): Promise<boolean | void> | boolean | void;
    /** Asked: which cell of Tomrade's Terminal window shows each session, numbered as the window numbers them; nothing while no window is open. The panel, the session bar and the tray all read this one. */
    "codeLink/session-cells"(projectId: string): Record<string, number> | void;
    /** Asked: whether what this session's pane showed was recorded here. */
    "codeLink/raw-output-there"(projectId: string, sessionId: string): Promise<boolean | void> | boolean | void;
    /** Asked: the recording of what this session's pane showed, to play back; the Terminal window's plugin answers. */
    "codeLink/raw-output"(projectId: string, sessionId: string): Promise<RawOutput | null | void> | RawOutput | null | void;
    /** Asked: a plain terminal in a new cell of this project's Terminal window, opening the window if needed. True once one has. */
    "codeLink/new-terminal"(projectId: string): Promise<boolean | void> | boolean | void;
    /** Asked: the projects whose Terminal window was used, last used first, each with how many cells its window has. */
    "codeLink/terminal-windows"(): { projectId: string; cells: number; usedAt: number }[] | void;
  }
}

/** How long an ended session stays in the session lists, and how many of them do: the rest are the look back's. */
export const RECENT_ENDED_MS = 24 * 60 * 60_000;
export const RECENT_ENDED_MAX = 8;

/** A session as the session lists show it: an ended one with what came of it; a live one with whether its card can answer its prompt. */
export type RecentSession = SessionView & SessionGlance & { outcome: SessionOutcome | null };

/** A recording of a pane's output, as the Terminal window's plugin hands it over to play back elsewhere. */
export interface RawOutput {
  /** In order; those before `at` bring the screen to the stretch's start and are not shown. */
  records: { t: number; w: number; h: number; full: boolean; key: boolean; bytes: Uint8Array }[];
  at: number;
  /** The stretch's own start did not fit: it begins later than the session did. */
  cut: boolean;
  /** The first record paints the whole screen; otherwise the picture fills in as it plays. */
  clean: boolean;
}

/** A ticket's current delivery: its code, primary link first, the session working on it, and what git proposes. */
export interface CodeSummaryView {
  delivery: { sequence: number; state: DeliveryView["state"] } | null;
  links: {
    repo: string;
    branch: string | null;
    ahead: number;
    behind: number;
    prNumber: number | null;
    prUrl: string | null;
    prState: CodeLinkView["prState"];
    mergedSha: string | null;
    lastCommitAt: number | null;
  }[];
  session: (Pick<SessionView, "id" | "mode" | "agent" | "state" | "summary" | "activity" | "blocked" | "threadId" | "worktree"> & { lastEventAt: number }) | null;
  proposals: Pick<ProposalView, "id" | "kind" | "toStatus" | "reason">[];
}

export type RepoPolicyPatch = Pick<RepoStatePatch, "branchTemplate" | "autoDone" | "agentPush" | "agentMerge" | "mergePolicy" | "readiness" | "connectAgents">;

/** Several tickets started headless at once from a conversation, with one configuration — the assistant's own engine, or the one the person picked on the card. */
export interface StartBatchRequest {
  itemIds: string[];
  /** The conversation that asked: where each ticket's delivery is reported back. */
  requestedBy?: string;
  /** Where the sessions run; background sessions unless said. */
  mode?: StartMode;
  engine?: string;
  options?: Record<string, unknown>;
  permissionMode?: string;
  /** What each session is to do first, when that is not the ticket's work as written. */
  task?: string;
  allowBlocked?: boolean;
  /** The person said to merge once delivered: Tomrade merges without asking again. */
  autoMerge?: boolean;
  /** As in `StartOptions`. */
  keep?: boolean;
  guest?: boolean;
  unpaired?: boolean;
  overheard?: boolean;
  asked?: boolean;
  remember?: false;
  /** The card in that conversation that asked for the configuration; it shows the outcome once started. */
  cardId?: string;
}

/** One ticket of a batch start: started, or stopped at a gate with the one thing that clears it. */
export interface StartBatchEntry extends Pick<Extract<StartResult, { ok: false }>, "board" | "repo" | "remote" | "placed" | "cause" | "bootstrapKey"> {
  itemId: string;
  key: string;
  title: string;
  ok: boolean;
  threadId?: string | null;
  branch?: string;
  engine?: string;
  continued?: boolean;
  gate?: StartGate;
  blockers?: string[];
  message?: string;
}

/** The card a conversation shows for tickets it was asked to start: the person's pick when the assistant could not settle it, then what came of each. */
export interface StartBatchCard {
  tickets: { itemId: string; key: string; title: string }[];
  task?: string;
  /** Why the assistant's own engine could not run them, when the person is asked to pick one. */
  reason?: string;
  /** The configuration settled for them, when the person is only asked whether to start. */
  config?: { engine: string; options?: Record<string, unknown>; permissionMode?: string };
  /** Present once started. */
  results?: StartBatchEntry[];
}

/** The card a conversation shows once a ticket it asked for is delivered under the "ask" policy. */
export interface MergeCard {
  itemId: string;
  key: string;
  title: string;
  repo: string;
  branch: string;
  base: string;
  prUrl: string | null;
  /**
   * `resolving`: the ticket's session was sent back to clear what stood in the way; the card is offered again once it hands over.
   * `waiting`: the merge was asked for beforehand, and goes through by itself once the pull request's checks pass.
   */
  state: "offered" | "merged" | "refused" | "resolving" | "waiting";
  message?: string;
  /** Why it was refused, when it was. */
  cause?: MergeCause;
}

/** A merge the person asked for that Tomrade could not make by itself: it waits on them until they settle it. */
export interface MergeNotice {
  key: string;
  projectId: string;
  itemId: string;
  /** The conversation that asked for the work, where its merge card is. */
  threadId: string | null;
  text: string;
}

/** How tickets asked for in a conversation run: the assistant's own engine, what the Start dialog last ran with, or the person's pick. */
export type StartConfig =
  | { choose: false; engine: string; options?: Record<string, unknown>; permissionMode?: string; from: "conversation" | "remembered" }
  | { choose: true; reason: string };

declare module "@tomradex/ipc" {
  interface Channels {
    "codeLink.links": (projectId: string, itemId?: string) => CodeLinkView[];
    "codeLink.deliveries": (projectId: string, itemId?: string) => DeliveryView[];
    "codeLink.rescan": (projectId: string) => ScanSummary;
    "codeLink.proposals": (projectId: string, itemId?: string) => ProposalView[];
    "codeLink.resolve": (projectId: string, proposalId: string, accept: boolean) => ProposalView;
    "codeLink.unlinked": (projectId: string) => UnlinkedBranch[];
    "codeLink.linkBranch": (projectId: string, itemId: string, repoId: string, branch: string) => CodeLinkView;
    "codeLink.repos": (projectId: string) => RepoStateView[];
    /** The account git will use for this checkout; no secret crosses IPC. */
    "codeLink.remoteIdentity": (remote: string) => RemoteIdentity;
    "codeLink.githubCredentialAccount": (projectId: string, repoId: string) => string | null;
    "codeLink.useGithubCredential": (projectId: string, repoId: string) => RepoStateView;
    /** Check origin again from this checkout now, first repairing a credential helper that can no longer run. */
    "codeLink.recheckRemote": (projectId: string, repoId: string) => RepoStateView;
    "codeLink.setRepoPolicy": (projectId: string, repoId: string, patch: RepoPolicyPatch) => RepoStateView;
    /** Whether each installed coding agent's own settings let it run gh pr merge here. */
    "codeLink.mergeChecks": (projectId: string, repoId: string) => MergeCheckView[];
    /** Write the one rule an agent's settings need to merge, then check again. */
    "codeLink.allowMerge": (projectId: string, repoId: string, engineId: string) => MergeCheckView;
    /** Start or continue work on a ticket with a local coding agent, headless or in a terminal. */
    "codeLink.start": (projectId: string, itemId: string, opts: StartOptions) => StartResult;
    "codeLink.sessions": (projectId: string, itemId?: string) => SessionView[];
    /** The session lists' rows: every live session, and the few that ended in the last day with what came of each. */
    "codeLink.recentSessions": (projectId: string) => RecentSession[];
    /** Which cell of the Terminal window shows each session, by session id; empty while the window is closed. */
    "codeLink.sessionCells": (projectId: string) => Record<string, number>;
    /** Push the ticket's branch from its worktree and open a pull request (gh), or hand back the compare page. */
    "codeLink.openPr": (projectId: string, itemId: string) => OpenPrResult;
    /** A repository with no remote: merge the ticket's branch into the default branch on this machine. */
    "codeLink.mergeLocal": (projectId: string, itemId: string) => MergeLocalResult;
    /** How the checks on the ticket's open pull request stand; null without one. A commit too new to have any reads as `pending`. */
    "codeLink.prChecks": (projectId: string, itemId: string) => PrChecks | null;
    /** Land the ticket's delivery on the person's word: the pull request through gh, or the branch here without a remote. A conflict goes back to its session by itself. */
    "codeLink.merge": (projectId: string, itemId: string) => MergeLocalResult & { resolving?: boolean };
    /** Start several tickets headless from a conversation, with one configuration. */
    "codeLink.startTickets": (projectId: string, request: StartBatchRequest) => StartBatchEntry[];
    /** A merge refused for a conflict: the ticket's session is sent back to bring its branch up to date, from this conversation. */
    "codeLink.resolveMerge": (projectId: string, itemId: string, requestedBy: string) => StartBatchEntry;
    /** Where this machine's worktree for the ticket is, if it has one. */
    "codeLink.worktree": (projectId: string, itemId: string) => string | null;
    /** The worktrees Tomrade made for the project's repositories on this machine, with what holds each. */
    "codeLink.worktrees": (projectId: string) => WorktreeView[];
    /** The finished tickets' branches the project's checkouts still have with no worktree on them, and what holds each. */
    "codeLink.leftBranches": (projectId: string) => LeftBranch[];
    /** Every open project's worktrees by repository, and the disk the Hub keeps them on. */
    "codeLink.worktreeOverview": () => WorktreeOverview;
    /** How much disk one of them takes, in bytes; reading it takes a while. */
    "codeLink.worktreeSize": (projectId: string, dir: string) => number | null;
    /** Remove these on the person's word; one that something holds stays, with the reason. */
    "codeLink.removeWorktrees": (projectId: string, dirs: string[], strays?: boolean) => WorktreeRemoval[];
    /** A branch nobody's ticket names becomes a ticket, linked to it. */
    "codeLink.adoptBranch": (projectId: string, repoId: string, branch: string) => Item;
    /** Connection evidence on the default and connection branches of the local clone. */
    "codeLink.connection": (projectId: string, repoId: string) => ConnectionView;
    /** Put agent configuration into the repository on its own branch, or (local) into the checkout alone, kept out of git. */
    "codeLink.connect": (projectId: string, repoId: string, mode?: ConnectMode) => ConnectResult;
    /** Install or sign in to a local agent in a terminal, with the command its engine declares. */
    "codeLink.setupInTerminal": (engineId: string, step: "install" | "signIn") => { launched: boolean; command: string };
    /** What the Start dialog last ran with on this machine, so it opens the way it was left. */
    "codeLink.startDefaults": () => StartDefaultsView | null;
    "codeLink.herdrStatus": () => "notInstalled" | "notRunning" | "running";
    /** Whether gh is there and signed in: a recommendation for opening and merging pull requests, never needed to connect. */
    "codeLink.gh": () => GhStatus;
    /** Sessions started here open in Tomrade's own Terminal window: herdr is the terminal and the window is on. */
    "codeLink.terminalWindow": (projectId: string) => boolean;
    /** Show a session's herdr terminal in Tomrade's Terminal window; false when no window can. */
    "codeLink.showSession": (projectId: string, sessionId: string) => boolean;
    "codeLink.startLoose": (projectId: string, input: { engine?: string; prompt: string }) => StartResult;
    "codeLink.timeline": (projectId: string, itemId: string) => TicketTimeline;
    /** What a ticket changed, for one of its code links and one scope; null when git has nothing of it here. */
    "codeLink.changes": (projectId: string, itemId: string, opts?: ChangesOptions) => ChangesView | null;
    /** One file of that answer with every hunk, for a file the answer left out or cut short. */
    "codeLink.changeFile": (projectId: string, itemId: string, opts: ChangesOptions & ChangeFileOptions) => ChangedFile | null;
    /** How much the ticket's branch changes: files and lines, for the ticket to say before its diff is opened. */
    "codeLink.changesSummary": (projectId: string, itemId: string) => ChangesSummary | null;
    /** Records what the person now sees of a code link as reviewed; `since` then shows what changed after it. */
    "codeLink.markReviewed": (projectId: string, itemId: string, opts?: { linkId?: string }) => ChangeReviewed | null;
    /** Opens one changed file in Cursor or VS Code; with neither on PATH the file's path comes back for the system to open. Null when it is not on this machine. */
    "codeLink.openInEditor": (projectId: string, itemId: string, opts: { linkId?: string; path: string }) => EditorOpened | null;
    /** Merged pull requests of the last `days` days across open projects, by engine: first-pass rate and engine-reported spend. */
    "codeLink.scorecard": (days?: number) => Scorecard;
    "codeLink.stopSession": (projectId: string, sessionId: string) => boolean;
    /** A session's conversation from its agent's own record: its end, or the stretch `before` an earlier read's start; read at its end, with the tokens the record counts. */
    "codeLink.conversation": (projectId: string, sessionId: string, before?: number, after?: number) => (RecordRead & { usage?: RecordUsage | null }) | null;
    /** What the assistant panel can do with a terminal session: type into its pane, answer its permission prompt. */
    "codeLink.sessionPanel": (projectId: string, sessionId: string) => SessionPanelView;
    /** Text into the session's pane, with Enter, as typed at its keyboard. */
    "codeLink.sessionSay": (projectId: string, sessionId: string, text: string) => boolean;
    /** Files dropped on the session: their paths pasted into its pane, as a drop on its cell does. */
    "codeLink.sessionDrop": (projectId: string, sessionId: string, paths: string[]) => boolean;
    /** The agent's declared keys for its permission prompt, pressed in the session's pane. */
    "codeLink.sessionAnswer": (projectId: string, sessionId: string, which: "allow" | "deny") => AnswerResult;
    /** A folder's trust on the session's pane answered: the cursor moved to trusting it or leaving, then Enter. */
    "codeLink.sessionTrust": (projectId: string, sessionId: string, which: "trust" | "exit") => AnswerResult;
    /** One of the choices of the question the session asks, picked on its pane's menu: the cursor moved to it, then Enter. */
    "codeLink.sessionChoose": (projectId: string, sessionId: string, choice: string) => AnswerResult;
    "codeLink.sessionEscape": (projectId: string, sessionId: string) => boolean;
    /** The last lines on the session's pane; null without a pane. Asked by the panel only while it shows the session. */
    "codeLink.sessionTail": (projectId: string, sessionId: string, lines: number) => string | null;
    /** Where a conversation runs — here on its engine's SDK, or in a terminal as a session — and whether it can move now. */
    "codeLink.handoff": (projectId: string, threadId: string) => HandoffView;
    /** The conversation to a terminal cell: its runtime here closed, its engine's CLI resuming the same session there. */
    "codeLink.toTerminal": (projectId: string, threadId: string) => HandoffResult;
    /** The conversation back to the panel once its CLI exited: the next message resumes the same session through the SDK. */
    "codeLink.backToPanel": (projectId: string, threadId: string) => HandoffResult;
    /** A panel conversation turning to code claims a ticket for it: the one it is on, else a new one; its copy moves onto the ticket's branch. */
    "codeLink.claimThread": (projectId: string, threadId: string) => ClaimResult;
    /** A built-in assistant's conversation handed to a CLI agent in a terminal cell, with what it came to. */
    "codeLink.toCli": (projectId: string, threadId: string, engineId: string) => HandoffResult;
    /** How herdr installs on this machine: Homebrew's command where brew is, herdr's own installer on macOS and Linux, else only its install guide. */
    "codeLink.herdrInstall": () => HerdrInstall;
    /** Install herdr in a terminal with that command; the page never names it. */
    "codeLink.installHerdr": () => { launched: boolean; command: string };
    /** One page of ended conversations to look back on, newest first; with `query`, the newest that match it. */
    "codeLink.reviewList": (projectId: string, opts?: { before?: ReviewCursor | null; limit?: number; query?: string }) => ReviewPage;
    /** The ended conversations that said `query`, among the newest few: read one at a time, never all at once. */
    "codeLink.reviewSaid": (projectId: string, query: string) => ReviewSaid;
    /** One ended conversation opened whole, cut by the tickets it worked; null when it is not there. */
    /** The tickets a session worked, with their code's outcome and status, read from stored rows: a running session cut by ticket. */
    "codeLink.sessionTickets": (projectId: string, sessionId: string) => ReviewTicket[];
    "codeLink.reviewOpen": (projectId: string, ref: { sessionId?: string; threadId?: string }) => ReviewView | null;
    /** What the session's pane showed while it ran, as the Terminal window recorded it; null without a recording. */
    "codeLink.reviewRaw": (projectId: string, sessionId: string) => RawOutput | null;
    /** Take an ended conversation up again in a new Terminal window cell, with its agent's own resume command; false when no window can. */
    "codeLink.resumeInTerminal": (projectId: string, sessionId: string) => boolean;
    /** An ended session on no ticket taken up again in the background: its agent resumes the same session in a pane nothing brings forward. */
    "codeLink.resumeSession": (projectId: string, sessionId: string) => StartResult;
  }
  interface Broadcasts {
    "codeLink.changed": (projectId: string) => void;
    /** Only sessions changed — `moved` when one's state, ask or block did, not only what it is doing: `codeLink.changed` does not follow. */
    "codeLink.sessionsChanged": (projectId: string, moved: boolean) => void;
    /** The Terminal window's cells came to show other sessions, or it opened or closed: `codeLink.sessionCells` reads differently. */
    "codeLink.cellsChanged": (projectId: string) => void;
    /** What Start last ran with changed: windows that show a one-click Start read it again. */
    "codeLink.startDefaultsChanged": () => void;
  }
}

export const CodeLinkConfig = z.preprocess(
  (value) => value ?? {},
  z.object({
    gitBinary: z.string().default("git"),
    /** Rescan cadence for open projects; 0 turns the timer off (tests, or a machine that only rescans by hand). */
    scanMs: z.number().int().min(0).default(120_000),
    /** The cadence while no window of the app can be seen; a window showing again scans at once if a pass is due. */
    hiddenScanMs: z.number().int().min(0).default(600_000),
    /** How often sessions are checked against the clock and their process; 0 turns it off. */
    sweepMs: z.number().int().min(0).default(5_000),
    /** How long between looks at the checks a merge asked for beforehand waits on, and how long after a commit is first seen its list of checks counts as whole. */
    mergeLookMs: z.number().int().min(0).default(60_000),
    /** How often finished tickets' worktrees are looked at for removal; 0 turns it off, with the pass a finished ticket asks for. */
    worktreeSweepMs: z.number().int().min(0).default(3_600_000),
    /** Fetch from the remote before reading. Off, only what this machine already has is read. */
    fetch: z.boolean().default(true),
    /** How long a Start may take before the person is told it failed, rather than left waiting on a stuck step. */
    startTimeoutMs: z.number().int().min(1).default(120_000),
    /** Where the Start dialog's last used configuration rests, beside the settings file. Null keeps none. */
    defaultsPath: z.string().nullish(),
    /**
     * Write Tomrade into each installed agent's own user-level configuration without a press. Off for a run that must
     * leave the person's agents as they are (a UI check); `missing` only fills a link nobody made, never one that names
     * another Tomrade (a checkout beside the installed app). Settings still connects one by hand.
     */
    linkAgents: z.union([z.boolean(), z.literal("missing"), z.stringbool()]).default(true)
  })
);
export type CodeLinkConfig = z.infer<typeof CodeLinkConfig>;

/** How many records' token counts are kept to go on from. */
const USAGE_COUNTS = 32;
/** How often the checks of a merge asked for beforehand are looked at, a minute apart, before it is the person's: an hour and a half. */
const MERGE_LOOKS = 90;
/** How many times a ticket's conflicts go back to its session by themselves before the person decides. */
const AUTO_RESOLVES = 2;
/** The first look at finished worktrees after a start: once the app has settled, not while it opens. */
const WORKTREE_START_MS = 2 * 60_000;


const SETTINGS_SECTION = {
  id: "codeLink",
  title: "Code link",
  description: "How Claude Code, Codex or Pi is invoked in a terminal. {bin} (the CLI Tomrade found), {prompt}, {mcpConfig}, {mcpUrl}, {settings}, {piExtension}, {resume}, {options} (the model and effort chosen at Start) and {cwd} are filled in.",
  schema: TerminalSettings,
  defaults: TerminalSettings.parse({}),
  choices: () => ({ terminal: [AUTO_TERMINAL, ...terminalApps()] }),
  order: 30,
  words: {
    en: { fields: { terminal: { options: { [AUTO_TERMINAL]: CODE_WORDS("en")("terminalAuto"), none: CODE_WORDS("en")("terminalNone") } } } },
    zh: {
      title: "代码关联",
      description: "在终端里怎样调用 Claude Code、Codex 或 Pi。命令里的 {bin}（Tomrade 找到的命令行工具）、{prompt}、{mcpConfig}、{mcpUrl}、{settings}、{piExtension}、{resume}、{options}（开始时选的模型和推理强度）和 {cwd} 会自动填入。",
      fields: {
        terminal: { title: "在自己的终端 app 里开", description: CODE_WORDS("zh")("terminalOwnHelp"), options: { [AUTO_TERMINAL]: CODE_WORDS("zh")("terminalAuto"), none: CODE_WORDS("zh")("terminalNone") } },
        claudeCommand: { title: "Claude Code 命令" },
        codexCommand: { title: "Codex 命令" },
        piCommand: { title: "Pi 命令", description: "Pi 没有 MCP 参数；{piExtension} 是只在本次会话生效的扩展，负责注册 Tomrade 的服务，并像 Claude 的 hooks 一样回报进展。" },
        geminiCommand: { title: "Gemini CLI 命令", description: "{geminiHome} 是只给本次会话用的 Gemini 主目录：沿用你自己的 ~/.gemini（登录、扩展、历史），在它设置的副本里加上 Tomrade 的服务，以及向它回报这次会话的 hooks。你自己的文件不会被改动。" },
        opencodeCommand: { title: "OpenCode 命令", description: "{opencodeConfig} 是只在本次会话生效的配置，会和你自己的 OpenCode 配置合并。" },
        workbuddyCommand: { title: "WorkBuddy 命令" },
        agyCommand: { title: "Antigravity CLI 命令", description: "agy 没有 MCP 参数：它通过自己用户级的 tomrade 服务连到 Tomrade（先在设置里的 Antigravity CLI 下连接），开始时先认领工单。" },
        cursorCommand: { title: "Cursor 命令", description: "cursor-agent 没有 MCP 参数：它通过自己用户级的 tomrade 服务连到 Tomrade（先在设置里的 Cursor 下连接），开始时先认领工单。" },
        dshCommand: { title: "DeepSeek Harness 命令", description: "DeepSeek Harness 没有终端交互界面：工单作为一次 headless 运行，通过 {dshReporter} 显示过程并回报，用 --session-id 续接。{bin} 是 Tomrade 找到的 dsh（包括桌面版自带的），{dshPatch} 只为这次运行加上 Tomrade 的服务。" },
        hermesCommand: { title: "Hermes 命令", description: "Hermes 没有 MCP 参数，从它自己的 config.yaml 读 tomrade 服务，请求头引用这个终端导出的 $TOMRADE_MCP_TOKEN。先在设置里的 Hermes 下连接到 Tomrade。" },
        otherCommand: { title: "其他智能体命令", description: "其他带 MCP 客户端的命令行智能体，比如 Gemini CLI、OpenCode、aider……留空表示没有设置。会自动填入 {mcpUrl}、{token}（也在 $TOMRADE_MCP_TOKEN 里）、{prompt} 和 {resume}（会话 id 本身）。" }
      }
    }
  }
};

/** Whoever asks for a change that reaches past their own work, as `callerOf` finds them. */
export interface Caller {
  /** The open tickets its conversation works on now. */
  working: string[];
  /** Tomrade started it on its ticket: nobody need be there. */
  started: boolean;
  /** The person's own words set this turn going. A terminal whose hooks announced the call is theirs, so there it is taken for granted; a connection alone shows nobody. */
  asked: boolean;
  /** It has read an outsider's ticket, so what it writes may be that ticket's words. */
  outside: boolean;
}

/** Where a call came from: a run of Tomrade's, or an outside agent's connection. */
export interface Origin {
  run?: { id: string; projectId: string; threadId: string };
  connection?: string;
  /** What the call itself says of the conversation it is from. */
  identity?: CallIdentity;
}

/** How an outsider's words came to who read a ticket: as they wrote them, or through somebody who had read them. */
type WordsIn = "outside" | "maybe";

/** Whether a session in a terminal is in a turn: what the person allowed it, or a turn that ran into an error, may still be going. */
const inTurn = (s: SessionView): boolean => s.state === "running" || (s.state === "waiting" && !!s.ask) || !!s.blocked;

/** A session a restart lost still counts as live in the store, and is nobody at work; one speaking from aside is not at its own. */
const atWork = (s: Speaker): boolean => !s.aside && s.endedAt === null && s.state !== "ended" && s.state !== "lost";

/**
 * Ticket ↔ code. Git is the truth about progress: a read-only scan of each
 * repository the project's workstreams stand for finds the branches and
 * default-branch commits that name a ticket, records them as links, and moves
 * the ticket forward — or, where the ticket says more than the code, raises a
 * proposal for a person. Start hands a ticket to a local coding agent in a
 * worktree of its own; sessions follow that agent whether Tomrade drives it or
 * the user does in a terminal. Nothing here rewrites a branch or touches the
 * user's checkout.
 */
export class CodeLink extends Service implements CodeLinkReader {
  static provide = "codeLink";
  static inject = ["db", "items", "boards", "repos", "hub", "settings", "storage", "github", "memory"];
  static Config = CodeLinkConfig;

  /**
   * What GitHub says about a pull request: through Tomrade's GitHub account, else `gh`
   * (with the checkout's credential when there is one); null when neither can ask.
   * Replaceable, so tests never reach the network.
   */
  pulls = async (repo: string, number: number, cwd: string | null): Promise<ForgePull | null> => {
    const route = `/repos/${repo}/pulls/${number}`;
    try {
      if (await this.ctx.github.token()) return readPull(await this.ctx.github.api.request("GET", route));
    } catch {
      // Not readable with this account: gh may still have one that is.
    }
    if (!(await commandOk("gh"))) return null;
    try {
      return readPull(JSON.parse(await exec("gh", ["api", route.slice(1)], cwd ?? os.homedir(), cwd ? await this.ctx.github.environment(this.git, cwd) : undefined)));
    } catch {
      return null;
    }
  };

  store!: CodeLinkStore;
  sessions!: Sessions;
  /** The look back on ended conversations: a page at a time, one opened whole. */
  review!: Review;

  private readonly home: Context;
  private readonly git: Git;
  private starter!: Starter;
  private orientation!: Orientation;
  private followOnStore!: FollowOnStore;
  private scans!: GitScan;
  private landing!: Landing;
  /** Conflicts sent back to their session by themselves, by ticket, until it merges. */
  private autoResolved = new Map<string, number>();
  /** Merges the person asked for that did not happen, by ticket. */
  private mergeWaits = new Map<string, MergeNotice>();
  /** Merges asked for beforehand that wait on their checks, by ticket: a later one, or the person's own, takes an earlier one's place. */
  private readonly asked = new Map<string, { timer?: NodeJS.Timeout }>();
  private changesReader!: Changes;
  private worktreeCare!: Worktrees;
  /** The run an outside session is in, by session: its id, and the tickets it has begun on. */
  private readonly cliRuns = new Map<string, { id: string; items: Set<string> }>();
  /** What is still being kept of a session's folder: its next boundary waits for it. */
  private readonly cliKeeping = new Map<string, Promise<void>>();
  private connections!: Connections;
  private repoConnect!: RepoConnect;
  /** Repositories whose files are being filled in right now, so two triggers do not write at once. */
  private readonly autoConnecting = new Set<string>();
  /** Records found by looking through an agent's folder, by agent and its session id. */
  private readonly recordFiles = new Map<string, string>();
  /** Each record's token count so far, by its file, so a read counts only what was written since; the least recent go first. */
  private readonly usageCounts = new Map<string, RecordUsageCount>();
  /** Coalesces the engines' arrivals into one pass over the projects' repositories. */
  private autoConnectTimer: NodeJS.Timeout | null = null;
  /** Whether a window of the app can be seen, as the desktop shell last said; the timer's scans slow down while none can. */
  private seen = true;
  /** When the timer last began a pass over the open projects. */
  private openScannedAt = 0;
  private herdr!: HerdrBridge;
  private panel!: SessionPanel;
  private relay!: Relay;
  private handoff!: Handoff;
  private claims!: Claims;
  /** The engines' connection-file writers; Connect reads them when it runs, so load order does not matter. */
  private readonly connectors = new Map<ConnectorAgent, ConnectFileWriter>();
  /** Ended sessions already looked for a transcript title. */
  private readonly titlesLooked = new Set<string>();
  /** What plugins want the agent of a session the person drives to know as they speak to it. */
  private readonly promptNotes = new Set<(session: SessionView) => PromptNote | null>();
  /** How plugins tell which ticket a conversation of theirs is about when it does not work it, as a review does not. */
  private readonly subjects = new Set<(projectId: string, threadId: string) => string | null>();
  /** Edits under way by conversations that had read an outsider's ticket, with the ticket as it was. */
  private readonly rewriting = new WeakMap<ToolCall, Item>();
  /** The clients' connections an outsider's words were read over, for those whose hooks do not say which conversation did. */
  private readonly readsOver: Record<WordsIn, Map<string, "named" | "unnamed">> = { outside: new Map(), maybe: new Map() };
  private remembered!: Remembered;
  /** Machine-local: each thread's worktree, for the section and the terminal. */
  private readonly worktrees = new Map<string, string>();
  /** Threads with a run going, so a question raised mid-run finds its session: agent events name only the thread. */
  private readonly running = new Map<string, ThreadSummary>();
  /** What the Start dialog last ran with on this machine (see `defaults.ts`). */
  private readonly defaults: StartDefaultsStore;
  /** Each ticketless session's guess at its ticket, made once from what the person first said to it; kept in memory. */
  private readonly guesses = new Map<string, TicketGuess>();

  constructor(
    ctx: Context,
    public readonly config: CodeLinkConfig
  ) {
    super(ctx, "codeLink");
    this.home = ctx;
    this.git = gitRunner(config.gitBinary);
    this.defaults = new StartDefaultsStore(config.defaultsPath ?? null);
    this.followOnStore = new FollowOnStore(config.defaultsPath ? path.join(path.dirname(config.defaultsPath), "code-link-follow-ons.json") : null);
  }

  [Service.init]() {
    this.ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    this.ctx.memory.witness((projectId, call) => this.vouch(projectId, call));
    this.remembered = new Remembered(this.ctx.memory, (session) => (session && !this.overheard(session) ? "person" : "others"), (session) => session && this.noteTold(session));
    this.promptNote((session) => {
      const text = this.remembered.later(session);
      return text ? { key: "personal", text } : null;
    });
    // One that goes on in a terminal is no run of its agent's there.
    this.ctx.inject(["agent"], (inner) => void inner.effect(() => inner.agent.heard.atWork(() => this.ctx.db.openIds().flatMap((projectId) =>
      this.store.sessions(projectId, { live: true }).filter((s) => s.mode === "terminal" && inTurn(s)).flatMap((s) => this.threadsOf(s).map(({ projectId, threadId }) => ({ projectId, id: threadId }))))), "codeLink.atWork"));
    this.ctx.on("memory/personal-told", (projectId, call) => {
      if (!call.run) for (const speaker of this.behind(projectId, call).known) this.noteTold(speaker);
    });
    this.store = new CodeLinkStore(this.ctx.db, (step) => contract(this.home, "analytics")?.activate("code.link", step));
    for (const projectId of this.ctx.db.openIds()) this.store.repairLegacyDeliveries(projectId);
    this.ctx.on("db/opened", (projectId) => this.store.repairLegacyDeliveries(projectId));
    this.ctx.on("storage/imported", (projectId) => this.store.repairLegacyDeliveries(projectId));
    this.sessions = new Sessions(this.ctx, this.store, {
      onBoundary: (session, event, cwd) => this.cliBoundary(session, event, cwd),
      dirOf: (id) => this.sessionDir(id),
      onChange: (projectId, change) => this.notify(projectId, change),
      prefixOf: (projectId) => this.prefixOf(projectId),
      onMoment: (session, moment) => this.noteMoment(session, moment),
      onWaiting: (session, ask) => this.herdr.waiting(session, askLine(ask, this.words())),
      onFirstPrompt: (session, prompt) => void this.guess(session, prompt),
      onRead: (session, id, projectId) => this.heardRead(session, id, projectId),
      onReadAside: (externalId, id, projectId) => {
        const read = this.wordsOf(id, projectId);
        if (read) this.readAside(read, externalId);
      },
      opening: (session) => this.remembered.opening(session, CLI_HOOK_COVERAGE["session-start"].answers.includes(session.agent)),
      promptNotes: (session) => [...this.promptNotes].flatMap((note) => note(session) ?? []),
      panes: { alive: (pane) => this.herdr.paneAlive(pane), info: (pane) => this.herdr.pane(pane) },
      // A terminal session cannot be typed into: when the limit lifts the person is told, not the agent.
      onLimit: (session, until) => {
        const agent = this.ctx.get("agent");
        const park = session.threadId && agent ? agent.park(session.projectId, session.threadId, { until, resume: false, note: false }) : null;
        return this.limitedWords(park?.until ?? until ?? Date.now() + 15 * 60_000, park?.known ?? until !== null, false);
      },
      // A pass already running still saw this session as active.
      onEnd: (session) => void this.rescan(session.projectId).catch((err) => this.ctx.logger.warn(`code scan after session ${session.id} ended failed: ${errorMessage(err)}`)),
      onEnded: (session) => void this.saveRecord(session)
    });
    for (const projectId of this.ctx.db.openIds()) this.foldTwinClaims(projectId);
    this.ctx.on("db/opened", (projectId) => this.foldTwinClaims(projectId));
    tellDeviceSessions(this.ctx, (projectId) => this.store.sessions(projectId, { live: true }));
    this.herdr = new HerdrBridge({ ctx: this.ctx, store: this.store, sessions: this.sessions, words: () => this.words(), sessionDir: (id) => this.sessionDir(id) });
    this.panel = new SessionPanel(this.ctx, this.store);
    this.relay = new Relay({ ctx: this.ctx, store: this.store, panel: this.panel, exited: (projectId, sessionId) => this.sessions.endIfExited(projectId, sessionId), fileOf: (projectId) => path.join(this.sessionDir("messages"), `${projectId}.json`), words: () => this.words(), say: (projectId, threadId, text) => this.sayToThread(projectId, threadId, text) });
    this.review = new Review({ ctx: this.ctx, store: this.store, read: (projectId, sessionId, before) => this.conversation(projectId, sessionId, before), recorded: (projectId, sessionId) => this.herdr.rawOutputThere(projectId, sessionId) });
    this.starter = new Starter({
      ctx: this.ctx,
      store: this.store,
      sessions: this.sessions,
      herdr: this.herdr,
      git: this.git,
      rescan: (projectId) => this.rescan(projectId),
      notify: (projectId) => this.notify(projectId),
      sessionDir: (id) => this.sessionDir(id),
      startDefaults: () => this.startDefaults(),
      worktrees: this.worktrees
    });
    this.handoff = new Handoff({
      ctx: this.ctx,
      store: this.store,
      sessions: this.sessions,
      starter: this.starter,
      herdr: this.herdr,
      words: () => this.words(),
      notify: (projectId) => this.notify(projectId),
      say: (projectId, threadId, text) => this.sayToThread(projectId, threadId, text),
      wantsMerge: (projectId, itemId) => this.wantsMerge(projectId, itemId)
    });
    this.claims = new Claims({
      ctx: this.ctx,
      starter: this.starter,
      words: () => this.words(),
      notify: (projectId) => this.notify(projectId),
      say: (projectId, threadId, text, claimed) => this.sayToThread(projectId, threadId, text, claimed)
    });
    this.connections = new Connections({
      ctx: this.ctx,
      store: this.store,
      sessions: this.sessions,
      git: this.git,
      worktrees: this.worktrees,
      sessionDir: (id) => this.sessionDir(id),
      notify: (projectId) => this.notify(projectId),
      findPane: (projectId, sessionId, payload) => this.herdr.findPane(projectId, sessionId, payload)
    });
    this.scans = new GitScan({
      ctx: this.ctx,
      store: this.store,
      sessions: this.sessions,
      git: this.git,
      config: this.config,
      pulls: (repo, number, cwd) => this.pulls(repo, number, cwd),
      notify: (projectId) => this.notify(projectId),
      prefixOf: (projectId) => this.prefixOf(projectId),
      archiveCompletedSessions: (projectId) => this.archiveCompletedSessions(projectId),
      superseded: (projectId, session) => this.connections.superseded(projectId, session)
    });
    this.orientation = new Orientation({ ctx: this.ctx, store: this.store, git: this.git, starter: this.starter, words: () => this.words() });
    this.landing = new Landing({
      ctx: this.ctx,
      store: this.store,
      git: this.git,
      defaults: this.defaults,
      words: () => this.words(),
      notify: (projectId) => this.notify(projectId),
      reevaluate: (projectId, itemId, repoId) => this.reevaluate(projectId, itemId, repoId),
      rescan: (projectId) => this.rescan(projectId),
      worktreeOf: (projectId, itemId) => this.worktreeOf(projectId, itemId),
      listedMs: this.config.mergeLookMs
    });
    this.changesReader = new Changes({ ctx: this.ctx, store: this.store, git: this.git, binary: this.config.gitBinary, worktreeOf: (projectId, itemId) => this.worktreeOf(projectId, itemId) });
    this.repoConnect = new RepoConnect({
      ctx: this.ctx,
      store: this.store,
      git: this.git,
      words: () => this.words(),
      notify: (projectId) => this.notify(projectId),
      prefixOf: (projectId) => this.prefixOf(projectId),
      lastHooks: (projectId, repoId) => this.connections.lastHooks(projectId, repoId),
      connectors: this.connectorSet()
    });
    this.worktreeCare = new Worktrees({ ctx: this.ctx, store: this.store, git: this.git, paneAlive: (pane) => this.herdr.paneAlive(pane), paneDirs: (pane) => this.herdr.paneDirs(pane), worktrees: this.worktrees, notify: (projectId) => this.notify(projectId), prefixOf: (projectId) => this.prefixOf(projectId) });
    this.ctx.settings.register(SETTINGS_SECTION);
    this.ctx.settings.register(WORKTREE_SECTION);
    this.ctx.on("write/pre-commit", (intent, next) => {
      if (intent.entity === "item" && intent.op === "update") {
        const before = intent.before as Item | null;
        const after = intent.after as Item | null;
        const active = this.store.activeDelivery(intent.projectId, intent.id);
        const mixed = after?.evidence.resources.some(r => r.role === "output" && r.deliveryId === active?.id) || after?.evidence.submissions.some(s => s.deliveryId === active?.id);
        // A person's acceptance always lands (TOM-129); only an agent or a sync waits for every link to merge.
        if (intent.by !== "human" && before?.status !== "done" && after?.status === "done" && after.workType === "coding" && mixed) {
          const links = this.currentLinks(intent.projectId, intent.id);
          if (!deliveryMerged(links)) throw new Error("Merge all code links before accepting this mixed delivery");
        }
      }
      return next();
    });
    this.ctx.on("agent/prepare-turn", async (input) => {
      if (input.purpose === "backlog") input.repositories = this.repositoriesOf(input.projectId);
      if (input.purpose === "code" && input.ticket) {
        const item = this.ctx.items.get(input.projectId, input.ticket.id);
        if (item) input.ticket.completionPolicy = this.completionPolicy(input.projectId, item);
      }
      if (input.cwd && input.workdir && githubHttps(input.workdir.remote)) {
        input.env = { ...input.env, ...await this.ctx.github.environment(this.git, input.cwd) };
      }
    });
    // A headless session cannot have survived a restart; say so, and let the ticket offer Continue.
    for (const projectId of this.ctx.db.openIds()) this.sessions.reconcile(projectId);
    this.ctx.on("db/opened", (projectId) => {
      this.sessions.reconcile(projectId);
      void this.autoConnectProject(projectId);
    });
    this.ctx.on("repos/checkout-set", (remote) => {
      for (const projectId of this.ctx.db.openIds()) {
        const repo = this.ctx.repos.list(projectId).find((row) => row.remote === remote);
        if (!repo) continue;
        void this.rescan(projectId).catch((err) => this.ctx.logger.warn(`code scan after setting ${remote} failed: ${errorMessage(err)}`));
        void this.autoConnectRepo(projectId, repo.id);
      }
    });
    // An earlier version wrote the helper under the Hub; repoint it before a
    // session can fall back to the wrong global account.
    this.home.inject(["repos"], () => {
      for (const projectId of this.ctx.db.openIds()) void this.scans.migrateCredentialHelpers(projectId);
    });

    // Only with the digest loaded; without it nothing here changes.
    this.home.inject(["digest", "oplog"], (ctx) => void ctx.digest.source(digestSource(ctx, this)));

    this.home.inject(["tools"], (ctx) => {
      ctx.on("tools/pre-execute", async (call, next) => {
        if (call.name === "update_item") this.keepWords(call);
        return next();
      });
      // A ticket an agent files while it holds none is the one it works: the terminal it speaks from takes it, so
      // the sidebar names the ticket at once and the calls that name it later reach that session.
      ctx.on("tools/result", (call, outcome) => {
        try {
          this.settleRewrite(call, outcome.ok);
          if (outcome.ok) {
            this.noteReport(call, outcome.result);
            this.noteRead(call, outcome.result);
          }
        } catch (err) {
          // The tool has done its work: an error here must not say it failed.
          this.ctx.logger.warn(`${call.name}: whose text was read could not be recorded: ${errorMessage(err)}`);
        }
        if (call.name !== "create_item" || !outcome.ok || call.by === "human") return;
        const made = outcome.result as { id?: unknown; projectId?: unknown } | null;
        const item = typeof made?.id === "string" && typeof made.projectId === "string" ? this.ctx.items.get(made.projectId, made.id) : null;
        if (!item) return;
        const mcp = call.by === `ai:${MCP_AGENT}`;
        const announced = mcp ? this.sessions.filers(item.title) : { all: [], just: [] };
        this.markFiled(item, call, announced);
        if (mcp && call.projectId === item.projectId) this.filed(item, call.connection, announced.just.find((s) => s.projectId === item.projectId) ?? announced.just[0] ?? null);
      });
      return registerTools(ctx, {
        store: this.store,
        remembered: (projectId, session, about) => this.remembered.onClaim(projectId, session, about),
        reevaluate: (projectId, itemId, repoId) => this.reevaluate(projectId, itemId, repoId),
        handOver: (projectId, itemId, repoId) => this.handOver(projectId, itemId, repoId),
        dropSuggested: (projectId, itemId, repoId, branch) => this.dropSuggested(projectId, itemId, repoId, branch),
        noteProgress: (projectId, sessionId, text) => this.sessions.touch(projectId, sessionId, { summary: text, state: "running" }),
        blockMerge: (projectId, sessionId, reason) => this.sessions.blockMerge(projectId, sessionId, reason),
        attach: (projectId, sessionId, itemId, branch, delivery, opts) => this.attach(projectId, sessionId, itemId, branch, delivery, opts),
        claimant: (projectId, repoId, key, named, preferred, known, overMcp, shell) => this.connections.claimant(projectId, repoId, key, named, preferred, known, overMcp, shell),
        settled: (sessionId) => this.connections.settled(sessionId),
        conversationOf: (identity) => this.sessions.conversationOf(identity),
        shellOf: (identity) => this.sessions.shellOf(identity),
        mayBeAnothers: (sessionId, connection, known) => this.connections.mayBeAnothers(sessionId, connection, known),
        claimed: (slot, key, named) => this.sessions.claimed(slot, key, named),
        takeHome: (projectId, from, to, itemId) => this.connections.takeHome(projectId, from, to, itemId),
        runClaimant: (projectId, repoId, key, threadId) => this.connections.runClaimant(projectId, repoId, key, threadId),
        externalSession: (projectId, repoId) => this.externalSession(projectId, repoId),
        excused: (projectId, known) => this.connections.excused(projectId, known),
        awaitingClaim: (projectId, itemId) => this.awaitingClaim(projectId, itemId),
        connected: (projectId, connection) => this.connected(projectId, connection),
        freeSibling: (projectId, session) => this.connections.freeSibling(projectId, session),
        connectedSessions: (projectId, connection) => this.connectedSessions(projectId, connection),
        bindConnection: (projectId, connection, sessionId, leaving) => this.bindConnection(projectId, connection, sessionId, leaving),
        bound: (sessionId) => this.boundAnywhere(sessionId),
        connectionSession: (projectId, repoId, worktree, externalId, sure) => this.connectionSession(projectId, repoId, worktree, externalId, sure),
        successor: (projectId, from, repoId, worktree) => this.successor(projectId, from, repoId, worktree),
        letGo: (projectId, connection, sessionId, itemId) => this.letGo(projectId, connection, sessionId, itemId),
        rescan: (projectId) => this.rescan(projectId),
        settleTicket: (projectId, itemId) => this.scans.settleTicket(projectId, itemId),
        notify: (projectId) => this.notify(projectId),
        summary: (projectId, itemId) => this.summary(projectId, itemId),
        mergeLocal: (projectId, itemId, opts) => this.mergeLocal(projectId, itemId, opts),
        land: (projectId, itemId, opts) => this.land(projectId, itemId, opts),
        pullHandedOver: (projectId, link) => this.landing.handedOver(projectId, link),
        startConfigFor: (projectId, threadId) => this.startConfigFor(projectId, threadId),
        startTickets: (projectId, request) => this.startTickets(projectId, request),
        resolveMerge: (projectId, itemId, requestedBy, how, opts) => this.resolveMerge(projectId, itemId, requestedBy, how, opts),
        tell: (projectId, item, text, from) => this.relay.send(projectId, item, text, from),
        untold: (projectId, itemId) => this.relay.pending(projectId, itemId)
      });
    });
    this.home.inject(["mcp"], (ctx) => {
      // Hooks a repository commits carry no token; the cwd and session id in the payload say whose they are.
      ctx.mcp.onEvent((payload) => this.connections.externalEvent(payload));
      ctx.on("mcp/closed", (connection) => {
        // One without hooks is known by its connection alone; what it read stays with what it claimed.
        for (const read of ["outside", "maybe"] as const) if (this.readsOver[read].delete(connection)) this.readOver(read, connection);
        this.connections.disconnected(connection);
      });
      ctx.mcp.prompt({
        name: SYNC_PROMPT,
        title: "Sync with Tomrade",
        description: "Bring this session's work back into the Tomrade backlog: match it to tickets, link code, update status, file follow-ups.",
        render: ({ projectId }) => syncPrompt(this.syncScope(projectId))
      });
      ctx.mcp.instruct(({ projectId }) => syncInstructions(this.syncScope(projectId)));
      // `tomrade claim|note|link|…`: the same tools, for an agent whose MCP connection is missing.
      ctx.mcp.cli(
        "ticket",
        serveTicketCli({
          projectIds: () => this.ctx.db.openIds(),
          foldersOf: (projectId) => this.repositoryFoldersOf(projectId).map((f) => f.path),
          prefixOf: (projectId) => this.prefixOf(projectId),
          sessionsOn: (projectId, itemId) => this.store.sessions(projectId, { itemId, live: true }),
          itemId: (projectId, key) => this.ctx.items.getByKey(projectId, key)?.id ?? null,
          bind: (projectId, connection, sessionId) => this.bindConnection(projectId, connection, sessionId),
          call: (name, args, { itemId, ...opts }) => (itemId ? folderContext.run({ projectId: opts.projectId!, itemId }, () => ctx.mcp.call(name, args, opts)) : ctx.mcp.call(name, args, opts)),
          words: () => this.words()
        })
      );
      // Terminals the user still has open from before a restart keep calling with their tokens; bind those again.
      for (const projectId of this.ctx.db.openIds()) this.rebindSessions(projectId);
      ctx.on("db/opened", (projectId) => this.rebindSessions(projectId));
    });
    this.home.inject(["agent", "mcp"], (ctx) => {
      // Every engine that can carry Tomrade in its own configuration gets it without a person pressing Connect,
      // whether it was registered before this plugin or after it: the engine's own file, never anyone else's.
      const connect = (engine: Engine) => {
        void this.autoConnect(engine)
          // An agent that has just become usable is one more the repositories can be set up for.
          .then(() => this.scheduleAutoConnectRepos())
          .catch((err) => this.ctx.logger.warn(`connecting ${engine.id} to Tomrade failed: ${errorMessage(err)}`));
      };
      for (const engine of ctx.agent.codeEngines()) connect(engine);
      ctx.on("agent/engine-added", connect);
      // A test message that came back is the agent working here: link it then too, in case its first attempt was too early.
      ctx.on("agent/engine-tried", (engineId, tried) => {
        const engine = tried.ok ? ctx.agent.engineOf(engineId) : null;
        if (engine) connect(engine);
      });
    });
    // A restart leaves the repositories as they were: an agent's hooks reach Tomrade from its next session, not from the
    // next person who presses Connect.
    this.home.inject(["agent", "repos", "mcp"], () => {
      for (const projectId of this.ctx.db.openIds()) void this.autoConnectProject(projectId);
    });
    this.ctx.on("write/committed", (intent) => {
      if (intent.entity !== "item" || intent.op !== "update") return;
      const before = intent.before as Item | null;
      const after = intent.after as Item | null;
      if (!before || !after) return;
      // Their own hand on the words: the ticket reads as they left it.
      if (intent.by === "human" && (before.title !== after.title || before.body !== after.body)) this.takeWords(intent.projectId, intent.id);
      if (before.status === after.status) return;
      if (after.status === "done" || after.status === "cancelled") this.followOnStore.drop(intent.projectId, intent.id);
      // Each is taken before it starts, so a ticket follows once; the start runs after this write has settled.
      if (after.status === "done") for (const followOn of this.followOnStore.take(intent.projectId, intent.id)) void Promise.resolve().then(() => this.startFollowOn(followOn, after));
      if (after.status === "done") this.archiveCompletedSessions(intent.projectId);
      if ((after.status === "done" || after.status === "cancelled") && this.config.worktreeSweepMs > 0) this.worktreeCare.soon();
      if (after.status === "verifying") this.offerMerge(intent.projectId, after);
      const open = new Set(["backlog", "todo", "doing", "verifying"]);
      if ((before.status === "done" || before.status === "cancelled") && open.has(after.status)) {
        this.store.ensureActiveDelivery(intent.projectId, intent.id, after.updatedAt);
        this.notify(intent.projectId);
        return;
      }
      if (open.has(before.status) && (after.status === "done" || after.status === "cancelled")) {
        const active = this.store.activeDelivery(intent.projectId, intent.id);
        if (!active) return;
        const delivered = this.store.links(intent.projectId, intent.id).some((link) => link.delivery === active.sequence && (!!link.mergedSha || link.prState === "merged"));
        // A person may claim Done before git agrees. Keep that delivery active
        // so the evidence pass can flag the mismatch instead of hiding it.
        if (after.status === "done" && !delivered) return;
        this.store.finishActiveDelivery(intent.projectId, intent.id, after.status === "done" ? "completed" : "cancelled", after.updatedAt);
        for (const proposal of this.store.proposalsForDelivery(intent.projectId, intent.id, active.sequence, "open")) this.store.setProposalState(intent.projectId, proposal.id, "stale");
        this.notify(intent.projectId);
      }
    });
    this.home.inject(["agent"], (ctx) => {
      // Only while the session lives: a conversation brought back to the panel once its CLI exited stays there.
      const placeTerminalThreads = (projectId: string) => {
        for (const session of this.store.sessions(projectId, { live: true })) {
          if (session.mode !== "terminal" || !session.threadId || session.state === "lost") continue;
          const thread = ctx.agent.store.thread(projectId, session.threadId);
          if (thread && thread.surface !== "code") ctx.agent.store.touchThread(projectId, thread.id, { surface: "code" });
        }
      };
      for (const projectId of this.ctx.db.openIds()) this.resumeAsked(projectId);
      ctx.on("db/opened", (projectId) => this.resumeAsked(projectId));
      for (const projectId of this.ctx.db.openIds()) placeTerminalThreads(projectId);
      ctx.on("db/opened", placeTerminalThreads);
      ctx.on("storage/imported", placeTerminalThreads);
      for (const projectId of this.ctx.db.openIds()) this.archiveCompletedSessions(projectId);
      ctx.on("db/opened", (projectId) => this.archiveCompletedSessions(projectId));
      ctx.on("storage/imported", (projectId) => this.archiveCompletedSessions(projectId));
      for (const playbook of PLAYBOOKS) ctx.agent.playbook(playbook);
      // A thread on a ticket is one Start opened.
      ctx.agent.threadOrigins((_projectId, threads) => threads.filter((th) => th.itemId).map((th) => [th.id, this.words()("origin")] as [string, string]));
      // One process on a conversation's session at a time: while its CLI runs in a terminal, nothing starts here.
      ctx.on("agent/before-send", (thread, asked) => this.handoff.refuseSend(thread)
        // Every turn begins here, whatever brought a guest's words to it.
        ?? (asked?.guest ? this.starter.holdForGuest(thread) : undefined));
      ctx.on("agent/run-boundary", async (run, thread, phase, cwd) => {
        if (!thread.itemId) return;
        const moved = phase === "before" ? await this.changesReader.startRun(thread.projectId, thread.itemId, run.id, run.engine, cwd) : await this.changesReader.endRun(thread.projectId, run.id);
        if (moved) this.notify(thread.projectId);
      });
      ctx.on("agent/run-started", (_run, thread) => {
        this.running.set(thread.id, thread);
        const session = this.sessionOf(thread);
        if (session) this.sessions.touch(thread.projectId, session.id, { state: "running", activity: null });
      });
      // A permission question mid-run holds the run's clock and can wait for hours:
      // the session says it is waiting for the person, and runs again once answered.
      ctx.on("agent/event", (threadId, event) => {
        if (event.type !== "pending") return;
        const thread = this.running.get(threadId);
        const session = thread && this.sessionOf(thread);
        if (!thread || !session) return;
        if (event.pending) this.sessions.touch(thread.projectId, session.id, { state: "waiting", activity: null, ask: event.pending.kind === "permission" ? permissionAsk(null, undefined) : questionAsk() });
        else if (session.state === "waiting") this.sessions.touch(thread.projectId, session.id, { state: "running", activity: null });
      });
      // a session left pointing at a deleted thread would open a blank conversation
      for (const projectId of this.ctx.db.openIds()) this.cutDeadThreads(ctx.agent, projectId);
      ctx.on("db/opened", (projectId) => this.cutDeadThreads(ctx.agent, projectId));
      ctx.on("agent/thread-deleting", (projectId, threadId) => this.keepOrigin(projectId, threadId));
      ctx.on("agent/thread-deleted", (projectId) => this.cutDeadThreads(ctx.agent, projectId));
      ctx.on("agent/run-ended", (run, thread) => {
        this.running.delete(thread.id);
        this.archiveCompletedSessions(thread.projectId);
        const session = this.sessionOf(thread);
        if (!session) return;
        const externalId = ctx.agent.store.external(thread.projectId, thread.id)[run.engine];
        if (run.error && classifyRemoteFailure(run.error) === "credentials" && /\bgit\b|\bgh\b|origin|repository|github/i.test(run.error)) {
          this.sessions.blockCredentials(thread.projectId, session.id, run.error, { ...(externalId ? { externalId } : {}) });
          return;
        }
        // a run that failed is stuck until someone looks, not idle — unless it only waits for a limit Tomrade will see out
        const park = run.error ? ctx.agent.parked(thread.projectId, thread.id) : null;
        this.sessions.touch(thread.projectId, session.id, {
          state: run.stop === "asked" ? "waiting" : park?.resume ? "idle" : run.error ? "error" : "idle",
          activity: null,
          ...(externalId ? { externalId } : {}),
          ...(park ? { summary: this.limitedWords(park.until, park.known, park.resume) } : run.error ? { summary: `stopped: ${run.error.slice(0, 200)}` } : {})
        });
      });
    });
    this.home.inject(["ipc"], (ctx) => {
      ctx.ipc.handle("codeLink.links", (projectId, itemId) => ctx.codeLink.links(projectId, itemId));
      ctx.ipc.handle("codeLink.deliveries", (projectId, itemId) => ctx.codeLink.deliveries(projectId, itemId));
      ctx.ipc.handle("codeLink.rescan", (projectId) => ctx.codeLink.rescan(projectId));
      ctx.ipc.handle("codeLink.proposals", (projectId, itemId) => ctx.codeLink.proposals(projectId, itemId));
      ctx.ipc.handle("codeLink.resolve", (projectId, proposalId, accept) => ctx.codeLink.resolve(projectId, proposalId, accept));
      ctx.ipc.handle("codeLink.unlinked", (projectId) => ctx.codeLink.unlinked(projectId));
      ctx.ipc.handle("codeLink.linkBranch", (projectId, itemId, repoId, branch) => ctx.codeLink.linkBranch(projectId, itemId, repoId, branch));
      ctx.ipc.handle("codeLink.repos", (projectId) => ctx.codeLink.repoStates(projectId));
      ctx.ipc.handle("codeLink.remoteIdentity", (remote) => ctx.codeLink.remoteIdentity(remote));
      ctx.ipc.handle("codeLink.githubCredentialAccount", (projectId, repoId) => ctx.codeLink.githubCredentialAccount(projectId, repoId));
      ctx.ipc.handle("codeLink.useGithubCredential", (projectId, repoId) => ctx.codeLink.useGithubCredential(projectId, repoId));
      ctx.ipc.handle("codeLink.recheckRemote", (projectId, repoId) => ctx.codeLink.recheckRemote(projectId, repoId));
      ctx.ipc.handle("codeLink.setRepoPolicy", (projectId, repoId, patch) => ctx.codeLink.setRepoPolicy(projectId, repoId, patch));
      ctx.ipc.handle("codeLink.mergeChecks", (projectId, repoId) => ctx.codeLink.mergeChecks(projectId, repoId));
      ctx.ipc.handle("codeLink.allowMerge", (projectId, repoId, engineId) => ctx.codeLink.allowMerge(projectId, repoId, engineId));
      ctx.ipc.handle("codeLink.start", (projectId, itemId, opts) => ctx.codeLink.start(projectId, itemId, { ...opts, asked: true }));
      ctx.ipc.handle("codeLink.sessions", (projectId, itemId) => ctx.codeLink.sessionsOf(projectId, itemId));
      ctx.ipc.handle("codeLink.recentSessions", (projectId) => ctx.codeLink.recentSessions(projectId));
      ctx.ipc.handle("codeLink.sessionCells", (projectId) => ctx.codeLink.sessionCells(projectId));
      ctx.ipc.handle("codeLink.openPr", (projectId, itemId) => ctx.codeLink.openPr(projectId, itemId));
      ctx.ipc.handle("codeLink.mergeLocal", (projectId, itemId) => ctx.codeLink.mergeLocal(projectId, itemId));
      ctx.ipc.handle("codeLink.prChecks", (projectId, itemId) => ctx.codeLink.openPrChecks(projectId, itemId));
      ctx.ipc.handle("codeLink.merge", (projectId, itemId) => ctx.codeLink.land(projectId, itemId));
      ctx.ipc.handle("codeLink.startTickets", (projectId, request) => ctx.codeLink.startTickets(projectId, { ...request, asked: true }));
      ctx.ipc.handle("codeLink.resolveMerge", (projectId, itemId, requestedBy) => ctx.codeLink.resolveMerge(projectId, itemId, requestedBy, {}, { asked: true }));
      ctx.ipc.handle("codeLink.worktree", (projectId, itemId) => ctx.codeLink.worktreeOf(projectId, itemId));
      ctx.ipc.handle("codeLink.worktrees", (projectId) => ctx.codeLink.worktreesOf(projectId));
      ctx.ipc.handle("codeLink.leftBranches", (projectId) => ctx.codeLink.leftBranchesOf(projectId));
      ctx.ipc.handle("codeLink.worktreeOverview", () => ctx.codeLink.worktreeOverview());
      ctx.ipc.handle("codeLink.worktreeSize", (projectId, dir) => ctx.codeLink.worktreeSize(projectId, dir));
      ctx.ipc.handle("codeLink.removeWorktrees", (projectId, dirs, strays) => ctx.codeLink.removeWorktrees(projectId, dirs, strays === true));
      ctx.ipc.handle("codeLink.adoptBranch", (projectId, repoId, branch) => ctx.codeLink.adoptBranch(projectId, repoId, branch));
      ctx.ipc.handle("codeLink.connection", (projectId, repoId) => ctx.codeLink.connection(projectId, repoId));
      ctx.ipc.handle("codeLink.connect", (projectId, repoId, mode) => ctx.codeLink.connect(projectId, repoId, mode));
      ctx.ipc.handle("codeLink.setupInTerminal", (engineId, step) => ctx.codeLink.setupInTerminal(engineId, step));
      ctx.ipc.handle("codeLink.startDefaults", () => ctx.codeLink.startDefaults());
      ctx.ipc.handle("codeLink.herdrStatus", () => ctx.codeLink.herdrStatus());
      ctx.ipc.handle("codeLink.gh", () => probeGh());
      ctx.ipc.handle("codeLink.terminalWindow", (projectId) => ctx.codeLink.terminalWindow(projectId));
      ctx.ipc.handle("codeLink.showSession", (projectId, sessionId) => ctx.codeLink.showSession(projectId, sessionId));
      ctx.ipc.handle("codeLink.startLoose", (projectId, input) => ctx.codeLink.startLoose(projectId, input));
      ctx.ipc.handle("codeLink.timeline", (projectId, itemId) => ctx.codeLink.timeline(projectId, itemId));
      ctx.ipc.handle("codeLink.changes", (projectId, itemId, opts) => ctx.codeLink.changes(projectId, itemId, opts));
      ctx.ipc.handle("codeLink.changeFile", (projectId, itemId, opts) => ctx.codeLink.changeFile(projectId, itemId, opts));
      ctx.ipc.handle("codeLink.changesSummary", (projectId, itemId) => ctx.codeLink.changesSummary(projectId, itemId));
      ctx.ipc.handle("codeLink.markReviewed", (projectId, itemId, opts) => ctx.codeLink.markReviewed(projectId, itemId, opts));
      ctx.ipc.handle("codeLink.openInEditor", (projectId, itemId, opts) => ctx.codeLink.openInEditor(projectId, itemId, opts));
      ctx.ipc.handle("codeLink.scorecard", (days) => ctx.codeLink.scorecard(Date.now(), typeof days === "number" ? days : 30));
      ctx.ipc.handle("codeLink.stopSession", (projectId, sessionId) => ctx.codeLink.stopSession(projectId, sessionId));
      ctx.ipc.handle("codeLink.conversation", (projectId, sessionId, before, after) => {
        const read = ctx.codeLink.conversation(projectId, sessionId, before, after);
        return read && before === undefined ? { ...read, usage: ctx.codeLink.usage(projectId, sessionId) } : read;
      });
      ctx.ipc.handle("codeLink.sessionPanel", (projectId, sessionId) => ctx.codeLink.sessionPanel(projectId, sessionId));
      ctx.ipc.handle("codeLink.sessionSay", (projectId, sessionId, text) => ctx.codeLink.sessionSay(projectId, sessionId, text));
      ctx.ipc.handle("codeLink.sessionDrop", (projectId, sessionId, paths) => ctx.codeLink.sessionDrop(projectId, sessionId, paths));
      ctx.ipc.handle("codeLink.sessionAnswer", (projectId, sessionId, which) => ctx.codeLink.sessionAnswer(projectId, sessionId, which));
      ctx.ipc.handle("codeLink.sessionTrust", (projectId, sessionId, which) => ctx.codeLink.sessionTrust(projectId, sessionId, which));
      ctx.ipc.handle("codeLink.sessionChoose", (projectId, sessionId, choice) => ctx.codeLink.sessionChoose(projectId, sessionId, choice));
      ctx.ipc.handle("codeLink.sessionEscape", (projectId, sessionId) => ctx.codeLink.sessionEscape(projectId, sessionId));
      ctx.ipc.handle("codeLink.sessionTail", (projectId, sessionId, lines) => ctx.codeLink.sessionTail(projectId, sessionId, lines));
      ctx.ipc.handle("codeLink.handoff", (projectId, threadId) => ctx.codeLink.handoffOf(projectId, threadId));
      ctx.ipc.handle("codeLink.toTerminal", (projectId, threadId) => ctx.codeLink.toTerminal(projectId, threadId));
      ctx.ipc.handle("codeLink.backToPanel", (projectId, threadId) => ctx.codeLink.backToPanel(projectId, threadId));
      ctx.ipc.handle("codeLink.claimThread", (projectId, threadId) => ctx.codeLink.claimThread(projectId, threadId));
      ctx.ipc.handle("codeLink.toCli", (projectId, threadId, engineId) => ctx.codeLink.toCli(projectId, threadId, engineId));
      ctx.ipc.handle("codeLink.herdrInstall", () => ctx.codeLink.herdrInstall());
      ctx.ipc.handle("codeLink.installHerdr", () => ctx.codeLink.installHerdr());
      ctx.ipc.handle("codeLink.reviewList", (projectId, opts) => ctx.codeLink.review.list(projectId, opts));
      ctx.ipc.handle("codeLink.reviewSaid", (projectId, query) => ctx.codeLink.review.saidIn(projectId, query));
      ctx.ipc.handle("codeLink.reviewOpen", (projectId, ref) => ctx.codeLink.review.open(projectId, ref));
      ctx.ipc.handle("codeLink.sessionTickets", (projectId, sessionId) => ctx.codeLink.review.tickets(projectId, sessionId));
      ctx.ipc.handle("codeLink.reviewRaw", (projectId, sessionId) => ctx.codeLink.rawOutput(projectId, sessionId));
      ctx.ipc.handle("codeLink.resumeInTerminal", (projectId, sessionId) => ctx.codeLink.resumeInTerminal(projectId, sessionId));
      ctx.ipc.handle("codeLink.resumeSession", (projectId, sessionId) => ctx.codeLink.resumeSession(projectId, sessionId));
    });
    // Only on a general look: when an agent's turn failed, gh is never the cause.
    this.home.inject(["doctor"], (ctx) => {
      const doctor = contract(ctx, "doctor");
      doctor?.check({ id: "gh", title: () => CODE_WORDS(doctor.locale())("ghTitle"), applies: (topic) => !(topic as { engineId?: string }).engineId, run: async () => ghRow(await probeGh(), CODE_WORDS(doctor.locale())) });
    });
    this.home.inject(["contributions"], (ctx) => contribute(ctx, { ctx: this.ctx, codeLink: this, herdr: this.herdr, words: () => this.words() }));
    this.herdr.follow(this.home);

    const timer = this.config.scanMs > 0 ? setInterval(() => { if (this.scanDue()) void this.scanOpen(); }, this.config.scanMs) : null;
    timer?.unref?.();
    this.home.on("desktop/seen", (seen) => {
      this.seen = seen;
      if (seen && this.config.scanMs > 0 && Date.now() - this.openScannedAt >= this.config.scanMs) void this.scanOpen();
    });
    // Sessions are judged more often than repositories are scanned: a process that is gone should read as gone within seconds.
    const sweeper =
      this.config.sweepMs > 0
        ? setInterval(() => {
            for (const projectId of this.ctx.db.openIds()) this.sessions.sweep(projectId);
          }, this.config.sweepMs)
        : null;
    sweeper?.unref?.();
    // Worktrees left by tickets that finished before this start, or whose keeping time ran out since, go on these passes.
    const tidier = this.config.worktreeSweepMs > 0 ? setInterval(() => void this.worktreeCare.sweep(), this.config.worktreeSweepMs) : null;
    tidier?.unref?.();
    if (tidier) this.worktreeCare.soon(WORKTREE_START_MS);
    return () => {
      if (timer) clearInterval(timer);
      if (sweeper) clearInterval(sweeper);
      if (tidier) clearInterval(tidier);
      this.worktreeCare.dispose();
      for (const { timer } of this.asked.values()) clearTimeout(timer);
      this.asked.clear();
      if (this.autoConnectTimer) clearTimeout(this.autoConnectTimer);
    };
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  links(projectId: string, itemId?: string): CodeLinkView[] {
    return this.store.links(projectId, itemId);
  }

  deliveries(projectId: string, itemId?: string): DeliveryView[] {
    return this.store.deliveries(projectId, itemId);
  }

  private currentLinks(projectId: string, itemId: string): CodeLinkView[] {
    return currentLinks(this.store, projectId, itemId);
  }

  proposals(projectId: string, itemId?: string): ProposalView[] {
    return this.store.proposals(projectId, itemId, "open");
  }

  /** A ticket's code as one read for whoever is not looking at the desktop: an IM card, an agent asking. */
  summary(projectId: string, itemId: string): CodeSummaryView {
    const delivery = this.store.currentDelivery(projectId, itemId);
    const current = this.currentLinks(projectId, itemId);
    const primary = primaryOf(current);
    const links = primary ? [primary, ...current.filter((l) => l.id !== primary.id)] : [];
    const sessions = this.store.sessions(projectId, { itemId, ...(delivery ? { delivery: delivery.sequence } : {}) });
    const live = sessions.find((s) => s.state !== "ended") ?? null;
    return {
      delivery: delivery ? { sequence: delivery.sequence, state: delivery.state } : null,
      links: links.map((l) => ({
        repo: this.ctx.repos.get(projectId, l.repoId)?.name ?? l.repoId,
        branch: l.branch || null,
        ahead: l.ahead,
        behind: l.behind,
        prNumber: l.prNumber,
        prUrl: l.prUrl,
        prState: l.prState,
        mergedSha: l.mergedSha,
        lastCommitAt: l.headAt
      })),
      session: live
        ? { id: live.id, mode: live.mode, agent: live.agent, state: live.state, summary: live.summary, activity: live.ask ? askLine(live.ask, this.words()) : doingLine(live, this.words()), blocked: live.blocked, threadId: live.threadId, worktree: live.worktree, lastEventAt: live.lastEventAt ?? live.startedAt }
        : null,
      proposals: this.store.proposals(projectId, itemId, "open").map((p) => ({ id: p.id, kind: p.kind, toStatus: p.toStatus, reason: p.reason }))
    };
  }

  unlinked(projectId: string): UnlinkedBranch[] {
    return this.scans.unlinkedByProject.get(projectId) ?? [];
  }

  /** What the last scan found ahead of the default branch with no ticket holding it. */
  unmerged(projectId: string): UnmergedBranch[] {
    return this.scans.unmergedByProject.get(projectId) ?? [];
  }

  repoStates(projectId: string): RepoStateView[] {
    return this.store.repoStates(projectId);
  }

  repoState(projectId: string, repoId: string): RepoStateView | null {
    return this.store.repoState(projectId, repoId);
  }

  async remoteIdentity(remote: string): Promise<RemoteIdentity> {
    const checkout = this.ctx.repos.checkout(remote).checkout;
    if (!checkout || !fs.existsSync(checkout)) return { host: null, login: null };
    if (githubHttps(remote) && await this.ctx.github.usesHelper(this.git, checkout)) {
      const account = await this.githubAccount();
      return { host: "github.com", login: account?.replace(/^@/, "") ?? null, tomrade: true };
    }
    return readRemoteIdentity(this.git, checkout, remote);
  }

  private githubAccount(): Promise<string | null> {
    return this.ctx.github.account().catch(() => null);
  }

  async githubCredentialAccount(projectId: string, repoId: string): Promise<string | null> {
    const repo = this.ctx.repos.get(projectId, repoId);
    const state = this.store.repoState(projectId, repoId);
    if (!repo || !githubHttps(repo.remote) || !this.ctx.repos.checkout(repo.remote).checkout || state?.remote !== "unreachable" || classifyRemoteFailure(state.remoteDetail ?? "") !== "credentials") return null;
    return this.githubAccount();
  }

  async useGithubCredential(projectId: string, repoId: string): Promise<RepoStateView> {
    const repo = this.ctx.repos.get(projectId, repoId);
    if (!repo || !githubHttps(repo.remote)) throw new Error("Choose an HTTPS GitHub repository to use Tomrade's account.");
    const checkout = this.ctx.repos.checkout(repo.remote).checkout;
    if (!checkout || !fs.existsSync(checkout)) throw new Error("Choose this repository's checkout first.");
    if (!await this.githubAccount()) throw new Error("Connect your GitHub account in Tomrade first.");
    const origin = await new GitFolder(this.git, checkout).remoteUrl();
    if (!origin || !githubHttps(origin) || normalizeRemote(origin) !== normalizeRemote(repo.remote)) throw new Error("The checkout's origin has changed. Choose the checkout again.");
    await this.ctx.github.installHelper(this.git, checkout);
    return this.probeAndRecord(projectId, repoId, checkout, repo.defaultBranch);
  }

  async recheckRemote(projectId: string, repoId: string): Promise<RepoStateView> {
    const repo = this.ctx.repos.get(projectId, repoId);
    const checkout = repo ? this.ctx.repos.checkout(repo.remote).checkout : null;
    if (!repo || !checkout || !fs.existsSync(checkout)) throw new Error("Choose this repository's checkout first.");
    await this.scans.migrateCredentialHelpers(projectId);
    return this.probeAndRecord(projectId, repoId, checkout, repo.defaultBranch);
  }

  private async probeAndRecord(projectId: string, repoId: string, checkout: string, branch: string): Promise<RepoStateView> {
    await this.scans.inFlight.get(projectId);
    const probe = await probeRemote(this.git, checkout, branch);
    const reachable = probe.state !== "offline";
    const state = this.store.upsertRepoState(projectId, repoId, {
      remote: reachable ? "ok" : "unreachable",
      remoteDetail: probe.detail,
      ...(reachable ? { remoteAt: Date.now() } : {})
    });
    if (reachable) {
      for (const session of this.store.sessions(projectId, { live: true })) {
        if (session.repoId === repoId && session.blocked === "credentials") this.store.patchSession(projectId, session.id, { blocked: null, state: "idle", activity: null });
      }
    }
    this.notify(projectId);
    return state;
  }

  /**
   * Conversations that ended before Tomrade kept their titles: each finds its
   * record by the agent's session id, read as its agent's engine says, and
   * keeps the title once found. Each session is looked for once.
   */
  findTitles(projectId: string): boolean {
    let found = false;
    for (const s of this.store.sessions(projectId)) {
      if (s.title || s.itemIds.length || !s.externalId || s.state !== "ended" && s.state !== "lost") continue;
      const record = recordOf(this.ctx, s.agent);
      if (!record?.title || this.titlesLooked.has(s.id)) continue;
      this.titlesLooked.add(s.id);
      const transcript = s.transcript ?? record.find(s.externalId, { cwd: s.cwd ?? null });
      const title = transcript ? record.title(transcript) : null;
      if (!title) continue;
      this.store.patchSession(projectId, s.id, { title, transcript, prompted: true });
      found = true;
    }
    return found;
  }

  /**
   * A session's conversation from its agent's own record, read-only: its end, the stretch `before` an earlier read's
   * start, or what came `after` an earlier read's `next`. Null when Tomrade cannot read that agent's record.
   */
  conversation(projectId: string, sessionId: string, before?: number, after?: number): RecordRead | null {
    const s = this.store.session(projectId, sessionId);
    if (!s?.externalId) return null;
    const record = recordOf(this.ctx, s.agent);
    const file = record ? (s.transcript ?? this.recordFile(s.agent, s.externalId, record, s.cwd ?? null)) : null;
    const read = record && file ? record.read(file, before !== undefined ? { before } : after !== undefined ? { after } : undefined) : null;
    if (read || !s.recordSavedAt) return read;
    // The agent's own record is gone (its CLI cleans old ones up) or unreadable here: what was saved when it ended.
    const saved = snapshotFile(this.recordsDir(), s.agent, s.externalId);
    return saved ? readSnapshot(saved, before) : null;
  }

  /** The tokens a session's record counts: the whole session's, and its turn from the person's last line; null when its agent's record cannot be read. */
  usage(projectId: string, sessionId: string): RecordUsage | null {
    const s = this.store.session(projectId, sessionId);
    if (!s?.externalId) return null;
    const record = recordOf(this.ctx, s.agent);
    const file = record?.usage ? (s.transcript ?? this.recordFile(s.agent, s.externalId, record, s.cwd ?? null)) : null;
    if (!record?.usage || !file) return null;
    const from = this.usageCounts.get(file) ?? null;
    let count: RecordUsageCount | null = null;
    try {
      count = record.usage(file, from);
    } catch (err) {
      this.ctx.logger.warn(`counting session ${sessionId}'s tokens failed: ${errorMessage(err)}`);
    }
    this.usageCounts.delete(file);
    if (!count) return null;
    this.usageCounts.set(file, count);
    if (this.usageCounts.size > USAGE_COUNTS) this.usageCounts.delete(this.usageCounts.keys().next().value!);
    return { total: count.total, turn: count.turn };
  }

  /** Where an agent keeps a conversation's record, looked for once: the agent's folder is not read through on every read. */
  private recordFile(agent: string, externalId: string, record: NonNullable<ReturnType<typeof recordOf>>, cwd: string | null): string | null {
    const key = `${agent}:${externalId}`;
    const known = this.recordFiles.get(key);
    if (known && fs.existsSync(known)) return known;
    const found = record.find(externalId, { cwd });
    if (found) this.recordFiles.set(key, found);
    else this.recordFiles.delete(key);
    return found;
  }

  /**
   * A ticket session's conversation, saved on this machine as it ends, so it reads back after its agent cleans its
   * own records up. Never synced and never a delivery's file; a failure is only logged.
   */
  private async saveRecord(session: SessionView): Promise<void> {
    if (!session.itemIds.length || !session.externalId) return;
    try {
      // After the hook that ended it has its answer.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const record = recordOf(this.ctx, session.agent);
      const file = record ? (session.transcript ?? record.find(session.externalId, { cwd: session.cwd ?? null })) : null;
      const to = snapshotFile(this.recordsDir(), session.agent, session.externalId);
      if (!record || !file || !to) return;
      const saved = await saveSnapshot(to, session.agent, record, file);
      if (saved) this.store.patchSession(session.projectId, session.id, { recordSavedAt: Date.now(), recordCut: saved.cut });
    } catch (err) {
      this.ctx.logger.warn(`saving session ${session.id}'s conversation failed: ${errorMessage(err)}`);
    }
  }

  private recordsDir(): string {
    return path.join(this.ctx.hub.dir ?? path.join(os.tmpdir(), "tomrade"), "sessions", "records");
  }

  /**
   * One conversation holding the same ticket in two live rows — a claim made again after Tomrade restarted, before a
   * claim looked for its own row: the earliest keeps the ticket, a later one lets it go and ends once it holds nothing.
   */
  private foldTwinClaims(projectId: string): void {
    const kept = new Set<string>();
    let changed = false;
    const live = this.store.sessions(projectId, { live: true }).filter((s) => !!s.externalId && s.threadId === null && s.endedAt === null && s.state !== "lost");
    for (const s of live.sort((a, b) => a.startedAt - b.startedAt)) {
      const twins = s.itemIds.filter((id) => kept.has(`${s.agent}:${s.externalId}:${id}`));
      for (const id of s.itemIds) kept.add(`${s.agent}:${s.externalId}:${id}`);
      if (!twins.length) continue;
      const rest = s.itemIds.filter((id) => !twins.includes(id));
      this.store.patchSession(projectId, s.id, { itemIds: rest, ...(rest.length ? {} : { branch: "" }) });
      if (!rest.length) this.sessions.end(projectId, s.id, "ended", true, "an earlier row of its conversation holds its ticket");
      changed = true;
    }
    if (changed) this.notify(projectId);
  }

  /**
   * Notes on a thread, and on its agent's own ids, what is known of it by its row: without that nothing leads to those
   * it went on from, nor from such an id to it. A ticket that is not there to look at leaves a doubt, as this stays.
   */
  private keepOrigin(projectId: string, threadId: string): void {
    const inbox = contract(this.home, "inbox");
    const call = { run: { id: "", projectId, threadId } };
    const read = inbox ? this.readBefore(projectId, call, []).map((one) => this.ctx.items.get(one.projectId, one.itemId)) : [];
    const note = (words: WordsIn) => {
      this.noteReaders(words, projectId, [threadId]);
      for (const id of Object.values(this.home.get("agent")?.store.external(projectId, threadId) ?? {})) this.readAside(words, id);
    };
    if (this.toldByOutsider(projectId, threadId) || read.some((item) => item && inbox!.fromOutside(item))) note("outside");
    if (this.doubted(projectId, threadId) || this.tookOn(projectId, call, []) || read.includes(null)) note("maybe");
  }

  /** Ends the sessions whose conversation no longer exists and drops the link to it. */
  private cutDeadThreads(agent: Context["agent"], projectId: string): void {
    for (const s of this.store.sessions(projectId)) {
      if (!s.threadId || agent.store.thread(projectId, s.threadId)) continue;
      if (s.state !== "ended" && s.state !== "lost") this.sessions.end(projectId, s.id, "ended", true, "its conversation was deleted");
      // While its agent is there, the thread says what set it going. Ended just now, one without a process is not.
      if (this.sessions.isThere(this.store.session(projectId, s.id) ?? s)) continue;
      // Its terminal may be opening still, and then go on from what was said there.
      if (this.hasHeard(s)) this.store.readOutside(projectId, this.readersOf(s));
      if (this.inDoubt(s)) this.store.mayHaveReadOutside(projectId, this.readersOf(s));
      this.store.patchSession(projectId, s.id, { threadId: null });
    }
  }

  /** `live` leaves out the ended ones, most of the table, in the query itself. */
  sessionsOf(projectId: string, itemId?: string, filter: Omit<SessionFilter, "itemId"> = {}): SessionView[] {
    return this.store.sessions(projectId, { ...(itemId ? { itemId } : {}), ...filter });
  }

  /** What the assistant panel can do with a terminal session besides read its conversation. */
  sessionPanel(projectId: string, sessionId: string): SessionPanelView {
    return this.panel.view(projectId, sessionId);
  }

  /** Text into a terminal session's pane, with Enter, as typed at its keyboard; false when it could not go. */
  sessionSay(projectId: string, sessionId: string, text: string): Promise<boolean> {
    return this.panel.say(projectId, sessionId, text);
  }

  /** Files dropped on a terminal session: their paths pasted into its pane; false when they could not go. */
  sessionDrop(projectId: string, sessionId: string, paths: string[]): Promise<boolean> {
    return this.panel.drop(projectId, sessionId, paths);
  }

  /** Esc in a terminal session's pane, as pressed at its keyboard; false when it could not go. */
  sessionEscape(projectId: string, sessionId: string): Promise<boolean> {
    return this.panel.escape(projectId, sessionId);
  }

  /** The agent's declared keys for its permission prompt, pressed in the session's pane while it shows one; see `SessionPanel.answer`. */
  sessionAnswer(projectId: string, sessionId: string, which: "allow" | "deny"): Promise<AnswerResult> {
    return this.panel.answer(projectId, sessionId, which);
  }

  /** A folder's trust on a terminal session's pane answered from its card; see `SessionPanel.trust`. */
  sessionTrust(projectId: string, sessionId: string, which: "trust" | "exit"): Promise<AnswerResult> {
    return this.panel.trust(projectId, sessionId, which);
  }

  /** A question's choice picked on a terminal session's pane from its card; see `SessionPanel.choose`. */
  sessionChoose(projectId: string, sessionId: string, choice: string): Promise<AnswerResult> {
    return this.panel.choose(projectId, sessionId, choice);
  }

  /**
   * A session on no ticket, spoken to for the first time: the open ticket its first words sound like, by the same
   * search find_similar makes, kept to offer the person. Asked once; nothing found, nothing offered.
   */
  private async guess(session: SessionView, prompt: string): Promise<void> {
    const said = firstWords(prompt);
    const tools = this.ctx.get("tools");
    if (!said || !guessable(session) || !tools?.has("find_similar")) return;
    try {
      const answer = await tools.execute("find_similar", { title: said, limit: 5 }, { by: AUTHOR, projectId: session.projectId });
      const itemId = similarIds(answer).find((id) => this.claimable(session.projectId, id, session.id));
      const item = itemId ? this.ctx.items.get(session.projectId, itemId) : null;
      const now = this.store.session(session.projectId, session.id);
      if (!item || !now || !guessable(now)) return;
      this.guesses.set(session.id, { itemId: item.id, key: item.key, title: item.title });
      this.notify(session.projectId);
    } catch (err) {
      this.ctx.logger.warn(`guessing session ${session.id}'s ticket failed: ${errorMessage(err)}`);
    }
  }

  /** A ticket the session could take on now: open, unlocked, and no other live session working it. */
  private claimable(projectId: string, itemId: string, sessionId: string): boolean {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item || item.kind !== "ticket" || item.humanLocked || item.status === "done" || item.status === "cancelled") return false;
    return !this.store.sessions(projectId, { itemId, live: true }).some((s) => s.id !== sessionId && s.state !== "lost" && s.endedAt === null && Date.now() - (s.lastEventAt ?? s.startedAt) < END_AFTER_MS);
  }

  /** The ticket a session's first words sound like, while it holds none, has not been told to go without, and the ticket is still free. */
  guessOf(projectId: string, sessionId: string): TicketGuess | null {
    const guess = this.guesses.get(sessionId);
    if (!guess) return null;
    const session = this.store.session(projectId, sessionId);
    const item = this.ctx.items.get(projectId, guess.itemId);
    if (!session || !guessable(session) || !item || !this.claimable(projectId, item.id, sessionId)) return null;
    return { itemId: item.id, key: item.key, title: item.title };
  }

  /**
   * The person took the guess: the session works that ticket from now on, as a claim makes it, and its agent hears at
   * its next step to claim it for the branch and conventions. Null when there is no guess to take any more.
   */
  takeGuess(projectId: string, sessionId: string): { key: string } | null {
    const guess = this.guessOf(projectId, sessionId);
    this.guesses.delete(sessionId);
    const item = guess ? this.ctx.items.get(projectId, guess.itemId) : null;
    if (!guess || !item) return null;
    this.attach(projectId, sessionId, item.id, "", this.store.ensureActiveDelivery(projectId, item.id, item.updatedAt).sequence);
    if (item.status === "backlog" || item.status === "todo") this.ctx.items.update(projectId, item.id, { status: "doing" }, "human");
    this.sessions.tell(sessionId, `Tomrade: the person picked ${item.key} (${item.title}) for this conversation. Call claim_ticket("${item.key}") now for its branch and conventions, and work on that branch.`);
    return { key: item.key };
  }

  /** The person said the session needs no ticket: recorded as work_without_ticket records it, in `words`, and the guess goes. */
  goWithoutTicket(projectId: string, sessionId: string, words: string): boolean {
    this.guesses.delete(sessionId);
    const session = this.store.session(projectId, sessionId);
    if (!session || !guessable(session)) return false;
    this.store.patchSession(projectId, sessionId, { withoutTicket: words });
    this.sessions.tell(sessionId, "Tomrade: the person said in Tomrade that this conversation needs no ticket; go on without one.");
    this.notify(projectId);
    return true;
  }

  /** The last lines on a terminal session's pane; null without a pane, or when it is gone. */
  sessionTail(projectId: string, sessionId: string, lines: number): Promise<string | null> {
    return this.panel.tail(projectId, sessionId, lines);
  }

  /** Where a conversation runs, here or in a terminal, and whether it can move now; see `Handoff`. */
  handoffOf(projectId: string, threadId: string): HandoffView {
    return this.handoff.view(projectId, threadId);
  }

  /** The conversation to a terminal cell, its runtime here closed first. */
  toTerminal(projectId: string, threadId: string): Promise<HandoffResult> {
    return this.handoff.toTerminal(projectId, threadId);
  }

  /** The conversation back to the panel, once its CLI exited. */
  backToPanel(projectId: string, threadId: string): Promise<HandoffResult> {
    return this.handoff.backToPanel(projectId, threadId);
  }

  /** A panel conversation claims a ticket for the code it writes; see `Claims`. */
  claimThread(projectId: string, threadId: string): Promise<ClaimResult> {
    return this.claims.claim(projectId, threadId);
  }

  /** A built-in assistant's conversation handed to a CLI agent in a terminal cell; see `Handoff.toCli`. */
  toCli(projectId: string, threadId: string, engineId: string): Promise<HandoffResult> {
    return this.handoff.toCli(projectId, threadId, engineId);
  }

  /**
   * Asked on every session change while a list shows: it reads the live rows and a handful of ended ones, not the whole
   * history; each live pane's last lines through the glance, at most once per event and every few seconds.
   */
  async recentSessions(projectId: string, now = Date.now()): Promise<RecentSession[]> {
    const rows = this.store.recentSessions(projectId, now - RECENT_ENDED_MS, RECENT_ENDED_MAX);
    const isEnded = (s: SessionView) => s.state === "ended" || s.state === "lost";
    const ended = rows.filter(isEnded);
    const outcomes = ended.length ? this.review.outcomes(projectId, ended) : new Map<string, SessionOutcome>();
    const glances = await this.panel.glance(rows.filter((s) => !isEnded(s)), now);
    return rows.map((s) => ({ ...s, approval: false, prompt: null, tail: null, ...glances.get(s.id), outcome: outcomes.get(s.id) ?? null }));
  }

  /** The Terminal window's bar: the same glance at these live sessions' panes the panel's cards have, from the same reads. */
  async sessionGlances(projectId: string, sessionIds: string[]): Promise<Map<string, SessionGlance>> {
    const sessions = sessionIds.flatMap((id) => this.store.session(projectId, id) ?? []);
    return sessions.length ? this.panel.glance(sessions) : new Map();
  }

  /** What came of each of these ended sessions, by id, the way every list says it. */
  sessionOutcomes(projectId: string, sessionIds: string[]): Map<string, SessionOutcome> {
    const sessions = sessionIds.flatMap((id) => this.store.session(projectId, id) ?? []);
    return sessions.length ? this.review.outcomes(projectId, sessions) : new Map();
  }

  /** Which Terminal window cell shows each session; empty while no window shows the project. */
  async sessionCells(projectId: string): Promise<Record<string, number>> {
    try {
      return ((await this.ctx.serial("codeLink/session-cells", projectId)) as Record<string, number> | undefined) ?? {};
    } catch (error) {
      this.ctx.logger.warn(`codeLink/session-cells: ${errorMessage(error)}`);
      return {};
    }
  }

  /** The Terminal window's cells show other sessions now: the windows that name cells read them again. */
  cellsChanged(projectId: string): void {
    this.home.get("ipc")?.send("codeLink.cellsChanged", projectId);
  }

  /**
   * A finished ticket's work is put away once: its sessions end, and its threads — with a session or
   * without one — go to the archive. A running thread waits for its run to end; a thread a person
   * brought back from the archive stays where they put it.
   */
  private archiveCompletedSessions(projectId: string): void {
    const agent = this.ctx.get("agent");
    if (!agent) return;
    const running = new Set(agent.activeRuns().map(({ thread }) => thread.id));
    const done = (itemId: string) => this.ctx.items.get(projectId, itemId)?.status === "done";
    const sessions = this.store.sessions(projectId, { live: true });
    let changed = false;
    for (const session of sessions) {
      // Shared sessions stay available while any associated ticket still needs work.
      if (!session.itemIds.length || !session.itemIds.every(done)) continue;
      if (session.threadId && running.has(session.threadId)) continue;
      this.sessions.end(projectId, session.id, "ended", true, "its tickets are done");
      changed = true;
    }
    for (const thread of agent.store.threads(projectId, null)) {
      if (!thread.itemId || thread.restored || running.has(thread.id)) continue;
      const shared = sessions.filter((session) => session.threadId === thread.id).flatMap((session) => session.itemIds);
      if (![thread.itemId, ...shared].every(done)) continue;
      agent.archiveThread(projectId, thread.id);
      changed = true;
    }
    if (changed) this.notify(projectId);
  }

  lastScanAt(projectId: string): number | null {
    return this.scans.scannedAt.get(projectId) ?? null;
  }

  /** This machine's worktree for the ticket's most recent thread, if one was started here. */
  /** Only a command an engine declares can be run this way; the page names the engine and the step, never the command. */
  async setupInTerminal(engineId: string, step: "install" | "signIn"): Promise<{ launched: boolean; command: string }> {
    const agent = this.ctx.get("agent");
    const setup = (await agent?.engineViews())?.find((e) => e.id === engineId)?.setup;
    const declared = step === "install" ? setup?.install[0] : setup?.signIn;
    if (!declared) throw new Error(`${engineId} has no ${step} command`);
    // Signing in runs the CLI Tomrade found, wherever that was: a terminal without Node or Tomrade's folders finds no bare name.
    const found = step === "signIn" ? (await agent?.engineOf(engineId)?.available().catch(() => null))?.cli : undefined;
    const cli = found?.state === "ready" ? found : undefined;
    const command = cli ? locatedCommand(declared, cli.name, cli.path) : declared;
    const { launched } = await this.herdr.setup(command, path.join(this.sessionDir("setup"), engineId), terminalPath(cli));
    return { launched, command };
  }

  worktreeOf(projectId: string, itemId: string): string | null {
    for (const link of this.currentLinks(projectId, itemId)) {
      const dir = link.threadId ? this.worktrees.get(link.threadId) : undefined;
      if (dir && fs.existsSync(dir)) return dir;
    }
    return null;
  }

  /** The worktrees Tomrade made for the project's repositories on this machine, with what holds each. */
  worktreesOf(projectId: string): Promise<WorktreeView[]> {
    return this.worktreeCare.list(projectId);
  }

  /** The finished tickets' branches the project's checkouts still have with no worktree on them, and what holds each. */
  leftBranchesOf(projectId: string): Promise<LeftBranch[]> {
    return this.worktreeCare.branches(projectId);
  }

  /** Every open project's worktrees by repository, and the disk the Hub keeps them on. */
  worktreeOverview(): Promise<WorktreeOverview> {
    return this.worktreeCare.overview();
  }

  worktreeSize(projectId: string, dir: string): Promise<number | null> {
    return this.worktreeCare.size(projectId, dir);
  }

  /** On a person's word. Only the ones nothing would be lost with go; the rest come back with what holds them. `strays`: they were told git cannot check a folder it no longer knows. */
  removeWorktrees(projectId: string, dirs: string[], strays = false): Promise<WorktreeRemoval[]> {
    return this.worktreeCare.remove(projectId, dirs, strays);
  }

  /** One pass now over every open project's finished worktrees and the branches left of earlier ones, as the timer makes; how many worktrees went. */
  sweepWorktrees(): Promise<number> {
    return this.worktreeCare.sweep();
  }

  // ── writes ─────────────────────────────────────────────────────────────────

  /** A person answering a proposal: accepting writes the status as a human write; either way the row is settled. */
  resolve(projectId: string, proposalId: string, accept: boolean): ProposalView {
    const proposal = this.store.proposal(projectId, proposalId);
    if (!proposal) throw new Error(`unknown proposal ${proposalId}`);
    if (proposal.state !== "open") return proposal;
    // The person's word that the passing merge delivered this ticket: its link reads as merged by that commit.
    if (accept && proposal.reason.startsWith(LANDED_ELSEWHERE) && proposal.linkId && proposal.evidenceSha) {
      const link = this.store.links(projectId, proposal.itemId).find((l) => l.id === proposal.linkId);
      if (link && !link.mergedSha) this.store.patchLink(projectId, link.id, { mergedSha: proposal.evidenceSha });
    }
    if (accept && proposal.toStatus) this.ctx.items.update(projectId, proposal.itemId, { status: proposal.toStatus }, "human");
    const settled = this.store.setProposalState(projectId, proposalId, accept ? "accepted" : "rejected");
    this.notify(projectId);
    return settled;
  }

  /** Hang a branch on a ticket by hand — for a branch named outside the template. The next scan fills in the rest. */
  linkBranch(projectId: string, itemId: string, repoId: string, branch: string): CodeLinkView {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const repo = this.ctx.repos.get(projectId, repoId);
    if (!repo) throw new Error(`unknown repository ${repoId}`);
    const name = branch.trim().replace(/^origin\//, "");
    if (!name) throw new Error("a branch name is required");
    const link = this.store.upsertLink(projectId, { itemId, repoId, branch: name }, { source: "manual", lastSeenAt: Date.now() });
    this.notify(projectId);
    void this.rescan(projectId).catch((err) => this.ctx.logger.warn(`rescan after linking ${name} failed: ${errorMessage(err)}`));
    return link;
  }

  setRepoPolicy(projectId: string, repoId: string, patch: RepoPolicyPatch): RepoStateView {
    if (!this.ctx.repos.get(projectId, repoId)) throw new Error(`unknown repository ${repoId}`);
    // Known agents only, in their usual order — a plugin's own included; choosing none goes back to the ones found here.
    const known = [...CONNECT_AGENTS, ...this.connectors.keys()].filter((id, at, all) => all.indexOf(id) === at);
    const connectAgents = patch.connectAgents?.length ? known.filter((id) => patch.connectAgents!.includes(id)) : patch.connectAgents && null;
    const state = this.store.upsertRepoState(projectId, repoId, { ...patch, connectAgents });
    this.notify(projectId);
    return state;
  }

  mergeChecks(projectId: string, repoId: string): Promise<MergeCheckView[]> {
    return this.landing.mergeChecks(projectId, repoId);
  }

  allowMerge(projectId: string, repoId: string, engineId: string): Promise<MergeCheckView> {
    return this.landing.allowMerge(projectId, repoId, engineId);
  }

  /** Start or continue a ticket with a local agent — headless here or in the user's terminal, coding or General. See `Starter` for the gates. */
  async start(projectId: string, itemId: string, opts: StartOptions): Promise<StartResult> {
    const { then, late, ...rest } = opts;
    const result = await this.withinStartTimeout(projectId, itemId, this.starter.start(projectId, itemId, rest), late);
    // Only what actually started is remembered, with the engine it settled on: a gate the user had to
    // clear leaves the memory as it was, and an engine the caller left to Tomrade is not lost.
    if (result.ok) {
      // Every starter (Start button, night shift, schedules, follow-ons, MCP) comes through here; a continued thread is not a new start.
      if (!result.continued) contract(this.home, "analytics")?.activate("code.link", "start");
      // What a role chose is the project's way, not this person's habit on this machine: it is not remembered as theirs.
      const byRole = rest.role ? this.home.get("roles")?.get(projectId, rest.role) : null;
      // Only a pick is a habit: not what a guest asked for or a ticket's own work going on, nor, over an earlier pick, a start that names nothing.
      const picked = !rest.guest && !rest.keep && rest.remember !== false && !!(rest.engine || rest.options || rest.permissionMode || rest.playbook || !this.defaults.read());
      if (picked && (!byRole || (!byRole.engines.length && !byRole.permission))) {
        // A terminal's agent takes no mode from here, so a start there says nothing about the one picked before.
        const before = rest.mode === "terminal" ? this.defaults.read() : null;
        const permissionMode = rest.permissionMode ?? (before?.engine === result.engine ? before.permissionMode : undefined);
        const heldMode = permissionMode ? undefined : before?.permissionMode ?? before?.heldMode;
        this.defaults.write({ mode: rest.mode, engine: result.engine, options: rest.options, permissionMode, heldMode, playbook: rest.playbook });
        // A start from a conversation, MCP or another window: every open Start button names the new choice at once.
        this.home.emit("codeLink/start-defaults");
        this.home.get("ipc")?.send("codeLink.startDefaultsChanged");
      }
    }
    // The ticket this one was started ahead of follows it with the same choices once it lands.
    if (result.ok && then && then !== itemId && this.ctx.items.get(projectId, then)) {
      this.followOnStore.add({ projectId, itemId: then, afterItemId: itemId, options: { mode: rest.mode, engine: result.engine, options: rest.options, permissionMode: rest.permissionMode, playbook: rest.playbook }, at: Date.now() });
    }
    return result;
  }

  /** What a guest's start on this ticket would run with, for a card to show first. */
  guestChoice(projectId: string, itemId: string): Promise<GuestChoice> {
    return this.starter.guestChoice(projectId, itemId);
  }

  /** A coding agent started on the person's words with no ticket, in the project's repository folder (else the home folder). */
  startLoose(projectId: string, input: { engine?: string; prompt: string }): Promise<StartResult> {
    if (!input.prompt.trim()) return Promise.resolve({ ok: false, gate: "prompt", message: "say what to do first" });
    return this.starter.startLoose(projectId, { ...input, cwd: this.repositoryFoldersOf(projectId)[0]?.path ?? os.homedir() });
  }

  /** The ticket's conversations by when each began, what it delivered, and two at work in one folder. */
  async timeline(projectId: string, itemId: string): Promise<TicketTimeline> {
    const sessions = [...this.store.sessions(projectId, { itemId }), ...this.store.movedOn(projectId, itemId)];
    const links = currentLinks(this.store, projectId, itemId);
    return ticketTimeline(sessions, links, await this.filesChanged(projectId, primaryOf(links)));
  }

  /**
   * Every open project's merged pull requests of the last `days` local days, by the engine that wrote them: how many
   * passed on their first delivery, and what the engine's own priced runs on them cost. Read from links, deliveries,
   * sessions and runs alone, so each number can be counted again from those records.
   */
  scorecard(now = Date.now(), days = 30): Scorecard {
    const from = windowStart(now, days);
    const agent = this.ctx.get("agent");
    const prs: ScorecardPr[] = [];
    for (const projectId of this.ctx.db.openIds()) {
      const links = this.store.links(projectId);
      const itemIds = [...new Set(links.filter(isMergedPr).map((l) => l.itemId))];
      if (!itemIds.length) continue;
      const threads = agent ? itemIds.flatMap((id) => agent.store.threadsForItem(projectId, id)) : [];
      const linked = agent ? links.flatMap((l) => (l.threadId && !threads.some((t) => t.id === l.threadId) ? [agent.store.thread(projectId, l.threadId)].filter((t) => !!t) : [])) : [];
      const all = [...threads, ...linked];
      prs.push(...scorecardPrs({
        projectId,
        links,
        deliveries: this.store.deliveries(projectId),
        sessions: itemIds.flatMap((itemId) => [...this.store.sessions(projectId, { itemId }), ...this.store.movedOn(projectId, itemId)]),
        threads: all.map((t) => ({ id: t.id, engine: t.engine, itemId: t.itemId })),
        runs: agent ? threads.flatMap((t) => agent.store.runs(projectId, t.id)) : [],
        keys: new Map(itemIds.map((id) => [id, this.ctx.items.get(projectId, id)?.key ?? ""]).filter(([, key]) => !!key) as [string, string][])
      }, from, now));
    }
    const titles = new Map((agent?.allEngines() ?? []).map((e) => [e.id, e.title]));
    return summarizeScorecard(prs, { from, to: now, titles });
  }

  /** Files changed by a branch at a commit: asked of git once, not on every session event the ticket page refreshes on. */
  private readonly filesAt = new Map<string, number | null>();

  /** How many files the ticket's branch changes against its default branch, or its merge did; null where git cannot say. */
  private async filesChanged(projectId: string, link: CodeLinkView | null): Promise<number | null> {
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    const checkout = repo ? this.ctx.repos.checkout(repo.remote).checkout : null;
    if (!link || !repo || !checkout || !fs.existsSync(checkout)) return null;
    const args = link.mergedSha ? ["show", "--name-only", "--format=", link.mergedSha] : link.branch ? ["diff", "--name-only", `${repo.defaultBranch}...${link.branch}`] : null;
    if (!args) return null;
    const key = `${checkout}\0${args.join(" ")}\0${link.headSha ?? ""}`;
    if (this.filesAt.has(key)) return this.filesAt.get(key)!;
    const out = await this.git(args, { cwd: checkout, ok: true }).catch(() => null);
    const files = out && out.code === 0 ? out.stdout.split("\n").filter(Boolean).length : null;
    if (this.filesAt.size > 500) this.filesAt.clear();
    this.filesAt.set(key, files);
    return files;
  }

  /** Stops a session: its run here, and the pane its terminal is; it ends with what it said so far. False when it was not running. */
  async stopSession(projectId: string, sessionId: string): Promise<boolean> {
    const session = this.store.session(projectId, sessionId);
    if (!session || session.state === "ended" || session.state === "lost") return false;
    const agent = this.ctx.get("agent");
    // a terminal's or an idle session's conversation has no run to cancel: the ending is said here
    if (session.threadId) agent?.hold(projectId, session.threadId);
    if (agent && session.threadId) for (const active of agent.activeRuns()) if (active.thread.id === session.threadId) agent.cancel(active.run.id);
    if (session.herdrPane) await this.ctx.get("terminals")?.closePane(session.herdrPane).catch(() => false);
    this.store.patchSession(projectId, session.id, { state: "ended", endedAt: Date.now(), activity: null });
    this.notify(projectId);
    return true;
  }

  /** The engine a ticket can go on with now, past those it stopped on; null when none can. */
  async nextEngine(stopped: readonly string[], need: { capability: EngineCapability; terminal: boolean }): Promise<string | null> {
    const agent = this.ctx.get("agent");
    return agent ? ((await this.starter.takeOver(agent, stopped, need))?.id ?? null) : null;
  }

  /** A Start stuck on a step that never answers (git waiting on a credential prompt, say) fails with the reason instead. */
  private withinStartTimeout(projectId: string, itemId: string, started: Promise<StartResult>, late?: (result: StartResult) => void): Promise<StartResult> {
    const ms = this.config.startTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const key = this.ctx.items.get(projectId, itemId)?.key ?? itemId;
        if (late) started.then(late).catch(() => {});
        reject(new Error(this.words()("startTimedOut", { key, seconds: Math.ceil(ms / 1000) })));
      }, ms);
    });
    return Promise.race([started, timedOut]).finally(() => clearTimeout(timer));
  }

  /** Tickets waiting to start by themselves once another lands. */
  followOns(): FollowOn[] {
    return this.followOnStore.list();
  }

  private async startFollowOn(followOn: FollowOn, landed: Item): Promise<void> {
    const item = this.ctx.items.get(followOn.projectId, followOn.itemId);
    if (!item || item.status === "done" || item.status === "cancelled") return;
    try {
      const result = await this.start(followOn.projectId, followOn.itemId, { ...followOn.options, remember: false });
      if (!result.ok) {
        this.ctx.logger.warn(`${item.key} did not start after ${landed.key} landed: ${result.message}`);
        return;
      }
      const agent = this.ctx.get("agent");
      if (result.threadId && agent) agent.store.appendMessage(followOn.projectId, result.threadId, "system", { type: "note", text: this.words()("followOnStarted", { key: item.key, after: landed.key }) }, null);
    } catch (err) {
      this.ctx.logger.warn(`${item.key} did not start after ${landed.key} landed: ${errorMessage(err)}`);
    }
  }

  // ── herdr ──────────────────────────────────────────────────────────────────

  herdrStatus(): Promise<"notInstalled" | "notRunning" | "running"> {
    return this.herdr.herdrStatus();
  }

  terminalWindow(projectId: string): Promise<boolean> {
    return this.herdr.terminalWindow(projectId);
  }

  showSession(projectId: string, sessionId: string): Promise<boolean> {
    return this.herdr.showSession(projectId, sessionId);
  }

  showInHerdr(projectId: string, itemId: string): Promise<string | null> {
    return this.herdr.showInHerdr(projectId, itemId);
  }

  herdrInstall(): Promise<HerdrInstall> {
    return this.herdr.herdrInstall();
  }

  /** An ended conversation taken up again in a new Terminal window cell, by its agent's resume command; false when no window can, or its agent cannot. */
  resumeInTerminal(projectId: string, sessionId: string): Promise<boolean> {
    const s = this.store.session(projectId, sessionId);
    if (!s || !resumeCommand(s.agent, s.externalId)) return Promise.resolve(false);
    return this.herdr.resumeSession(projectId, sessionId);
  }

  /** An ended session on no ticket taken up again in the background, as the same session; see `Starter.resumeSession`. */
  resumeSession(projectId: string, sessionId: string): Promise<StartResult> {
    return this.starter.resumeSession(projectId, sessionId);
  }

  /** The recording of what a session's pane showed, from the Terminal window's plugin; null without one. */
  async rawOutput(projectId: string, sessionId: string): Promise<RawOutput | null> {
    try {
      return (await this.ctx.serial("codeLink/raw-output", projectId, sessionId)) ?? null;
    } catch (error) {
      this.ctx.logger.warn(`codeLink/raw-output: ${errorMessage(error)}`);
      return null;
    }
  }

  async installHerdr(): Promise<{ launched: boolean; command: string }> {
    return this.herdr.installHerdr(await this.herdrInstall());
  }

  /** What the Start dialog last ran with on this machine; null when nothing usable is remembered. */
  startDefaults(): StartDefaultsView | null {
    return this.defaults.read();
  }

  // ── outside sessions and their connections ─────────────────────────────────

  rebindSessions(projectId: string): number {
    return this.connections.rebindSessions(projectId);
  }

  attach(projectId: string, sessionId: string, itemId: string, branch: string, delivery: number, opts: { replace?: boolean } = {}): void {
    this.connections.attach(projectId, sessionId, itemId, branch, delivery, opts);
  }

  /**
   * A ticket an agent filed from its own terminal, before any claim: its conversation takes it when it holds nothing
   * else — one already working a ticket filed a follow-up, not its next one. The filer is the conversation its
   * connection claimed for, else the one whose hooks announced this call; with neither, the only conversation on that
   * repository, if it is the only one — with two, nothing says whose the ticket is, and the agent's own claim decides.
   */
  private filed(item: Item, connection: string | undefined, announced: Speaker | null): void {
    const { projectId } = item;
    const repoId = this.ctx.boards.get(projectId, item.boardId)?.repoId;
    // An epic is planned, never worked: no session claims or delivers it.
    if (item.kind !== "ticket" || !repoId) return;
    const conversation = (s: Speaker) => s.externalId ?? s.id;
    const open = this.store.sessions(projectId, { live: true }).filter((s) => s.mode === "terminal" && s.threadId === null && s.endedAt === null && s.state !== "lost");
    const live = open.filter((s) => s.agent !== MCP_AGENT && s.repoId === repoId);
    const bound = connection ? this.connections.connectedSessions(projectId, connection) : [];
    const announcer = bound.length ? null : announced;
    const filer = bound.length ? new Set(bound.map(conversation)) : announcer ? new Set([conversation(announcer)]) : null;
    const theirs = filer ? live.filter((s) => filer.has(conversation(s))) : live;
    if (new Set(theirs.map(conversation)).size !== 1 || theirs.some((s) => s.itemIds.length)) return;
    // It works one it claimed from aside.
    if (open.some((s) => s.agent === MCP_AGENT && s.itemIds.length && conversation(s) === conversation(theirs[0]!))) return;
    // One conversation may have left several rows behind: the one its hooks reached last, not the earlier one a restart left standing.
    const latest = theirs.reduce((best, s) => ((s.lastEventAt ?? s.startedAt) > (best.lastEventAt ?? best.startedAt) ? s : best), theirs[0]!);
    this.attach(projectId, this.connections.freshest(projectId, latest).id, item.id, "", this.store.ensureActiveDelivery(projectId, item.id, item.updatedAt).sequence);
  }

  /**
   * What an agent files after reading an outsider's ticket may be what that ticket told it to say, so it is marked as
   * an outsider's text too. Every ticket the filer's conversation ever took on counts, for it has read them all; of one
   * deleted since nobody can tell. Each that announced it is judged, and the call as one nobody announced unless one
   * `just` did.
   */
  private markFiled(item: Item, call: ToolCall, announced: { all: Speaker[]; just: Speaker[] }): void {
    const inbox = contract(this.home, "inbox");
    if (!inbox) return;
    let outside = true;
    try {
      outside = announced.all.some((s) => this.readOutside(item.projectId, call, [s])) || (!announced.just.length && this.readOutside(item.projectId, call, []));
    } catch (err) {
      // The ticket is filed already: an error here must not say it is not, nor let it pass as the person's.
      this.ctx.logger.warn(`${item.key} is taken for an outsider's text, who filed it could not be told: ${errorMessage(err)}`);
    }
    if (outside) inbox.markOutside(item);
  }

  /**
   * An agent that worked or reviewed an outsider's ticket may be passing on what that one told it to say, so it does
   * not rewrite what the person wrote. Refused rather than marked: a mark would make an outsider's text of the person's
   * words too.
   */
  private keepWords(call: ToolCall): void {
    const inbox = contract(this.home, "inbox");
    const mcp = call.by === `ai:${MCP_AGENT}`;
    if (!inbox || (!mcp && !call.run)) return;
    const { projectId = call.projectId, id, patch } = call.args as { projectId?: string; id: string; patch: { title?: string; body?: string | null } };
    const item = projectId ? (this.ctx.items.get(projectId, id) ?? this.ctx.items.getByKey(projectId, id)) : null;
    if (!item || (patch.title === undefined && patch.body === undefined)) return;
    if (call.run) this.sessions.ranEdit(item, patch, call.run.threadId);
    const announced = mcp ? this.sessions.editors(item, patch) : { sessions: [], sure: false };
    if ((patch.title ?? item.title) === item.title && (patch.body === undefined || (patch.body ?? "") === (item.body ?? ""))) return;
    // Some are known by a line of their description alone, which may be the one that goes. Marked before the write, even
    // if that then fails: a call made at the same time must not find the ticket without both.
    if (inbox.fromOutside(item)) return inbox.markOutside(item);
    // Each that announced it is judged on its own, and the call as one nobody announced unless that is sure; any is enough.
    const any = (test: (sessions: Speaker[]) => boolean) => announced.sessions.some((s) => test([s])) || (!(announced.sure && announced.sessions.length) && test([]));
    if (!any((sessions) => this.workedOutside(inbox, item, call, sessions))) {
      if (any((sessions) => this.toldOutside(item, call, sessions))) {
        this.rewriting.set(call, item);
        this.store.noteRewritten(item);
      }
      return;
    }
    throw new Error(
      `update_item: nothing was changed. ${item.key} is in the person's own words, and this conversation works, reviews or may have worked a ticket someone outside wrote, so it cannot change that title or description. Tell the person what you would write there and let them change it. Its other fields can be changed in a call without title and body.`
    );
  }

  /**
   * Whether the conversation a call came from took on or reviews an outsider's ticket; yes when that cannot be told.
   * One it only read does not count: an edit is refused for it, where a new ticket is only marked.
   */
  private workedOutside(inbox: InboxReader, item: Item, call: ToolCall, announced: Speaker[]): boolean {
    try {
      return this.readBefore(item.projectId, call, announced, true).some(({ projectId, itemId }) => {
        const worked = this.ctx.items.get(projectId, itemId);
        return !worked || inbox.fromOutside(worked);
      });
    } catch (err) {
      this.ctx.logger.warn(`${call.name} on ${item.key} is refused, who called it could not be told: ${errorMessage(err)}`);
      return true;
    }
  }

  /**
   * Whether the conversation a call came from has read an outsider's ticket without taking it on. Its edit stands, and an
   * auto run asks the person before an agent works from it. Only a conversation known to have read one counts, or one
   * that says it is about to edit this very ticket: where nothing tells who calls, noting the edit would hold back
   * tickets no outsider's text came near.
   */
  private toldOutside(item: Item, call: ToolCall, announced: Speaker[]): boolean {
    try {
      return this.readOutside(item.projectId, call, announced, true);
    } catch (err) {
      this.ctx.logger.warn(`${item.key} waits for the person's word, who rewrote it could not be told: ${errorMessage(err)}`);
      return true;
    }
  }

  /**
   * Noted before the write, so nothing starts on the new words first, and seen to again after it: a write that was
   * refused changed nothing, and the person may have settled the note while something else held the call.
   */
  private settleRewrite(call: ToolCall, written: boolean): void {
    const was = this.rewriting.get(call);
    if (!was) return;
    this.rewriting.delete(call);
    const { projectId, id } = was;
    if (written) this.store.noteRewritten(was);
    if (!this.rewritten(projectId, id)) this.store.clearRewritten(projectId, id);
    this.notify(projectId);
  }

  /** How a ticket read before a conversation that had read an outsider's rewrote it; null when none did, or the person has taken its words as theirs since. */
  rewritten(projectId: string, itemId: string): { title: string; body: string } | null {
    const was = this.store.rewrittenFrom(projectId, itemId);
    const now = was && this.ctx.items.get(projectId, itemId);
    return now && (now.title !== was.title || (now.body ?? "") !== was.body) ? was : null;
  }

  /** The person has read a ticket as it stands, or changed it themselves: its words are theirs from here on. */
  takeWords(projectId: string, itemId: string): void {
    if (!this.store.rewrittenFrom(projectId, itemId)) return;
    this.store.clearRewritten(projectId, itemId);
    this.notify(projectId);
  }

  /** What who reads a ticket has read of an outsider's: the ticket itself, or what one that had read such wrote or reported on it. */
  private wordsIn(item: Item): WordsIn | null {
    const inbox = contract(this.home, "inbox");
    if (!inbox) return null;
    if (inbox.fromOutside(item)) return "outside";
    const { projectId, id } = item;
    return this.rewritten(projectId, id) || (item.evidence.submissions.length > 0 && (this.store.hasReportOutside(projectId, id) || this.heardOutsider(projectId, id))) ? "maybe" : null;
  }

  private noteReport(call: ToolCall, result: unknown): void {
    if (call.name !== "submit_delivery" || call.by === "human" || !contract(this.home, "inbox")) return;
    const { id, projectId } = result as Item;
    if (this.readOutside(projectId, call, [])) this.store.reportedOutside(projectId, id);
  }

  /** A tool that answers with a ticket hands its text over, whatever else it does; claim_ticket's answer has it in its brief. */
  private noteRead(call: ToolCall, result: unknown): void {
    const given = result as { id?: unknown; projectId?: unknown; body?: unknown } | null;
    const claimed = call.name === "claim_ticket" ? (call.args as { key?: unknown }).key : undefined;
    const item = typeof claimed === "string" && call.projectId ? this.ctx.items.getByKey(call.projectId, claimed.trim().toUpperCase())
      : given && typeof given === "object" && typeof given.id === "string" && typeof given.projectId === "string" && "body" in given ? this.ctx.items.get(given.projectId, given.id) : null;
    const read = item && this.wordsIn(item);
    if (!read) return;
    if (call.run) return this.noteReaders(read, call.run.projectId, [call.run.threadId]);
    const token = sessionContext.getStore() ?? endedContext.getStore();
    if (token) return this.noteReaders(read, token.projectId, this.readersOf(this.store.session(token.projectId, token.sessionId)));
    // A command says whose it is even where the hooks could not tell which ticket it would read.
    const named = this.namedBy(call);
    if (named) this.readAside(read, named);
    // An agent without hooks may have run it, and nothing tells which.
    else if (!call.connection || call.connection.startsWith("cli:")) {
      for (const s of this.store.sessions(item.projectId, { live: true })) if (!s.externalId && !s.threadId && atWork(s)) this.noteReaders("maybe", item.projectId, [s.id]);
    }
    if (!call.connection) return;
    // A shell's word may be inherited. One a call names itself is marked, and the next on its connection may be another.
    const over = this.readsOver[read];
    const sure = !!this.sessions.conversationOf(call.identity) && over.get(call.connection) !== "unnamed";
    over.set(call.connection, sure ? "named" : "unnamed");
    this.readOver(read, call.connection);
  }

  private noteReaders(read: WordsIn, projectId: string, readers: readonly string[]): void {
    if (read === "outside") this.store.readOutside(projectId, readers);
    else this.store.mayHaveReadOutside(projectId, readers);
  }

  /** The conversation a call says it is of, by its agent's own id. */
  private namedBy({ identity }: Pick<Origin, "identity">): string | null {
    return this.sessions.conversationOf(identity) ?? this.sessions.shellOf(identity);
  }

  /** Which project a conversation goes on in is not known yet. */
  private readAside(read: WordsIn, externalId: string): void {
    for (const projectId of this.ctx.db.openIds()) this.noteReaders(read, projectId, [externalId]);
  }

  /** What went over a connection was read by those it alone tells of; hooks tell of the others themselves. */
  private readOver(read: WordsIn, connection: string): void {
    for (const s of this.connections.everClaimed(connection)) if (!s.externalId) this.noteReaders(read, s.projectId, [s.id]);
  }

  /** The same from a terminal's hooks, which name the conversation where its connection does not, or changes under it. */
  private heardRead(session: Speaker, id: string, projectId = session.projectId): void {
    const read = this.wordsOf(id, projectId);
    if (read) this.noteReaders(read, session.projectId, this.readersOf(session));
  }

  /** What is an outsider's in a ticket an agent named, by id or key. The call may go to another project than the one that holds its row, and names none. */
  private wordsOf(id: string, projectId?: string): WordsIn | null {
    const key = id.trim().toUpperCase();
    const found = this.ctx.db.openIds().map((p) => {
      const item = this.ctx.items.get(p, id) ?? (p === projectId || key.startsWith(`${this.prefixOf(p)}-`) ? this.ctx.items.getByKey(p, key) : null);
      return item && this.wordsIn(item);
    });
    return found.includes("outside") ? "outside" : found.includes("maybe") ? "maybe" : null;
  }

  /** What a conversation is known by, now and once its agent goes on with it in a new row or in the assistant's panel. */
  private readersOf(session: Speaker | null): string[] {
    return session ? [session.id, ...(session.externalId ? [session.externalId] : []), ...(session.threadId ? [session.threadId] : [])] : [];
  }

  /** Whether an outsider's words are in a thread, or in the one it went on from with a recap. */
  private toldByOutsider(projectId: string, threadId: string): boolean {
    const store = this.home.get("agent")?.store;
    return this.lineOf(projectId, threadId).some((id) => store?.othersSpokeIn(projectId, id) || this.store.hasReadOutside(projectId, [id]));
  }

  /** A thread and those it went on from, the latest first. */
  private lineOf(projectId: string, threadId: string): string[] {
    const store = this.home.get("agent")?.store;
    const line = new Set<string>();
    for (let id: string | null | undefined = threadId; id && !line.has(id); id = store?.thread(projectId, id)?.parentId) line.add(id);
    return [...line];
  }

  /** Whether any conversation on a ticket has read an outsider's: what it delivered or said may be that ticket's words. */
  heardOutsider(projectId: string, itemId: string): boolean {
    return [...this.store.sessions(projectId, { itemId }), ...this.store.movedOn(projectId, itemId)].some((s) => this.hasHeard(s));
  }

  /** Whether an outsider's words are in a conversation, whichever of its rows or threads they came to. */
  private hasHeard(speaker: Speaker): boolean {
    return this.connections.conversationOf(speaker).some((s) => this.store.hasReadOutside(s.projectId, this.readersOf(s)) || this.threadsOf(s).some((t) => this.toldByOutsider(t.projectId, t.threadId)));
  }

  /** The threads of Tomrade's a session is of. Resumed by hand in a terminal, its agent's own id is all that tells. */
  private threadsOf(s: Speaker): { projectId: string; threadId: string }[] {
    return [...(s.threadId ? [{ projectId: s.projectId, threadId: s.threadId }] : []), ...(s.externalId ? this.connections.threadsOf(s.externalId) : [])];
  }

  /** Whether the conversation a call came from has read an outsider's ticket: what it writes may be what that ticket told it to say. */
  private readOutside(projectId: string, call: Origin, announced: Speaker[], named = false): boolean {
    const inbox = contract(this.home, "inbox");
    if (call.run) {
      if (this.toldByOutsider(call.run.projectId, call.run.threadId)) return true;
    }
    const token = sessionContext.getStore() ?? endedContext.getStore();
    const speaking = [...announced, ...(token ? [this.store.session(token.projectId, token.sessionId)] : [])].filter((s) => s !== null);
    if (speaking.some((s) => this.hasHeard(s))) return true;
    // Its hooks tell what the conversation read; what went over the connection may be from before its context was cleared.
    if (announced.every((s) => s.aside) && call.connection && this.readsOver.outside.has(call.connection)) return true;
    return !!inbox && this.readBefore(projectId, call, announced, named).some((read) => {
      const item = this.ctx.items.get(read.projectId, read.itemId);
      return !item || inbox.fromOutside(item);
    });
  }

  /**
   * Who asks for a change that reaches past their own work, such as an auto run's plan. Null when nothing tells: an
   * agent at work may be calling on a connection that has claimed nothing, or from a terminal its run left open.
   */
  callerOf(projectId: string, call: Origin, input: unknown): Caller | null {
    const open = (itemIds: string[]) => [...new Set(itemIds)].filter((id) => !["done", "cancelled"].includes(this.ctx.items.get(projectId, id)?.status ?? "done"));
    if (call.run) {
      const store = this.home.get("agent")?.store;
      const itemId = store?.thread(call.run.projectId, call.run.threadId)?.itemId;
      return { working: itemId ? [itemId] : [], started: !!itemId, asked: store?.personSpokeIn(call.run.projectId, call.run.id) ?? false, outside: this.readOutside(projectId, call, []) };
    }
    if (endedContext.getStore()) return null;
    // One that Tomrade started in a terminal calls with its session's own token, and with nothing else.
    const bound = this.boundSession();
    const planner = this.sessions.planner(projectId, input);
    const announced = planner ? (this.store.session(projectId, planner) ?? null) : null;
    const connected = call.connection ? this.connections.connectedSessions(projectId, call.connection) : [];
    // A claim its hooks could not be matched to is on another row, one without hooks or an idle terminal's: that ticket is this conversation's too.
    const known = [announced, bound, ...connected].filter((s) => s !== null);
    if (!known.length) return null;
    // One conversation may have left several rows behind, and the ticket on another than the one that speaks.
    const rows = known.flatMap((s) => this.connections.conversationOf(s)).filter((s) => s.endedAt === null && s.state !== "ended" && s.state !== "lost");
    return { working: open(rows.flatMap((s) => s.itemIds)), started: [...known, ...rows].some((s) => s.threadId !== null), asked: !!announced, outside: this.readOutside(projectId, call, announced ? [announced] : []) };
  }

  /** The threads of Tomrade's a call may come from, in any open project and over or not: by its run, its token, all its connection ever claimed for, and what it says itself. */
  threadsBehind(call: Origin): { projectId: string; threadId: string }[] {
    if (call.run) return [{ projectId: call.run.projectId, threadId: call.run.threadId }];
    const bound = this.boundSession();
    const known = [...(bound ? [bound] : []), ...(call.connection ? this.connections.everClaimed(call.connection) : [])];
    const said = this.sessions.conversationOf(call.identity) ?? this.sessions.shellOf(call.identity);
    return [...known, ...known.flatMap((s) => this.connections.conversationOf(s)), ...(said ? this.connections.rowsOf(said) : [])].flatMap((s) => this.threadsOf(s)).concat(said ? this.connections.threadsOf(said) : []);
  }

  /** Whether a thread's agent may be calling now: one in a terminal for as long as its process is there, one in Tomrade while it works. */
  isAtWork(projectId: string, threadId: string): boolean {
    const agent = this.home.get("agent");
    if (agent?.isWorking(threadId)) return true;
    // Resumed by hand in a terminal, its agent's own id is all that tells.
    const ids = Object.values(agent?.store.external(projectId, threadId) ?? {});
    return [...this.store.sessions(projectId, { threadId }), ...ids.flatMap((id) => this.connections.rowsOf(id))].some((s) => this.sessions.isThere(s));
  }

  /** The session whose own token a call came in on, over or not. */
  private boundSession(): SessionView | null {
    const token = sessionContext.getStore() ?? endedContext.getStore();
    return token ? this.store.session(token.projectId, token.sessionId) : null;
  }

  /** Whose call each is, by the call: an announcement tells it once, and the memory may ask again after a question. */
  private readonly announcers = new WeakMap<object, Speaker[]>();

  /** Whether others hear what a session's conversation says, as in a group chat: its agent may ask over a connection of its own too. */
  private overheard(speaker: Speaker): boolean {
    const agent = this.home.get("agent");
    if (!agent) return false;
    const rows = this.connections.conversationOf(speaker);
    if (rows.some((s) => agent.heard.joinedSession(s))) return true;
    const threads = rows.flatMap((s) => this.threadsOf(s));
    // The hooks of a conversation in Tomrade open a row of their own, which nothing ties to it before its first turn is over.
    if (!threads.length) return agent.heard.maybeOverheard();
    // One whose project is closed cannot be looked up, so it is not taken for the person's alone.
    return threads.some(({ projectId, threadId }) => !agent.store.isOpen(projectId) || agent.heard.overheard(projectId, threadId));
  }

  /** Whether others hear the conversation a call comes from. One that nothing names may be that of any at work. */
  heardByOthers(projectId: string, call: MemoryCaller): boolean {
    const agent = this.home.get("agent");
    if (!agent) return false;
    if (call.run) return agent.heard.overheard(call.run.projectId, call.run.threadId);
    return this.othersHear(this.behind(projectId, call).known);
  }

  private othersHear(known: readonly Speaker[]): boolean {
    return known.length ? known.some((s) => this.overheard(s)) : !!this.home.get("agent")?.heard.maybeOverheard();
  }

  /** A session was told what is the person's own; a conversation in Tomrade may go on with it later. */
  private noteTold(speaker: Speaker): void {
    const store = this.home.get("agent")?.store;
    if (!store) return;
    for (const { projectId, threadId } of this.threadsOf(speaker)) if (store.isOpen(projectId)) store.setTold(projectId, threadId);
    if (speaker.externalId) store.markSession("told", speaker.externalId);
  }

  /** Whose call it is, as far as can be told: `speakers` by what it says or by an announcement, `known` by its connection too. */
  private behind(projectId: string, call: MemoryCaller): { named: string | null; speakers: Speaker[]; known: Speaker[] } {
    const own = this.boundSession();
    const announced = own || call.args === undefined ? [] : (this.announcers.get(call) ?? this.sessions.recorders(call.args));
    this.announcers.set(call, announced);
    // Its own word of whose it is comes first; an announcement of the same words may be another's, or long ago.
    const named = own ? null : this.namedBy(call);
    const speakers = own ? [own] : [...(named ? this.speakersOf(projectId, named) : []), ...announced];
    const connected = call.connection ? this.connections.connectedSessions(projectId, call.connection) : [];
    const known = [...speakers, ...connected];
    return { named, speakers, known };
  }

  /** What the memory is told of a call that would write there: whether an outsider's words are in its conversation, which one that is, and its ticket. */
  private vouch(projectId: string, call: MemoryCaller): Standing {
    const keyOf = (itemIds: readonly string[]) => itemIds.map((id) => this.ctx.items.get(projectId, id)?.key).find((key) => key);
    if (call.run) {
      const itemId = this.home.get("agent")?.store.thread(call.run.projectId, call.run.threadId)?.itemId;
      const ticket = itemId ? keyOf([itemId]) : undefined;
      const doubt = this.doubted(call.run.projectId, call.run.threadId);
      return { outside: doubt || this.readOutside(projectId, call, []) || this.tookOn(projectId, call, []), session: call.run.threadId, ...(ticket ? { ticket } : {}) };
    }
    const { named, speakers, known } = this.behind(projectId, call);
    const folder = folderContext.getStore();
    // Several on one connection, and none that says it speaks: whose ticket it is of cannot be told.
    const tickets = new Set(speakers[0]?.itemIds.length ? speakers[0].itemIds : [...known.flatMap((s) => s.itemIds), ...(folder ? [folder.itemId] : [])]);
    const ticket = speakers[0]?.itemIds.length || tickets.size === 1 ? keyOf([...tickets]) : undefined;
    // An id no hook ever told of names nobody, but may have been heard to read.
    const outside = (!!named && this.ctx.db.openIds().some((p) => this.store.hasReadOutside(p, [named]) || this.store.inDoubt(p, [named]))) || known.some((s) => this.inDoubt(s)) || known.some((s) => this.hasHeard(s) || this.leftOff(projectId, s)) || this.passedOn(call, speakers) || (speakers.length ? speakers.some((s) => this.readOutside(projectId, call, [s], true)) : this.readOutside(projectId, call, [])) || this.tookOn(projectId, call, speakers);
    return { outside, others: this.othersHear(known), ...(known[0] ? { session: known[0].id, sessions: this.connections.conversationOf(known[0]).map((s) => s.id) } : {}), ...(ticket ? { ticket } : {}) };
  }

  /** Whether a ticket a conversation took on has words that came by one that had read an outsider's. */
  private tookOn(projectId: string, call: Origin, speakers: Speaker[]): boolean {
    return this.readBefore(projectId, call, speakers, speakers.length > 0).some((read) => {
      const item = this.ctx.items.get(read.projectId, read.itemId);
      return !!item && this.wordsIn(item) !== null;
    });
  }

  /**
   * Whether a conversation may have read an outsider's words: at second hand, by a command nobody signed, or as what it
   * goes on from, which Tomrade does not know. It is enough to hold back what it leaves for every later session, and
   * not what it changes on a ticket.
   */
  private inDoubt(speaker: Speaker): boolean {
    return this.connections.conversationOf(speaker).some((s) => this.ctx.db.openIds().some((p) => this.store.inDoubt(p, this.readersOf(s))) || this.threadsOf(s).some((t) => this.doubted(t.projectId, t.threadId)));
  }

  /** The same of a thread, or of those it went on from. */
  private doubted(projectId: string, threadId: string): boolean {
    return this.lineOf(projectId, threadId).some((id) => this.store.inDoubt(projectId, [id]));
  }

  /** Whether what was read over a call's connection may have come to who speaks now: one that goes on under another id has it all, one that was cleared has not. */
  private passedOn({ connection }: Pick<Origin, "connection">, speakers: Speaker[]): boolean {
    const reads = connection ? [this.readsOver.outside.get(connection), this.readsOver.maybe.get(connection)] : [];
    return reads.includes("unnamed") || (reads.includes("named") && !speakers.every((s) => this.connections.wasCleared(s.externalId)));
  }

  /** The rows of a conversation by its agent's own id, those at work in this project first. */
  private speakersOf(projectId: string, externalId: string): Speaker[] {
    const here = (s: Speaker) => Number(s.projectId === projectId && atWork(s));
    return this.connections.rowsOf(externalId).sort((a, b) => here(b) - here(a));
  }

  /** An agent without hooks that connects anew is another session; on the same ticket it goes on with what the one before had read. */
  private leftOff(projectId: string, s: Speaker): boolean {
    return !s.externalId && !s.threadId && s.itemIds.some((itemId) => this.store.sessions(projectId, { itemId }).some((o) => !o.externalId && this.store.hasReadOutside(projectId, [o.id])));
  }

  /** Words for the agent of a session the person drives, beside their next prompt. Reversible with the plugin that registered it. */
  promptNote(note: (session: SessionView) => PromptNote | null): () => void {
    return this.ctx.effect(() => {
      this.promptNotes.add(note);
      return () => this.promptNotes.delete(note);
    }, "codeLink.promptNote");
  }

  /**
   * Names the ticket a conversation is about without working it, so what it writes is judged as that ticket's too.
   * Reversible with the plugin that registered it.
   */
  subject(of: (projectId: string, threadId: string) => string | null): () => void {
    return this.ctx.effect(() => {
      this.subjects.add(of);
      return () => this.subjects.delete(of);
    }, "codeLink.subject");
  }

  /** What `subject` names for a thread, or for those it went on from with a recap. */
  private subjectsOf(projectId: string, threadId: string): { projectId: string; itemId: string }[] {
    return this.lineOf(projectId, threadId).flatMap((id) => [...this.subjects].flatMap((of) => of(projectId, id) ?? [])).map((itemId) => ({ projectId, itemId }));
  }

  /** The tickets the conversation a call came from has taken on or is about, in whichever project. `named`: agents with hooks announce such a call. */
  private readBefore(projectId: string, call: Origin, announced: Speaker[], named = false): { projectId: string; itemId: string }[] {
    const onRow = (s: Speaker) => [...s.marks, ...s.worked, ...s.itemIds.map((itemId) => ({ itemId }))].map(({ itemId }) => ({ projectId: s.projectId, itemId }));
    const ofThread = (home: string, threadId: string) => {
      const own = this.home.get("agent")?.store.thread(home, threadId)?.itemId;
      return [...(own ? [{ projectId: home, itemId: own }] : []), ...this.subjectsOf(home, threadId), ...this.lineOf(home, threadId).flatMap((id) => this.store.claimedBy(home, id)), ...this.store.sessions(home, { threadId }).flatMap(onRow)];
    };
    const ticketsOf = (sessions: Speaker[]) =>
      sessions.flatMap((s) => this.connections.conversationOf(s)).flatMap((s) => [...onRow(s), ...this.threadsOf(s).flatMap((t) => ofThread(t.projectId, t.threadId))]);
    if (call.run) {
      const { projectId: home, threadId } = call.run;
      // A ticket it claimed with a command is on a session of its agent's own id.
      const byCommand = this.lineOf(home, threadId).flatMap((id) => Object.values(this.home.get("agent")?.store.external(home, id) ?? {})).flatMap((id) => this.connections.rowsOf(id));
      return [...ofThread(home, threadId), ...ticketsOf([...this.store.sessions(home, { threadId }), ...byCommand])];
    }
    const folder = folderContext.getStore();
    const claimed = call.connection ? this.connections.everClaimed(call.connection) : [];
    const token = sessionContext.getStore() ?? endedContext.getStore();
    const known: Speaker[] = [
      ...announced,
      // Its hooks name the conversation: of the rest its connection claimed, only what no other conversation's hooks
      // hold. One known by its connection alone may have been given to the wrong conversation.
      ...(announced.some(atWork) ? claimed.filter((s) => !s.externalId || s.agent === MCP_AGENT) : claimed),
      ...(token ? [this.store.session(token.projectId, token.sessionId)] : [])
    ].filter((s) => s !== null);
    if (folder) known.push(...[...this.store.sessions(folder.projectId, { itemId: folder.itemId }), ...this.store.movedOn(folder.projectId, folder.itemId)].filter(atWork));
    // Nothing says who calls: any session at work may, but for those that would have announced it; and so may an agent
    // without hooks back on a new connection. A conversation known only by what is over tells no more: what it took on
    // since is on another's row.
    if (known.every((s) => announced.includes(s) && !atWork(s))) {
      // One with an id of its own has hooks: of a call that was announced, they would have told.
      const hookless = (s: SessionView) => s.agent === MCP_AGENT && !(named && announced.length && s.externalId);
      known.push(...this.store.sessions(projectId, { live: true }).filter((s) => atWork(s) && (!named || hookless(s))));
      if (call.connection) known.push(...this.store.sessions(projectId, { endedSince: Date.now() - RESUME_WITHIN_MS }).filter(hookless));
    }
    return [...(folder ? [folder] : []), ...ticketsOf(known)];
  }

  externalSession(projectId: string, repoId: string): SessionView | null {
    return this.connections.externalSession(projectId, repoId);
  }

  awaitingClaim(projectId: string, itemId: string): SessionView | null {
    return this.connections.awaitingClaim(projectId, itemId);
  }

  connected(projectId: string, connection: string): SessionView | null {
    return this.connections.connected(projectId, connection);
  }

  connectedSessions(projectId: string, connection: string): SessionView[] {
    return this.connections.connectedSessions(projectId, connection);
  }

  bindConnection(projectId: string, connection: string, sessionId: string, leaving?: string): void {
    this.connections.bindConnection(projectId, connection, sessionId, leaving);
  }

  boundAnywhere(sessionId: string): boolean {
    return this.connections.boundAnywhere(sessionId);
  }

  connectionSession(projectId: string, repoId: string | null, worktree: string | null = null, externalId: string | null = null, sure = false): SessionView {
    return this.connections.connectionSession(projectId, repoId, worktree, externalId, sure);
  }

  successor(projectId: string, from: SessionView, repoId: string | null, worktree: string | null = null): SessionView {
    return this.connections.successor(projectId, from, repoId, worktree);
  }

  letGo(projectId: string, connection: string, sessionId: string, itemId: string): void {
    this.connections.letGo(projectId, connection, sessionId, itemId);
  }

  /** A branch that names no ticket becomes one, linked from the start. `rescan: false` leaves the scan to a caller adopting several. */
  adoptBranch(projectId: string, repoId: string, branch: string, opts: { title?: string; body?: string; rescan?: boolean } = {}): Item {
    const repo = this.ctx.repos.get(projectId, repoId);
    if (!repo) throw new Error(`unknown repository ${repoId}`);
    const name = branch.trim().replace(/^origin\//, "");
    if (!name) throw new Error("a branch name is required");
    const board = this.ctx.boards.list(projectId).find((b) => b.repoId === repoId) ?? this.ctx.boards.defaultFor(projectId);
    const prefix = this.prefixOf(projectId);
    const words =
      name
        .split("/")
        .filter((seg) => !new RegExp(`^${prefix}-\\d+$`, "i").test(seg))
        .join(" ")
        .replace(/[-_]+/g, " ")
        .trim() || name;
    const item = this.ctx.items.create({ projectId, boardId: board.id, title: opts.title?.trim() || words.charAt(0).toUpperCase() + words.slice(1), ...(opts.body ? { body: opts.body } : {}), status: "todo", by: "human" });
    this.store.upsertLink(projectId, { itemId: item.id, repoId, branch: name }, { source: "manual", lastSeenAt: Date.now() });
    this.scans.unlinkedByProject.set(
      projectId,
      this.unlinked(projectId).filter((u) => !(u.repoId === repoId && u.branch === name))
    );
    this.scans.unmergedByProject.set(
      projectId,
      this.unmerged(projectId).filter((u) => !(u.repoId === repoId && u.branch === name))
    );
    this.notify(projectId);
    if (opts.rescan !== false) void this.rescan(projectId).catch((err) => this.ctx.logger.warn(`rescan after adopting ${name} failed: ${errorMessage(err)}`));
    return item;
  }

  // ── connecting a repository ────────────────────────────────────────────────

  /**
   * An agent that can carry Tomrade in its own configuration gets it without a
   * person pressing Connect: a missing or stale link is written again, and a
   * connected one is left alone. Only installed agents are touched; a failure
   * is logged and the settings section still offers the manual way.
   */
  private async autoConnect(engine: Engine): Promise<void> {
    const link = engine.local?.mcpLink;
    if (!link || !this.config.linkAgents) return;
    const state = await link.status();
    if (state.state === "connected" || state.state === "unavailable") return;
    if (state.state === "stale" && this.config.linkAgents === "missing") return;
    const available = await engine.available().catch(() => null);
    if (available?.cli?.state === "missing") return;
    const next = await link.connect();
    if (next.state !== "connected") {
      this.ctx.logger.warn(`connecting ${engine.title} to Tomrade left it ${next.state}${next.error ? `: ${next.error}` : ""}`);
    }
  }

  /**
   * An agent works the same whether its files were written by hand or not: fill
   * in what the repository is missing for this machine, nothing tracked, no
   * branch. What Connect would already call complete is left untouched.
   */
  private async autoConnectRepo(projectId: string, repoId: string): Promise<void> {
    const key = `${projectId}\0${repoId}`;
    if (this.autoConnecting.has(key)) return;
    this.autoConnecting.add(key);
    try {
      // Only an agent this machine has: nobody gets files for one they do not run, and a machine that recognises none writes nothing.
      const installed = await this.repoConnect.installedAgents(projectId, repoId);
      if (!installed.length) return;
      const view = await this.repoConnect.connection(projectId, repoId);
      // A pending branch is the person's to merge; a repository Tomrade cannot reach is not ours to write.
      if (view.state !== "connected" && view.state !== "unconnected" && view.state !== "other-instance") return;
      const missing = agentsNeedingFiles(view.agents.filter((agent) => installed.includes(agent.id)), this.connectorSet());
      if (!missing.length) return;
      await this.repoConnect.ensureLocal(projectId, repoId, missing);
    } catch (err) {
      this.ctx.logger.warn(`auto-connecting ${repoId} to Tomrade failed: ${errorMessage(err)}`);
    } finally {
      this.autoConnecting.delete(key);
    }
  }

  private async autoConnectProject(projectId: string): Promise<void> {
    for (const repo of this.ctx.repos.list(projectId)) await this.autoConnectRepo(projectId, repo.id);
  }

  /** The engines arrive together at startup: one pass over every repository, a moment later, not one per engine. */
  private scheduleAutoConnectRepos(): void {
    if (this.autoConnectTimer) return;
    this.autoConnectTimer = setTimeout(() => {
      this.autoConnectTimer = null;
      for (const projectId of this.ctx.db.openIds()) void this.autoConnectProject(projectId);
    }, 300);
    this.autoConnectTimer.unref?.();
  }

  /** The engine-registered connection writers, as Connect reads them. */
  private connectorSet(): Connectors {
    return Object.assign((agent: ConnectorAgent) => this.connectors.get(agent), { agents: () => [...this.connectors.keys()] });
  }

  /**
   * An engine's writer for its agent's connection file (Pi's extension), so
   * Connect writes and reads that file without code-link importing the engine.
   * Returns the unregistering function.
   */
  registerConnector(agent: ConnectorAgent, writer: ConnectFileWriter): () => void {
    this.connectors.set(agent, writer);
    return () => {
      if (this.connectors.get(agent) === writer) this.connectors.delete(agent);
    };
  }

  connection(projectId: string, repoId: string): Promise<ConnectionView> {
    return this.repoConnect.connection(projectId, repoId);
  }

  connect(projectId: string, repoId: string, mode: ConnectMode = "team"): Promise<ConnectResult> {
    return this.repoConnect.connect(projectId, repoId, mode);
  }

  // ── landing ────────────────────────────────────────────────────────────────

  mergeLocal(projectId: string, itemId: string, opts: { agent?: boolean } = {}): Promise<MergeLocalResult> {
    return this.landing.mergeLocal(projectId, itemId, opts);
  }

  /**
   * The person said to merge: land the delivery, and tell the conversation that asked for the work how it went.
   * `again`: tried again by itself after uncommitted changes stood in the way, which is not said a second time.
   */
  async merge(projectId: string, itemId: string, opts: Pick<MergeOptions, "head"> & { again?: boolean } = {}): Promise<MergeLocalResult> {
    const result = await this.landing.merge(projectId, itemId, opts);
    const item = this.ctx.items.get(projectId, itemId);
    // An auto run waits for the newer commit's checks: nothing for the person to do yet.
    if (item && !(opts.head && result.cause === "moved") && !(opts.again && result.dirty)) this.reportMerge(projectId, item, result.merged ? "merged" : "refused", result.message, result.cause);
    return result;
  }

  /**
   * The person said to merge: a card's button, a merge asked for up front, or merge_ticket. A conflict goes back to the
   * ticket's session by itself, and the merge follows its hand-over; what Tomrade cannot settle waits on the person.
   */
  async land(projectId: string, itemId: string, opts: Pick<MergeOptions, "handedOver" | "head"> & Asker = {}): Promise<MergeLocalResult & { resolving?: boolean }> {
    clearTimeout(this.asked.get(itemId)?.timer);
    this.asked.delete(itemId);
    this.dropMergeWait(projectId, itemId);
    const result = await this.landing.merge(projectId, itemId, opts);
    // Whoever merges on a commit's checks looks at the newer one's: nothing for the person to do yet.
    if (opts.head && result.cause === "moved") return result;
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) return result;
    if (result.merged) {
      this.autoResolved.delete(itemId);
      this.reportMerge(projectId, item, "merged", result.message);
      return result;
    }
    if (result.cause === "conflict" && (await this.resolveByItself(projectId, item, { guest: opts.guest, unpaired: opts.unpaired, overheard: opts.overheard }))) return { ...result, resolving: true };
    this.leaveMerge(projectId, item, result.message, result.cause);
    return result;
  }

  /** A merge the person asked for did not happen: its card says why, and it waits on them. */
  private leaveMerge(projectId: string, item: Item, message: string, cause?: MergeCause): void {
    const itemId = item.id;
    this.reportMerge(projectId, item, "refused", message, cause);
    const threadId = this.mergeThreadsOf(projectId, itemId)?.threadIds[0] ?? null;
    this.mergeWaits.set(itemId, { key: itemId, projectId, itemId, threadId, text: this.words()("mergeWaits", { key: item.key, message: message.split("\n")[0]!.slice(0, 200) }) });
    this.notify(projectId);
  }

  /**
   * A merge asked for before the work was in, which nobody watches: it goes through once the pull request's checks pass,
   * and is the person's again when they fail, cannot be read, or do not finish. It ends when the ticket leaves Verifying
   * or is started again without the wish, and holds while an agent is back at work on it.
   */
  private async landAsked(projectId: string, itemId: string, looks = 0): Promise<void> {
    const turn: { timer?: NodeJS.Timeout } = {};
    clearTimeout(this.asked.get(itemId)?.timer);
    this.asked.set(itemId, turn);
    // The session that hands over is still in its turn at the first look.
    const busy = () => looks > 0 && this.ctx.db.has(projectId) && this.atWork(projectId, itemId);
    const read = busy() ? null : await this.landing.prStanding(projectId, itemId);
    if (this.asked.get(itemId) !== turn) return;
    const item = this.ctx.db.has(projectId) ? this.ctx.items.get(projectId, itemId) : null;
    // Done with a merge in it: what other branches it left behind were passed over.
    const landed = !!item && deliveryMerged(this.currentLinks(projectId, itemId), undefined, () => item.status === "done");
    if (item?.status !== "verifying" || landed || !this.wantsMerge(projectId, itemId)) {
      this.asked.delete(itemId);
      if (!item) return;
      this.reportMerge(projectId, item, landed ? "merged" : "offered", landed ? this.words()("merged") : undefined);
      return;
    }
    const standing = busy() ? null : read;
    // One at work goes on by itself; one stopped on a permission may never hear an answer.
    const counted = !!standing || !this.working(projectId, itemId);
    const w = this.words();
    const leave = (message: string, cause: MergeCause = "checks") => {
      this.asked.delete(itemId);
      this.leaveMerge(projectId, item, message, cause);
    };
    const again = () => {
      if (counted && looks >= MERGE_LOOKS) return leave(w(!standing ? "mergeAgentAsks" : standing.unread ? "mergeChecksUnread" : "mergeChecksLate"));
      this.asked.set(itemId, turn);
      this.reportMerge(projectId, item, "waiting");
      turn.timer = setTimeout(() => void this.landAsked(projectId, itemId, counted ? looks + 1 : looks).catch((err) => this.ctx.logger.warn(`auto-merge of ${item.key} failed: ${errorMessage(err)}`)), this.config.mergeLookMs);
      turn.timer.unref?.();
    };
    if (!standing) return again();
    const { checks, head, unread, early } = standing;
    if (checks === "failed") return leave(w("mergeChecksFailed"));
    if (checks === "pending" || early || unread) return again();
    if (checks === "unknown") {
      // Without a commit to name nothing merges: this only says what is missing, gh or a checkout or the pull request.
      const { message, cause } = await this.landing.merge(projectId, itemId, { head: null });
      return cause && cause !== "refused" ? leave(message, cause) : leave(w("mergeChecksUnread"));
    }
    const result = await this.land(projectId, itemId, { handedOver: true, ...(head ? { head } : {}) });
    if (head && result.cause === "moved" && !this.asked.has(itemId)) again();
  }

  /** Whether the ticket's newest session was started to merge once done: a later start without the wish takes it back. */
  private wantsMerge(projectId: string, itemId: string): boolean {
    const delivery = this.store.activeDelivery(projectId, itemId) ?? this.store.currentDelivery(projectId, itemId);
    const newest = delivery ? this.store.sessions(projectId, { itemId, delivery: delivery.sequence }).sort((a, b) => b.startedAt - a.startedAt)[0] : null;
    return !!newest?.autoMerge && newest.device === this.ctx.hub.deviceId;
  }

  /** Whether an agent is at the ticket now, or stopped mid-work on a permission. The conversation of an ended session can go on, and the session stays ended. */
  atWork(projectId: string, itemId: string): boolean {
    return this.working(projectId, itemId) || this.store.sessions(projectId, { itemId, live: true }).some((s) => s.state === "waiting" && s.ask?.kind === "permission");
  }

  private working(projectId: string, itemId: string): boolean {
    if (this.ctx.get("agent")?.activeRuns().some(({ thread }) => thread.projectId === projectId && thread.itemId === itemId)) return true;
    return this.store.sessions(projectId, { itemId, live: true }).some((s) => s.state === "running");
  }

  /** Merges that waited on their checks when the app closed go on waiting; another machine's stay with it. */
  private resumeAsked(projectId: string): void {
    const agent = this.ctx.get("agent");
    if (!agent) return;
    for (const item of this.ctx.items.list({ projectId, status: "verifying" })) {
      const talked = this.mergeThreadsOf(projectId, item.id);
      if (!talked || this.asked.has(item.id)) continue;
      const id = this.mergeCardId(item.id, talked.delivery);
      if (!this.wantsMerge(projectId, item.id) || !talked.threadIds.some((threadId) => (agent.store.cards(projectId, threadId).find((c) => c.id === id)?.data as MergeCard | undefined)?.state === "waiting")) continue;
      // Past its first look: an agent in a terminal works on while the app is closed.
      void this.landAsked(projectId, item.id, 1).catch((err) => this.ctx.logger.warn(`auto-merge of ${item.key} failed: ${errorMessage(err)}`));
    }
  }

  /** Sends the conflict back to the ticket's session, merging once it hands over, unless it has been sent back enough. */
  private async resolveByItself(projectId: string, item: Item, by: Asker = {}): Promise<boolean> {
    const tries = this.autoResolved.get(item.id) ?? 0;
    if (tries >= AUTO_RESOLVES) return false;
    this.autoResolved.set(item.id, tries + 1);
    const requestedBy = this.mergeThreadsOf(projectId, item.id)?.threadIds[0] ?? null;
    const entry = await this.resolveMerge(projectId, item.id, requestedBy, {}, { autoMerge: true, ...by }).catch((err: unknown) => {
      this.ctx.logger.warn(`could not send ${item.key} back for its conflict: ${errorMessage(err)}`);
      return null;
    });
    return !!entry?.ok;
  }

  private dropMergeWait(projectId: string, itemId: string): void {
    if (this.mergeWaits.delete(itemId)) this.notify(projectId);
  }

  /** Merges the person asked for that Tomrade could not make, while their ticket still waits in Verifying. */
  mergeNotices(): MergeNotice[] {
    return [...this.mergeWaits.values()].filter((n) => this.ctx.db.has(n.projectId) && this.ctx.items.get(n.projectId, n.itemId)?.status === "verifying");
  }

  /** Whether git carries the ticket's current delivery, as a branch or a merge: one it does not has nothing to merge. */
  deliveredInGit(projectId: string, itemId: string): boolean {
    return this.currentLinks(projectId, itemId).some((l) => !!l.branch || !!l.mergedSha);
  }

  /** What the ticket's pull request's checks say right now; read, not waited for. */
  async prChecks(projectId: string, itemId: string): Promise<PrChecks> {
    const { checks, early } = await this.landing.prStanding(projectId, itemId);
    return early && checks === "none" ? "pending" : checks;
  }

  /** The same for a merge card, which has nothing to show without an open pull request. */
  async openPrChecks(projectId: string, itemId: string): Promise<PrChecks | null> {
    return this.currentLinks(projectId, itemId).some((l) => l.prUrl && l.prState === "open" && !l.mergedSha) ? this.prChecks(projectId, itemId) : null;
  }

  /** The same with the commit they ran on, for whoever merges on them. */
  prStanding(projectId: string, itemId: string): Promise<PrStanding> {
    return this.landing.prStanding(projectId, itemId);
  }

  /** What the ticket's delivery changed, for a report on it. */
  deliveryDiff(projectId: string, itemId: string, maxBytes?: number): Promise<{ stat: string; patch: string; lines: number } | null> {
    return this.landing.deliveryDiff(projectId, itemId, maxBytes);
  }

  /** What a ticket changed, as files and hunks, for one of its code links and one scope. */
  changes(projectId: string, itemId: string, opts?: ChangesOptions): Promise<ChangesView | null> {
    return this.changesReader.changes(projectId, itemId, opts);
  }

  /** One file of `changes` with every hunk. */
  changeFile(projectId: string, itemId: string, opts: ChangesOptions & ChangeFileOptions): Promise<ChangedFile | null> {
    return this.changesReader.changeFile(projectId, itemId, opts);
  }

  /** What the person now sees of a code link, recorded as reviewed: its working tree where one is here, else the branch's tip. */
  async markReviewed(projectId: string, itemId: string, opts?: { linkId?: string }): Promise<ChangeReviewed | null> {
    const reviewed = await this.changesReader.markReviewed(projectId, itemId, opts);
    if (reviewed) this.notify(projectId);
    return reviewed;
  }

  /** Which editor's command is on PATH; a seam for tests, which must not start a real editor. */
  findEditor: typeof findEditor = findEditor;

  /** How much the ticket's branch changes against its base. */
  changesSummary(projectId: string, itemId: string): Promise<ChangesSummary | null> {
    return this.changesReader.summary(projectId, itemId);
  }

  /** One changed file opened in Cursor or VS Code, whichever is on PATH first; with neither, its path for the system's own opener. */
  async openInEditor(projectId: string, itemId: string, opts: { linkId?: string; path: string }): Promise<EditorOpened | null> {
    const root = await this.changesReader.rootOf(projectId, itemId, opts.linkId);
    const file = root ? fileInside(root, opts.path) : null;
    if (!root || !file) return null;
    const found = this.findEditor();
    if (found && (await openInEditor(found.file, root, file))) return { editor: found.editor };
    return { editor: null, file };
  }

  /** The card id a ticket's delivery is reported on in the conversation that asked for it: one per delivery. */
  private mergeCardId(itemId: string, delivery: number): string {
    return `merge-${itemId}-${delivery}`;
  }

  /**
   * Where the ticket's current delivery is talked about: the conversation that asked for it, and the
   * conversation of the session here that delivered it — both get the merge to decide, so it is found
   * from either side. Empty when no conversation in Tomrade had a part in it.
   */
  private mergeThreadsOf(projectId: string, itemId: string): { threadIds: string[]; delivery: number } | null {
    const delivery = this.store.activeDelivery(projectId, itemId) ?? this.store.currentDelivery(projectId, itemId);
    if (!delivery) return null;
    const sessions = this.store.sessions(projectId, { itemId, delivery: delivery.sequence }).sort((a, b) => b.startedAt - a.startedAt);
    const threadIds: string[] = [];
    for (const id of [sessions.find((s) => s.requestedBy)?.requestedBy, ...sessions.filter((s) => s.mode === "headless" && s.threadId).map((s) => s.threadId)]) if (id && !threadIds.includes(id)) threadIds.push(id);
    return threadIds.length ? { threadIds, delivery: delivery.sequence } : null;
  }

  /** What a merge card says about the ticket's delivery right now: its repository, branch and pull request. */
  private mergeCard(projectId: string, item: Item, state: MergeCard["state"], message?: string, cause?: MergeCause): MergeCard | null {
    const link = primaryOf(this.currentLinks(projectId, item.id).filter((l) => l.branch));
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (!link || !repo) return null;
    return { itemId: item.id, key: item.key, title: item.title, repo: repo.name, branch: link.branch, base: repo.defaultBranch, prUrl: link.prUrl ?? null, state, ...(message ? { message } : {}), ...(cause ? { cause } : {}) };
  }

  /** Put the same merge card in every conversation on the delivery; `onlyExisting` updates the ones that have it rather than posting to all. */
  private placeMergeCard(projectId: string, item: Item, talked: { threadIds: string[]; delivery: number }, card: MergeCard, onlyExisting: boolean): void {
    const agent = this.ctx.get("agent");
    if (!agent) return;
    const id = this.mergeCardId(item.id, talked.delivery);
    for (const threadId of talked.threadIds) {
      const had = agent.store.cards(projectId, threadId).find((c) => c.id === id);
      if (onlyExisting && !had) continue;
      // A fresh offer goes once; a card already offered is left alone, one past that is offered again.
      if (had && (had.data as MergeCard).state === card.state && (!onlyExisting || card.state === "waiting")) continue;
      try {
        agent.postCard(projectId, threadId, { id, schema: "merge", title: `${item.key} ${item.title}`, data: card }, AUTHOR);
      } catch (err) {
        this.ctx.logger.warn(`merge card for ${item.key} not posted: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * A ticket asked for in a conversation reached Verifying: under the "ask" policy that conversation
   * gets the merge to decide, as a card with the pull request or branch and a Merge button.
   */
  private offerMerge(projectId: string, item: Item): void {
    const agent = this.ctx.get("agent");
    const talked = this.mergeThreadsOf(projectId, item.id);
    if (!agent || !talked) return;
    const card = this.mergeCard(projectId, item, "offered");
    if (!card) return;
    const link = primaryOf(this.currentLinks(projectId, item.id).filter((l) => l.branch));
    const policy = link ? this.store.repoState(projectId, link.repoId)?.mergePolicy : undefined;
    if (policy !== "ask") return;
    // Without a remote the branch is the delivery; with one, the pull request is — a bare pushed branch is not ready yet.
    if (!card.prUrl && this.store.repoState(projectId, link!.repoId)?.remote !== "none") return;
    this.placeMergeCard(projectId, item, talked, card, false);
    // The person said, when asking for the work, to merge it once in: no question, the card reports the outcome.
    if (this.wantsMerge(projectId, item.id)) void this.landAsked(projectId, item.id).catch((err) => this.ctx.logger.warn(`auto-merge of ${item.key} failed: ${errorMessage(err)}`));
  }

  /** Every merge card on the delivery shows how the merge went; a conversation without one is not told. */
  private reportMerge(projectId: string, item: Item, state: Exclude<MergeCard["state"], "resolving">, message?: string, cause?: MergeCause): void {
    const talked = this.mergeThreadsOf(projectId, item.id);
    const card = talked && this.mergeCard(projectId, item, state, message, cause);
    if (talked && card) this.placeMergeCard(projectId, item, talked, card, true);
  }

  /**
   * A merge that a conflict stood in the way of: the ticket's own session is sent back, from the conversation,
   * to bring its branch up to date and hand over again — the card then offers the merge once more. Sent with
   * the merge wish the session had, so a merge the person asked for up front still happens by itself.
   * `how` says how it runs, for a caller whose tickets do not run in the background: a terminal agent goes on in its pane.
   */
  async resolveMerge(projectId: string, itemId: string, requestedBy: string | null, how: Pick<StartBatchRequest, "mode" | "engine" | "options" | "permissionMode"> = {}, opts: { autoMerge?: boolean; asked?: boolean; late?: StartOptions["late"] } & Asker = {}): Promise<StartBatchEntry> {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) throw new Error(`unknown item ${itemId}`);
    const link = primaryOf(this.currentLinks(projectId, itemId).filter((l) => l.branch));
    const repo = link ? this.ctx.repos.get(projectId, link.repoId) : null;
    if (!link || !repo) throw new Error(`${item.key} has no branch to bring up to date`);
    const delivery = this.store.activeDelivery(projectId, itemId);
    const sessions = delivery ? this.store.sessions(projectId, { itemId, delivery: delivery.sequence }).sort((a, b) => b.startedAt - a.startedAt) : [];
    const last = sessions.find((s) => s.mode === "headless") ?? sessions[0] ?? null;
    const wished = this.wantsMerge(projectId, itemId);
    const local = this.store.repoState(projectId, repo.id)?.remote === "none";
    const task = local
      ? `${link.branch} no longer merges into ${repo.defaultBranch}: merge ${repo.defaultBranch} into your branch, resolve every conflict, run the tests, commit, then call link_code with scopeChecked: true again.`
      : `${link.prUrl ?? link.branch} no longer merges into ${repo.defaultBranch}: merge origin/${repo.defaultBranch} into your branch, resolve every conflict, run the tests, push, then call link_code with scopeChecked: true again.`;
    // Back to Doing, so the next hand-over is a transition the merge offer hears.
    if (item.status === "verifying") this.ctx.items.update(projectId, itemId, { status: "doing" }, "human");
    const talked = this.mergeThreadsOf(projectId, itemId);
    const resolving = talked && this.mergeCard(projectId, item, "resolving");
    if (talked && resolving) this.placeMergeCard(projectId, item, talked, resolving, true);
    const [entry] = await this.startTickets(projectId, { itemIds: [itemId], ...(requestedBy ? { requestedBy } : {}), task, ...(last?.agent && last.agent !== "other" ? { engine: last.agent } : {}), ...(Object.keys(how).length ? { remember: false as const } : { keep: true }), ...(opts.guest ? { guest: true } : {}), ...(opts.unpaired ? { unpaired: true } : {}), ...(opts.overheard ? { overheard: true } : {}), ...(opts.asked ? { asked: true } : {}), ...(wished || opts.autoMerge ? { autoMerge: true } : {}), ...how }, opts.late);
    if (!entry!.ok) {
      const refused = talked && this.mergeCard(projectId, item, "refused", entry!.message ?? `${item.key} could not be started`, "refused");
      if (talked && refused) this.placeMergeCard(projectId, item, talked, refused, true);
    }
    return entry!;
  }

  /**
   * How tickets asked for in a conversation run: with the conversation's own engine when it can code right
   * now, else as the Start dialog last ran — and when neither, the person picks on a card.
   */
  async startConfigFor(projectId: string, threadId: string): Promise<StartConfig> {
    const agent = this.ctx.get("agent");
    if (!agent) return { choose: true, reason: "the agent plugin is not loaded" };
    const thread = agent.store.thread(projectId, threadId);
    const reasons: string[] = [];
    if (thread) {
      const own = await this.starter.pickEngine(agent, thread.engine, false);
      const permissionMode = agent.modeUnderWay(thread);
      if (own.ok) return { choose: false, engine: own.engine.id, ...(thread.options ? { options: thread.options } : {}), ...(permissionMode ? { permissionMode } : {}), from: "conversation" };
      reasons.push(own.reason);
    }
    const remembered = this.defaults.read();
    if (remembered?.engine && remembered.engine !== "other") {
      const picked = await this.starter.pickEngine(agent, remembered.engine, false);
      if (picked.ok) return { choose: false, engine: picked.engine.id, ...(remembered.options ? { options: remembered.options } : {}), ...(remembered.permissionMode ? { permissionMode: remembered.permissionMode } : {}), from: "remembered" };
      reasons.push(picked.reason);
    }
    return { choose: true, reason: reasons.filter((r, at, all) => all.indexOf(r) === at).join(" · ") || "no coding agent is ready" };
  }

  /** Start each ticket with the one configuration, headless unless the request says, one after another, and show each outcome on the asking card, when there is one, as it comes. */
  async startTickets(projectId: string, request: StartBatchRequest, late?: StartOptions["late"]): Promise<StartBatchEntry[]> {
    const results: StartBatchEntry[] = [];
    const seen = new Set<string>();
    for (const itemId of request.itemIds) {
      if (seen.has(itemId)) continue;
      seen.add(itemId);
      results.push(await this.startFromBatch(projectId, itemId, request, late));
      // The card shows a ticket's outcome before the next one starts: that one's progress is shown from here.
      this.showStarted(projectId, request, results);
    }
    return results;
  }

  private async startFromBatch(projectId: string, itemId: string, request: StartBatchRequest, late?: StartOptions["late"]): Promise<StartBatchEntry> {
    const item = this.ctx.items.get(projectId, itemId);
    if (!item) return { itemId, key: itemId, title: "", ok: false, message: `unknown item ${itemId}` };
    const opts: StartOptions = {
      mode: request.mode ?? "run",
      ...(request.engine ? { engine: request.engine } : {}),
      ...(request.options ? { options: request.options } : {}),
      ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}),
      ...(request.allowBlocked ? { allowBlocked: true } : {}),
      ...(request.task?.trim() ? { message: request.task.trim() } : {}),
      ...(request.autoMerge ? { autoMerge: true } : {}),
      ...(request.requestedBy ? { requestedBy: request.requestedBy } : {}),
      ...(request.keep ? { keep: true } : {}),
      ...(request.guest ? { guest: true } : {}),
      ...(request.unpaired ? { unpaired: true } : {}),
      ...(request.overheard ? { overheard: true } : {}),
      ...(request.asked ? { asked: true } : {}),
      ...(request.remember === false ? { remember: false } : {}),
      ...(late ? { late } : {})
    };
    try {
      const started = await this.start(projectId, item.id, opts);
      if (started.ok) return { itemId: item.id, key: item.key, title: item.title, ok: true, threadId: started.threadId, branch: started.branch, engine: started.engine, continued: started.continued, ...(started.waitingOn ? { message: started.waitingOn } : {}) };
      // What the gate names travels with it, so the card can offer the same fix as the Start dialog.
      const { ok: _ok, pane: _pane, ...stopped } = started;
      return { itemId: item.id, key: item.key, title: item.title, ok: false, ...stopped };
    } catch (err) {
      return { itemId: item.id, key: item.key, title: item.title, ok: false, message: errorMessage(err) };
    }
  }

  private showStarted(projectId: string, request: StartBatchRequest, results: StartBatchEntry[]): void {
    const agent = this.ctx.get("agent");
    if (agent && request.cardId && request.requestedBy) {
      const before = agent.store.cards(projectId, request.requestedBy).find((c) => c.id === request.cardId);
      const data = (before?.data ?? {}) as Partial<StartBatchCard>;
      const tickets = [...(data.tickets ?? []), ...results.filter((r) => !data.tickets?.some((t) => t.itemId === r.itemId)).map((r) => ({ itemId: r.itemId, key: r.key, title: r.title }))];
      // A ticket started again from the card after its fix keeps the others' outcomes beside its own.
      const merged = [...(data.results ?? []).filter((r) => !results.some((n) => n.itemId === r.itemId)), ...results];
      // Kept with the outcome, so a ticket started again from the card goes with what the others went with.
      const config = data.config ?? (request.engine ? { engine: request.engine, ...(request.options ? { options: request.options } : {}), ...(request.permissionMode ? { permissionMode: request.permissionMode } : {}) } : undefined);
      try {
        agent.postCard(projectId, request.requestedBy, { id: request.cardId, schema: "start-batch", title: before?.title ?? tickets.map((t) => t.key).join(", "), data: { ...data, tickets, results: merged, ...(config ? { config } : {}) } satisfies StartBatchCard }, AUTHOR);
      } catch (err) {
        this.ctx.logger.warn(`start card not updated: ${errorMessage(err)}`);
      }
    }
  }

  openPr(projectId: string, itemId: string): Promise<OpenPrResult> {
    return this.landing.openPr(projectId, itemId);
  }

  // ── the scan ───────────────────────────────────────────────────────────────

  /** One scan per project at a time; a second caller gets the running one, which may have read git before what the caller has just done: `rescan` then. */
  scan(projectId: string): Promise<ScanSummary> {
    return this.scans.scan(projectId).then((summary) => this.oriented(projectId, summary));
  }

  /** A scan that sees what was done just now. */
  rescan(projectId: string): Promise<ScanSummary> {
    return this.scans.rescan(projectId).then((summary) => this.oriented(projectId, summary));
  }

  /** Whether the timer's pass is due: every tick while a window can be seen, every `hiddenScanMs` while none can. */
  private scanDue(): boolean {
    return this.seen || Date.now() - this.openScannedAt >= this.config.hiddenScanMs - 1000;
  }

  async scanOpen(): Promise<void> {
    this.openScannedAt = Date.now();
    for (const projectId of this.ctx.db.openIds()) {
      try {
        await this.scan(projectId);
      } catch (err) {
        this.ctx.logger.warn(`code scan of ${projectId} failed: ${errorMessage(err)}`);
      }
    }
  }

  /** A scan that found a project in a repository the project knows nothing about yet has it read; the scan's result is not changed by it. */
  private async oriented(projectId: string, summary: ScanSummary): Promise<ScanSummary> {
    try {
      await this.orientation.sweep(projectId);
    } catch (err) {
      this.ctx.logger.warn(`orientation in ${projectId} failed: ${errorMessage(err)}`);
    }
    return summary;
  }

  reevaluate(projectId: string, itemId: string, repoId: string): void {
    this.scans.reevaluate(projectId, itemId, repoId);
  }

  dropSuggested(projectId: string, itemId: string, repoId: string, branch: string, present?: (name: string) => boolean): boolean {
    return this.scans.dropSuggested(projectId, itemId, repoId, branch, present);
  }

  handOver(projectId: string, itemId: string, repoId: string): void {
    this.scans.handOver(projectId, itemId, repoId);
  }

  completionPolicy(projectId: string, item: Item): "merge" | "human" {
    return this.scans.completionPolicy(projectId, item);
  }

  /** Each workstream's repository and its folder on this machine — what a main conversation reads the code from. */
  repositoriesOf(projectId: string): { workstream: string; name: string; path: string | null; defaultBranch: string; readiness: Readiness; hasBrief: boolean }[] {
    return this.ctx.boards.list(projectId).flatMap((board) => {
      const repo = board.repoId ? this.ctx.repos.get(projectId, board.repoId) : null;
      if (!repo) return [];
      const checkout = this.ctx.repos.checkout(repo.remote).checkout;
      // A folder outside the checkout is no folder to read from.
      const subdir = checkout ? repoSubfolder(board.repoPath, checkout) : null;
      const folder = checkout && subdir !== null && fs.existsSync(checkout) ? (subdir ? path.join(checkout, subdir) : checkout) : null;
      // What the last scan made of it: a conversation plans against an empty repository differently from a full one.
      const state = this.store.repoState(projectId, repo.id);
      return [{ workstream: board.name, name: repo.name, path: folder, defaultBranch: repo.defaultBranch, readiness: state?.readiness ?? "unknown", hasBrief: state?.hasBrief ?? false }];
    });
  }

  /** Project checkouts first, then any workstream subfolders, for a terminal's directory picker. */
  repositoryFoldersOf(projectId: string): { name: string; path: string }[] {
    const roots = this.ctx.repos.list(projectId).flatMap((repo) => {
      const folder = this.ctx.repos.checkout(repo.remote).checkout;
      return folder && fs.existsSync(folder) ? [{ name: repo.name, path: folder }] : [];
    });
    const folders = [...roots, ...this.repositoriesOf(projectId).flatMap((repo) => repo.path ? [{ name: repo.name, path: repo.path }] : [])];
    return folders.filter((folder, i) => folders.findIndex((other) => path.resolve(other.path) === path.resolve(folder.path)) === i);
  }

  // ── words ──────────────────────────────────────────────────────────────────

  /** The words the backend writes for the person, in their language at the moment they are written. */
  private limitedWords(until: number, known: boolean, resumes: boolean): string {
    const w = this.words();
    return w(known ? "limitedLifts" : "limitedNextTry", { when: untilLabel(until, w.locale), resumes: resumes ? w("limitedResumes") : "" });
  }

  private words(): CodeWords {
    return CODE_WORDS(this.ctx.settings.locale?.());
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  private sessionOf(thread: ThreadSummary): SessionView | null {
    return this.store.sessions(thread.projectId, { live: true }).find((s) => s.threadId === thread.id) ?? null;
  }

  /** Headless sessions may annotate their Assistant thread; terminal results stay in Code > Session. */
  private noteMoment(session: SessionView, moment: SessionMoment): void {
    if (session.mode === "terminal") return;
    if (!session.threadId) return;
    const agent = this.ctx.get("agent");
    if (!agent?.store.thread(session.projectId, session.threadId)) return;
    const who = agent.codeEngines().find((engine) => engine.id === agent.answering(session.agent))?.title ?? session.agent;
    const text = moment.kind === "said" ? `${who}: ${moment.text}` : moment.kind === "failed" ? `${who} stopped: ${moment.text}` : `${who} session ended${moment.text ? ` (${moment.text})` : ""}.`;
    this.sayToThread(session.projectId, session.threadId, text);
  }

  /** A line of Tomrade's into a thread, on screen at once. */
  private sayToThread(projectId: string, threadId: string, text: string, claimed?: string): void {
    const agent = this.ctx.get("agent");
    if (!agent?.store.thread(projectId, threadId)) return;
    const message = agent.store.appendMessage(projectId, threadId, "system", { type: "note", text, ...(claimed ? { claimed } : {}) }, null);
    this.home.get("ipc")?.send("agent.event", threadId, { type: "message", message });
  }

  /** Per-session files (mcp.json, hooks settings, the prompt, the launch script) live in the Hub where the user can see them. */
  sessionDir(sessionId: string): string {
    return path.join(this.ctx.hub.dir ?? path.join(os.tmpdir(), "tomrade"), "sessions", sessionId);
  }

  /** Whether this machine's Tomrade launched the session: its launch script is in the session's folder here. */
  launchedHere(sessionId: string): boolean {
    return fs.existsSync(path.join(this.sessionDir(sessionId), "run.command"));
  }

  private syncScope(projectId: string | undefined): SyncScope | null {
    if (!projectId || !this.ctx.db.has(projectId)) return null;
    const row = this.ctx.db.for(projectId).prepare("SELECT name FROM projects WHERE id = ?").get(projectId) as { name: string } | undefined;
    return row ? { projectName: row.name, prefix: this.prefixOf(projectId) } : null;
  }

  private prefixOf(projectId: string): string {
    const row = this.ctx.db.for(projectId).prepare("SELECT key_prefix FROM projects WHERE id = ?").get(projectId) as { key_prefix: string } | undefined;
    return row?.key_prefix ?? "TOM";
  }

  /** A session's own change reaches the renderer as one: it asks again only for what reads sessions, not the project's tickets. */
  /**
   * An outside session's turn as a run: begun at its prompt, or at its first tool when no prompt was heard or it took
   * its ticket since, and over when it stops. A turn that never said it stopped is over when the next begins.
   */
  private cliBoundary(session: SessionView, event: "prompt" | "pre-tool" | "stop" | "session-end", cwd: string | null): Promise<void> {
    // A conversation's own run is kept at the engine's two ends; its hooks would only repeat that.
    if (session.threadId && this.running.has(session.threadId)) return Promise.resolve();
    const run = this.cliRuns.get(session.id);
    const waiting = session.itemIds.filter((itemId) => !run?.items.has(itemId));
    // Nearly every tool call: nothing to keep, nothing to wait for.
    if (event === "pre-tool" && run && !waiting.length) return Promise.resolve();
    const keeping = (this.cliKeeping.get(session.id) ?? Promise.resolve()).then(async () => {
      const reader = this.changesReader;
      let open = this.cliRuns.get(session.id);
      let moved = false;
      if (open && event !== "pre-tool") {
        moved = await reader.endRun(session.projectId, open.id);
        this.cliRuns.delete(session.id);
        open = undefined;
      }
      if (event === "prompt" || event === "pre-tool") {
        if (!open) this.cliRuns.set(session.id, (open = { id: randomUUID(), items: new Set() }));
        for (const itemId of session.itemIds) {
          if (open.items.has(itemId)) continue;
          open.items.add(itemId);
          moved = (await reader.startRun(session.projectId, itemId, open.id, session.agent, cwd)) || moved;
        }
      }
      if (moved) this.notify(session.projectId);
    });
    const settled = keeping.catch((error) => this.ctx.logger.warn(`run snapshot: ${errorMessage(error)}`));
    this.cliKeeping.set(session.id, settled);
    void settled.then(() => this.cliKeeping.get(session.id) === settled && this.cliKeeping.delete(session.id));
    return settled;
  }

  private notify(projectId: string, session?: SessionChange): void {
    this.home.emit("codeLink/changed", projectId, session);
    if (session) this.home.get("ipc")?.send("codeLink.sessionsChanged", projectId, session === "moved");
    else this.home.get("ipc")?.send("codeLink.changed", projectId);
  }
}
