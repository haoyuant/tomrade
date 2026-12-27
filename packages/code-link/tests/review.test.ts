import { describe, expect, it } from "vitest";
import type { RecordLine, ThreadMessage } from "@tomradex/agent";
import { fresh } from "@tomradex/testkit";
import { CodeLinkStore, MIGRATIONS, Review, TABLES, cutByTicket, cutFrom, cutThread, joinCuts, mergePage, threadLines, ticketOutcome, type CodeLinkView, type ReviewRow } from "@tomradex/code-link";

const itemOfKey = (key: string) => ({ "TOM-634": "a", "TOM-638": "b" })[key] ?? null;
const me = (text: string, at?: number): RecordLine => ({ who: "person", text, ...(at !== undefined ? { at } : {}) });
const ag = (text: string, at?: number): RecordLine => ({ who: "agent", text, ...(at !== undefined ? { at } : {}) });
const tool = (text: string, at?: number): RecordLine => ({ who: "tool", text, detail: { input: "" }, ...(at !== undefined ? { at } : {}) });

describe("a conversation cut by ticket", () => {
  it("begins a ticket's stretch at its mark, another at the next, and one more when the session comes back to it", () => {
    const lines = [me("看看哪个先做", 100), ag("先做录制。", 110), me("开始做 TOM-634。", 200), tool("Write · record.ts", 210), me("先插一个 TOM-638", 300), tool("Edit · Sidebar.tsx", 310), me("回到录制", 400), tool("Bash · pnpm test", 410)];
    const marks = [{ itemId: "a", at: 190 }, { itemId: "b", at: 295 }, { itemId: "a", at: 395 }];
    expect(cutByTicket(lines, marks, itemOfKey).map((c) => [c.itemId, c.lines.length])).toEqual([[null, 2], ["a", 2], ["b", 2], ["a", 2]]);
  });

  it("opens the ticket's stretch at the claim the record itself shows, and keeps unstamped lines where they are", () => {
    const lines = [me("开始", 100), ag("我来认领。", 105), tool("mcp__tomrade__claim_ticket · TOM-638", 106), ag("认领了。", 108), me("没时间戳的一句"), tool("claim_ticket · tom-634"), ag("换了一张")];
    // the mark lands after the claim line's stamp, as a hook speaks after the record wrote the call
    const marks = [{ itemId: "b", at: 107 }];
    expect(cutByTicket(lines, marks, itemOfKey).map((c) => [c.itemId, c.lines.map((l) => l.text)])).toEqual([
      [null, ["开始", "我来认领。"]],
      ["b", ["mcp__tomrade__claim_ticket · TOM-638", "认领了。", "没时间戳的一句"]],
      ["a", ["claim_ticket · tom-634", "换了一张"]]
    ]);
  });

  it("cuts a running session a page at a time: the newest page goes on from where the earlier ones ended, as if cut at once", () => {
    const lines = [me("看看", 100), tool("claim_ticket · TOM-634", 150), tool("Write · a.ts", 160), me("插一个", 300), tool("Edit · b.ts", 310), me("回到录制", 400), tool("Bash · pnpm test", 410), ag("测试过了", 420)];
    const marks = [{ itemId: "b", at: 295 }, { itemId: "a", at: 395 }];
    const whole = cutByTicket(lines, marks, itemOfKey);
    for (let at = 0; at <= lines.length; at++) {
      const earlier = cutFrom(lines.slice(0, at), marks, itemOfKey);
      const tail = cutFrom(lines.slice(at), marks, itemOfKey, earlier.state);
      expect(joinCuts(earlier.cuts, tail.cuts)).toEqual(whole);
    }
    // the session moved: only its newest page is cut again, from the state the earlier pages left
    const earlier = cutFrom(lines.slice(0, 5), marks, itemOfKey);
    const grown = [...lines.slice(5), tool("Write · c.ts", 430)];
    expect(joinCuts(earlier.cuts, cutFrom(grown, marks, itemOfKey, earlier.state).cuts).map((c) => [c.itemId, c.lines.length])).toEqual([[null, 1], ["a", 2], ["b", 2], ["a", 4]]);
  });

  it("gives every line to the ticket a session started on, from the first", () => {
    const lines = [me("Implement TOM-634", 100), tool("Write · a.ts", 200)];
    expect(cutByTicket(lines, [{ itemId: "a", at: 100 }], itemOfKey)).toEqual([{ itemId: "a", lines }]);
    expect(cutByTicket([], [], itemOfKey)).toEqual([]);
  });
});

