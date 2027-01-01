import fs from "node:fs";
import path from "node:path";
import type { Context } from "cordis";
import type { ThreadSummary } from "@tomradex/agent";
import type { Author } from "@tomradex/domain";
import type { Git } from "@tomradex/git";
import { sameRepository } from "@tomradex/repos";
import { cursorHookReader, cursorHookReply } from "./cursor-hooks.js";
import { namesTicket, writesMemory, type Sessions, type Speaker } from "./sessions.js";
import type { CodeLinkStore, SessionView } from "./store.js";
import { errorMessage } from "@tomradex/contracts";

/** How often a repository's agent's hook events reach the database; memory has every one. */
const HOOK_HEARD_WRITE_MS = 60_000;

/** A conversation resumed this soon after its session ended goes on in that session; later, it starts a new one. */
export const RESUME_WITHIN_MS = 24 * 3600_000;

/** Sessions that ended this close together ended with one agent process: parallel tickets of one conversation. */
const ENDED_TOGETHER_MS = 10_000;

/** The agent of a session known only by its MCP connection. */
export const MCP_AGENT = "mcp";


/** Who a claim was announced by: see `claimant`. */
export interface Claimant {
  session: SessionView | null;
  aside: string | null;
  /** The announcement, for `Sessions.claimed`. */
  slot: string | null;
  /** The call said whose it is, or came as soon as it was announced; else the announcement may be left over from another. */
  sure: boolean;
}

export interface ConnectionsDeps {
  ctx: Context;
  store: CodeLinkStore;
  sessions: Sessions;
  git: Git;
  /** Machine-local: each thread's worktree. */
  worktrees: Map<string, string>;
  sessionDir: (sessionId: string) => string;
  notify: (projectId: string) => void;
  /** Where herdr runs a session its hooks did not place. */
  findPane: (projectId: string, sessionId: string, payload: unknown) => void;
}

/**
 * Sessions Tomrade did not start: outside clients' MCP connections bound to
 * the sessions they claimed for, and tokenless hooks from a connected
 * repository matched to a session by where the agent runs.
 */
export class Connections {
  private readonly ctx: Context;
  private readonly store: CodeLinkStore;
  private readonly sessions: Sessions;
  private readonly git: Git;
  private readonly worktrees: Map<string, string>;
  private readonly sessionDir: ConnectionsDeps["sessionDir"];
  private readonly notify: ConnectionsDeps["notify"];
  private readonly findPane: ConnectionsDeps["findPane"];
  /** Folders hooks events came from that were already looked at for a checkout: one look per folder, not per event. */
  private readonly placeLooked = new Set<string>();
  /** Per `projectId\0repoId`, each agent's last hook event here and when it was last written down. */
  private readonly hooksHeard = new Map<string, Map<string, { at: number; written: number }>>();
  /** Cursor's hooks, read into Claude Code's shape; it remembers each conversation's last reply for its stop. */
  private readonly readCursorHook = cursorHookReader();
  /**
   * Which sessions each outside client's MCP connection claimed for — several when it works tickets in parallel —
   * and the one a call without a key means; in memory, so a restart asks the client to name its ticket again.
   */
  private readonly connections = new Map<string, { projectId: string; sessionIds: string[]; current: string }>();
  /** Every session a connection claimed for while it is open, ended ones too, with its project. */
  private readonly claimedFor = new Map<string, Map<string, string>>();
  /** Sessions known by their connection whose conversation was told by an announcement alone, made a while before. */
  private readonly supposed = new Set<string>();
  /** Conversations begun or resumed aside: one that ends there without having is a terminal's that went there. */
  private readonly begunAside = new Set<string>();
  /** Conversations, by their agents' own ids, that said they began with nothing of another in them. */
  private readonly cleared = new Set<string>();

  constructor(deps: ConnectionsDeps) {
    this.ctx = deps.ctx;
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.git = deps.git;
    this.worktrees = deps.worktrees;
    this.sessionDir = deps.sessionDir;
    this.notify = deps.notify;
    this.findPane = deps.findPane;
  }

  /** Bind again the tokens of this machine's live terminal sessions — the ones a restart would otherwise have orphaned. Returns how many. */
  rebindSessions(projectId: string): number {
    let n = 0;
    for (const s of this.store.sessions(projectId, { live: true })) {
      if (s.mode !== "terminal" || s.device !== this.ctx.hub.deviceId || !s.threadId) continue;
      if (this.sessions.rebind(s, `ai:${s.agent}` as Author, this.sessionDir(s.id))) n += 1;
    }
    return n;
  }

