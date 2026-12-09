/** The needs-you list: what is on it, in whose words, and when it is read again. */
import { Context, Service } from "cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Attention, NOTIFICATIONS_SECTION, digestSlot, holds, isQuiet, keepList, type AttentionEntry, type QuietPrefs } from "@tomradex/attention";
import type { DigestFact, DigestSource } from "@tomradex/digest";
import { digestSource } from "../src/digest.js";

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

describe("in a digest", () => {
  const entry = (patch: Partial<AttentionEntry>): AttentionEntry => ({ key: "thread:t1", projectId: "p", threadId: "t1", itemId: "1", itemKey: "TOM-1", kind: "question", who: "Claude Code", text: "Which database?", since: 100, ...patch });
  const ticket = (id: string, patch: Record<string, unknown> = {}) => ({ id, key: `TOM-${id}`, title: `Ticket ${id}`, status: "doing", evidence: { resources: [], submissions: [], reviews: [] }, ...patch });
  const sourceOf = (list: () => AttentionEntry[], tickets: ReturnType<typeof ticket>[] = [ticket("1")]) =>
    digestSource({ items: { get: (_p: string, id: string) => tickets.find((t) => t.id === id) ?? null, listAll: () => tickets } } as unknown as Context, list);
  const facts = (source: ReturnType<typeof sourceOf>, projectId = "p") => source.facts(projectId, { seq: 0, at: 0 }, 1_000) as DigestFact[];

  it("gives what waits on the person in the project, with the ticket, who asks and since when", () => {
    const list = [entry({}), entry({ key: "ask:a", threadId: null, itemId: null, itemKey: null, kind: "waiting", who: null, text: "Sam asks to run TOM-9 here" }), entry({ key: "thread:t9", projectId: "other" })];
    expect(facts(sourceOf(() => list))).toMatchObject([
      { section: "needs-you", itemId: "1", key: "TOM-1", title: "Ticket 1", at: 100, data: { kind: "question", who: "Claude Code", text: "Which database?" } },
      { section: "needs-you", at: 100, data: { kind: "waiting", who: null, text: "Sam asks to run TOM-9 here" } }
    ]);
    expect(facts(sourceOf(() => list))[1]).not.toHaveProperty("key");
  });

  it("is the same fact while the same thing is asked, and another once something else is", () => {
    let list = [entry({})];
    const source = sourceOf(() => list);
    const first = facts(source)[0]!.id;
    // The app starting again starts `since` again; the question is the one already told.
    list = [entry({ since: 900 })];
    expect(facts(source)[0]!.id).toBe(first);
    list = [entry({ text: "And which region?" })];
    expect(facts(source)[0]!.id).not.toBe(first);
    list = [entry({ kind: "permission" })];
    expect(facts(source)[0]!.id).not.toBe(first);
    // Asked and answered between two readings: in neither.
    list = [];
    expect(facts(source)).toEqual([]);
  });

  it("includes a delivery that waits for the person's review, until it is reviewed", () => {
    const submitted = { id: "sub-1", report: "Wrote the  migration guide.", submittedAt: 400 };
    const tickets = [ticket("1"), ticket("2", { status: "verifying", evidence: { resources: [], submissions: [{ id: "sub-0", report: "First try", submittedAt: 200 }, submitted], reviews: [{ submissionId: "sub-0" }] } })];
    const source = sourceOf(() => [], tickets);
    expect(facts(source)).toMatchObject([{ id: "review:2:sub-1", section: "needs-you", itemId: "2", key: "TOM-2", at: 400, data: { kind: "review", text: "Wrote the migration guide." } }]);
    tickets[1]!.evidence.reviews.push({ submissionId: "sub-1" });
    expect(facts(source)).toEqual([]);
  });
});