describe("an assistant conversation cut as a session is", () => {
  let seq = 0;
  const msg = (role: ThreadMessage["role"], block: ThreadMessage["block"]): ThreadMessage => ({ id: `m${++seq}`, threadId: "t", seq, role, block, runId: "r", at: seq });
  const said = (text: string) => msg("agent", { type: "text", text });
  const asked = (text: string) => msg("user", { type: "text", text });
  const step = (tool: string) => msg("agent", { type: "trace", tool, args: { path: "a.ts" }, ok: true, summary: "", ms: 1 });
  const claim = (key: string) => msg("system", { type: "note", text: `Claimed ${key}`, claimed: key });
  const shape = (cuts: ReturnType<typeof cutThread>) => cuts.map((c) => [c.itemId, c.messages.length]);

  it("reads its chat apart from its code, and the code as the ticket's it claimed for it", () => {
    const chat = [asked("整理 Q4"), said("有 3 组重复。"), asked("写个脚本")];
    const code = [step("read_file"), step("write_file"), said("写好了。")];
    // claimed for the code it had just started writing: that stretch is the ticket's
    expect(shape(cutThread([...chat, ...code, claim("TOM-634"), step("bash")], itemOfKey, null))).toEqual([[null, 3], ["a", 5]]);
    // claimed before it wrote: the ticket's stretch starts at the claim, and its code is the ticket's too
    expect(shape(cutThread([...chat, claim("TOM-634"), ...code], itemOfKey, null))).toEqual([[null, 3], ["a", 1], ["a", 3]]);
    // opened on a ticket: all of it is the ticket's, chat and code apart
    expect(shape(cutThread([...chat, ...code], itemOfKey, "b"))).toEqual([["b", 3], ["b", 3]]);
    // never wrote, never claimed: one stretch
    expect(shape(cutThread(chat, itemOfKey, null))).toEqual([[null, 3]]);
    expect(cutThread([], itemOfKey, null)).toEqual([]);
  });
});

describe("what a ticket came to", () => {
  const link = (over: Partial<CodeLinkView>): CodeLinkView => ({ id: "l", projectId: "p", itemId: "a", repoId: "r", delivery: 1, branch: "tom-634/x", headSha: null, headAt: null, ahead: 0, behind: 0, mergedSha: null, prNumber: null, prUrl: null, prState: null, threadId: null, source: "scan", lastSeenAt: null, createdAt: 1, updatedAt: 1, ...over });
  const session = { branch: "tom-634/x", delivery: 1, worked: [] };

  it("reads the pull request and commits off the link on the session's branch for its delivery", () => {
    const links = [link({ id: "old", delivery: 1, branch: "tom-634/old", ahead: 9 }), link({ id: "now", ahead: 4, prNumber: 407, prState: "merged", prUrl: "https://x/407" })];
    expect(ticketOutcome(session, "a", links)).toEqual({ pr: { number: 407, state: "merged", url: "https://x/407" }, commits: 4 });
    expect(ticketOutcome(session, "b", links)).toEqual({ pr: null, commits: 0 });
  });

  it("says merged locally when the branch merged without a pull request, and the delivery a left ticket was worked in", () => {
    expect(ticketOutcome(session, "a", [link({ mergedSha: "abc", ahead: 2 })])).toEqual({ pr: { number: null, state: "merged", url: null }, commits: 2 });
    const left = { branch: "", delivery: 2, worked: [{ itemId: "a", delivery: 1 }] };
    expect(ticketOutcome(left, "a", [link({ delivery: 1, ahead: 3 }), link({ id: "l2", delivery: 2, ahead: 7 })])).toEqual({ pr: null, commits: 3 });
  });
});