  /** A session took a ticket on — its first, another beside it, or (`replace`) the next once the last is finished. */
  attach(projectId: string, sessionId: string, itemId: string, branch: string, delivery: number, opts: { replace?: boolean } = {}): void {
    const session = this.store.session(projectId, sessionId);
    if (!session) return;
    // A new delivery is new work: the branch merged in the last one must not be read as this one's.
    const fresh = opts.replace || (session.itemIds.includes(itemId) && session.delivery !== delivery);
    // The tickets it leaves keep it as history: their pages still reach the conversation that worked them.
    const left = opts.replace ? session.itemIds.filter((id) => id !== itemId).map((id) => ({ itemId: id, delivery: session.delivery })) : [];
    // Taking a ticket on (or back) marks the conversation: what follows is that ticket's, until the next mark.
    const marked = session.marks.at(-1)?.itemId === itemId && !opts.replace && session.itemIds.includes(itemId);
    this.store.patchSession(projectId, sessionId, {
      ...(left.length ? { worked: [...session.worked.filter((w) => !left.some((l) => l.itemId === w.itemId && l.delivery === w.delivery)), ...left] } : {}),
      ...(marked ? {} : { marks: [...session.marks, { itemId, at: Date.now() }] }),
      delivery,
      itemIds: opts.replace ? [itemId] : session.itemIds.includes(itemId) ? session.itemIds : [...session.itemIds, itemId],
      // On a ticket now: the person's word to go without one is spent.
      ...(session.withoutTicket ? { withoutTicket: null } : {}),
      ...(session.branch && !fresh ? {} : { branch }),
      ...(session.state === "ended" ? {} : { state: "running" as const }),
      lastEventAt: Date.now()
    });
    this.notify(projectId);
  }

  /**
   * An unexpired hooks announcement, preferring the connection's own conversation when several name this ticket: the
   * session it is of, and the agent's own id when it came from aside, where there may be no session to give the ticket
   * to, or from a session of another repository or project than the ticket's.
   */
  claimant(projectId: string, repoId: string | null, key: string, named: string, preferred: readonly string[] = [], known?: string | null, overMcp = false, shell: string | null = null): Claimant {
    const who = this.sessions.claimer(projectId, key, named, preferred, known, overMcp, shell);
    if (!who) return { session: null, aside: null, slot: null, sure: false };
    const own = who.aside || !this.ctx.db.has(who.projectId) ? null : this.store.session(who.projectId, who.sessionId);
    const here = (s: SessionView | null) => !!s && s.projectId === projectId && s.repoId === repoId && s.threadId === null && s.endedAt === null && s.state !== "ended" && s.state !== "lost";
    const elsewhere = own?.threadId === null && (own.projectId !== projectId || own.repoId !== repoId);
    const aside = who.aside ?? (elsewhere ? own.externalId : null) ?? null;
    const session = (aside ? this.store.sessions(projectId, { live: true, externalId: aside }).filter((s) => s.agent !== MCP_AGENT) : [own]).find(here) ?? null;
    return { session, aside: aside ?? (session ? null : (known ?? shell)), slot: who.slot, sure: who.sure };
  }

  /** Whose work_without_ticket call this is, the same way: any session of the project's will do. */
  excused(projectId: string, known?: string | null): Pick<Claimant, "session" | "aside"> {
    const who = this.sessions.excuser(projectId, known);
    if (!who) return { session: null, aside: null };
    const own = who.aside || !this.ctx.db.has(who.projectId) ? null : this.store.session(who.projectId, who.sessionId);
    if (own?.projectId === projectId) return { session: own, aside: null };
    const aside = who.aside ?? own?.externalId ?? null;
    const rows = aside ? this.store.sessions(projectId, { live: true, externalId: aside }).filter((s) => s.agent !== MCP_AGENT && s.endedAt === null && s.state !== "lost") : [];
    return { session: rows.find((s) => s.threadId === null) ?? rows[0] ?? null, aside };
  }

  /** The same for a run of Tomrade's, whose hooks have a session of their own only where it works in the checkout. */
  runClaimant(projectId: string, repoId: string | null, key: string, threadId: string): Claimant {
    const placed = this.sessions.ranClaim(key, threadId);
    const own = placed?.projectId === projectId ? this.store.session(projectId, placed.sessionId) : null;
    return { session: own && own.repoId === repoId && own.threadId === null && own.endedAt === null && own.state !== "lost" ? own : null, aside: null, slot: null, sure: true };
  }

