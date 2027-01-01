import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context, Service } from "cordis";
import { afterEach, describe, expect, it } from "vitest";
import { fresh, sdk } from "@tomradex/testkit";
import { Agent, type Engine } from "@tomradex/agent";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { definePlugin, ImDeliveryError, type ImAdapter, type ImAddress, type ImCapabilities, type ImDelivery, type ImInbound } from "@tomradex/plugin-sdk";
import { Im, ImSettings } from "@tomradex/im";
import type { CodeSummary } from "../src/rich.js";

type AdapterIO = Parameters<ImAdapter["open"]>[1];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const TOPICS: ImCapabilities = { edit: true, buttons: true, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0, select: true, textInput: true, cards: true, cardUpdate: true, topics: true };
const OPEN: CodeSummary = { links: [{ branch: "tom-1/login", prNumber: 12, prUrl: "https://github.com/o/r/pull/12", prState: "open", mergedSha: null }], session: null, proposals: [] };

type StartOpts = { mode: "run"; engine?: string; source?: Record<string, string> };

/** Code link as IM reads it: a summary per ticket, proposals a person settles, and a start that opens the ticket's thread and asks a question. */
class FakeCode extends Service {
  static provide = "codeLink";
  static inject = ["agent", "items"];
  code: CodeSummary = { links: [], session: null, proposals: [] };
  resolved: [string, boolean][] = [];
  constructor(ctx: Context) { super(ctx, "codeLink"); }
  summary(): CodeSummary { return this.code; }
  resolve(projectId: string, proposalId: string, accept: boolean) {
    this.resolved.push([proposalId, accept]);
    this.code = { ...this.code, proposals: this.code.proposals.filter(p => p.id !== proposalId) };
    this.ctx.emit("codeLink/changed", projectId);
    return { state: accept ? "accepted" : "rejected" };
  }
  set(projectId: string, code: CodeSummary) {
    this.code = code;
    this.ctx.emit("codeLink/changed", projectId);
  }
  startDefaults() { return { engine: "test" }; }
  async guestChoice() { return { engine: "test", ready: true }; }
  async start(projectId: string, itemId: string, opts: StartOpts) {
    const item = this.ctx.items.get(projectId, itemId)!;
    const thread = this.ctx.agent.newThread(projectId, opts.engine, null, { surface: "assistant", itemId, title: `${item.key} ${item.title}` });
    const { runId } = this.ctx.agent.send(projectId, thread.id, { kind: "text", text: `Brief ${item.key}` }, { requestId: `start:${itemId}`, source: opts.source! });
    return { ok: true, continued: false, threadId: thread.id, runId, engine: "test" };
  }
}

const ROOM: ImAddress = { tenantId: "team", conversationId: "room" };
const say = (id: string, text: string, address: ImAddress = ROOM): ImInbound => ({
  kind: "message", eventId: id, messageId: id, text, activation: "mention", actor: { id: "owner", isBot: false }, address
});
const act = (id: string, token: string, address: ImAddress = ROOM): ImInbound => ({ kind: "action", eventId: id, token, actor: { id: "owner", isBot: false }, address });