describe("one page from three sources", () => {
  const row = (id: string, kind: ReviewRow["kind"], endedAt: number): ReviewRow => ({ id, kind, agent: "x", title: id, tickets: [], asked: null, commits: 0, pr: null, said: null, where: "panel", threadId: null, resumable: false, startedAt: 0, endedAt });

  it("orders sessions and conversations together by end, and says where each source goes on", () => {
    const page = mergePage({ session: [row("s1", "session", 50), row("s2", "session", 30)], thread: [row("t1", "thread", 40), row("t2", "thread", 20)], idle: [] }, null, 3);
    expect(page.rows.map((r) => r.id)).toEqual(["s1", "t1", "s2"]);
    // the sessions ran dry within the page; the conversations go on from the last one taken
    expect(page.next).toEqual({ session: null, thread: { at: 40, id: "t1" }, idle: null });
  });

  it("lists idle conversations with the rest, by when they last moved, and pages them on their own", () => {
    const page = mergePage({ session: [row("s1", "session", 50)], thread: [], idle: [row("i1", "idle", 60), row("i2", "idle", 40), row("i3", "idle", 10)] }, null, 3);
    expect(page.rows.map((r) => r.id)).toEqual(["i1", "s1", "i2"]);
    expect(page.next).toEqual({ session: null, thread: null, idle: { at: 40, id: "i2" } });
    // a source that gave a full page goes on even when none of its rows were taken yet
    const later = mergePage({ session: [], thread: [], idle: [row("i3", "idle", 10)] }, page.next, 1);
    expect(later.rows.map((r) => r.id)).toEqual(["i3"]);
    expect(later.next).toEqual({ session: null, thread: null, idle: { at: 10, id: "i3" } });
  });

  it("ends when every source ran dry within the page", () => {
    expect(mergePage({ session: [row("s1", "session", 5)], thread: [], idle: [] }, null, 30).next).toBeNull();
    const page = mergePage({ session: [row("s1", "session", 5)], thread: [], idle: [] }, { session: { at: 9, id: "z" }, thread: null, idle: null }, 30);
    expect(page.next).toBeNull();
  });
});

describe("an assistant conversation as record lines", () => {
  it("keeps what was said and each step with its output, and leaves the machine-written brief out", () => {
    const m = (role: ThreadMessage["role"], block: ThreadMessage["block"], at: number): ThreadMessage => ({ id: `${at}`, threadId: "t", seq: at, role, block, runId: null, at });
    const lines = threadLines([
      m("user", { type: "text", text: "Implement TOM-1 — do it" }, 1),
      m("user", { type: "text", text: "写发布说明" }, 2),
      m("agent", { type: "trace", tool: "write_file", args: { path: "releases/0.21.md" }, ok: true, summary: "", ms: 1 }, 3),
      m("agent", { type: "trace", tool: "bash", args: { command: "pnpm test" }, ok: true, summary: "", ms: 1, commandResult: { status: "success", exitCode: 0, output: "4 passed" } }, 4),
      m("agent", { type: "text", text: "写好了。" }, 5),
      m("agent", { type: "status", text: "thinking" }, 6)
    ]);
    expect(lines).toEqual([
      { who: "person", text: "写发布说明", at: 2 },
      { who: "tool", text: "write_file · releases/0.21.md", detail: { input: '{\n  "path": "releases/0.21.md"\n}' }, at: 3 },
      { who: "tool", text: "bash · pnpm test", detail: { input: "$ pnpm test", output: "4 passed" }, at: 4 },
      { who: "agent", text: "写好了。", at: 5 }
    ]);
  });
});