  /** A conversation's ticket claimed from aside goes on in its own terminal: what that row had of it goes along. */
  takeHome(projectId: string, from: SessionView, to: SessionView, itemId: string): void {
    const over = [...this.connections].find(([id, bound]) => !id.startsWith("cli:") && bound.sessionIds.includes(from.id));
    if (over && (over[1].sessionIds.includes(to.id) || !this.boundAnywhere(to.id))) this.bindConnection(projectId, over[0], to.id);
    if (from.worktree && !to.worktree) this.store.patchSession(projectId, to.id, { worktree: from.worktree });
    // The person was asked to merge it, and still is.
    if (from.blocked === "merge") this.store.patchSession(projectId, to.id, { blocked: from.blocked, summary: from.summary });
    this.letGo(projectId, "", from.id, itemId);
  }

  /**
   * The hooks session a tokenless claim nobody announced comes from, a guess: the live
   * one on that repository that holds no ticket and no client's connection yet, the row
   * its hooks reached last when one conversation left several behind.
   * The guess never takes one that already holds a ticket — that is another terminal's.
   */
  externalSession(projectId: string, repoId: string): SessionView | null {
    const taken = new Set([...this.connections.values()].filter((c) => c.projectId === projectId).flatMap((c) => c.sessionIds));
    const free = this.store.sessions(projectId, { live: true }).find((s) => s.repoId === repoId && s.threadId === null && s.state !== "lost" && !s.itemIds.length && !taken.has(s.id));
    return free ?? null;
  }

  /**
   * Of one conversation's live rows, the one its hooks reached last: a CLI that came back under the same id can leave
   * the earlier row behind, and that row is not where the agent is talking from now. Rows of another conversation
   * (a different id, or none) are left exactly as they are.
   */
  freshest(projectId: string, session: SessionView): SessionView {
    if (!session.externalId) return session;
    const siblings = this.store
      .sessions(projectId, { live: true })
      .filter((s) => s.externalId === session.externalId && s.agent === session.agent && s.repoId === session.repoId && s.state !== "lost" && s.threadId === null);
    return siblings.reduce((best, s) => ((s.lastEventAt ?? s.startedAt) > (best.lastEventAt ?? best.startedAt) ? s : best), session);
  }

  /**
   * The row a client works from now, when its connection was bound to an older one of the same conversation that still
   * holds work: the newest live row of that conversation holding nothing. The agent's own restarts leave the old row
   * behind; a claim for another ticket is the new row's, not the old one's.
   */
  freeSibling(projectId: string, session: SessionView): SessionView | null {
    if (!session.externalId) return null;
    const bound = session.lastEventAt ?? session.startedAt;
    return this.store
      .sessions(projectId, { live: true })
      .filter((s) => s.id !== session.id && s.externalId === session.externalId && s.agent === session.agent && s.repoId === session.repoId
        && s.threadId === null && s.state !== "lost" && s.endedAt === null && !s.itemIds.length)
      .sort((a, b) => (b.lastEventAt ?? b.startedAt) - (a.lastEventAt ?? a.startedAt))
      .find((s) => (s.lastEventAt ?? s.startedAt) >= bound) ?? null;
  }

  /** A terminal session Start made for this ticket with an agent that reaches Tomrade without its token, which no connection has joined yet. */
  awaitingClaim(projectId: string, itemId: string): SessionView | null {
    const agent = this.ctx.get("agent");
    const taken = new Set([...this.connections.values()].filter((c) => c.projectId === projectId).flatMap((c) => c.sessionIds));
    return this.store.sessions(projectId, { live: true }).find((s) => s.mode === "terminal" && s.threadId !== null && s.itemIds.includes(itemId) && !taken.has(s.id)
      && !!agent?.engineOf(s.agent)?.terminal?.claims) ?? null;
  }

  /** The live session an outside client's connection last claimed for, if any: the one its calls without a key mean. */
  connected(projectId: string, connection: string): SessionView | null {
    const sessions = this.connectedSessions(projectId, connection);
    return sessions.find((s) => s.id === this.connections.get(connection)?.current) ?? null;
  }

  /** Every live session an outside client's connection claimed for; the ones that ended are let go. */
  connectedSessions(projectId: string, connection: string): SessionView[] {
    const bound = this.connections.get(connection);
    if (!bound || bound.projectId !== projectId) return [];
    const live = bound.sessionIds.map((id) => this.store.session(projectId, id)).filter((s): s is SessionView => !!s && s.endedAt === null && s.state !== "ended" && s.state !== "lost");
    if (!live.length) this.connections.delete(connection);
    else if (live.length !== bound.sessionIds.length) {
      const ids = live.map((s) => s.id);
      this.connections.set(connection, { projectId, sessionIds: ids, current: ids.includes(bound.current) ? bound.current : ids[ids.length - 1] });
    }
    return live;
  }

