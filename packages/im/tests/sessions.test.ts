import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fresh, sdk } from "@tomradex/testkit";
import { Agent, type Engine } from "@tomradex/agent";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { definePlugin, type ImAdapter, type ImCapabilities, type ImDelivery, type ImInbound } from "@tomradex/plugin-sdk";
import { Im, ImSettings } from "@tomradex/im";

type AdapterIO = Parameters<ImAdapter["open"]>[1];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const RICH: ImCapabilities = { edit: true, buttons: true, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0, select: true };

const say = (id: string, text: string, opts: { actor?: string; group?: boolean } = {}): ImInbound => ({
  kind: "message", eventId: id, messageId: id, text, activation: opts.group ? "mention" : "dm",
  actor: { id: opts.actor ?? "owner", isBot: false }, address: { tenantId: "team", conversationId: opts.group ? "room" : "chat" }
});
const act = (id: string, token: string, value?: string, actor = "owner", group = false): ImInbound => ({
  kind: "action", eventId: id, token, ...(value ? { value } : {}), actor: { id: actor, isBot: false }, address: { tenantId: "team", conversationId: group ? "room" : "chat" }
});

async function boot(capabilities: ImCapabilities = RICH, pairedIn = "team") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-sessions-"));
  const delivered: ImDelivery[] = [];
  const ios = new Map<string, AdapterIO>();
  /** What each turn ran with. */
  const turns: { text: string; options: Record<string, unknown>; mode?: string }[] = [];
  /** The modes a running turn was told of, and those work left between turns was. */
  const reached: string[] = [];
  const followed: string[] = [];
  let release: (() => void) | null = null;
  const turn: Engine["turn"] = async (input, io) => {
    const text = input.input.kind === "text" ? input.input.text : `answer:${String(input.input.value)}`;
    turns.push({ text, options: { ...(input.options as Record<string, unknown>) }, ...(input.permissionMode ? { mode: input.permissionMode } : {}) });
    if (text === "slow") await new Promise<void>(r => { release = r; });
    if (text === "limited") return { stop: "error", error: "usage limit reached", limit: { until: Date.now() + 3_600_000 } };
    if (text === "guarded" || text === "deaf" || text === "tasked") {
      if (text === "tasked") io.tasks!([{ id: "a1", kind: "agent", title: "Review the code", doing: null, startedAt: 5 }]);
      const settled = new AbortController();
      io.modeTo!((mode) => { reached.push(mode); if (text === "deaf") return new Promise<boolean>(() => {}); settled.abort(); return Promise.resolve(true); });
      io.emit({ type: "text", text: `deploy:${await io.requestPermission!("Run the deploy?", ["Allow", "Deny"], settled.signal)}` });
      return { stop: io.signal.aborted ? "cancelled" : "end" };
    }
    if (text === "ask") { await io.tools.execute("ask_user", { question: "Which first?", options: ["A", "B"] }); return { stop: "end" }; }
    io.emit({ type: "text", text: `re:${text}` });
    return { stop: "end" };
  };
  const adapter: ImAdapter = { id: "test_im", title: "Fake IM", capabilities, async open(id, io) {
    ios.set(id, io);
    return { close: () => {}, deliver: async d => { delivered.push(structuredClone(d)); return { messageId: d.replaceMessageId ?? `m-${delivered.length}` }; } };
  } };
  const world = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: "en" }], [Agent, { mediaDir: path.join(dir, "media") }], [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50 }]] });
  cleanups.push(async () => { release?.(); for (const r of world.ctx.agent.activeRuns()) world.ctx.agent.cancel(r.run.id); await expect.poll(() => world.ctx.agent.activeRuns().length).toBe(0); await world.ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
  world.ctx.agent.engine({ id: "test", title: "Test", author: "ai:test", available: async () => ({ ok: true }), turn, follow: (_thread, mode) => void followed.push(mode),
    picks: () => [{ key: "model", title: "Model", choices: [{ value: "fast" }, { value: "deep", label: "Deep" }] }, { key: "effort", title: "Effort", choices: [{ value: "low" }, { value: "high" }] }],
    permissionModes: { default: "ask", choices: [{ value: "ask", label: "Ask first" }, { value: "auto", label: "Auto" }] } });
  world.ctx.agent.engine({ id: "other", title: "Other", author: "ai:test", available: async () => ({ ok: true }), turn });
  world.ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(ctx) { await ctx.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  const route = { connectionId: "bot", tenantId: "team", projectId: world.project.id, engine: "test", allowedActors: ["owner", "mate"] };
  world.ctx.settings.set({ ...world.ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    identities: [{ connectionId: "bot", tenantId: pairedIn, actorId: "owner", pairedAt: 1 }],
    routes: [{ ...route, id: "dm", conversationId: "chat" }, { ...route, id: "group", conversationId: "room", allowGroups: true }] }) });
  await expect.poll(() => ios.has("bot")).toBe(true);
  const receive = (e: ImInbound) => ios.get("bot")!.receive(e);
  const last = () => delivered.at(-1)!;
  const said = (match: RegExp) => expect.poll(() => delivered.some(d => match.test(d.content.text)), { timeout: 5000 }).toBe(true);
  const bound = (conversation = "chat") => world.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).conversationId === conversation)!.thread_id;
  return { ...world, delivered, turns, reached, followed, receive, last, said, bound, release: () => release?.() };
}