describe("the look back over the store", () => {
  it("pages ended sessions newest first without overlap, finds them by title or ticket, and opens one cut by its marks", async () => {
    const { ctx, items, project, board } = await fresh();
    ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    const store = new CodeLinkStore(ctx.db);
    const snap = items.create({ projectId: project.id, boardId: board.id, title: "结束时存下记录快照", by: "human" });
    const mcp = items.create({ projectId: project.id, boardId: board.id, title: "MCP 残留", by: "human" });
    const mk = (over: { title?: string; itemIds?: string[]; endedAt: number; prompted?: boolean }) => {
      const s = store.createSession(project.id, { repoId: "r", branch: "b", itemIds: over.itemIds ?? [], mode: "terminal", agent: "claude-code", threadId: null, device: "d" });
      store.patchSession(project.id, s.id, { state: "ended", endedAt: over.endedAt, ...(over.title ? { title: over.title } : {}), ...(over.prompted ? { prompted: true } : {}) });
      return s.id;
    };
    const ids = [mk({ itemIds: [snap.id], endedAt: 500 }), mk({ title: "0.21 发布说明", endedAt: 400 }), mk({ title: "整理 backlog", endedAt: 300 }), mk({ endedAt: 200, prompted: true }), mk({ endedAt: 100 })];
    const session = store.session(project.id, ids[0]!)!;
    expect(session.marks).toEqual([{ itemId: snap.id, at: session.startedAt }]);
    expect(session.asked).toBe(0);
    const base = session.startedAt;
    store.patchSession(project.id, ids[0]!, { externalId: "cc-1", asked: 2, marks: [...session.marks, { itemId: mcp.id, at: base + 50 }], worked: [{ itemId: mcp.id, delivery: 1 }] });
    store.upsertLink(project.id, { itemId: snap.id, repoId: "r", branch: "b" }, { ahead: 4, prNumber: 407, prState: "merged", prUrl: "https://x/407" });

    const read = (_projectId: string, sessionId: string) => (sessionId === ids[0] ? { lines: [me("开始做", base + 10), tool("Write · snapshots.ts", base + 20), tool("claim_ticket · " + mcp.key, base + 60), tool("Edit · check-env.mjs", base + 70)], cut: false } : null);
    const review = new Review({ ctx, store, read, recorded: async () => true });
    const first = review.list(project.id, { limit: 2 });
    expect(first.rows.map((r) => r.id)).toEqual([ids[0], ids[1]]);
    expect(first.rows[0]).toMatchObject({ title: "结束时存下记录快照", asked: 2, commits: 4, pr: { number: 407, state: "merged" }, where: "outside" });
    expect(first.rows[0]!.tickets.map((t) => t.key)).toEqual([snap.key, mcp.key]);
    // the session lists say what came of a session the way the look back does
    const outcomes = review.outcomes(project.id, [store.session(project.id, ids[0]!)!, store.session(project.id, ids[1]!)!]);
    expect(outcomes.get(ids[0]!)).toEqual({ pr: { number: 407, state: "merged", url: "https://x/407" }, commits: 4, asked: 2, said: null });
    expect(outcomes.get(ids[1]!)).toEqual({ pr: null, commits: 0, asked: 0, said: null });
    const second = review.list(project.id, { limit: 2, before: first.next });
    expect(second.rows.map((r) => r.id)).toEqual([ids[2], ids[3]]);
    // a start nobody spoke to, with no ticket and no title, is not kept: the page after is empty and the last
    const third = review.list(project.id, { limit: 2, before: second.next });
    expect(third).toEqual({ rows: [], next: null });

    expect(review.list(project.id, { query: "发布" }).rows.map((r) => r.id)).toEqual([ids[1]]);
    expect(review.list(project.id, { query: mcp.key.toLowerCase() }).rows.map((r) => r.id)).toEqual([ids[0]]);

    const opened = await review.open(project.id, { sessionId: ids[0] });
    expect(opened?.segments.map((s) => [s.key, s.lines.length, s.from, s.to])).toEqual([[snap.key, 2, base + 10, base + 20], [mcp.key, 2, base + 60, base + 70]]);
    expect(opened).toMatchObject({ cut: false, unreadable: false, raw: false });
    expect(await review.open(project.id, { sessionId: "nope" })).toBeNull();

    const said = await review.saidIn(project.id, "snapshots");
    expect(said.rows.map((r) => r.id)).toEqual([ids[0]]);
    expect(said.said[ids[0]!]).toBe("Write · snapshots.ts");
    await ctx.fiber.dispose();
  });
});