  /**
   * From now on this connection's calls without a key belong to the session; a connection it had before is let go,
   * but for a command's, which speaks for it beside its own.
   * The connection keeps the other sessions it works tickets in, except the one it is `leaving` for this one.
   */
  bindConnection(projectId: string, connection: string, sessionId: string, leaving?: string): void {
    for (const [other, bound] of this.connections) {
      if (other === connection || connection.startsWith("cli:") || !bound.sessionIds.includes(sessionId)) continue;
      const rest = bound.sessionIds.filter((id) => id !== sessionId);
      if (!rest.length) this.connections.delete(other);
      else this.connections.set(other, { ...bound, sessionIds: rest, current: bound.current === sessionId ? rest[rest.length - 1] : bound.current });
    }
    const held = this.connections.get(connection);
    const kept = held?.projectId === projectId ? held.sessionIds.filter((id) => id !== sessionId && id !== leaving) : [];
    this.connections.set(connection, { projectId, sessionIds: [...kept, sessionId], current: sessionId });
    this.claimedFor.set(connection, (this.claimedFor.get(connection) ?? new Map<string, string>()).set(sessionId, projectId));
  }

  /** The sessions a connection ever claimed for, in any open project, the ones that ended included. */
  everClaimed(connection: string): SessionView[] {
    return [...(this.claimedFor.get(connection) ?? [])].flatMap(([id, projectId]) => (this.ctx.db.has(projectId) ? (this.store.session(projectId, id) ?? []) : []));
  }

  /** The rows of the conversation a session is of, in any open project: its agent's own id says which, and without one the connection it was claimed over. */
  conversationOf(s: Speaker): Speaker[] {
    if (s.externalId) {
      const rows = this.rowsOf(s.externalId);
      return rows.length ? rows : [s];
    }
    return [s, ...[...this.claimedFor].filter(([, claimed]) => claimed.has(s.id)).flatMap(([connection]) => this.everClaimed(connection).filter((o) => !o.externalId))];
  }

  rowsOf(externalId: string): SessionView[] {
    return this.ctx.db.openIds().flatMap((projectId) => this.store.sessions(projectId, { externalId }));
  }

  /** The threads of Tomrade's an agent's own id is of, in any open project. */
  threadsOf(externalId: string): { projectId: string; threadId: string }[] {
    const store = this.ctx.get("agent")?.store;
    return store ? this.ctx.db.openIds().flatMap((projectId) => store.threadsOfExternal(projectId, externalId).map((threadId) => ({ projectId, threadId }))) : [];
  }

  /** Who an agent's own id names: a session, else a thread of Tomrade's that never had one. */
  private speakerOf(externalId: string): { projectId: string; sessionId: string } | null {
    const row = this.rowsOf(externalId)[0];
    if (row) return { projectId: row.projectId, sessionId: row.id };
    const thread = this.threadsOf(externalId)[0];
    return thread ? { projectId: thread.projectId, sessionId: thread.threadId } : null;
  }

  /** Whether an agent's own id is known for another conversation's than the one a thread's session runs. */
  private isAnothers(externalId: string, session: SessionView): boolean {
    if (!session.externalId || session.externalId === externalId) return false;
    const threads = [...this.rowsOf(externalId), ...this.threadsOf(externalId)].map((s) => s.threadId);
    return threads.length > 0 && !threads.includes(session.threadId);
  }

  /**
   * Of the conversations that share a session's folder, the session of the one an agent's own id is known for, else of
   * the one at work there. With none at work it is nobody's: what one of them may hear, another may not.
   */
  private atWorkWhere(session: SessionView, externalId: string): SessionView | null {
    const agent = this.ctx.get("agent");
    const { projectId } = session;
    const thread = session.threadId ? agent?.store.thread(projectId, session.threadId) : null;
    const beside = thread ? agent!.besides(projectId, thread) : [];
    if (!agent || !thread || !beside.length) return session;
    const live = this.store.sessions(projectId, { live: true });
    const rowOf = (one: ThreadSummary) => live.find((s) => s.threadId === one.id) ?? live.find((s) => s.threadId === agent.topOf(projectId, one).id) ?? null;
    const known = new Set([...this.rowsOf(externalId), ...this.threadsOf(externalId)].map((s) => s.threadId));
    const there = agent.inFolder(projectId, thread);
    const one = there.find((t) => known.has(t.id)) ?? there.find((t) => agent.holdsFolder(t.id)) ?? there.find((t) => live.some((s) => s.threadId === t.id && s.mode === "terminal" && s.state !== "lost"));
    return one ? rowOf(one) : null;
  }