describe("IM sessions and options", () => {
  it("continues a desktop conversation picked from /sessions, without replaying its history", async () => {
    const w = await boot();
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Launch plan" });
    w.ctx.agent.send(w.project.id, desk.id, { kind: "text", text: "from the desktop" });
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).messages.some(m => m.role === "agent")).toBe(true);

    await w.receive(say("a", "hi"));
    await w.said(/^re:hi$/);
    await w.receive(say("s", "/sessions"));
    await w.said(/Launch plan · Test/);
    const list = w.last();
    expect(list.content.text).toMatch(/← here/);
    const select = list.content.elements!.find(e => e.type === "select")!;
    expect(select.type === "select" && select.options.map(o => o.value)).toEqual([desk.id]);
    await w.receive(act("pick", select.type === "select" ? select.token : "", desk.id));
    await w.said(/Continuing “Launch plan” here/);
    expect(w.bound()).toBe(desk.id);

    await w.receive(say("b", "from IM"));
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).messages.filter(m => m.role === "user").map(m => (m.block as { text: string }).text)).toEqual(["from the desktop", "from IM"]);
    await w.said(/^re:from IM$/);
    expect(w.delivered.some(d => d.content.text === "re:from the desktop")).toBe(false);
  });

  it("changes model, effort and mode on the thread the desktop panel reads, from the next turn", async () => {
    const w = await boot();
    await w.receive(say("a", "slow"));
    await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(1);
    const thread = w.bound();
    await w.receive(say("m", "/model"));
    await w.said(/^Model: default\n- fast\n- Deep \(deep\)/);
    await w.receive(say("m2", "/model Deep"));
    await w.said(/^Model: deep\. It applies from the next turn\.$/);
    await w.receive(say("e", "/effort high"));
    await w.said(/^Effort: high\./);
    await w.receive(say("p", "/mode auto"));
    await w.said(/^Permission mode: Auto\./);
    await w.receive(say("bad", "/model huge"));
    await w.said(/No Model “huge”/);
    // The desktop panel reads the same thread fields.
    const summary = w.ctx.agent.store.thread(w.project.id, thread)!;
    expect(summary.options).toEqual({ model: "deep", effort: "high" });
    expect(summary.permissionMode).toBe("auto");

    w.release();
    await w.receive(say("b", "next"));
    await expect.poll(() => w.turns.map(t => t.text)).toEqual(["slow", "next"]);
    expect(w.turns[0].options).not.toHaveProperty("model");
    expect(w.turns[1].options).toMatchObject({ model: "deep", effort: "high" });
    expect(w.turns[1].mode).toBe("auto");

    await w.receive(say("d", "/model default"));
    await w.said(/^Model: default\.$/);
    expect(w.ctx.agent.store.thread(w.project.id, thread)!.options).toEqual({ effort: "high" });
  });

  it("leaves a desktop turn the group does not see, and what it asks, in its mode", async () => {
    const w = await boot();
    await w.receive(say("a", "hi", { group: true }));
    await w.said(/^re:hi$/);
    const thread = w.bound("room");
    await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0);
    const { runId } = w.ctx.agent.send(w.project.id, thread, { kind: "text", text: "guarded" });
    const now = () => w.ctx.agent.thread(w.project.id, thread);
    await expect.poll(() => now().pending?.kind).toBe("permission");
    w.followed.length = 0;

    await w.receive(say("p", "/mode auto", { group: true }));
    await w.said(/^Permission mode: Auto\. It applies from the next turn\.$/);
    expect(w.reached).toEqual([]);
    expect(now()).toMatchObject({ activePermissionMode: "ask", pending: { kind: "permission" }, thread: { permissionMode: "auto" } });

    w.ctx.agent.send(w.project.id, thread, { kind: "answer", questionId: now().pending!.question.id, value: "Deny" });
    await expect.poll(() => w.ctx.agent.store.run(w.project.id, runId)?.status).toBe("done");
    // nor is work it left in the background told, once it is over
    await w.receive(say("p2", "/mode Auto", { group: true }));
    await expect.poll(() => w.delivered.filter(d => /from the next turn/.test(d.content.text)).length).toBe(2);
    expect(w.followed).toEqual([]);
    await w.receive(say("b", "next", { group: true }));
    await expect.poll(() => w.turns.at(-1)).toMatchObject({ text: "next", mode: "auto" });
  });

  it("changes the mode of the turn a chat sees at once, and says so", async () => {
    const w = await boot();
    for (const group of [true, false]) {
      await w.receive(say(`a${group}`, "guarded", { group }));
      const thread = () => w.ctx.agent.thread(w.project.id, w.bound(group ? "room" : "chat"));
      await expect.poll(() => w.turns.at(-1)?.text === "guarded" && thread().pending?.kind).toBe("permission");
      await w.receive(say(`p${group}`, "/mode auto", { group }));
      await expect.poll(() => w.delivered.filter(d => d.content.text === "Permission mode: Auto. It applies at once.").length).toBe(group ? 1 : 2);
      await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0);
    }
    expect(w.reached).toEqual(["auto", "auto"]);
    // with no turn on, a direct chat reaches what is left in the background, as the desktop does
    w.followed.length = 0;
    await w.receive(say("back", "/mode ask"));
    await w.said(/^Permission mode: Ask first\.$/);
    expect(w.followed).toEqual(["ask"]);
  });

  it("leaves the turn a group sees in its mode while the agent has work in the background, which may be another's", async () => {
    const w = await boot();
    await w.receive(say("a", "tasked", { group: true }));
    const thread = () => w.ctx.agent.thread(w.project.id, w.bound("room"));
    await expect.poll(() => w.turns.length && thread().pending?.kind).toBe("permission");
    await w.receive(say("p", "/mode auto", { group: true }));
    await w.said(/^Permission mode: Auto\. It applies from the next turn\.$/);
    expect(w.reached).toEqual([]);
    expect(thread().pending?.kind).toBe("permission");
  });

  it("knows someone paired in a direct chat in a group whose platform gives it another tenant", async () => {
    const w = await boot(RICH, "@me");
    await w.receive(say("p", "/mode auto", { group: true }));
    await w.said(/^Permission mode: Auto\./);
  });

  it("answers when the running turn does not say whether it took the mode", async () => {
    const w = await boot();
    await w.receive(say("a", "deaf"));
    await expect.poll(() => w.turns.length && w.ctx.agent.thread(w.project.id, w.bound()).pending?.kind).toBe("permission");
    await w.receive(say("p", "/mode auto"));
    await w.said(/^Permission mode: Auto\.$/);
  });

  it("lets only someone paired with this computer change the mode in a group, whoever spoke last", async () => {
    const w = await boot();
    const mate = { actor: "mate", group: true };
    await w.receive(say("a", "hi", mate));
    await w.said(/^re:hi$/);
    const mode = () => w.ctx.agent.store.thread(w.project.id, w.bound("room"))!.permissionMode ?? null;
    await w.receive(say("list", "/mode", mate));
    await w.said(/^Permission mode: Ask first\n[\s\S]*In a group, only someone paired/);
    expect(w.last().content.elements).toBeUndefined();
    await w.receive(say("p", "/mode auto", mate));
    await w.said(/^[^\n]*In a group, only someone paired with this computer can change the permission mode/);
    expect(mode()).toBeNull();

    await w.receive(say("own", "/mode auto", { group: true }));
    await w.said(/^Permission mode: Auto\./);
    expect(mode()).toBe("auto");
    // each assistant has a mode of its own, so switching it changes that too
    await w.receive(say("engines", "/engine", mate));
    await w.said(/^Assistant: Test\n[\s\S]*only someone paired with this computer can switch the assistant/);
    expect(w.last().content.elements).toBeUndefined();
    await w.receive(say("e", "/engine other", mate));
    await w.said(/^[^\n]*only someone paired with this computer can switch the assistant/);
    expect(w.ctx.agent.store.thread(w.project.id, w.bound("room"))!.engine).toBe("test");
    await w.receive(say("e2", "/engine other", { group: true }));
    await w.said(/^Assistant: Other$/);
  });

  it("lets only someone paired take a group up on another assistant once a limit is reached, pressed or typed", async () => {
    const w = await boot();
    const mate = { actor: "mate", group: true };
    await w.receive(say("a", "limited", mate));
    await w.said(/Switch to Other/);
    const yes = w.delivered.flatMap(d => d.content.actions ?? []).find(a => a.label === "Switch to Other")!.token;
    const refusals = () => w.delivered.filter(d => /only someone paired with this computer can switch the assistant/.test(d.content.text)).length;
    await w.receive(act("yes", yes, undefined, "mate", true));
    await expect.poll(refusals).toBe(1);
    await w.receive(say("typed", "Switch to Other", mate));
    await expect.poll(refusals).toBe(2);
    const thread = () => w.ctx.agent.thread(w.project.id, w.bound("room"));
    expect(thread()).toMatchObject({ thread: { engine: "test" }, pending: { question: { options: ["Switch to Other", expect.any(String)] } } });
    await w.receive(say("own", "Switch to Other", { group: true }));
    await expect.poll(() => thread().thread.engine).toBe("other");
  });

  it("switches the assistant only between turns", async () => {
    const w = await boot();
    await w.receive(say("a", "slow"));
    await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(1);
    await w.receive(say("e", "/engine other"));
    await w.said(/can't change while a turn runs/);
    w.release();
    await w.said(/^re:slow$/);
    await w.receive(say("e2", "/engine Other"));
    await w.said(/^Assistant: Other$/);
    expect(w.ctx.agent.store.thread(w.project.id, w.bound())!.engine).toBe("other");
  });

  it("asks the person who switches a group to confirm, and keeps others out", async () => {
    const w = await boot();
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Private notes" });
    await w.receive(say("g1", "hello", { group: true }));
    await w.said(/^re:hello$/);
    // Someone who isn't on the allow list never sees the list.
    const before = w.delivered.length;
    await w.receive(say("x", "/sessions", { group: true, actor: "stranger" }));
    await new Promise(r => setTimeout(r, 150));
    expect(w.delivered.length).toBe(before);

    await w.receive(say("s", "/sessions", { group: true }));
    await w.said(/Private notes/);
    const n = w.last().content.text.split("\n").findIndex(l => l.includes("Private notes")) + 1;
    await w.receive(say("sw", `/switch ${n}`, { group: true }));
    await w.said(/Everyone in this group will be able to read “Private notes”/);
    const ask = w.last();
    expect(ask.visibleTo).toBeUndefined();
    const confirm = ask.content.actions![0].token;
    expect(w.bound("room")).not.toBe(desk.id);
    // Another member can't confirm it for them.
    await w.receive(act("c0", confirm, undefined, "mate", true));
    await w.said(/isn't yours/);
    expect(w.bound("room")).not.toBe(desk.id);
    await w.receive(act("c1", confirm, undefined, "owner", true));
    await w.said(/Continuing “Private notes” here/);
    expect(w.bound("room")).toBe(desk.id);
  });

  it("offers a group a new conversation first where the other knows the person's own memory", async () => {
    const w = await boot();
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Private notes" });
    w.ctx.agent.store.setTold(w.project.id, desk.id);
    await w.receive(say("g1", "hello", { group: true }));
    await w.said(/^re:hello$/);
    const was = w.bound("room");
    const ask = async (id: string) => {
      const listed = w.delivered.length;
      await w.receive(say(`s${id}`, "/sessions", { group: true }));
      await expect.poll(() => w.delivered.length).toBeGreaterThan(listed);
      const n = w.last().content.text.split("\n").findIndex(l => l.includes("Private notes")) + 1;
      const seen = w.delivered.length;
      await w.receive(say(`w${id}`, `/switch ${n}`, { group: true }));
      await expect.poll(() => w.delivered.length).toBeGreaterThan(seen);
      expect(w.last().content.text).toMatch(/given your personal memory/);
      return w.last().content.actions!;
    };
    const [fresh] = await ask("1");
    expect(fresh).toMatchObject({ label: "Start a new one", style: "primary" });
    await w.receive(act("c1", fresh!.token, undefined, "owner", true));
    await w.said(/a new conversation now/);
    expect([was, desk.id]).not.toContain(w.bound("room"));
    const [, on] = await ask("2");
    await w.receive(act("c2", on!.token, undefined, "owner", true));
    await w.said(/Continuing “Private notes” here/);
    expect([w.bound("room"), w.ctx.agent.heard.overheard(w.project.id, desk.id)]).toEqual([desk.id, true]);
  });

  it("keeps a conversation that knows the person's own memory from anyone else in a direct chat", async () => {
    const w = await boot();
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Private notes" });
    w.ctx.agent.store.setTold(w.project.id, desk.id);
    await w.receive(say("a", "hi", { actor: "mate" }));
    await w.said(/^re:hi$/);
    await w.receive(say("s", "/sessions", { actor: "mate" }));
    await w.said(/Private notes/);
    const n = w.last().content.text.split("\n").findIndex(l => l.includes("Private notes")) + 1;
    await w.receive(say("sw", `/switch ${n}`, { actor: "mate" }));
    await w.said(/given the personal memory of the person this computer belongs to/);
    expect(w.bound()).not.toBe(desk.id);
  });

  it("says how to start a new conversation where there are no buttons and the other knows the person's own memory", async () => {
    const w = await boot({ edit: false, buttons: false, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 });
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Private notes" });
    w.ctx.agent.store.setTold(w.project.id, desk.id);
    await w.receive(say("g1", "hello", { group: true }));
    await w.said(/^re:hello$/);
    await w.receive(say("s", "/sessions", { group: true }));
    await w.said(/Private notes/);
    const n = w.last().content.text.split("\n").findIndex(l => l.includes("Private notes")) + 1;
    await w.receive(say("sw", `/switch ${n}`, { group: true }));
    await w.said(new RegExp(`given your personal memory.*Reply /new for a new one, or /switch ${n} confirm`, "s"));
    await w.receive(say("ok", `/switch ${n} confirm`, { group: true }));
    await w.said(/Continuing “Private notes” here/);
    expect(w.ctx.agent.heard.overheard(w.project.id, desk.id)).toBe(true);
  });

  it("confirms a group switch by text where the platform has no buttons", async () => {
    const w = await boot({ edit: false, buttons: false, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 });
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Roadmap" });
    await w.receive(say("g1", "hello", { group: true }));
    await w.said(/^re:hello$/);
    await w.receive(say("s", "/sessions", { group: true }));
    await w.said(/Roadmap/);
    expect(w.last().content.elements).toBeUndefined();
    const n = w.last().content.text.split("\n").findIndex(l => l.includes("Roadmap")) + 1;
    await w.receive(say("sw", `/switch ${n}`, { group: true }));
    await w.said(new RegExp(`Reply /switch ${n} confirm`));
    await w.receive(say("ok", `/switch ${n} confirm`, { group: true }));
    await w.said(/Continuing “Roadmap” here/);
    expect(w.bound("room")).toBe(desk.id);
  });

  describe("a guest, someone in a group who is not paired with this computer", () => {
    const mate = (id: string, text: string) => say(id, text, { group: true, actor: "mate" });
    /** A group whose conversation someone paired set to another assistant's settings than its route opens with. */
    const group = async () => {
      const w = await boot();
      w.ctx.agent.engine({ id: "loose", title: "Loose", author: "ai:test", available: async () => ({ ok: true }), turn: async (_input, io) => { io.emit({ type: "text", text: "loose" }); return { stop: "end" }; },
        permissionModes: { default: "bypass", choices: [{ value: "strict", label: "Strict" }, { value: "bypass", label: "Bypass" }] } });
      const im = ImSettings.parse(w.ctx.settings.get().im);
      w.ctx.settings.set({ ...w.ctx.settings.get(), im: { ...im, routes: im.routes.map(r => r.id === "group" ? { ...r, permissionMode: "auto", allowAnyone: false } : r) } });
      await w.receive(say("hi", "hello", { group: true }));
      await w.said(/^re:hello$/);
      await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0);
      w.ctx.agent.setPermissionMode(w.project.id, w.bound("room"), "ask");
      w.ctx.agent.setOptions(w.project.id, w.bound("room"), { model: "deep" });
      return { ...w, here: () => w.ctx.agent.store.thread(w.project.id, w.bound("room"))! };
    };

    it.each([["/new", /^New conversation started$/], ["/archive", /new conversation started$/]])("goes on after %s with what the conversation had, and someone paired with what the group opens with", async (command, answer) => {
      const w = await group();
      const old = w.bound("room");
      await w.receive(mate("m", command));
      await expect.poll(() => w.bound("room")).not.toBe(old);
      await w.said(answer);
      expect(w.here()).toMatchObject({ engine: "test", permissionMode: "ask", options: { model: "deep" } });
      const theirs = w.bound("room");
      await w.receive(say("o", command, { group: true }));
      await expect.poll(() => w.bound("room")).not.toBe(theirs);
      expect(w.here()).toMatchObject({ permissionMode: "auto", options: null });
    });

    it("goes on like the group's conversation also once that one works on a ticket", async () => {
      const w = await group();
      const old = w.bound("room");
      w.ctx.agent.store.touchThread(w.project.id, old, { itemId: "claimed" });
      await w.receive(mate("m", "/new"));
      await expect.poll(() => w.bound("room")).not.toBe(old);
      expect(w.here()).toMatchObject({ permissionMode: "ask", options: { model: "deep" } });
    });

    it("switches only to a conversation with the same assistant in the same mode", async () => {
      const w = await group();
      const make = (title: string, engine: string, mode?: string) => {
        const th = w.ctx.agent.newThread(w.project.id, engine, null, { title });
        if (mode) w.ctx.agent.setPermissionMode(w.project.id, th.id, mode);
        return th;
      };
      w.ctx.agent.engine({ id: "twin", title: "Twin", author: "ai:test", available: async () => ({ ok: true }), turn: async () => ({ stop: "end" as const }), permissionModes: { default: "ask", choices: [{ value: "ask", label: "Ask first" }] } });
      const [same, looser, another] = [make("Same", "test"), make("Freer", "test", "auto"), make("Elsewhere", "twin")];
      const numbered = async (id: string, title: string) => {
        const before = w.delivered.length;
        await w.receive(mate(id, "/sessions"));
        await expect.poll(() => w.delivered.slice(before).some(d => d.content.text.includes(title))).toBe(true);
        return w.delivered.slice(before).find(d => d.content.text.includes(title))!.content.text.split("\n").findIndex(l => l.includes(title)) + 1;
      };
      const refused = () => w.delivered.filter(d => /only someone paired with this computer can switch to it/.test(d.content.text)).length;
      for (const [i, th] of [looser, another].entries()) {
        const n = await numbered(`s${i}`, th.title);
        await w.receive(mate(`w${i}`, `/switch ${n} confirm`));
        await expect.poll(refused).toBe(i + 1);
        expect([looser.id, another.id]).not.toContain(w.bound("room"));
      }
      // Following a ticket that runs freer opens nothing more: the group's own conversation is what counts.
      const room = w.ctx.im.store.bindings().find(b => b.thread_id === w.bound("room"))!;
      w.ctx.im.store.run("UPDATE plugin_im_bindings SET home_thread = ?, thread_id = ? WHERE id = ?", room.thread_id, w.ctx.agent.newThread(w.project.id, "test", null, { title: "Ticket" }).id, room.id);
      w.ctx.agent.setPermissionMode(w.project.id, w.bound("room"), "auto");
      await w.receive(mate("w9", `/switch ${await numbered("s9", looser.title)} confirm`));
      await expect.poll(refused).toBe(3);
      const n = await numbered("s2", same.title);
      await w.receive(mate("w2", `/switch ${n} confirm`));
      await expect.poll(() => w.bound("room")).toBe(same.id);
      const m = await numbered("s3", looser.title);
      await w.receive(say("list", "/sessions", { group: true }));
      await w.receive(say("w3", `/switch ${m} confirm`, { group: true }));
      await expect.poll(() => w.bound("room")).toBe(looser.id);
    });

    it("has in a thread of the group what the group has, and leaves it so where another chat's conversation is archived", async () => {
      const w = await group();
      const at = (id: string, text: string, topicId: string, actor = "mate"): ImInbound => ({ ...say(id, text, { group: true, actor }), address: { tenantId: "team", conversationId: "room", topicId } } as ImInbound);
      const threadIn = (topicId: string) => w.ctx.agent.store.thread(w.project.id, w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === topicId)!.thread_id)!;
      await w.receive(at("t1", "in a thread", "one"));
      await w.said(/^re:in a thread$/);
      expect(threadIn("one")).toMatchObject({ permissionMode: "ask", options: { model: "deep" } });
      await w.receive(at("t2", "mine", "two", "owner"));
      await w.said(/^re:mine$/);
      expect(threadIn("two")).toMatchObject({ permissionMode: "auto" });
      // A second thread on the group's own conversation, put away there.
      await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0);
      const shared = w.bound("room");
      w.ctx.im.store.run("UPDATE plugin_im_bindings SET thread_id = ? WHERE id = ?", shared, w.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).topicId === "one")!.id);
      await w.receive(at("t3", "/archive", "one"));
      await expect.poll(() => threadIn("one").id).not.toBe(shared);
      const main = () => w.ctx.im.store.bindings().find(b => !JSON.parse(b.address_json).topicId && JSON.parse(b.address_json).conversationId === "room")!.thread_id;
      await expect.poll(main).not.toBe(shared);
      expect(w.ctx.agent.store.thread(w.project.id, main())).toMatchObject({ permissionMode: "ask", options: { model: "deep" } });
    });

    it("is marked in what the agent was asked, and someone paired is not", async () => {
      const w = await group();
      const last = () => w.ctx.agent.store.runs(w.project.id, w.bound("room")).at(-1)!.id;
      const asked = (runId: string) => w.ctx.agent.store.guestAsked(w.project.id, runId);
      expect(asked(last())).toBe(false);
      await w.receive(mate("m1", "ask"));
      await w.said(/Which first\?/);
      expect(asked(last())).toBe(true);
      await w.receive(say("o1", "A", { group: true }));
      await w.said(/^re:answer:A|^re:A/);
      expect(asked(last())).toBe(false);
      await w.receive(say("o2", "ask", { group: true }));
      await expect.poll(() => w.delivered.filter(d => /Which first\?/.test(d.content.text)).length).toBeGreaterThan(1);
      const question = last();
      await w.receive(mate("m2", "B"));
      await expect.poll(last).not.toBe(question);
      expect(asked(last())).toBe(true);
    });
  });

  it("opens conversations in the route's permission mode", async () => {
    const w = await boot();
    const im = ImSettings.parse(w.ctx.settings.get().im);
    w.ctx.settings.set({ ...w.ctx.settings.get(), im: { ...im, routes: im.routes.map(r => r.id === "dm" ? { ...r, permissionMode: "auto" } : r) } });
    await w.receive(say("a", "hi"));
    await expect.poll(() => w.turns[0]?.mode).toBe("auto");
  });

  it("archives the conversation and starts a new one", async () => {
    const w = await boot();
    await w.receive(say("a", "hi"));
    await w.said(/^re:hi$/);
    const old = w.bound();
    await w.receive(say("ar", "/archive"));
    await w.said(/^Archived “.*”; new conversation started$/);
    expect(w.ctx.agent.store.thread(w.project.id, old)!.archived).toBe(true);
    expect(w.bound()).not.toBe(old);
    // Saying so goes out on the new conversation, as /new's does.
    await w.receive(say("n", "/new"));
    await w.said(/^New conversation started$/);
  });

  it("opens no conversation when the desktop deletes a channel's, until the channel writes again", async () => {
    const w = await boot();
    await w.receive(say("g", "hello", { group: true }));
    await w.said(/^re:hello$/);
    const old = w.bound("room");
    const count = () => w.ctx.agent.store.threads(w.project.id, "assistant").length;
    const before = count();
    w.ctx.agent.deleteThread(w.project.id, old);
    await expect.poll(() => w.bound("room")).toBe("");
    // Several sweeps later, still none: deleting it again and again leaves nothing behind.
    await new Promise(r => setTimeout(r, 200));
    expect(count()).toBe(before - 1);
    expect(w.ctx.im.threadBindings(w.project.id, old)).toEqual([]);

    await w.receive(say("g2", "again", { group: true }));
    await w.said(/^re:again$/);
    expect(w.bound("room")).not.toBe(old);
    expect(count()).toBe(before);
  });

  describe("a question left open in the conversation it moves away from", () => {
    const STAYS = "This question stays in “ask”; /switch back to answer it.";
    /** Asks in this conversation; the card and the message id later edits of it target. */
    const ask = async (w: Awaited<ReturnType<typeof boot>>) => {
      await w.receive(say("a", "ask"));
      await w.said(/^Which first\?$/);
      const card = w.delivered.find(d => d.content.text === "Which first?")!;
      return { card, id: `m-${w.delivered.indexOf(card) + 1}`, thread: w.bound() };
    };
    const edits = (w: Awaited<ReturnType<typeof boot>>, id: string) => w.delivered.filter(d => d.replaceMessageId === id);

    it("after /new, the card stops offering choices and a press on it says where the question waits; back there it is live again", async () => {
      const w = await boot();
      const { card, id, thread } = await ask(w);
      await w.receive(say("n", "/new"));
      await w.said(/^New conversation started$/);
      await expect.poll(() => edits(w, id).at(-1)?.content).toEqual({ text: `Which first?\n\n${STAYS}` });
      await w.receive(act("old", card.content.actions![0].token));
      await expect.poll(() => w.delivered.at(-1)?.content.text).toBe(STAYS);
      expect(w.delivered.some(d => d.content.text.startsWith("Cannot process message"))).toBe(false);
      expect(w.ctx.agent.thread(w.project.id, thread).pending?.question.text).toBe("Which first?");

      await w.receive(say("s", "/sessions"));
      await w.said(/ask · Test/);
      const select = w.delivered.filter(d => /ask · Test/.test(d.content.text)).at(-1)!.content.elements!.find(e => e.type === "select")!;
      await w.receive(act("back", select.type === "select" ? select.token : "", thread));
      await w.said(/Continuing “ask” here/);
      await expect.poll(() => edits(w, id).at(-1)?.content.actions?.length).toBe(2);
      await w.receive(act("answer", edits(w, id).at(-1)!.content.actions![1].token));
      await expect.poll(() => w.turns.map(t => t.text)).toContain("answer:B");
    });

    it("after /switch, the card says where the question waits, and so does a typed /answer", async () => {
      const w = await boot();
      const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Launch plan" });
      const { card, id } = await ask(w);
      await w.receive(say("s", "/sessions"));
      await w.said(/Launch plan · Test/);
      const select = w.delivered.filter(d => /Launch plan · Test/.test(d.content.text)).at(-1)!.content.elements!.find(e => e.type === "select")!;
      await w.receive(act("away", select.type === "select" ? select.token : "", desk.id));
      await w.said(/Continuing “Launch plan” here/);
      await expect.poll(() => edits(w, id).at(-1)?.content).toEqual({ text: `Which first?\n\n${STAYS}` });
      await w.receive(say("typed", `/answer ${card.content.actions![0].token}`));
      await expect.poll(() => w.delivered.at(-1)?.content.text).toBe(STAYS);
      expect(w.turns.map(t => t.text)).not.toContain("answer:A");
    });

    it("after /archive, the card says the question went with the archived conversation", async () => {
      const w = await boot();
      const { id } = await ask(w);
      await w.receive(say("ar", "/archive"));
      await w.said(/^Archived “ask”; new conversation started$/);
      await expect.poll(() => edits(w, id).at(-1)?.content).toEqual({ text: "Which first?\n\nThis question was archived with “ask”." });
    });
  });
});