describe("the last thing an agent said on a ticket", () => {
  it("is read whole from the panel's thread or a terminal's record, on that ticket alone, and falls back to the line kept", async () => {
    const { ctx, items, project, board } = await fresh();
    ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    const store = new CodeLinkStore(ctx.db);
    const [a, b, c, d] = ["A", "B", "C", "D"].map((title) => items.create({ projectId: project.id, boardId: board.id, title, by: "human" }).id) as [string, string, string, string];
    const mk = (itemId: string, over: { threadId?: string; externalId?: string; summary?: string }) => {
      const s = store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [itemId], mode: over.threadId ? "headless" : "terminal", agent: "claude-code", threadId: over.threadId ?? null, device: "d", ...(over.externalId ? { externalId: over.externalId } : {}) });
      if (over.summary) store.patchSession(project.id, s.id, { summary: over.summary });
      return store.session(project.id, s.id)!;
    };
    const report = `Delivered.\n${"x".repeat(6000)}\nℹ pass 3`;
    const message = (seq: number, block: ThreadMessage["block"]): ThreadMessage => ({ id: `m${seq}`, threadId: "t-a", seq, role: "agent", block, runId: null, at: seq });
    const thread = [message(1, { type: "text", text: "First a look." }), message(2, { type: "trace", tool: "bash", args: { command: "npm test" }, ok: true, summary: "", ms: 1 }), message(3, { type: "text", text: report }), message(4, { type: "changes", runId: "r", count: 0, items: [] } as never)];
    ctx.provide("agent", { store: { messages: (_projectId: string, threadId: string) => (threadId === "t-a" ? thread : []), thread: () => null } } as never);
    mk(a, { threadId: "t-a", summary: "Delivered." });
    const terminal = mk(b, { externalId: "cc-b", summary: "Done." });
    const at = terminal.startedAt;
    store.patchSession(project.id, terminal.id, { marks: [...terminal.marks, { itemId: c, at: at + 50 }], worked: [{ itemId: c, delivery: 1 }] });
    mk(d, { externalId: "cc-gone", summary: "The line kept" });
    const records: Record<string, RecordLine[]> = { [terminal.id]: [ag("Looking", at + 10), tool("Bash · npm test", at + 20), ag("B is done:", at + 30), ag("ℹ pass 1", at + 31), me("Now C", at + 60), ag("C is done", at + 70)] };
    const review = new Review({ ctx, store, read: (_projectId, id) => (records[id] ? { lines: records[id], cut: false } : null), recorded: async () => false });

    const words = (itemId: string) => review.lastWords(project.id, itemId).map((w) => w.text);
    expect(words(a)).toEqual(["First a look.", report]);
    expect(words(b)).toEqual(["Looking", "B is done:\n\nℹ pass 1"]);
    expect(words(c)).toEqual(["C is done"]);
    // the line kept of a session that moved on is not about the ticket it left
    delete records[terminal.id];
    expect(words(b)).toEqual(["Done."]);
    expect(words(c)).toEqual([]);
    expect(words(d)).toEqual(["The line kept"]);
    // a newer session that has said nothing yet hides nothing
    mk(d, { externalId: "cc-new" });
    expect(words(d)).toEqual(["The line kept"]);
    expect(words("nobody")).toEqual([]);
    await ctx.fiber.dispose();
  });
});