  /**
   * Whether a session was only supposed to be the conversation's whose id it has, and is another client's: one works in
   * it over a connection of its own, or this call says whose it is (`known`), as the claim it was made for did not.
   */
  mayBeAnothers(sessionId: string, connection: string | undefined, known?: string | null): boolean {
    return this.supposed.has(sessionId) && (!!known || [...this.connections].some(([id, c]) => id !== connection && !id.startsWith("cli:") && c.sessionIds.includes(sessionId)));
  }

  /** The person said the ticket is this caller's to take, or the caller is the one supposed. */
  settled(sessionId: string): void {
    this.supposed.delete(sessionId);
  }

  private connectionsOf(sessions: readonly SessionView[]): string[] {
    return [...this.connections].filter(([id, c]) => !id.startsWith("cli:") && sessions.some((s) => c.sessionIds.includes(s.id))).map(([id]) => id);
  }

  /** Whether a conversation's session is worked by another process of it than the one these are of: each has a connection of its own. */
  private otherProcess(session: SessionView, of: readonly SessionView[]): boolean {
    const [own, theirs] = [this.connectionsOf(of), this.connectionsOf([session])];
    return own.length > 0 && theirs.length > 0 && !theirs.some((id) => own.includes(id));
  }

  boundAnywhere(sessionId: string): boolean {
    // A command's (see ticket-cli) is over with each call, though nothing closes it.
    return [...this.connections].some(([id, c]) => !id.startsWith("cli:") && c.sessionIds.includes(sessionId));
  }

  /**
   * A session for a client that reports no hooks — Cursor, Gemini CLI, any MCP
   * client: followed only through its connection, so its notes and merge
   * hand-offs still reach the ticket. It ends when the connection closes. `externalId`: whose it is, for a
   * conversation whose hooks speak from aside; it is known by it on its next connection. `sure`: the call said so.
   */
  connectionSession(projectId: string, repoId: string | null, worktree: string | null = null, externalId: string | null = null, sure = false): SessionView {
    const session = this.store.createSession(projectId, { repoId: repoId ?? "", branch: "", itemIds: [], mode: "terminal", agent: MCP_AGENT, threadId: null, device: this.ctx.hub.deviceId, externalId, worktree });
    if (externalId && !sure) this.supposed.add(session.id);
    return session;
  }

  /**
   * An outside agent that handed its ticket's merge to the person goes on to the next ticket as a
   * new session with the same identity, so its hooks and calls follow the new one (the newest is
   * matched first). The one it leaves keeps the ticket and the merge waiting on the person.
   */
  successor(projectId: string, from: SessionView, repoId: string | null, worktree: string | null = null): SessionView {
    return this.store.createSession(projectId, { repoId: repoId ?? from.repoId, branch: "", itemIds: [], mode: from.mode, agent: from.agent, threadId: null, device: this.ctx.hub.deviceId, externalId: from.externalId, worktree });
  }

  /**
   * A claim taken back: the session drops the ticket. One made only for claims — a client known by its
   * connection alone, or a parallel successor — ends once it holds nothing, so the agent's hooks reach its
   * other session again; the agent's own hooks session stays, free for its next claim.
   */
  letGo(projectId: string, connection: string, sessionId: string, itemId: string): void {
    const session = this.store.session(projectId, sessionId);
    if (!session) return;
    const rest = session.itemIds.filter((id) => id !== itemId);
    const forClaims = session.agent === MCP_AGENT
      || (!!session.externalId && this.store.sessions(projectId, { live: true }).some((s) => s.id !== session.id && s.agent === session.agent && s.externalId === session.externalId && s.startedAt <= session.startedAt));
    this.store.patchSession(projectId, sessionId, { itemIds: rest, ...(rest.length ? {} : { branch: "" }) });
    if (!rest.length && forClaims) {
      this.sessions.end(projectId, sessionId, "ended", true, "its claim was let go and it holds nothing");
      const bound = this.connections.get(connection);
      const kept = bound?.sessionIds.filter((id) => id !== sessionId) ?? [];
      if (!bound || !kept.length) this.connections.delete(connection);
      else this.connections.set(connection, { projectId, sessionIds: kept, current: bound.current === sessionId ? kept[kept.length - 1] : bound.current });
    }
    this.notify(projectId);
  }

  /**
   * A session another one took over from: nothing reaches it any more, so once its merge lands it is over.
   * Two sessions of one agent working in worktrees of their own run side by side; neither took over from the other.
   */
  superseded(projectId: string, s: SessionView): boolean {
    if (s.threadId !== null) return false;
    const apart = (o: SessionView) => !!s.worktree && !!o.worktree && s.worktree !== o.worktree;
    if (s.agent === MCP_AGENT) return !this.boundAnywhere(s.id);
    if (s.externalId) return this.store.sessions(projectId, { live: true }).some((o) => o.id !== s.id && o.agent === s.agent && o.externalId === s.externalId && o.startedAt >= s.startedAt && !apart(o));
    return false;
  }

