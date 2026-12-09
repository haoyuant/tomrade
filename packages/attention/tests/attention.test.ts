/** The needs-you list: what is on it, in whose words, and when it is read again. */
import { Context, Service } from "cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Attention, keepList, type AttentionEntry } from "@tomradex/attention";

type Listener = (...args: unknown[]) => unknown;

const world = () => ({
  sessions: [] as Record<string, unknown>[],
  terminals: "herdr",
  pending: [] as { projectId: string; threadId: string; pending: { kind: string; question: { text: string } } }[],
  threads: {} as Record<string, { itemId: string | null; engine: string }>,
  interrupted: [] as { id: string; itemId: string | null; engine: string; error: string }[],
  suspected: [] as { projectId: string; threadId: string; itemId: string | null; engine: string; text: string }[],
  merges: [] as { key: string; projectId: string; itemId: string; threadId: string | null; text: string }[],
  feedback: [] as { key: string; projectId: string; itemId: string; threadId: string | null; sessionId: string | null; agent: string; text: string }[],
  reviews: [] as { key: string; projectId: string; itemId: string; threadId: string | null; agent: string; text: string }[],
  asks: [] as { key: string; projectId: string; text: string }[]
});

const servicesOf = (state: ReturnType<typeof world>): Record<string, unknown> => ({
  codeLink: {
    sessionsOf: (_p: string, _item: unknown, opts: { threadId?: string } = {}) => state.sessions.filter((s) => !opts.threadId || s.threadId === opts.threadId),
    mergeNotices: () => state.merges
  },
  db: { openIds: () => ["p"] },
  items: { get: (_p: string, id: string) => ({ key: `TOM-${id}` }) },
  terminals: { kind: state.terminals },
  watchdog: { notices: () => state.suspected },
  prFeedback: { notices: () => state.feedback },
  changeReview: { notices: () => state.reviews },
  dispatch: { notices: () => state.asks }
});

const agentOf = (state: ReturnType<typeof world>) => ({
  codeEngines: () => [{ id: "claude", title: "Claude Code" }],
  activities: () => state.pending,
  store: {
    thread: (_p: string, id: string) => state.threads[id] ?? null,
    interruptedThreads: () => state.interrupted,
    interruptedRun: (_p: string, threadId: string) => ({ error: state.interrupted.find((th) => th.id === threadId)?.error ?? null })
  }
});