describe("what an agent said before its last word", () => {
  it("keeps the delivery's report behind a later word, one conversation's tickets apart, and an earlier delivery out", async () => {
    const { ctx, items, project, board } = await fresh();
    ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    const store = new CodeLinkStore(ctx.db);
    const [a, b, c, d] = ["A", "B", "C", "D"].map((title) => items.create({ projectId: project.id, boardId: board.id, title, by: "human" }).id) as [string, string, string, string];
    const mk = (itemId: string, externalId: string, delivery = 1) => store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [itemId], mode: "terminal", agent: "claude-code", threadId: null, device: "d", externalId, delivery });
    const records: Record<string, RecordLine[]> = {};
    const review = new Review({ ctx, store, read: (_projectId, id) => (records[id] ? { lines: records[id], cut: false } : null), recorded: async () => false });

    const words = (itemId: string) => review.lastWords(project.id, itemId).map((w) => w.text);
    const one = mk(a, "cc-1");
    const at = one.startedAt;
    records[one.id] = [ag("$ npm test\nℹ pass 41", at + 1), tool("Bash · git merge main", at + 2), ag("Resolved the conflict and pushed.", at + 3)];
    expect(words(a)).toEqual(["$ npm test\nℹ pass 41", "Resolved the conflict and pushed."]);

    // the same conversation goes on with B as a session of its own
    const two = mk(b, "cc-1");
    store.patchSession(project.id, two.id, { marks: [{ itemId: b, at: at + 10 }] });
    records[one.id] = records[two.id] = [...records[one.id]!, ag("B is done, ℹ pass 9", at + 20)];
    expect(words(a)).toEqual(["$ npm test\nℹ pass 41", "Resolved the conflict and pushed."]);
    expect(words(b)).toEqual(["B is done, ℹ pass 9"]);

    // the session that spoke last has the last word, whichever began first
    const [older, newer] = [mk(d, "cc-old"), mk(d, "cc-new")];
    records[older.id] = [ag("ℹ fail 3", at + 9000)];
    records[newer.id] = [ag("ℹ pass 5", at + 5000)];
    expect(words(d)).toEqual(["ℹ pass 5", "ℹ fail 3"]);

    // a report handed in stands where it was handed in: what came after it is newer
    records[older.id] = [ag("Merged main:\nℹ fail 7", Date.now() + 60_000)];
    delete records[newer.id];
    items.submitDelivery(project.id, d, { report: "Handed in: ℹ pass 42", artifactIds: [] }, "ai:test");
    expect(words(d)).toEqual(["Handed in: ℹ pass 42", "Merged main:\nℹ fail 7"]);

    // reopened: what the first delivery showed proves nothing of the second, nor does the line kept of it
    store.ensureActiveDelivery(project.id, c, at);
    const first = mk(c, "cc-3");
    records[first.id] = [ag("ℹ pass 5", at + 1)];
    expect(words(c)).toEqual(["ℹ pass 5"]);
    store.finishActiveDelivery(project.id, c, "completed", at + 5);
    store.ensureActiveDelivery(project.id, c, at + 30);
    expect(words(c)).toEqual([]);
    const again = mk(c, "cc-3", 2);
    store.patchSession(project.id, again.id, { summary: "ℹ pass 5" });
    records[again.id] = [ag("ℹ pass 5", at + 1)];
    expect(words(c)).toEqual([]);
    records[again.id] = [...records[again.id]!, ag("Fixed.", at + 40)];
    expect(words(c)).toEqual(["Fixed."]);
    await ctx.fiber.dispose();
  });
});

describe("where an agent's words are read from", () => {
  it("is one place a session: a thread for one in the background, the line kept for a terminal, and never the person's own word", async () => {
    const { ctx, items, project, board } = await fresh();
    ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    const store = new CodeLinkStore(ctx.db);
    const [a, b, c] = ["A", "B", "C"].map((title) => items.create({ projectId: project.id, boardId: board.id, title, workType: "general", by: "human" }).id) as [string, string, string];
    const mk = (itemId: string, mode: "headless" | "terminal", threadId: string) => store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [itemId], mode, agent: "acp", threadId, device: "d", externalId: `x-${threadId}` });
    const background = mk(a, "headless", "t-a");
    const terminal = mk(b, "terminal", "t-b");
    const at = background.startedAt;
    const message = (threadId: string, seq: number, text: string): ThreadMessage => ({ id: `${threadId}-${seq}`, threadId, seq, role: "agent", block: { type: "text", text }, runId: null, at: at + seq });
    const threads: Record<string, ThreadMessage[]> = { "t-a": [message("t-a", 1, "$ npm test\nℹ pass 41")], "t-b": [message("t-b", 1, "Said in the panel, before the terminal")], "t-c": [message("t-c", 1, "Written.")] };
    ctx.provide("agent", { store: { messages: (_projectId: string, threadId: string) => threads[threadId] ?? [], thread: () => null } } as never);
    // the progress it noted midway, dated by the end of its run
    store.patchSession(project.id, background.id, { summary: "3 still failing, fixing", lastEventAt: at + 900 });
    store.patchSession(project.id, terminal.id, { summary: "The terminal's last line", lastEventAt: at + 900 });
    const review = new Review({ ctx, store, read: () => null, recorded: async () => false });
    const words = (itemId: string) => review.lastWords(project.id, itemId).map((w) => w.text);
    expect(words(a)).toEqual(["$ npm test\nℹ pass 41"]);
    expect(words(b)).toEqual(["The terminal's last line"]);

    // back in the panel under the terminal's own id: what the terminal said last still stands after the thread
    threads["t-b"] = [message("t-b", 1, "ℹ pass 41")];
    store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [b], mode: "headless", agent: "acp", threadId: "t-b", device: "d", externalId: "x-t-b" });
    expect(words(b)).toEqual(["ℹ pass 41", "The terminal's last line"]);

    mk(c, "headless", "t-c");
    items.update(project.id, c, { status: "done" }, "human");
    expect(items.get(project.id, c)!.evidence.submissions.at(-1)).toMatchObject({ submittedBy: "human" });
    expect(words(c)).toEqual(["Written."]);

    // a terminal that never told its session id is not its thread either, however many sessions the thread has had
    const d = items.create({ projectId: project.id, boardId: board.id, title: "D", by: "human" }).id;
    threads["t-d"] = [message("t-d", 1, "ℹ pass 41")];
    const handed = store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [d], mode: "terminal", agent: "acp", threadId: "t-d", device: "d" });
    store.patchSession(project.id, handed.id, { summary: "3 tests fail now", lastEventAt: at + 900 });
    expect(words(d)).toEqual(["3 tests fail now"]);
    for (const externalId of ["one", "two"]) store.createSession(project.id, { repoId: "r", branch: "b", itemIds: [d], mode: "headless", agent: "acp", threadId: "t-d", device: "d", externalId });
    expect(words(d)).toEqual(["ℹ pass 41", "3 tests fail now"]);
    await ctx.fiber.dispose();
  });
});