  /** Whether a conversation began as its agent's context was cleared. One that only says it starts may be another's fork, over the same connection. */
  wasCleared(externalId: string | null): boolean {
    return externalId !== null && this.cleared.has(externalId);
  }

  private isKnown(externalId: string): boolean {
    return this.cleared.has(externalId) || this.begunAside.has(externalId) || this.rowsOf(externalId).length > 0 || this.threadsOf(externalId).length > 0;
  }

  disconnected(connection: string): void {
    this.claimedFor.delete(connection);
    const bound = this.connections.get(connection);
    if (!bound) return;
    this.connections.delete(connection);
    // A hooks session ends when its agent says so; one known only by its connection ends with it.
    for (const id of bound.sessionIds) {
      const session = this.store.session(bound.projectId, id);
      if (session?.agent === MCP_AGENT && !this.boundAnywhere(session.id)) this.sessions.end(bound.projectId, session.id, "ended", false, "its MCP connection closed");
    }
  }

  /**
   * A hook fired without a token: match it to a session by where the agent runs — a Tomrade worktree, or someone's
   * checkout — and answer it, for the agents whose hooks leave the answer on stdout.
   */
  async externalEvent(raw: unknown): Promise<Record<string, unknown> | undefined> {
    if ((raw as { tomrade_agent?: unknown } | null)?.tomrade_agent !== "cursor") return this.heardEvent(raw);
    // Cursor's hooks post in its own names and read answers in its own fields — always, since a permission hook
    // given anything else blocks the tool; the rest of this reads and writes Claude Code's.
    const event = String((raw as { hook_event_name?: unknown }).hook_event_name ?? "");
    const payload = this.readCursorHook(raw);
    return cursorHookReply(event, payload ? await this.heardEvent(payload) : undefined);
  }