describe("quiet hours", () => {
  const prefs = (patch: Partial<QuietPrefs> = {}): QuietPrefs => ({ quiet: true, quietFrom: "22:00", quietTo: "07:00", quietUrgent: false, ...patch });
  const at = (time: string) => new Date(`2026-12-09T${time}:00`);

  it("cover a window that wraps midnight, from its first minute to the one before its last", () => {
    const night = prefs();
    expect(["22:00", "23:59", "00:00", "03:30", "06:59"].map((t) => isQuiet(night, at(t)))).toEqual([true, true, true, true, true]);
    expect(["07:00", "12:00", "21:59"].map((t) => isQuiet(night, at(t)))).toEqual([false, false, false]);
  });

  it("cover a window within one day", () => {
    const nap = prefs({ quietFrom: "13:00", quietTo: "14:30" });
    expect(["12:59", "13:00", "14:29", "14:30", "23:00"].map((t) => isQuiet(nap, at(t)))).toEqual([false, true, true, false, false]);
  });

  it("are never, when they start as they end, are switched off, or name no time of day", () => {
    expect(isQuiet(prefs({ quietFrom: "08:00", quietTo: "08:00" }), at("08:00"))).toBe(false);
    expect(isQuiet(prefs({ quiet: false }), at("23:00"))).toBe(false);
    expect(isQuiet(prefs({ quietFrom: "25:00" }), at("23:00"))).toBe(false);
    expect(isQuiet(prefs({ quietTo: "soon" }), at("23:00"))).toBe(false);
  });

  it("hold everything, but what needs the person now once they asked for that", () => {
    expect([holds(prefs(), false, at("23:00")), holds(prefs(), true, at("23:00"))]).toEqual([true, true]);
    const urgent = prefs({ quietUrgent: true });
    expect([holds(urgent, false, at("23:00")), holds(urgent, true, at("23:00"))]).toEqual([true, false]);
    expect([holds(urgent, false, at("12:00")), holds(urgent, true, at("12:00"))]).toEqual([false, false]);
  });

  it("digest slots start on the hour, counted from midnight, and there are none while digests are off", () => {
    const slot = (every: number, time: string) => {
      const start = digestSlot(every, at(time));
      return start === null ? null : new Date(start).toTimeString().slice(0, 5);
    };
    expect([slot(4, "00:00"), slot(4, "03:59"), slot(4, "04:00"), slot(4, "11:30"), slot(4, "23:59")]).toEqual(["00:00", "00:00", "04:00", "08:00", "20:00"]);
    expect([slot(1, "09:15"), slot(24, "09:15"), slot(5, "09:15")]).toEqual(["09:00", "00:00", "05:00"]);
    expect([slot(0, "09:15"), slot(-1, "09:15"), slot(1.5, "09:15")]).toEqual([null, null, null]);
  });

  it("are settings beside the ones already kept, off until the person sets them", () => {
    const stored = { enabled: true, approvals: false, waiting: true, stopped: true, finished: false, away: "push", pushNtfyCredential: "https://ntfy.sh/x", pushBarkCredential: "", pushFeishuCredential: "", pushSummary: true };
    expect(NOTIFICATIONS_SECTION.id).toBe("notifications");
    expect(NOTIFICATIONS_SECTION.schema.parse(stored)).toEqual({ ...stored, quiet: false, quietFrom: "22:00", quietTo: "07:00", quietUrgent: false, digestEvery: 0 });
    expect(NOTIFICATIONS_SECTION.schema.safeParse({ ...stored, quietFrom: "9pm" }).success).toBe(false);
    expect(NOTIFICATIONS_SECTION.defaults).toMatchObject({ quiet: false, quietUrgent: false });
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
    ctx.plugin(fake("settings", { locale: () => "en", register: () => {}, get: () => ({}) }));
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

  it("keeps the notification settings, answers whether a notice waits, and says once when the quiet hours end", async () => {
    const state = world();
    const ctx = new Context();
    const registered: { id: string }[] = [];
    let stored: Record<string, unknown> = { away: "push", quiet: true, quietFrom: "22:00", quietTo: "07:00" };
    ctx.plugin(fake("agent", agentOf(state)));
    ctx.plugin(fake("settings", { locale: () => "en", register: (section: { id: string }) => void registered.push(section), get: () => ({ notifications: stored }) }));
    ctx.plugin(Attention);
    await vi.waitFor(() => expect(ctx.get("attention")).toBeDefined(), { timeout: 2_000 });
    expect(registered.map((s) => s.id)).toEqual(["notifications"]);
    expect(ctx.attention.prefs()).toMatchObject({ enabled: true, away: "push", quiet: true, quietUrgent: false });
    const at = (time: string) => new Date(`2026-12-09T${time}:00`).getTime();
    expect([ctx.attention.holds(false, at("23:00")), ctx.attention.holds(true, at("23:00")), ctx.attention.holds(false, at("12:00"))]).toEqual([true, true, false]);
    stored = { ...stored, quietUrgent: true };
    expect([ctx.attention.holds(false, at("23:00")), ctx.attention.holds(true, at("23:00"))]).toEqual([true, false]);

    let ended = 0;
    ctx.on("attention/quiet-ended", () => void ended++);
    ctx.attention.tick(at("23:00"));
    ctx.attention.tick(at("06:59"));
    expect(ended).toBe(0);
    ctx.attention.tick(at("07:00"));
    ctx.attention.tick(at("07:01"));
    expect(ended).toBe(1);
    // Switched off while they run: what was held is told then.
    ctx.attention.tick(at("22:30"));
    stored = { ...stored, quiet: false };
    ctx.attention.tick(at("22:31"));
    expect(ended).toBe(2);
    await ctx.fiber.dispose();
  });

  it("says when a digest slot begins, passes over one in quiet hours, and batches only when a digest can reach the person", async () => {
    const state = world();
    const ctx = new Context();
    let stored: Record<string, unknown> = { digestEvery: 4, quiet: true, quietFrom: "22:00", quietTo: "08:00" };
    ctx.plugin(fake("agent", agentOf(state)));
    ctx.plugin(fake("settings", { locale: () => "en", register: () => {}, get: () => ({ notifications: stored }) }));
    ctx.plugin(Attention);
    await vi.waitFor(() => expect(ctx.get("attention")).toBeDefined(), { timeout: 2_000 });
    const at = (time: string, day = 9) => new Date(`2026-12-${String(day).padStart(2, "0")}T${time}:00`).getTime();
    // Whatever the clock said when the service started, it is now a morning outside the quiet hours.
    ctx.attention.tick(at("11:00"));
    const said: string[] = [];
    ctx.on("attention/digest-due", () => void said.push("due"));
    ctx.on("attention/quiet-ended", () => void said.push("quiet ended"));

    expect(ctx.attention.batches()).toBe(true);
    expect(new Date(ctx.attention.digestSlot(at("13:20"))!).getHours()).toBe(12);
    ctx.attention.tick(at("11:59"));
    ctx.attention.tick(at("12:00"));
    ctx.attention.tick(at("12:01"));
    ctx.attention.tick(at("15:59"));
    expect(said).toEqual(["due"]);
    ctx.attention.tick(at("16:00"));
    expect(said).toEqual(["due", "due"]);
    // 0:00 and 4:00 fall in the quiet hours; their end at 8:00 is one digest, not two.
    ctx.attention.tick(at("23:00"));
    ctx.attention.tick(at("00:00", 10));
    ctx.attention.tick(at("04:00", 10));
    expect(said).toEqual(["due", "due"]);
    ctx.attention.tick(at("08:00", 10));
    expect(said).toEqual(["due", "due", "quiet ended"]);
    ctx.attention.tick(at("12:00", 10));
    expect(said).toEqual(["due", "due", "quiet ended", "due"]);

    // A cadence just changed starts counting from here; off says nothing.
    stored = { ...stored, digestEvery: 1 };
    ctx.attention.tick(at("13:30", 10));
    expect(said).toHaveLength(4);
    ctx.attention.tick(at("14:00", 10));
    expect(said).toHaveLength(5);
    stored = { ...stored, digestEvery: 0 };
    ctx.attention.tick(at("15:00", 10));
    expect(said).toHaveLength(5);
    expect([ctx.attention.batches(), ctx.attention.digestSlot(at("15:00", 10))]).toEqual([false, null]);
    // With nowhere to send a digest, news keeps arriving one by one.
    stored = { ...stored, digestEvery: 4, away: "none" };
    expect(ctx.attention.batches()).toBe(false);
    await ctx.fiber.dispose();
  });

  it("registers its digest source only once the digest is loaded", async () => {
    const state = world();
    state.asks = [{ key: "a", projectId: "p", text: "Sam asks to run TOM-9 here" }];
    const ctx = new Context();
    const sources: DigestSource[] = [];
    ctx.plugin(fake("agent", agentOf(state)));
    ctx.plugin(fake("settings", { locale: () => "en", register: () => {}, get: () => ({}) }));
    ctx.plugin(fake("dispatch", { notices: () => state.asks }));
    ctx.plugin(fake("items", { get: () => null, listAll: () => [] }));
    ctx.plugin(Attention);
    const heard: AttentionEntry[][] = [];
    ctx.on("attention/changed", (entries) => void heard.push(entries));
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 2_000 });
    expect(sources).toEqual([]);
    const digest = ctx.plugin(fake("digest", { source: (source: DigestSource) => (sources.push(source), () => {}) }));
    await vi.waitFor(() => expect(sources).toHaveLength(1), { timeout: 2_000 });
    expect(sources[0]!.id).toBe("attention");
    expect(await sources[0]!.facts("p", { seq: 0, at: 0 }, 1)).toMatchObject([{ section: "needs-you", data: { kind: "waiting", text: "Sam asks to run TOM-9 here" } }]);
    await digest.dispose();
    expect(ctx.attention.list()).toHaveLength(1);
    await ctx.fiber.dispose();
  });
});