async function boot(opts: { topics?: boolean; open?: () => Promise<{ topicId: string }>; ticketTopics?: boolean } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-topics-"));
  /** What the bot did, in order: messages and topic operations. */
  const log: ({ kind: "deliver"; d: ImDelivery } | { kind: "open"; address: ImAddress; title: string } | { kind: "update"; address: ImAddress; title: string; closed: boolean })[] = [];
  const ios = new Map<string, AdapterIO>();
  const turns: string[] = [];
  let last!: Parameters<Engine["turn"]>[1];
  const turn: Engine["turn"] = async (input, io) => {
    const text = input.input.kind === "text" ? input.input.text : "";
    turns.push(text);
    last = io;
    if (input.onward) { io.emit({ type: "text", text: "built" }); return { stop: "end" }; }
    if (text.startsWith("Brief")) { await io.tools.execute("ask_user", { question: "Which page first?", freeText: true }); return { stop: "end" }; }
    io.emit({ type: "text", text: `re:${text.split("\n").at(-1)}` });
    return { stop: "end" };
  };
  let topics = 0;
  const adapter: ImAdapter = { id: "test_im", title: "Fake IM", capabilities: opts.topics === false ? { ...TOPICS, topics: false } : TOPICS, async open(id, io) {
    ios.set(id, io);
    return { close: () => {},
      deliver: async d => { log.push({ kind: "deliver", d: structuredClone(d) }); return { messageId: d.replaceMessageId ?? `m-${log.length}` }; },
      topics: {
        open: async c => { log.push({ kind: "open", address: c.address, title: c.title }); return opts.open ? opts.open() : { topicId: `topic-${++topics}` }; },
        update: async c => { log.push({ kind: "update", address: c.address, title: c.title, closed: c.closed }); }
      } };
  } };
  const world = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: "en" }], [Agent, { mediaDir: path.join(dir, "media") }], FakeCode, [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50 }]] });
  cleanups.push(async () => { for (const r of world.ctx.agent.activeRuns()) world.ctx.agent.cancel(r.run.id); await expect.poll(() => world.ctx.agent.activeRuns().length).toBe(0); await world.ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
  world.ctx.agent.engine({ id: "test", title: "Test", author: "ai:test", available: async () => ({ ok: true }), turn });
  world.ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(ctx) { await ctx.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  world.ctx.settings.set({ ...world.ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    routes: [{ id: "group", connectionId: "bot", tenantId: "team", conversationId: "room", projectId: world.project.id, engine: "test", allowedActors: ["owner"],
      allowGroups: true, groupActivation: "all", ...(opts.ticketTopics === false ? { ticketTopics: false } : {}) }] }) });
  await expect.poll(() => ios.has("bot")).toBe(true);
  const item = world.ctx.items.create({ projectId: world.project.id, boardId: world.board.id, title: "Fix the login page", workType: "coding", status: "todo", by: "human" });
  const code = world.ctx.get("codeLink") as unknown as FakeCode;
  const receive = (e: ImInbound) => ios.get("bot")!.receive(e);
  const delivered = () => log.flatMap(l => l.kind === "deliver" ? [l.d] : []);
  const said = async (match: RegExp, where?: string | null) => {
    const find = () => delivered().filter(d => match.test(d.content.text) && (where === undefined || (d.address.topicId ?? null) === where)).at(-1);
    await expect.poll(find, { timeout: 5000 }).toBeDefined();
    return find()!;
  };
  const move = (status: "backlog" | "todo" | "doing" | "verifying" | "done" | "cancelled", id = item.id) => world.ctx.items.update(world.project.id, id, { status }, "human");
  /** The group says something first, so the bot knows the conversation. */
  await receive(say("hi", "hello"));
  await said(/^re:hello$/, null);
  return { ...world, last: () => last, log, delivered, turns, code, item, receive, said, move };
}