  private async heardEvent(payload: unknown): Promise<Record<string, unknown> | undefined> {
    if (!payload) return undefined;
    const p = payload as { hook_event_name?: string; session_id?: string; cwd?: string; transcript_path?: string; tomrade_agent?: string; source?: string };
    if (!p.cwd || !p.session_id) return undefined;
    const agent = p.tomrade_agent === "codex" || p.tomrade_agent === "workbuddy" || p.tomrade_agent === "pi" || p.tomrade_agent === "hermes" || p.tomrade_agent === "opencode" || p.tomrade_agent === "cursor" ? p.tomrade_agent : "claude-code";
    // Where the transcript lives tells which of the person's Claude Code accounts ran it.
    if (agent === "claude-code" && typeof p.transcript_path === "string") this.ctx.get("agent")?.engineOf("claude-code")?.local?.mcpLink?.sawTranscript?.(p.transcript_path);
    if (p.hook_event_name === "SessionStart") {
      if (p.source === "clear") {
        this.cleared.add(p.session_id);
        if (this.cleared.size > 1_000) this.cleared.delete(this.cleared.values().next().value!);
      } else if (p.source && p.source !== "startup" && !this.isKnown(p.session_id)) {
        // It goes on from another, under an id of its own: which one, and what that had read, nothing tells.
        for (const projectId of this.ctx.db.openIds()) this.store.mayHaveReadOutside(projectId, [p.session_id]);
      }
    }
    const cwd = path.resolve(p.cwd);
    const within = (root: string) => cwd === root || cwd.startsWith(root + path.sep);
    // Resumed, by hand or by herdr after its server restarted, or still going after another process of it ended
    // (`claude --continue` elsewhere): the conversation goes on in the session it had.
    if (p.hook_event_name !== "SessionEnd") this.continueEnded(agent, p.session_id);
    else for (const s of this.rowsOf(p.session_id)) if (s.agent === MCP_AGENT && !this.boundAnywhere(s.id)) this.sessions.end(s.projectId, s.id, "ended", false, "its agent ended");
    const mine = (projectId: string) => this.store.sessions(projectId, { live: true }).filter((s) => s.threadId === null && s.agent === agent && s.externalId === p.session_id);
    // From a folder of no session or project, or of another's session: a worktree nobody named, or one Tomrade made,
    // where its own runs speak too. Only what it is about to do with tickets is taken in, and no session is made.
    const announce = () => {
      const speaker = namesTicket(payload) || writesMemory(payload) ? this.speakerOf(p.session_id!) : null;
      if (speaker) this.sessions.hearTickets({ ...speaker, aside: p.session_id! }, payload);
      else {
        this.sessions.hearClaims({ projectId: "", sessionId: p.session_id!, aside: p.session_id! }, payload);
        this.sessions.hearReadAside(p.session_id!, payload);
      }
    };
    const endAside = async () => {
      if (p.hook_event_name === "SessionStart") {
        this.begunAside.add(p.session_id!);
        if (this.begunAside.size > 1_000) this.begunAside.delete(this.begunAside.values().next().value!);
      }
      if (p.hook_event_name !== "SessionEnd" || this.begunAside.delete(p.session_id!)) return;
      const aside = this.rowsOf(p.session_id!).filter((s) => s.agent === MCP_AGENT);
      for (const s of this.ctx.db.openIds().flatMap(mine)) if (!this.otherProcess(s, aside)) await this.heard(s.projectId, s.id, payload);
    };
    let made = false;
    const others: SessionView[] = [];
    for (const [threadId, dir] of this.worktrees) {
      if (!within(path.resolve(dir))) continue;
      made = true;
      for (const projectId of this.ctx.db.openIds()) {
        const started = this.store.sessions(projectId, { live: true }).find((s) => s.threadId === threadId);
        if (!started) continue;
        this.heardHook(projectId, started.repoId, agent);
        const session = this.atWorkWhere(started, p.session_id);
        if (!session || others.some((s) => s.id === session.id)) continue;
        if (!this.isAnothers(p.session_id, session)) return this.heard(projectId, session.id, payload);
        others.push(session);
      }
    }
    if (made) {
      // Another conversation in a session's worktree may have been sent by it: both answer for what it does.
      for (const s of others) this.sessions.hearTickets({ projectId: s.projectId, sessionId: s.id }, payload);
      announce();
      await endAside();
      return undefined;
    }
    // The agent itself is gone: every session it had, parallel or not, ends with it.
    const deliver = async (projectId: string, sessions: SessionView[]) => {
      const elsewhere = p.hook_event_name === "SessionEnd" ? this.ctx.db.openIds().flatMap(mine).filter((s) => !sessions.some((o) => o.id === s.id) && !this.otherProcess(s, sessions)) : [];
      const replies = await Promise.all([...(p.hook_event_name === "SessionEnd" ? sessions : sessions.slice(0, 1)), ...elsewhere].map((s) => this.heard(s.projectId, s.id, payload)));
      return replies[0];
    };
    // One agent working tickets in parallel, each in a worktree it named: an event from inside one is that session's.
    for (const projectId of this.ctx.db.openIds()) {
      const all = mine(projectId);
      const placed = all.filter((s) => s.worktree && within(path.resolve(s.worktree))).sort((a, b) => b.worktree!.length - a.worktree!.length)[0];
      if (placed) {
        this.heardHook(projectId, placed.repoId, agent);
        return deliver(projectId, [placed, ...all.filter((s) => s.id !== placed.id)]);
      }
    }
    for (const projectId of this.ctx.db.openIds()) {
      for (const repo of this.ctx.repos.list(projectId)) {
        const checkout = this.ctx.repos.checkout(repo.remote).checkout;
        if (!checkout || !within(path.resolve(checkout))) continue;
        this.heardHook(projectId, repo.id, agent);
        // Anywhere else in the checkout, the newest of its sessions there.
        const known = mine(projectId).filter((s) => s.repoId === repo.id);
        if (known.length) return deliver(projectId, known);
        // A conversation belongs to the project it began in: a `cd` into another project's checkout opens nothing there.
        for (const other of this.ctx.db.openIds()) {
          const there = other === projectId ? [] : mine(other);
          if (there.length) return deliver(other, there);
        }
        // The end of a session never heard of is nothing to record.
        if (p.hook_event_name === "SessionEnd") return undefined;
        const created = this.store.createSession(projectId, { repoId: repo.id, branch: "", itemIds: [], mode: "terminal", agent, threadId: null, device: this.ctx.hub.deviceId, externalId: p.session_id ?? null });
        return this.heard(projectId, created.id, payload);
      }
    }
    announce();
    await endAside();
    void this.placeFrom(cwd).catch((err) => this.ctx.logger.warn(`placing a checkout from ${cwd} failed: ${errorMessage(err)}`));
    return undefined;
  }

  /**
   * A connected repository's hook, for a session: recorded, shown to plugins' hooks, and answered — unless the session
   * also reports through its token, which answers it; the repository's copy of that hook is only heard.
   */
  private async heard(projectId: string, sessionId: string, payload: unknown): Promise<Record<string, unknown>> {
    const reply = this.sessions.hook(projectId, sessionId, payload, !this.sessions.tokened(sessionId)).catch((err) => {
      this.ctx.logger.warn(`a repository hook for ${sessionId}: ${errorMessage(err)}`);
      return {};
    });
    this.findPane(projectId, sessionId, payload);
    return reply;
  }