describe("the list", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const start = () => {
    const state = world();
    const listeners = new Map<string, Listener>();
    const read: AttentionEntry[][] = [];
    const services = servicesOf(state);
    const ctx = { settings: { locale: () => "en" }, agent: agentOf(state), get: (name: string) => (name === "terminals" ? { kind: state.terminals } : services[name]), on: (name: string, fn: Listener) => void listeners.set(name, fn) };
    const kept = keepList(ctx as never, (entries) => read.push(entries));
    const settle = () => vi.advanceTimersByTimeAsync(300);
    const after = async (event: string, ...args: unknown[]) => {
      listeners.get(event)!(...args);
      await settle();
      return kept.list();
    };
    return { state, kept, read, settle, after };
  };
  const session = (id: string, over: Record<string, unknown> = {}) => ({ id, state: "waiting", threadId: null, itemIds: [], agent: "claude", activity: "Allow command?", summary: null, herdrPane: null, ...over });

  it("is read shortly after it starts, and again on a slow sweep", async () => {
    const t = start();
    expect(t.kept.list()).toEqual([]);
    expect(t.read).toHaveLength(0);
    await t.settle();
    expect(t.read).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(t.read).toHaveLength(2);
    t.kept.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.read).toHaveLength(2);
  });

  it("lists a terminal session by what it asks, in its ticket's name, and one that failed as stopped", async () => {
    const t = start();
    t.state.sessions = [
      session("s1", { itemIds: ["7"] }),
      session("s2", { ask: { kind: "permission", tool: "Bash", detail: "pnpm test" } }),
      session("s3", { state: "error", activity: null, summary: "The process exited." }),
      session("s4", { state: "running" })
    ];
    const list = await t.after("codeLink/changed", "p");
    expect(list).toMatchObject([
      { key: "session:s1", kind: "waiting", who: "Claude Code", text: "Allow command?", itemId: "7", itemKey: "TOM-7", sessionId: "s1" },
      { key: "session:s2", kind: "permission", sessionId: "s2" },
      { key: "session:s3", kind: "stuck", text: "The process exited." }
    ]);
  });

  it("says a herdr pane's session may be told in herdr's own window, and only where herdr is the terminal", async () => {
    const t = start();
    t.state.sessions = [session("s1", { herdrPane: "w1:p1" }), session("s2")];
    expect(await t.after("codeLink/changed", "p")).toMatchObject([{ key: "session:s1", toldIn: "herdr" }, { key: "session:s2" }]);
    expect(t.kept.list()[1]).not.toHaveProperty("toldIn");
    t.state.terminals = "pty";
    expect((await t.after("codeLink/changed", "p"))[0]).not.toHaveProperty("toldIn");
  });

  it("lets a conversation's own question speak for its session, and keeps the session to open", async () => {
    const t = start();
    t.state.sessions = [session("s1", { threadId: "t" })];
    t.state.threads = { t: { itemId: "7", engine: "claude" }, u: { itemId: null, engine: "loop" } };
    t.state.pending = [
      { projectId: "p", threadId: "t", pending: { kind: "permission", question: { text: "Run the migration?" } } },
      { projectId: "p", threadId: "u", pending: { kind: "question", question: { text: "Which one?" } } }
    ];
    expect(await t.after("agent/event", "t", { type: "pending" })).toMatchObject([
      { key: "thread:t", kind: "permission", who: "Claude Code", text: "Run the migration?", itemKey: "TOM-7", sessionId: "s1" },
      { key: "thread:u", kind: "question", who: null, text: "Which one?", itemId: null }
    ]);
  });

  it("lists a merge Tomrade could not make as waiting on the person, until it is no longer", async () => {
    const t = start();
    t.state.merges = [{ key: "i1", projectId: "p", itemId: "i1", threadId: "t", text: "TOM-1 was not merged: it conflicts with main" }];
    expect(await t.after("codeLink/changed", "p")).toEqual([expect.objectContaining({ key: "merge:i1", threadId: "t", itemId: "i1", kind: "waiting", who: "Tomrade", text: "TOM-1 was not merged: it conflicts with main" })]);
    t.state.merges = [];
    expect(await t.after("codeLink/changed", "p")).toEqual([]);
  });

  it("lists a conversation the app's closing interrupted as stopped, in what its note said, until it is no longer", async () => {
    const t = start();
    t.state.interrupted = [{ id: "t", itemId: null, engine: "loop", error: "Interrupted — the app closed while this run was in progress." }];
    await t.settle();
    expect(t.kept.list()).toEqual([expect.objectContaining({ key: "thread:t", threadId: "t", kind: "stuck", who: null, text: "Interrupted — the app closed while this run was in progress.", interrupted: true })]);
    t.state.interrupted = [];
    expect(await t.after("agent/interrupted-changed", "p", "t")).toEqual([]);
  });

  it("lists pull request feedback, review findings and a shared machine's request as waiting", async () => {
    const t = start();
    t.state.feedback = [{ key: "f", projectId: "p", itemId: "7", threadId: null, sessionId: "s1", agent: "claude", text: "CI failed on #2" }];
    t.state.reviews = [{ key: "r", projectId: "p", itemId: "7", threadId: "t", agent: "claude", text: "2 findings wait for you" }];
    t.state.asks = [{ key: "a", projectId: "p", text: "Sam asks to run TOM-9 here" }];
    expect(await t.after("prFeedback/changed")).toMatchObject([
      { key: "ask:a", kind: "waiting", who: null, itemId: null, text: "Sam asks to run TOM-9 here" },
      { key: "pr:f", kind: "waiting", who: "Claude Code", sessionId: "s1", text: "CI failed on #2" },
      { key: "review:r", kind: "waiting", who: "Claude Code", threadId: "t", text: "2 findings wait for you" }
    ]);
  });

  it("lists a run the watchdog suspects as that, and drops it when it no longer is", async () => {
    const t = start();
    t.state.suspected = [{ projectId: "p", threadId: "t", itemId: null, engine: "claude", text: "No activity for 16 min." }];
    expect(await t.after("watchdog/changed")).toEqual([expect.objectContaining({ key: "thread:t", threadId: "t", kind: "suspect", who: null, text: "No activity for 16 min." })]);
    t.state.suspected = [];
    expect(await t.after("watchdog/changed")).toEqual([]);
  });

  it("lets a real wait speak for a conversation the watchdog also suspects, and names a background run's session", async () => {
    const t = start();
    t.state.sessions = [session("s1", { threadId: "t", activity: "Allow?" })];
    t.state.suspected = [{ projectId: "p", threadId: "t", itemId: null, engine: "claude", text: "No activity." }];
    expect(await t.after("watchdog/changed")).toEqual([expect.objectContaining({ key: "thread:t", kind: "waiting" })]);
    t.state.sessions = [session("s1", { threadId: "t", state: "running", activity: null })];
    expect(await t.after("watchdog/changed")).toEqual([expect.objectContaining({ key: "thread:t", kind: "suspect", sessionId: "s1" })]);
  });

  it("keeps since when an entry stays the same kind, and starts it again when the kind changes", async () => {
    const t = start();
    t.state.sessions = [session("s1")];
    const first = (await t.after("codeLink/changed", "p"))[0]!.since;
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await t.after("codeLink/changed", "p"))[0]!.since).toBe(first);
    t.state.sessions = [session("s1", { state: "error" })];
    expect((await t.after("codeLink/changed", "p"))[0]!.since).toBeGreaterThan(first);
  });

  it("is not read again for the troubleshooter's test turn", async () => {
    const t = start();
    await t.settle();
    await t.after("agent/run-ended", {}, { surface: "probe" });
    expect(t.read).toHaveLength(1);
    await t.after("agent/run-ended", {}, { surface: "panel" });
    expect(t.read).toHaveLength(2);
  });
});