describe("ticket topics in an IM group", () => {
  it("opens a topic once a ticket is worked, sends its news there, and closes it when the ticket is done", async () => {
    const w = await boot();
    w.move("doing");
    const card = await w.said(/^This thread follows /, "topic-1");
    expect(w.log.find(l => l.kind === "open")).toEqual({ kind: "open", address: ROOM, title: `${w.item.key} · Doing · Fix the login page` });
    expect(card.content.elements?.[0]).toMatchObject({ type: "section", title: `${w.item.key} Fix the login page` });
    // The move that opened it shows on the card, not as a line at the top level.
    expect(w.delivered().some(d => d.content.text.includes("→ Doing"))).toBe(false);

    w.code.set(w.project.id, OPEN);
    await w.said(/Pull request #12 opened/, "topic-1");
    w.move("verifying");
    await w.said(new RegExp(`^${w.item.key}: Doing → Verifying$`), "topic-1");
    await expect.poll(() => w.log.find(l => l.kind === "update" && l.title.includes("Verifying"))).toMatchObject({ address: { ...ROOM, topicId: "topic-1" }, closed: false });

    w.move("done");
    await expect.poll(() => w.log.find(l => l.kind === "update" && l.closed)).toMatchObject({ title: `${w.item.key} · Done · Fix the login page` });
    // Closed only after its last line went out.
    const line = w.log.findIndex(l => l.kind === "deliver" && l.d.content.text === `${w.item.key}: Verifying → Done`);
    expect(line).toBeGreaterThan(-1);
    expect(w.log.findIndex(l => l.kind === "update" && l.closed)).toBeGreaterThan(line);
    expect(w.delivered().filter(d => !d.address.topicId && d.content.text.includes(w.item.key))).toEqual([]);

    w.move("doing");
    await expect.poll(() => w.log.filter(l => l.kind === "update").at(-1)).toMatchObject({ closed: false, title: `${w.item.key} · Doing · Fix the login page` });
    expect(w.log.filter(l => l.kind === "open")).toHaveLength(1);
  });

  it("shows what the agent goes on with by itself in the topic it was asked in, not in the group", async () => {
    const w = await boot();
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    await w.receive(say("t1", "build it", { ...ROOM, topicId: "topic-1" }));
    await w.said(/^re:build it$/, "topic-1");
    await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0);
    expect(await w.last().goesOn!({ what: null, still: () => true })).toBe(true);
    await w.said(/^built$/, "topic-1");
    await new Promise(r => setTimeout(r, 150));
    expect(w.delivered().filter(d => d.content.text === "built").map(d => d.address.topicId)).toEqual(["topic-1"]);
  });

  it("tells a closed topic once, and still delivers replies after it", async () => {
    const w = await boot();
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    w.move("done");
    await expect.poll(() => w.log.find(l => l.kind === "update" && l.closed)).toBeDefined();
    // What was told compares equal to the row's columns, so the topic stops being due.
    await expect.poll(() => w.ctx.im.store.get<{ same: number }>("SELECT synced = json_array(title, closed) AS same FROM plugin_im_topics")?.same).toBe(1);
    await new Promise(r => setTimeout(r, 200));
    expect(w.log.filter(l => l.kind === "update")).toHaveLength(1);
    await w.receive(say("again", "still there?"));
    await w.said(/^re:still there\?$/);
  });

  it("keeps delivering replies while a topic never settles", async () => {
    const w = await boot();
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    // The ticket keeps changing while the bot tells the platform, so the topic is due again right after every sync.
    const changing = setInterval(() => {
      try { w.ctx.im.store.run("UPDATE plugin_im_topics SET title = title || ' ·'"); } catch { /* torn down already */ }
    }, 5);
    try {
      w.move("done");
      await expect.poll(() => w.log.filter(l => l.kind === "update").length).toBeGreaterThan(2);
      await w.receive(say("later", "anyone there?"));
      await w.said(/^re:anyone there\?$/);
    } finally { clearInterval(changing); }
  });

  it("keeps a ticket that is not being worked to one line at the top level, and other tickets' moves out of a ticket's topic", async () => {
    const w = await boot();
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    const other = w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title: "Tidy the footer", workType: "coding", status: "backlog", by: "human" });
    w.move("todo", other.id);
    await w.said(new RegExp(`^${other.key}: Backlog → Todo$`), null);
    await new Promise(r => setTimeout(r, 200));
    expect(w.delivered().filter(d => d.content.text.startsWith(`${other.key}:`))).toHaveLength(1);
    expect(w.log.filter(l => l.kind === "open")).toHaveLength(1);
  });

  it("settles a proposal from its buttons in the topic", async () => {
    const w = await boot();
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    w.code.set(w.project.id, { ...OPEN, proposals: [{ id: "p1", kind: "propose", toStatus: "done", reason: "merged into main" }] });
    const card = await w.said(/move it to Done\?/, "topic-1");
    await w.receive(act("yes", card.content.actions![0].token, { ...ROOM, topicId: "topic-1" }));
    await expect.poll(() => w.code.resolved).toEqual([["p1", true]]);
    await w.said(/Accepted$/, "topic-1");
    expect(w.delivered().some(d => /expired|Cannot process/.test(d.content.text))).toBe(false);
  });

  it("sends a delivery waiting for review to the ticket's topic, and accepts it from there", async () => {
    const w = await boot();
    const note = w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title: "Write the launch note", workType: "general", status: "doing", by: "human" });
    w.ctx.items.submitDelivery(w.project.id, note.id, { report: "Drafted the note." }, "ai:desktop");
    const card = await w.said(new RegExp(`^${note.key} is ready for your review`), "topic-1");
    await w.receive(act("ok", card.content.actions!.find(a => a.label === "Accept")!.token, { ...ROOM, topicId: "topic-1" }));
    await expect.poll(() => w.ctx.items.get(w.project.id, note.id)!.status, { timeout: 5000 }).toBe("done");
    await w.said(/Accepted by owner$/, "topic-1");
    await expect.poll(() => w.log.find(l => l.kind === "update" && l.closed)).toBeDefined();
    expect(w.delivered().filter(d => !d.address.topicId && d.content.text.includes(note.key))).toEqual([]);
  });

  it("talks about the ticket in its topic, in a conversation of its own named after it", async () => {
    const w = await boot();
    const group = w.ctx.im.store.bindings().find(b => !JSON.parse(b.address_json).topicId)!;
    w.move("doing");
    await w.said(/^This thread follows /, "topic-1");
    await w.receive(say("q", "what is left?", { ...ROOM, topicId: "topic-1" }));
    await w.said(/^re:what is left\?$/, "topic-1");
    const topic = w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === "topic-1")!;
    expect(topic.thread_id).not.toBe(group.thread_id);
    expect(w.ctx.agent.store.thread(w.project.id, topic.thread_id)?.title).toBe(`${w.item.key} Fix the login page`);
    expect(w.turns.at(-1)).toContain(`This thread follows ${w.item.key} Fix the login page`);
    // The group's own conversation is where it was.
    expect(w.ctx.im.store.binding(group.id)!.thread_id).toBe(group.thread_id);
  });

  it("opens a topic's own conversation for someone unpaired with what the group's has, not with what its route now says", async () => {
    const w = await boot();
    w.ctx.agent.engine({ id: "modal", title: "Modal", author: "ai:test", available: async () => ({ ok: true }), turn: async (_input, io) => { io.emit({ type: "text", text: "modal" }); return { stop: "end" }; },
      permissionModes: { default: "bypass", choices: [{ value: "strict", label: "Strict" }, { value: "bypass", label: "Bypass" }] } });
    const room = w.ctx.im.store.bindings().find(b => !JSON.parse(b.address_json).topicId)!;
    w.ctx.agent.setEngine(w.project.id, room.thread_id, "modal");
    w.ctx.agent.setPermissionMode(w.project.id, room.thread_id, "strict");
    w.move("doing");
    await expect.poll(() => w.log.some(l => l.kind === "open")).toBe(true);
    await expect.poll(() => w.ctx.im.store.bindings().some(b => JSON.parse(b.address_json).topicId === "topic-1")).toBe(true);
    await w.receive(say("in", "how is it going", { ...ROOM, topicId: "topic-1" }));
    const topic = () => w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === "topic-1")!.thread_id;
    await expect.poll(topic).toBeTruthy();
    expect(w.ctx.agent.store.thread(w.project.id, topic())).toMatchObject({ engine: "modal", permissionMode: "strict" });
  });

  it("goes on in a ticket's topic with what the group has, not with what the ticket's session has", async () => {
    const w = await boot();
    w.ctx.agent.engine({ id: "modal", title: "Modal", author: "ai:test", available: async () => ({ ok: true }), turn: async (_input, io) => { io.emit({ type: "text", text: "modal" }); return { stop: "end" }; },
      permissionModes: { default: "bypass", choices: [{ value: "strict", label: "Strict" }, { value: "bypass", label: "Bypass" }] } });
    const topic = () => w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === "topic-1")!;
    const room = w.ctx.im.store.bindings().find(b => !JSON.parse(b.address_json).topicId)!;
    w.ctx.agent.setEngine(w.project.id, room.thread_id, "modal");
    w.ctx.agent.setPermissionMode(w.project.id, room.thread_id, "strict");
    w.move("doing");
    await expect.poll(() => w.ctx.im.store.bindings().some(b => JSON.parse(b.address_json).topicId === "topic-1")).toBe(true);
    const session = w.ctx.agent.newThread(w.project.id, "modal", null, { surface: "assistant", itemId: w.item.id, title: "Its session" });
    w.ctx.agent.setPermissionMode(w.project.id, session.id, "bypass");
    const free = w.ctx.agent.newThread(w.project.id, "modal", null, { title: "Free" });
    w.ctx.agent.setPermissionMode(w.project.id, free.id, "bypass");
    w.ctx.im.store.run("UPDATE plugin_im_bindings SET thread_id = ? WHERE id = ?", session.id, topic().id);
    w.ctx.im.store.run("UPDATE plugin_im_topics SET own = 1, thread_id = ? WHERE binding_id = ?", session.id, topic().id);
    await w.receive(say("list", "/sessions", { ...ROOM, topicId: "topic-1" }));
    const list = await w.said(/Free/);
    const n = list.content.text.split("\n").findIndex(l => l.includes("Free")) + 1;
    await w.receive(say("sw", `/switch ${n} confirm`, { ...ROOM, topicId: "topic-1" }));
    await w.said(/only someone paired with this computer can switch to it/);
    await w.receive(say("new", "/new", { ...ROOM, topicId: "topic-1" }));
    await expect.poll(() => topic().thread_id).not.toBe(session.id);
    expect(w.ctx.agent.store.thread(w.project.id, topic().thread_id)).toMatchObject({ engine: "modal", permissionMode: "strict" });
  });

  it("shows a session started from the group in the ticket's topic instead of offering to follow it", async () => {
    const w = await boot();
    await w.receive(say("go", `/start ${w.item.key}`));
    const card = await w.said(new RegExp(`^Start ${w.item.key}`), null);
    await w.receive(act("start", card.content.actions!.find(a => a.label === "Start")!.token));
    const started = await w.said(/^Started .* with Test\./, null);
    expect(started.content.text).toContain("Its progress and questions come to its thread.");
    expect(started.content.actions ?? []).toEqual([]);
    await w.said(/^This thread follows /, "topic-1");
    await w.said(/^Which page first\?$/, "topic-1");
    const topic = w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === "topic-1")!;
    expect(w.ctx.agent.store.thread(w.project.id, topic.thread_id)?.itemId).toBe(w.item.id);
  });

  it("asks before a ticket's topic goes on with a session that knows the person's own memory", async () => {
    const w = await boot();
    const start = w.code.start.bind(w.code);
    w.code.start = async (...args) => {
      const started = await start(...args);
      w.ctx.agent.store.setTold(w.project.id, started.threadId);
      return started;
    };
    await w.receive(say("go", `/start ${w.item.key}`));
    const card = await w.said(new RegExp(`^Start ${w.item.key}`), null);
    await w.receive(act("start", card.content.actions!.find(a => a.label === "Start")!.token));
    const started = await w.said(/^Started .* with Test\./, null);
    expect(started.content.actions?.length).toBeGreaterThan(0);
    const thread = w.ctx.agent.store.threadsForItem(w.project.id, w.item.id)[0]!;
    expect(w.ctx.im.store.bindings().map(b => b.thread_id)).not.toContain(thread.id);
  });

  it("sends the ticket's news to the group as before when the topic cannot be opened", async () => {
    const w = await boot({ open: async () => { throw new ImDeliveryError("no", "permanent"); } });
    w.move("doing");
    await w.said(new RegExp(`^${w.item.key}: Doing$`), null);
    w.move("verifying");
    await w.said(new RegExp(`^${w.item.key}: Doing → Verifying$`), null);
    expect(w.delivered().some(d => d.address.topicId)).toBe(false);
  });

  it("tries a topic that could not open again once another opens in the same group, say after a permission was granted", async () => {
    let refuse = true;
    let n = 0;
    const w = await boot({ open: async () => { if (refuse) throw new ImDeliveryError("Missing Permissions", "permanent"); return { topicId: `granted-${++n}` }; } });
    w.move("doing");
    await w.said(new RegExp(`^${w.item.key}: Doing$`), null);
    refuse = false;
    const next = w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title: "Next one", workType: "coding", status: "todo", by: "human" });
    w.move("doing", next.id);
    await w.said(/^This thread follows /, "granted-1");
    await expect.poll(() => w.log.filter(l => l.kind === "open").map(l => (l as { title: string }).title)).toEqual([
      `${w.item.key} · Doing · Fix the login page`, `${next.key} · Doing · Next one`, `${w.item.key} · Doing · Fix the login page`]);
    await w.said(/^This thread follows /, "granted-2");
  });

  /** The group's route as boot made it, changed, plus any other routes. */
  const routes = (w: Awaited<ReturnType<typeof boot>>, group: Record<string, unknown>, ...more: Record<string, unknown>[]) => {
    const base = { connectionId: "bot", tenantId: "team", projectId: w.project.id, engine: "test", allowedActors: ["owner"], allowGroups: true, groupActivation: "all" };
    w.ctx.settings.set({ ...w.ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
      routes: [{ ...base, id: "group", conversationId: "room", ...group }, ...more.map(r => ({ ...base, ...r }))] }) });
  };
  const opened = (w: Awaited<ReturnType<typeof boot>>, conversationId: string) =>
    w.log.flatMap(l => l.kind === "open" && l.address.conversationId === conversationId ? [l.title] : []);
  const worked = (w: Awaited<ReturnType<typeof boot>>, title: string, status: "doing" | "verifying" | "todo") =>
    w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title, workType: "coding", status, by: "human" });

  it("opens a topic for each ticket already being worked once a group is allowed", async () => {
    const w = await boot({ ticketTopics: false });
    const a = worked(w, "Ship the docs", "doing");
    const b = worked(w, "Fix the footer", "doing");
    const c = worked(w, "Review the API", "verifying");
    worked(w, "Plan the next one", "todo");
    routes(w, { ticketTopics: false }, { id: "work", conversationId: "work" });
    await expect.poll(() => opened(w, "work").sort()).toEqual([
      `${a.key} · Doing · Ship the docs`, `${b.key} · Doing · Fix the footer`, `${c.key} · Verifying · Review the API`].sort());
    await w.said(new RegExp(`^This thread follows ${c.key}:`));
    expect(opened(w, "room")).toEqual([]);
  });

  it("opens them again only after topics were off in between, never twice, and not on a restart", async () => {
    const w = await boot({ ticketTopics: false });
    const a = worked(w, "Ship the docs", "doing");
    await new Promise(r => setTimeout(r, 150));
    expect(opened(w, "room")).toEqual([]);
    routes(w, { ticketTopics: true });
    await expect.poll(() => opened(w, "room")).toEqual([`${a.key} · Doing · Ship the docs`]);
    routes(w, { ticketTopics: false });
    routes(w, { ticketTopics: true });
    // As a binding from before topics would be after the upgrade, or one starting again.
    w.ctx.im.store.run("UPDATE plugin_im_bindings SET topics_backfilled = 0");
    routes(w, { ticketTopics: true, output: "final" });
    await new Promise(r => setTimeout(r, 200));
    expect(opened(w, "room")).toHaveLength(1);
  });

  it("opens at most twenty, the most recently changed; the rest open on their next move", async () => {
    const w = await boot({ ticketTopics: false });
    const all = Array.from({ length: 22 }, (_, i) => worked(w, `Task ${i}`, "doing"));
    routes(w, { ticketTopics: false }, { id: "work", conversationId: "work" });
    await expect.poll(() => opened(w, "work")).toHaveLength(20);
    await new Promise(r => setTimeout(r, 150));
    expect(opened(w, "work")).toHaveLength(20);
    const left = all.filter(i => !opened(w, "work").some(t => t.startsWith(`${i.key} `)));
    expect(left).toHaveLength(2);
    const at = (id: string) => w.ctx.items.get(w.project.id, id)!.updatedAt;
    const oldestOpened = Math.min(...all.filter(i => !left.includes(i)).map(i => at(i.id)));
    expect(Math.max(...left.map(i => at(i.id)))).toBeLessThanOrEqual(oldestOpened);
    w.move("verifying", left[0]!.id);
    await expect.poll(() => opened(w, "work")).toHaveLength(21);
  });

  it("keeps everything at the top level where the platform opens no topics or the route turned them off", async () => {
    for (const opts of [{ topics: false }, { ticketTopics: false }]) {
      const w = await boot(opts);
      w.move("doing");
      await w.said(new RegExp(`^${w.item.key}: Todo → Doing$`), null);
      expect(w.log.some(l => l.kind === "open")).toBe(false);
    }
  });
});
