import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { query, type Query, type SDKMessage, type SDKUserMessage, type Options, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { Context } from "cordis";
import type { TurnIO, TurnInput, TurnResult, TurnMetrics } from "@tomradex/agent";
import { claudeMediaBlocks, claudeMediaInput, resetTime, stepHint, stepSummary, withRecap } from "@tomradex/agent";
import { engineLocale, KIT_WORDS, localCli, MessageQueue, MODE_ALLOWS, OpenAsks, runtimeDirectory, runTurn, sessionSystem, spawnCli, STDERR_CAP, turnPrompt, type CliLaunch, type Runtime } from "@tomradex/engine-kit";
import { lostConversation } from "./cli.js";
import { CLAUDE_CODE, ClaudeCodeOptions, retryReason } from "./engine.js";
import { LiveUsage, cacheKnown, promptTokens, turnTokens, type Tokens } from "./usage.js";

/**
 * The SDK starts a native path itself; a Windows `.cmd` shim needs our launch
 * (node + script), which the SDK only takes as a custom spawn.
 */
export function sdkLaunch(launch: CliLaunch, onStderr?: (data: string) => void): Pick<Options, "pathToClaudeCodeExecutable" | "spawnClaudeCodeProcess"> {
  if (launch.argv([]).command === launch.file) return { pathToClaudeCodeExecutable: launch.file };
  return {
    pathToClaudeCodeExecutable: launch.file,
    spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
      const child = command === launch.file
        ? spawnCli(launch, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(command, args, { cwd, env, signal, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      // Unread, a full stderr pipe would stall the CLI.
      if (onStderr) child.stderr?.on("data", (chunk) => onStderr(String(chunk)));
      else child.stderr?.resume();
      return child as unknown as SpawnedProcess;
    }
  };
}

/** The tools acceptEdits lets through without asking. */
const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** A steer goes into the CLI's queue as written, plus a word for the step it cut short. */
const steerPrompt = (text: string) =>
  `${text}\n\n(Sent while you were working, which stopped here to read it; a command cut short by this was not refused. Do not repeat what you already said, and do not finish a word or sentence it cut off: start with a whole sentence.)`;

/** How long a steer waits for MCP calls in flight before it cuts them anyway: one waiting on the person may never return. */
const CALL_WAIT_MS = 10_000;

/** Which of the client's messages a CLI turn answers, when the CLI stamps it (null when it does not). */
const consumedBy = (message: SDKMessage): string[] | null => {
  const stamped = message as { user_message_uuids?: string[]; user_message_uuid?: string };
  return stamped.user_message_uuids ?? (stamped.user_message_uuid ? [stamped.user_message_uuid] : null);
};

/** The CLI ran this turn for itself, on what became of a background task: it answers no message. */
const ownTurn = (message: SDKMessage): boolean => message.type === "result" && message.origin?.kind === "task-notification" && !consumedBy(message)?.length;

/** Background work that lasts as long as the session, done or not: it keeps no process alive. */
const LASTING_TASKS = new Set(["in_process_teammate"]);
/** Tools that have the CLI begin a turn later with no task to show for it. */
const SCHEDULING_TOOLS = new Set(["CronCreate", "ScheduleWakeup"]);

/** How long after its last background task the CLI may take to begin its turn about it. */
const OWN_TURN_MS = 30_000;
/** How long a tool waits for a run to hear its turn, well within the time the CLI gives a hook: past that it would run the tool. */
const HEARD_MS = 5 * 60_000;
const HOOK_SECONDS = 15 * 60;

/** The CLI's turn begins: no other message comes between turns with work of its own to show. */
const opensTurn = (message: SDKMessage): boolean =>
  (message.type === "system" && message.subtype === "init") || ((message.type === "stream_event" || message.type === "assistant") && !message.parent_tool_use_id);

export class ClaudeRuntime implements Runtime {
  token: string;
  cwd: string;
  alive = true;
  busy = false;
  session?: string;
  /** The files index this session was opened with, so a later turn can notice it went stale. */
  indexDigest: string | null = null;
  private queue = new MessageQueue<SDKUserMessage>();
  private query?: Query;
  private onMessage?: (message: SDKMessage) => void;
  private onFailure?: (error: unknown) => void;
  private cost = 0;
  /** This session was started without resume and has not had its first message yet. */
  private fresh = false;
  /** Cumulative counters from the last result; the SDK reports running totals, so a turn is the difference. */
  private tokens: Tokens | null = null;
  private activeIO?: TurnIO;
  /** The mode the session works under, as last set or reported. */
  private mode?: ClaudeCodeOptions["codePermissionMode"];
  /** The mode the session was last asked to work under; undefined is the user's own settings. */
  private askedMode?: ClaudeCodeOptions["codePermissionMode"];
  private openedMode?: ClaudeCodeOptions["codePermissionMode"];
  private asks = new OpenAsks();
  /** The background tasks alive in this process that keep it so. */
  private tasks = new Set<string>();
  /** Every task listed as alive, watchers and lasting ones too. */
  private listed = new Set<string>();
  /** Those that ended, until the CLI has surely said all it will about them. */
  private ended = new Set<string>();
  /** The runs that may have begun each task this process was seen to start: null for one not known. */
  private began = new Map<string, Set<string | null>>();
  /** The runs that scheduled a later turn. */
  private scheduled = new Set<string | null>();
  private spokeAt = 0;
  /** The agent did something in this process: a task listed before that was begun in an earlier one. */
  private acted = false;
  /** Runs once the last task is over, until the CLI's own turn about it begins. */
  private due?: NodeJS.Timeout;
  /** What the CLI said of tasks that ended while no turn was on. */
  private outcomes: string[] = [];
  /** A turn the CLI began by itself between two of ours, kept until a turn listens. */
  private unheard: SDKMessage[] | null = null;
  private onHeard: (() => void)[] = [];
  private goesOn?: TurnIO["goesOn"];
  rested?: () => void;
  /** Whether this CLI names the messages a turn answers; unknown until it has answered one. */
  private stamps?: boolean;
  private stderr = "";
  private keepStderr = (data: string) => { this.stderr = (this.stderr + data).slice(-STDERR_CAP); };
  private kit;

  constructor(private ctx: Context, input: TurnInput) {
    const directory = runtimeDirectory(input);
    this.token = directory.token; this.cwd = directory.cwd;
    this.kit = KIT_WORDS(engineLocale(ctx));
  }

  get working(): boolean { return this.alive && (this.tasks.size > 0 || !!this.due || !!this.unheard); }
  get strayed(): boolean { return this.askedMode !== this.openedMode; }

  follow(mode: string): void {
    const next = mode === "local" ? undefined : ClaudeCodeOptions.shape.codePermissionMode.safeParse(mode).data;
    if (this.busy || !this.alive || !this.query || next === this.askedMode) return;
    // a running session cannot reread the user's own settings
    if (!next) return this.close();
    this.mode = this.askedMode = next;
    void this.query.setPermissionMode(next).catch(() => this.close());
  }

  /** Whoever waited for a turn to listen goes on: one does, or the process ends. */
  private heard(): void {
    this.unheard = null;
    for (const done of this.onHeard.splice(0)) done();
  }

  close(): void {
    if (!this.alive) return;
    this.alive = false;
    clearTimeout(this.due);
    this.heard();
    this.queue.close();
    this.query?.close();
    this.onFailure?.(new Error(this.kit("runtimeClosed", { name: "Claude" })));
  }

  async turn(input: TurnInput, io: TurnIO, warm: boolean): Promise<TurnResult> {
    this.forget();
    this.activeIO = io;
    this.goesOn = io.goesOn;
    const options = ClaudeCodeOptions.parse(input.options ?? {});
    if (input.permissionMode) options.codePermissionMode = input.permissionMode === "local" ? undefined : ClaudeCodeOptions.shape.codePermissionMode.parse(input.permissionMode);
    const start = performance.now();
    const metrics: TurnMetrics = { transport: "sdk", runtime: warm ? "warm" : "cold", compactions: 0, toolCalls: 0 };
    let interruptTimer: NodeJS.Timeout | undefined;
    const result = await runTurn(io, {
      ctx: this.ctx, token: this.token, input, metrics,
      result: (stop, error, details) => ({ stop, ...(error ? { error } : {}), ...(details ? { details } : {}), resume: this.session, metrics }),
      resume: () => this.session,
      explain: String,
      stderr: () => this.stderr,
      thrown: () => this.close(),
      cleanup: () => {
        clearTimeout(interruptTimer);
        this.onMessage = undefined; this.onFailure = undefined; this.activeIO = undefined;
      }
    }, async (turn) => {
      let finish!: (result: TurnResult) => void;
      const done = new Promise<TurnResult>((resolve) => { finish = resolve; });
      const seenTools = new Set<string>();
      // Claude Code's own tools, from the call until their result comes back.
      const running = new Map<string, { name: string; args: unknown; at: number }>();
      // MCP calls, Tomrade's own among them, from the call until their result comes back; and the steers waiting for them.
      const calls = new Set<string>();
      const quiet: (() => void)[] = [];
      const calm = () => { for (const done of quiet.splice(0)) done(); };
      const live = new LiveUsage();
      // Messages sent into this turn, by the uuid they carry into the CLI's queue. One that the
      // turn ends without reading runs as a turn of its own right after: this turn waits for it.
      const steers = new Map<string, string>();
      const unplaced = new Set<string>();
      const consumed = new Set<string>();
      const promptId = randomUUID();
      let started = false;
      // The CLI is known to answer the prompt; until then a turn may be its own, which it runs first when a resumed session left a background task behind.
      let taken = !!input.onward;
      let noticed = false;
      let withdrawn = false;
      // A steer cut the CLI's turn short, which can then end as an error: that is not the run's end.
      let cutting = false;
      let over = false;
      const place = (uuids: Iterable<string>) => {
        for (const uuid of uuids) if (unplaced.delete(uuid)) io.steered?.(steers.get(uuid)!);
      };
      const waiting = () => [...steers.keys()].filter((uuid) => !consumed.has(uuid));
      io.modeTo?.(async (mode) => {
        // "local" is the user's own settings, which a running session cannot reread
        const next = mode === "local" ? undefined : ClaudeCodeOptions.shape.codePermissionMode.safeParse(mode).data;
        if (!next || !this.query || over || !this.alive) return false;
        await this.query.setPermissionMode(next);
        this.mode = this.askedMode = next;
        this.asks.settle();
        return true;
      });
      io.steersMedia?.();
      // Taken once the CLI is answering the prompt: a "now" message sent before then would be answered ahead of it.
      const forward: Parameters<NonNullable<TurnIO["steerTo"]>>[0] = async (steer) => {
        if (over || turn.cancelled || !this.alive) return false;
        // "now" drops an MCP call's result unread though the server carries the call through, and the agent makes it again: a write twice.
        if (calls.size) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([new Promise<void>((r) => quiet.push(r)), new Promise<void>((r) => { timer = setTimeout(r, CALL_WAIT_MS); })]);
          clearTimeout(timer);
          if (over || turn.cancelled || !this.alive) return false;
        }
        const uuid = randomUUID();
        steers.set(uuid, steer.id); unplaced.add(uuid);
        const text = steerPrompt(steer.text);
        const content = steer.media?.length ? claudeMediaBlocks(text, steer.media) as SDKUserMessage["message"]["content"] : text;
        cutting = true;
        // "now" cuts the reply being written, but a running tool only once it ends; an interrupt ends the tool too.
        if (running.size) await this.query?.interrupt().catch(() => {});
        this.queue.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: this.session ?? "", uuid, priority: "now" });
        return true;
      };
      // A turn can span the CLI's turns for late steers: their figures add up.
      const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, cacheKnown: false };
      // A subscription limit arrives as a rejected rate-limit event and a reply flagged rate_limit; the result only says it failed.
      let limit: { until: number | null; text: string | null } | null = null;
      turn.onAbort(() => {
        calm();
        // A plain interrupt leaves queued messages to run afterwards; ending the process drops them (the session resumes next turn).
        if (waiting().length || (!taken && this.stamps !== false)) {
          // Closing alone gives the CLI two seconds more, in which it would take them up; the SDK's types leave `cancelQueued` out.
          withdrawn = true;
          interruptTimer ??= setTimeout(() => this.close(), 3000).unref();
          void (this.query as { interrupt(opts: { cancelQueued: boolean }): Promise<unknown> } | undefined)?.interrupt({ cancelQueued: true }).catch(() => {}).then(() => this.close());
          return;
        }
        // A protocol interrupt is scoped to this turn. Kill only on timeout.
        void this.query?.interrupt().catch(() => this.close());
        interruptTimer ??= setTimeout(() => this.close(), 3000).unref();
      });
      this.onFailure = (error) => finish(turn.failed(String(error), { error }));
      this.onMessage = (message) => {
        if (consumedBy(message)?.length || ownTurn(message)) this.stamps = true;
        else if (message.type === "result") this.stamps ??= false;
        if (consumedBy(message)?.includes(promptId)) taken = true;
        else if (message.type === "system" && message.subtype === "task_notification") noticed = true;
        if (!started && message.type !== "result" && (taken || (!this.stamps && !noticed && (message.type === "stream_event" || message.type === "assistant")))) {
          started = true;
          io.steerTo?.(forward);
        }
        // the first frame of a CLI turn names the messages it answers: a late steer is read there
        if (message.type !== "result") { const answers = consumedBy(message); if (answers) place(answers.filter((uuid) => steers.has(uuid))); }
        if (message.type === "system" && message.subtype === "init") {
          this.session = message.session_id;
          metrics.providerModel = message.model;
          if (message.permissionMode) { this.mode = ClaudeCodeOptions.shape.codePermissionMode.safeParse(message.permissionMode).data ?? this.mode; io.permissionMode?.(message.permissionMode); }
            metrics.readyMs ??= performance.now() - start;
        } else if (message.type === "system" && message.subtype === "compact_boundary") {
          metrics.compactions!++;
        } else if (message.type === "system" && message.subtype === "api_retry") {
          io.progress(live.retry());
          io.retry?.({ attempt: message.attempt, max: message.max_retries, reason: retryReason(message), delayMs: message.retry_delay_ms });
        } else if (message.type === "stream_event") {
          // Subagent requests count too: the final figures include them.
          const counted = live.observe(message.event as Parameters<LiveUsage["observe"]>[0], message.parent_tool_use_id);
          if (counted) io.progress(counted);
          const event = message.event;
          if (!message.parent_tool_use_id && event.type === "content_block_delta" && event.delta.type === "text_delta") {
            metrics.firstTokenMs ??= performance.now() - start;
            io.delta(event.delta.text);
          }
        } else if (message.type === "rate_limit_event") {
          const info = message.rate_limit_info;
          if (info.status === "rejected") limit = { until: info.resetsAt ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : limit?.until ?? null, text: limit?.text ?? null };
        } else if (message.type === "assistant" && !message.parent_tool_use_id) {
          if (message.error === "rate_limit") {
            const said = message.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ").trim();
            limit = { until: limit?.until ?? null, text: said || limit?.text || null };
          }
          io.retry?.(null);
          // A reply cut short, by a steer sent now or a stop, can end mid-word: marked unfinished, as a stopped run's is.
          const cut = message.aborted ? message.message.content.map((block) => block.type).lastIndexOf("text") : -1;
          for (const [at, block] of message.message.content.entries()) {
            if (block.type === "text" && block.text.trim()) io.emit({ type: "text", text: at === cut ? `${block.text.trim()} …` : block.text.trim() });
            if (block.type === "tool_use" && !seenTools.has(block.id)) {
              seenTools.add(block.id); metrics.toolCalls!++;
              // Tomrade's own tools are traced by the gateway they run through.
              if (block.name.startsWith("mcp__")) calls.add(block.id);
              else {
                running.set(block.id, { name: block.name, args: block.input, at: Date.now() });
                const hint = stepHint(block.input, 60);
                io.activity?.(hint ? `${block.name} · ${hint}` : block.name);
              }
            }
          }
        } else if (message.type === "user" && !message.parent_tool_use_id && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type === "tool_result" && calls.delete(block.tool_use_id) && !calls.size) calm();
            const call = block.type === "tool_result" ? running.get(block.tool_use_id) : undefined;
            if (!call || block.type !== "tool_result") continue;
            running.delete(block.tool_use_id);
            const ok = !block.is_error;
            io.emit({ type: "trace", tool: call.name, args: call.args, ok, summary: stepSummary(call.args, block.content, ok), ms: Date.now() - call.at });
          }
          if (!running.size) io.activity?.(null);
          // what was queued while the tools ran rides into the next request
          if (message.message.content.some((block) => block.type === "tool_result")) place([...unplaced]);
        } else if (message.type === "result") {
          sum.cost += Math.max(0, message.total_cost_usd - this.cost);
          this.cost = message.total_cost_usd;
          this.session = message.session_id;
          const { turn: part, cumulative } = turnTokens(message, this.tokens);
          this.tokens = cumulative ?? this.tokens;
          sum.input += part.input; sum.output += part.output; sum.cacheRead += part.cacheRead; sum.cacheWrite += part.cacheWrite;
          sum.cacheKnown ||= cacheKnown(message);
          const counted = { input: sum.input, output: sum.output, cacheRead: sum.cacheRead, cacheWrite: sum.cacheWrite };
          const costUsd = sum.cost;
          metrics.uncachedInputTokens = counted.input;
          if (sum.cacheKnown) {
            metrics.cacheReadTokens = counted.cacheRead;
            metrics.cacheWriteTokens = counted.cacheWrite;
          }
          const usage = { inputTokens: promptTokens(counted), outputTokens: counted.output };
          io.progress(usage);
          const answered = consumedBy(message);
          // an older CLI does not say what it read: nothing is waited for
          for (const uuid of answered ?? (ownTurn(message) ? [] : steers.keys())) consumed.add(uuid);
          place([...unplaced].filter((uuid) => consumed.has(uuid)));
          // the prompt is still to come: ending here would leave the agent answering it unheard
          if (!taken && !turn.cancelled && (ownTurn(message) || answered?.length)) { limit = null; return; }
          // the steer runs as the CLI's next turn, still part of this one
          if ((!message.is_error || cutting) && !turn.cancelled && waiting().length) { cutting = false; return; }
          over = true;
          // the CLI's next turn can be right behind, before this one is cleaned up: it is not this one's
          this.onMessage = undefined;
          calm();
          const budget = message.subtype === "error_max_turns" || message.subtype === "error_max_budget_usd";
          const error = message.subtype === "success" ? (message.is_error ? message.result || undefined : undefined) : message.errors.join("\n");
          // An error that only reads as a limit is left to runTurn.
          const limited = message.is_error && !turn.cancelled ? limit : null;
          finish({ stop: turn.cancelled ? "cancelled" : budget ? "budget" : message.is_error ? "error" : turn.asked() ? "asked" : "end",
            error: limited?.text ?? error, usage, costUsd, resume: this.session, metrics,
            ...(io.resume && message.is_error && message.num_turns === 0 && lostConversation(error) ? { lostSession: true } : {}),
            ...(message.is_error && !turn.cancelled ? { details: turn.details({ result: message }) } : {}),
            ...(limited ? { limit: { until: limited.until ?? resetTime(limited.text ?? error) } } : {}) });
          // at once: the next message must not find a process about to close
          if (withdrawn) this.close();
        }
      };
      if (!this.query) {
        const code = input.purpose !== "backlog";
        const launch = await localCli("claude").launch(options.command);
        const sdkOptions: Options = {
          ...sdkLaunch(launch, this.keepStderr), stderr: this.keepStderr, cwd: this.cwd,
          env: launch.env({ ...process.env, ...input.env }),
          model: options.model, effort: options.effort as Options["effort"],
          resume: io.resume, includePartialMessages: true,
          systemPrompt: { type: "preset", preset: "claude_code", append: sessionSystem(input, CLAUDE_CODE) },
          settingSources: ["user", "project", "local"],
          mcpServers: { tomrade: {
            type: "http", url: this.ctx.mcp.url!, headers: { "X-Tomrade-Run": this.token },
            // Pin the registry at session creation. Without this, newer SDK
            // versions may defer remote tools behind tool-search and report a
            // perfectly healthy MCP tool as "not enabled" in a turn.
            tools: this.ctx.tools.served("run").map((tool) => ({ name: tool.name, permission_policy: "always_allow" as const }))
          } },
          strictMcpConfig: !code,
          // Every purpose gets the full preset: a backlog turn that cannot read
          // the code guesses about it. `allowedTools` controls approval only.
          tools: { type: "preset", preset: "claude_code" },
          // MCP tools must be listed for Claude Code to expose the HTTP server's
          // dynamic tool set. They are safe to auto-approve here because every
          // request still carries this runtime's run-scoped token and the MCP
          // server enforces the write policy. Native tools remain hook-gated.
          // Some SDK/CLI versions do not expand an MCP wildcard while the
          // server is discovering tools. Include the registry's concrete names
          // as well; retain the wildcard for tools registered after startup.
          allowedTools: ["mcp__tomrade__*", ...this.ctx.tools.served("run").map((tool) => `mcp__tomrade__${tool.name}`), ...options.allowTools],
          hooks: {
            PreToolUse: [{ timeout: HOOK_SECONDS, hooks: [async (hookInput) => {
              // Tomrade's tools and the person's permission belong to a run: a tool waits for the one that is to hear it,
              // past an earlier turn's run when its own turn is kept behind that.
              while (this.unheard) {
                const late = setTimeout(() => this.close(), HEARD_MS).unref();
                await new Promise<void>((resolve) => { this.onHeard.push(resolve); });
                clearTimeout(late);
                if (!this.alive) return { continue: false, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "The conversation was stopped" } };
              }
              const tool = (hookInput as { tool_name?: string }).tool_name ?? "";
              // Native tools follow codePermissionMode and the user's rules.
              if (!tool.startsWith("mcp__tomrade__")) return { continue: true };
              return {
                continue: true,
                hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "Tomrade policy allows this tool" }
              };
            }] }]
          },
          canUseTool: async (tool, args, request) => {
            const io = this.activeIO;
            const answer = io ? await this.asks.ask(io,
              `${request.title ?? tool}\n${request.description ?? request.decisionReason ?? "Permission requested by Claude Code"}\n${JSON.stringify(args, null, 2)}`,
              ["Allow once", "Deny"], () => this.mode === "bypassPermissions" || (this.mode === "acceptEdits" && EDITS.has(tool)), request.signal) : null;
            return (answer === "Allow once" || answer === MODE_ALLOWS) && !request.signal.aborted && !io?.signal.aborted ? { behavior: "allow", updatedInput: args } : { behavior: "deny", message: "Permission was denied or cancelled by the user" };
          },
          permissionMode: options.codePermissionMode,
          // only lets the session be switched to bypassPermissions later in a turn; the mode above is what it starts in
          allowDangerouslySkipPermissions: true,
          maxTurns: code ? options.codeMaxTurns : options.maxTurns,
          maxBudgetUsd: options.maxBudgetUsd
        };
        this.query = query({ prompt: this.queue, options: sdkOptions });
        this.mode = this.askedMode = this.openedMode = options.codePermissionMode;
        this.fresh = !io.resume;
        this.indexDigest = input.filesIndex?.digest ?? null;
        void this.consume();
      }
      metrics.readyMs ??= warm ? 0 : undefined;
      if (input.onward && this.askedMode !== options.codePermissionMode) {
        // The mode was changed since: the session cannot reread the user's own settings, so it ends rather than go on under the old one.
        if (!options.codePermissionMode) { this.close(); return done; }
        await this.query.setPermissionMode(options.codePermissionMode);
        this.mode = this.askedMode = options.codePermissionMode;
      }
      const missed = this.unheard ?? [];
      this.outcomes = [];
      this.heard();
      // one after this turn's result begins the CLI's next turn, and is kept again
      for (const message of missed) this.pass(message);
      if (input.onward) return done;
      const stale = !!input.filesIndex && !!this.indexDigest && input.filesIndex.digest !== this.indexDigest;
      const prompt = turnPrompt(input, io, { staleIndex: stale });
      // the first message of a session started without resume carries the thread's conversation so far
      const lead = this.fresh ? withRecap(io.recap?.(), prompt) : prompt;
      this.fresh = false;
      const content = input.input.kind === "text" && input.input.attachments?.length
        ? claudeMediaInput(input, io, lead) as SDKUserMessage["message"]["content"]
        : lead;
      // with a uuid of its own, so the CLI says on each result which messages that turn answered
      this.queue.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: this.session ?? "", uuid: promptId });
      return done;
    });
    return this.settle(result, options);
  }

  private settle(result: TurnResult, options: ClaudeCodeOptions): TurnResult {
    // The SDK's maxBudgetUsd is query-wide. Reopen budgeted sessions on the
    // next turn to preserve Tomrade's existing per-run budget exactly.
    // A stop means the work, so what the agent left in the background ends too.
    if (options.maxBudgetUsd || result.stop === "error" || result.stop === "budget" || (result.stop === "cancelled" && this.working)) this.close();
    return result;
  }

  /** What is known of the process whether or not a turn is on. */
  private track(message: SDKMessage): void {
    if (message.type === "assistant" && message.message.content.some((block) => block.type === "tool_use" && SCHEDULING_TOOLS.has(block.name)))
      for (const run of this.beganBy()) this.scheduled.add(run);
    if (message.type !== "system") return;
    // listed just before it is said to have started; one from an earlier process is only listed
    if (message.subtype === "task_started") this.began.set(message.task_id, this.beganBy(message.task_id));
    if (message.subtype !== "background_tasks_changed") return;
    const before = this.tasks.size;
    this.tasks = new Set(message.tasks.filter((task) => !task.ambient && !LASTING_TASKS.has(task.task_type)).map((task) => task.task_id));
    const listed = new Set(message.tasks.map((task) => task.task_id));
    for (const id of this.listed) if (!listed.has(id)) this.ended.add(id);
    this.listed = listed;
    if (!before || this.tasks.size) return;
    clearTimeout(this.due);
    this.due = setTimeout(() => this.settled(), OWN_TURN_MS).unref();
  }

  /** The runs whose background work the CLI may be busy with or speak of now: it does not say which, and a task may set it going before it ends. */
  private owners(but?: string): Set<string | null> {
    const runs = new Set(this.scheduled);
    for (const id of [...this.listed, ...this.ended]) {
      if (id === but) continue;
      const began = this.began.get(id);
      // the CLI's own housekeeping belongs to nobody
      if (began || this.tasks.has(id)) for (const run of began ?? [null]) runs.add(run);
    }
    return runs;
  }

  /** The runs a task that shows up now may come from: the one that is on, and those whose own background work may have begun it. */
  private beganBy(task?: string): Set<string | null> {
    const runs = this.owners(task);
    if (this.activeIO) runs.add(this.activeIO.run.id);
    return this.acted && runs.size ? runs : new Set([null]);
  }

  /** What was read within a turn, or stopped there, starts no turn of the CLI's own: silence with no turn on says so. */
  private forget(): void {
    if (!this.activeIO && !this.unheard && Date.now() - this.spokeAt > OWN_TURN_MS) this.ended.clear();
  }

  private settled(): void {
    clearTimeout(this.due);
    this.due = undefined;
    if (!this.working) this.rested?.();
  }

  private pass(message: SDKMessage): void {
    // kept ones go first, also while a turn that is to hear them gets ready
    if (this.unheard) this.unheard.push(message);
    else if (this.onMessage) this.onMessage(message);
    else if (!this.alive) return;
    else if (opensTurn(message)) this.onOwn(message);
    else if (message.type === "system" && message.subtype === "task_notification" && !message.ambient && !message.skip_transcript) this.outcomes.push(message.summary);
  }

  /** The CLI took up what became of a background task with no turn of ours on: its words are kept until a run hears them. */
  private onOwn(first: SDKMessage): void {
    const kept = this.unheard = [first];
    const what = this.outcomes.splice(0).join("; ") || null;
    const runs = [...this.owners()];
    const from = runs.filter((run) => run !== null);
    this.settled();
    const still = () => this.unheard === kept;
    void Promise.resolve(this.goesOn?.({ what, still, ...(from.length && from.length === runs.length ? { from } : {}) }) ?? false).catch(() => false).then((goes) => { if (!goes && still()) this.close(); });
  }

  private async consume(): Promise<void> {
    try {
      for await (const message of this.query!) {
        this.forget();
        this.spokeAt = Date.now();
        if (message.type === "assistant" || message.type === "stream_event") this.acted = true;
        this.track(message);
        this.pass(message);
      }
      this.onFailure?.(new Error(this.kit("inputEnded", { name: "Claude" })));
    } catch (error) { this.onFailure?.(error); }
    finally { this.alive = false; clearTimeout(this.due); this.heard(); this.queue.close(); this.rested?.(); }
  }
}