describe("the service", () => {
  const fake = (name: string, impl: object) =>
    class extends Service {
      static provide = name;
      constructor(ctx: Context) {
        super(ctx, name);
        Object.assign(this, impl);
      }
    };

  it("provides the list, says when it was read, and reads it again when asked", async () => {
    const state = world();
    state.asks = [{ key: "a", projectId: "p", text: "Sam asks to run TOM-9 here" }];
    const ctx = new Context();
    const sent: unknown[][] = [];
    const handlers = new Map<string, () => unknown>();
    ctx.plugin(fake("agent", agentOf(state)));
    ctx.plugin(fake("settings", { locale: () => "en" }));
    ctx.plugin(fake("dispatch", { notices: () => state.asks }));
    ctx.plugin(fake("ipc", { send: (...args: unknown[]) => void sent.push(args), handle: (name: string, fn: () => unknown) => void handlers.set(name, fn) }));
    ctx.plugin(Attention);
    const heard: AttentionEntry[][] = [];
    ctx.on("attention/changed", (entries) => void heard.push(entries));
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 2_000 });
    expect(ctx.attention.list()).toMatchObject([{ key: "ask:a", kind: "waiting" }]);
    expect(handlers.get("attention.list")!()).toEqual(ctx.attention.list());
    expect(sent).toEqual([["attention.changed", ctx.attention.list()]]);
    ctx.attention.refresh();
    await vi.waitFor(() => expect(heard).toHaveLength(2), { timeout: 2_000 });
    await ctx.fiber.dispose();
  });
});