describe("a conversation that went on in a terminal", () => {
  it("leads a record begun afresh there with what the panel said first, and leaves a resumed one as its record reads", async () => {
    const { ctx, project } = await fresh();
    ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
    const store = new CodeLinkStore(ctx.db);
    const mk = (threadId: string) => {
      const s = store.createSession(project.id, { repoId: "", branch: "", itemIds: [], mode: "terminal", agent: "pi", threadId, device: "d", externalId: `pi-${threadId}` });
      store.patchSession(project.id, s.id, { state: "ended", endedAt: s.startedAt + 100, prompted: true });
      return store.session(project.id, s.id)!;
    };
    const handed = mk("t-handed");
    const resumed = mk("t-resumed");
    const gone = mk("t-gone");
    const at = handed.startedAt;
    const said = (threadId: string, seq: number, role: "user" | "agent", text: string, when: number): ThreadMessage => ({ id: `${threadId}-${seq}`, threadId, seq, role, block: { type: "text", text }, runId: null, at: when });
    const messages: Record<string, ThreadMessage[]> = {
      "t-handed": [said("t-handed", 1, "user", "首次运行后提供一件小事", at - 50), said("t-handed", 2, "agent", "好，交给终端来写", at - 40)],
      "t-resumed": [said("t-resumed", 1, "user", "看看目录", resumed.startedAt - 50)],
      "t-gone": [said("t-gone", 1, "user", "先在这里聊", gone.startedAt - 50)]
    };
    ctx.provide("agent", { store: { messages: (_projectId: string, threadId: string) => messages[threadId] ?? [], thread: () => null } } as never);
    const records: Record<string, RecordLine[]> = {
      [handed.id]: [me("Tomrade: this conversation was handed to you", at + 5), ag("改好了", at + 30)],
      [resumed.id]: [me("看看目录", resumed.startedAt - 45), ag("有 a.ts", resumed.startedAt + 10)]
    };
    const review = new Review({ ctx, store, read: (_projectId, sessionId) => (records[sessionId] ? { lines: records[sessionId], cut: false } : null), recorded: async () => false });

    const lines = async (id: string) => {
      const view = (await review.open(project.id, { sessionId: id }))!;
      return { texts: view.segments.flatMap((s) => s.lines.map((l) => l.text)), unreadable: view.unreadable };
    };
    expect(await lines(handed.id)).toEqual({ texts: ["首次运行后提供一件小事", "好，交给终端来写", "Tomrade: this conversation was handed to you", "改好了"], unreadable: false });
    // pi resumed the panel's own session: its record already holds what was said there
    expect(await lines(resumed.id)).toEqual({ texts: ["看看目录", "有 a.ts"], unreadable: false });
    // the record is gone: the panel's part still reads
    expect(await lines(gone.id)).toEqual({ texts: ["先在这里聊"], unreadable: false });
    await ctx.fiber.dispose();
  });
});