  /**
   * The newest sessions of an agent's conversation, ended within the day by its process ending, live again, ticket
   * and all — unless one of its sessions is still live, or its tickets are finished.
   */
  private continueEnded(agent: string, externalId: string): void {
    const now = Date.now();
    const ended: { projectId: string; session: SessionView }[] = [];
    const ownOf = (s: SessionView) => s.threadId === null && s.mode === "terminal" && s.agent === agent && s.externalId === externalId;
    // Asked on every hook: the live ones first, and the ended ones only when none is.
    if (this.ctx.db.openIds().some((projectId) => this.store.sessions(projectId, { live: true, externalId }).some((s) => ownOf(s) && s.state !== "lost"))) return;
    for (const projectId of this.ctx.db.openIds()) {
      const own = this.store.sessions(projectId, { externalId }).filter(ownOf);
      if (own.some((s) => s.state !== "ended" && s.state !== "lost")) return;
      for (const session of own) {
        if (session.state !== "ended" || !session.endedAt || now - session.endedAt > RESUME_WITHIN_MS) continue;
        const finished = session.itemIds.some((id) => {
          const status = this.ctx.items.get(projectId, id)?.status;
          return status === "done" || status === "cancelled";
        });
        if (!finished) ended.push({ projectId, session });
      }
    }
    if (!ended.length) return;
    const last = Math.max(...ended.map((e) => e.session.endedAt!));
    const changed = new Set<string>();
    for (const { projectId, session } of ended) {
      if (session.endedAt! < last - ENDED_TOGETHER_MS) continue;
      // Back without the pane herdr closed under it, or herdr would end it again the moment that pane is watched.
      const paneGone = this.sessions.paneClosed(session.herdrPane);
      this.store.patchSession(projectId, session.id, { state: "running", endedAt: null, ...(paneGone ? { herdrPane: null } : {}) });
      this.ctx.logger.info(`session ${session.id} (${agent} ${externalId}) lives again: its conversation goes on${paneGone ? `, no longer in pane ${session.herdrPane}` : ""}`);
      changed.add(projectId);
    }
    for (const projectId of changed) this.notify(projectId);
  }

  /** A repository's hooks reached this Tomrade. Claude Code posts on every tool call, so the database hears of it once a minute at most. */
  private heardHook(projectId: string, repoId: string, agent: string): void {
    const key = `${projectId}\0${repoId}`;
    const byAgent = this.hooksHeard.get(key) ?? new Map<string, { at: number; written: number }>();
    this.hooksHeard.set(key, byAgent);
    const at = Date.now();
    const seen = byAgent.get(agent);
    if (seen && at - seen.written < HOOK_HEARD_WRITE_MS) {
      seen.at = at;
      return;
    }
    this.store.noteHookHeard(projectId, repoId, agent, at);
    byAgent.set(agent, { at, written: at });
  }

  /** Each agent's last hook event from the repository on this machine: memory where it is newer than the database. */
  lastHooks(projectId: string, repoId: string): Record<string, number> {
    const last = this.store.hooksHeard(projectId, repoId);
    for (const [agent, { at }] of this.hooksHeard.get(`${projectId}\0${repoId}`) ?? []) last[agent] = Math.max(last[agent] ?? 0, at);
    return last;
  }

  /**
   * A coding session in a checkout, or a worktree of one, of a project repository this machine has
   * no checkout of: that checkout's main working tree is the repository's checkout from now on.
   */
  private async placeFrom(cwd: string): Promise<void> {
    if (this.placeLooked.has(cwd)) return;
    this.placeLooked.add(cwd);
    const common = await this.git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, ok: true });
    const gitDir = common.code === 0 ? common.stdout.trim() : "";
    // A bare repository, or a git dir kept apart from its working tree, has no main working tree to name.
    if (path.basename(gitDir) !== ".git") return;
    const top = path.dirname(gitDir);
    const origin = await this.git(["remote", "get-url", "origin"], { cwd: top, ok: true });
    if (origin.code !== 0 || !origin.stdout.trim()) return;
    for (const projectId of this.ctx.db.openIds()) {
      for (const repo of this.ctx.repos.list(projectId)) {
        const placed = this.ctx.repos.checkout(repo.remote).checkout;
        if (placed && fs.existsSync(placed)) continue;
        if (!(await sameRepository(origin.stdout.trim(), repo.remote))) continue;
        await this.ctx.repos.setCheckout(repo.remote, top);
      }
    }
  }
}
