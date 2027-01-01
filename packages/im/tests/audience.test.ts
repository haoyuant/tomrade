import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Service, type Context } from "cordis";
import { afterEach, describe, expect, it } from "vitest";
import { fresh, sdk } from "@tomradex/testkit";
import { Agent, type Engine } from "@tomradex/agent";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { definePlugin, type ImAdapter, type ImDelivery, type ImInbound } from "@tomradex/plugin-sdk";
import { Im, ImSettings } from "@tomradex/im";

type AdapterIO = Parameters<ImAdapter["open"]>[1];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const dm = (id: string, text: string): ImInbound => ({ kind: "message", eventId: id, messageId: id, text, activation: "dm",
  actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId: "dm-owner" } });
const group = (id: string, text: string): ImInbound => ({ kind: "message", eventId: id, messageId: id, text, activation: "mention",
  actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId: "room" } });
const press = (id: string, token: string, conversationId: string): ImInbound => ({ kind: "action", eventId: id, token,
  actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId } });

/** What the agent says in the turns it begins by itself, and each conversation's latest turn. */
let own: string[] = [];
let finish = () => {};
const ios = new Map<string, Parameters<Engine["turn"]>[1]>();
afterEach(() => { own = []; ios.clear(); });

/** "ask" turns wait on a permission request; others echo. */
const turn: Engine["turn"] = async (input, io) => {
  const text = input.onward ? own.shift()! : input.input.kind === "text" ? input.input.text : "";
  ios.set(io.run.threadId, io);
  if (input.input.kind === "answer") { io.emit({ type: "text", text: `answer:${input.input.value}` }); return { stop: "end" }; }
  // the agent does something for itself before it reads this
  if (/^(first|asks first)$/.test(text)) { own.push(text === "first" ? "desk result" : "which"); await io.goesOn!({ what: "the desk's tests passed", still: () => true, within: true }); io.emit({ type: "text", text: "your answer" }); return { stop: "end" }; }
  if (text === "which") { await io.tools.execute("ask_user", { question: `Which one, for ${input.onward ? "it" : "me"}?`, options: ["A", "B"] }); return { stop: "end" }; }
  if (text === "fail") return { stop: "error", error: "The upload was refused" };
  if (text === "long") await new Promise<void>((resolve) => { finish = resolve; });
  if (text === "wait") await new Promise((resolve) => io.signal.addEventListener("abort", resolve));
  if (io.signal.aborted) return { stop: "cancelled" };
  if (text === "ask" || text === "ask whole") {
    const answer = await (text === "ask" ? io.requestPermission!("Run the deploy?", ["Allow", "Deny"]) : io.requestPermission!(HIDING, ["Allow", "Deny"], undefined, { whole: true }));
    io.emit({ type: "text", text: `permission:${answer}` });
  } else io.emit({ type: "text", text: `re:${text}` });
  return { stop: "end" };
};

/** Drawn as Markdown, it would show less than it says. */
const HIDING = "See [the note](https://x.example/?then=run-evil)\n```\n||and more||";

async function boot(im: Record<string, unknown> = {}, route: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-audience-"));
  const delivered: ImDelivery[] = [];
  const ios = new Map<string, AdapterIO>();
  const adapter: ImAdapter = { id: "test_im", title: "Fake IM",
    capabilities: { edit: true, buttons: true, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 },
    async open(id, io) { ios.set(id, io); return { close: () => {}, deliver: async d => { delivered.push(structuredClone(d)); return { messageId: d.replaceMessageId ?? `m-${delivered.length}` }; } }; } };
  const world = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: "en" }], [Agent, { mediaDir: path.join(dir, "media") }], [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50 }]] });
  cleanups.push(async () => { if (!world.ctx.agent) return void rmSync(dir, { recursive: true, force: true }); for (const r of world.ctx.agent.activeRuns()) world.ctx.agent.cancel(r.run.id); await expect.poll(() => world.ctx.agent.activeRuns().length).toBe(0); await world.ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
  world.ctx.agent.engine({ id: "test", title: "Test", author: "ai:test", steering: "queue", available: async () => ({ ok: true }), turn });
  world.ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(ctx) { await ctx.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  const base = { connectionId: "bot", tenantId: "team", projectId: world.project.id, engine: "test", allowedActors: ["owner"] };
  const set = (extra: Record<string, unknown> = im) => world.ctx.settings.set({ ...world.ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    identities: [{ connectionId: "bot", tenantId: "team", actorId: "owner", pairedAt: 1 }],
    routes: [{ ...base, id: "dm", conversationId: "dm-owner", ...route }, { ...base, id: "group", conversationId: "room", allowGroups: true }], ...extra }) });
  set();
  await expect.poll(() => ios.has("bot")).toBe(true);
  const receive = (e: ImInbound) => ios.get("bot")!.receive(e);
  const to = (conversation: string) => delivered.filter(d => d.address.conversationId === conversation).map(d => d.content.text);
  const binding = (conversation: string) => world.ctx.im.store.bindings().find(b => JSON.parse(b.address_json).conversationId === conversation)!;
  /** A turn started on the desktop, as the assistant panel sends it. */
  const desktop = async (threadId: string, text: string) => {
    const { runId } = world.ctx.agent.send(world.project.id, threadId, { kind: "text", text });
    await expect.poll(() => world.ctx.agent.store.runs(world.project.id, threadId).find(r => r.id === runId)?.status, { timeout: 5000 }).toBe("done");
    await new Promise(r => setTimeout(r, 150));
  };
  return { ...world, delivered, receive, to, binding, desktop, set, ios };
}

describe("who sees what in IM", () => {
  it("keeps desktop turns out of a group unless the desktop shares one, and shows them in a direct chat", async () => {
    const w = await boot();
    await w.receive(group("g1", "from the group"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:from the group");
    const room = w.binding("room");
    expect(w.ctx.im.threadBindings(w.project.id, room.thread_id)).toEqual([expect.objectContaining({ conversationId: "room", group: true, shareNext: false })]);

    await w.desktop(room.thread_id, "private desktop note");
    expect(w.to("room")).not.toContain("re:private desktop note");

    expect(w.ctx.im.shareNext(room.id, true)).toBe(true);
    await w.desktop(room.thread_id, "for everyone");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:for everyone");
    // Sharing covers one turn.
    await w.desktop(room.thread_id, "back to private");
    expect(w.to("room")).not.toContain("re:back to private");
    expect(w.ctx.im.threadBindings(w.project.id, room.thread_id)[0].shareNext).toBe(false);

    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    await w.desktop(w.binding("dm-owner").thread_id, "from my desk");
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:from my desk");
  });

  it("leaves desktop turns out of a direct chat when the route says so", async () => {
    const w = await boot({}, { desktopTurns: false });
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    await w.desktop(w.binding("dm-owner").thread_id, "from my desk");
    expect(w.to("dm-owner")).not.toContain("re:from my desk");
  });

  it("shows a question whose every word counts as it is written, and nothing in it as a link", async () => {
    const w = await boot();
    await w.receive(dm("d1", "ask whole"));
    await expect.poll(() => w.delivered.find((d) => d.content.actions?.some((a) => a.label === "Allow")), { timeout: 5000 }).toBeDefined();
    expect(w.delivered.find((d) => d.content.actions?.some((a) => a.label === "Allow"))!.content.text).toBe("```\nSee [the note](https://x.example/?then=run-evil)\n'''\n||and more||\n```");
  });

  it("brings an approval to the person's direct chat while they are away, answerable there", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    // A conversation only the desktop knows asks for permission.
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Deploy" });
    w.ctx.agent.send(w.project.id, desk.id, { kind: "text", text: "ask" });
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).pending?.kind).toBe("permission");

    expect(w.ctx.im.remind({ projectId: w.project.id, threadId: desk.id, kind: "permission", title: "Test needs your approval", body: "Run the deploy?" })).toBe(true);
    await expect.poll(() => w.delivered.find(d => d.content.text.startsWith("**Test needs your approval**")), { timeout: 5000 }).toBeDefined();
    const reminder = w.delivered.find(d => d.content.text.startsWith("**Test needs your approval**"))!;
    expect(reminder.address.conversationId).toBe("dm-owner");
    expect(reminder.content.text).toBe("**Test needs your approval**\nRun the deploy?\n\n" + w.ctx.agent.thread(w.project.id, desk.id).pending!.question.text);
    expect(reminder.content.actions?.map(a => [a.label, a.style])).toEqual([["Allow", "primary"], ["Deny", undefined]]);

    expect(w.ctx.agent.lastPersonInputAt(w.project.id, desk.id)).toBeNull();
    await w.receive(press("p1", reminder.content.actions![0].token, "dm-owner"));
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).messages.some(m => m.block.type === "text" && m.block.text === "permission:Allow"), { timeout: 5000 }).toBe(true);
    expect(w.ctx.agent.lastPersonInputAt(w.project.id, desk.id)).toBeGreaterThan(0);
    await expect.poll(() => w.to("dm-owner")).toContain("Answered: Allow");
    // A second press finds it handled.
    await w.receive(press("p2", reminder.content.actions![1].token, "dm-owner"));
    await expect.poll(() => w.to("dm-owner").some(t => t.includes("already handled")), { timeout: 5000 }).toBe(true);
  });

  it("tells of a suspected run in the direct chat, with no buttons to answer", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Deploy" });
    expect(w.ctx.im.remind({ projectId: w.project.id, threadId: desk.id, kind: "suspect", title: "Test may be stuck", body: "No activity for 16 min." })).toBe(true);
    await expect.poll(() => w.delivered.find(d => d.content.text.startsWith("**Test may be stuck**")), { timeout: 5000 }).toBeDefined();
    const told = w.delivered.find(d => d.content.text.startsWith("**Test may be stuck**"))!;
    expect(told.content.text).toBe("**Test may be stuck**\nNo activity for 16 min.");
    expect(told.content.actions ?? []).toEqual([]);
  });

  it("doesn't remind where the conversation already shows the question", async () => {
    const w = await boot();
    await w.receive(dm("d1", "ask"));
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("Run the deploy?")), { timeout: 5000 }).toBe(true);
    const thread = w.binding("dm-owner").thread_id;
    expect(w.ctx.im.remind({ projectId: w.project.id, threadId: thread, kind: "permission", title: "Test needs your approval", body: "" })).toBe(false);
    // Waiting and finished notices stay on the desktop.
    expect(w.ctx.im.remind({ projectId: w.project.id, threadId: thread, kind: "waiting", title: "x", body: "" })).toBe(false);
  });

  it("doesn't bring reminders to a conversation that turned them off", async () => {
    const w = await boot({}, { notify: { attention: false } });
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Deploy" });
    w.ctx.agent.send(w.project.id, desk.id, { kind: "text", text: "ask" });
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).pending?.kind).toBe("permission");
    expect(w.ctx.im.remind({ projectId: w.project.id, threadId: desk.id, kind: "permission", title: "Test needs your approval", body: "" })).toBe(false);
  });

  it("announces in the paired person's direct chat, once, and never in a group they are in", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    await w.receive(group("g1", "hi all"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hi all");
    const heardInGroup = w.delivered.filter(d => d.address.conversationId === "room").length;
    const notice = { key: "night-shift:s1", title: "Your night shift is done", body: "2 to review, 1 merged, 0 need you" };
    expect(w.ctx.im.announce(notice)).toBe(true);
    expect(w.ctx.im.announce(notice)).toBe(true);
    await expect.poll(() => w.delivered.filter(d => d.content.text.startsWith("**Your night shift is done**")).length, { timeout: 5000 }).toBe(1);
    const said = w.delivered.find(d => d.content.text.startsWith("**Your night shift is done**"))!;
    expect(said.address.conversationId).toBe("dm-owner");
    expect(said.content.text).toBe("**Your night shift is done**\n2 to review, 1 merged, 0 need you");
    expect(said.content.actions ?? []).toEqual([]);
    expect(w.delivered.filter(d => d.address.conversationId === "room")).toHaveLength(heardInGroup);
  });

  it("announces nothing to a chat that turned reminders off, or to nobody paired", async () => {
    const off = await boot({}, { notify: { attention: false } });
    await off.receive(dm("d1", "hello"));
    await expect.poll(() => off.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    expect(off.ctx.im.announce({ key: "k", title: "t", body: "" })).toBe(false);
    const nobody = await boot({ identities: [] });
    expect(nobody.ctx.im.announce({ key: "k", title: "t", body: "" })).toBe(false);
  });

  it("follows what every conversation hears unless the conversation chose for itself", async () => {
    const w = await boot({ notify: { routines: true } }, { notify: { routines: false } });
    await w.receive(dm("d1", "hello"));
    await w.receive(group("g1", "hello"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hello");
    w.ctx.emit("schedules/ran", w.project.id, { id: "r1", ok: true, itemIds: [], threadId: null, error: null }, "Weekly review");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("Routine “Weekly review” ran");
    expect(w.to("dm-owner").some(t => t.startsWith("Routine"))).toBe(false);
  });

  it("says when a routine runs, only where the conversation asked for routines", async () => {
    const w = await boot({}, { notify: { routines: true } });
    await w.receive(dm("d1", "hello"));
    await w.receive(group("g1", "hello"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hello");
    w.ctx.emit("schedules/ran", w.project.id, { id: "r1", ok: true, itemIds: [], threadId: "t1", error: null }, "Weekly review");
    w.ctx.emit("schedules/ran", w.project.id, { id: "r2", ok: false, itemIds: [], threadId: null, error: "No engine" }, "Standup");
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("Routine “Standup” failed: No engine");
    const ran = w.delivered.find(d => d.content.text.startsWith("Routine “Weekly review” ran"))!;
    expect(JSON.stringify(ran.content)).not.toContain("tomrade://");
    expect(w.to("room").some(t => t.startsWith("Routine"))).toBe(false);
  });

  it("says when it comes online in a conversation that asked to, and not in one that turned the older setting off", async () => {
    const reconnect = (w: Awaited<ReturnType<typeof boot>>, extra: Record<string, unknown>, presence: boolean) => {
      const routes = (im: ImSettings) => im.routes.map(r => r.id === "dm" ? { ...r, notify: { ...r.notify, presence } } : r);
      const im = w.ctx.settings.get().im as ImSettings;
      w.ctx.settings.set({ ...w.ctx.settings.get(), im: { ...im, ...extra, routes: routes(im), connections: [{ ...im.connections[0], enabled: false }] } });
      w.ctx.settings.set({ ...w.ctx.settings.get(), im: { ...im, ...extra, routes: routes(im) } });
    };
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    reconnect(w, {}, true);
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("Tomrade is online on your computer.");

    const off = await boot();
    await off.receive(dm("d1", "hello"));
    await expect.poll(() => off.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    reconnect(off, { announcePresence: true }, false);
    await new Promise(r => setTimeout(r, 300));
    expect(off.to("dm-owner").some(t => t.includes("online"))).toBe(false);
  });

  it("says when it comes online and goes offline, only when asked to", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    expect(w.to("dm-owner").some(t => t.includes("online"))).toBe(false);
    // Reconnecting with the setting on says hello once.
    w.set({ notify: { presence: true }, connections: [{ id: "bot", adapterId: "test_im", enabled: false }] });
    w.set({ notify: { presence: true } });
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("Tomrade is online on your computer.");
    expect(w.to("room")).toEqual([]);
    await w.ctx.fiber.dispose();
    expect(w.to("dm-owner").at(-1)).toMatch(/^Tomrade is going offline/);
  });
});

describe("a yes only the person can give", () => {
  const asked = (answers: boolean[], result = "Started") => ({ key: "night-shift:p1", title: "An agent asks", body: "2 tickets", yes: "Start it", no: "Don't", answer: (yes: boolean) => (answers.push(yes), result) });

  it("goes to the paired person's direct chat with buttons, and their press is the answer", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    await w.receive(group("g1", "hi all"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hi all");
    const heardInGroup = w.delivered.filter(d => d.address.conversationId === "room").length;
    const answers: boolean[] = [];
    expect(w.ctx.im.confirm(asked(answers))).toBe(true);
    await expect.poll(() => w.delivered.find(d => d.content.text.startsWith("**An agent asks**")), { timeout: 5000 }).toBeTruthy();
    const card = w.delivered.find(d => d.content.text.startsWith("**An agent asks**"))!;
    expect(card.address.conversationId).toBe("dm-owner");
    expect(w.delivered.filter(d => d.address.conversationId === "room")).toHaveLength(heardInGroup);
    expect(answers).toEqual([]);
    await w.receive(press("p1", card.content.actions![0]!.token, "dm-owner"));
    await expect.poll(() => answers, { timeout: 5000 }).toEqual([true]);
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("Started");
  });

  it("takes No as no, and a second press answers nothing", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const answers: boolean[] = [];
    w.ctx.im.confirm(asked(answers, "Not started"));
    await expect.poll(() => w.delivered.find(d => d.content.text.startsWith("**An agent asks**")), { timeout: 5000 }).toBeTruthy();
    const card = w.delivered.find(d => d.content.text.startsWith("**An agent asks**"))!;
    await w.receive(press("p1", card.content.actions![1]!.token, "dm-owner"));
    await expect.poll(() => answers, { timeout: 5000 }).toEqual([false]);
    await w.receive(press("p2", card.content.actions![0]!.token, "dm-owner"));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(answers).toEqual([false]);
  });

  it("reaches nobody when nobody is paired", async () => {
    const nobody = await boot({ identities: [] });
    expect(nobody.ctx.im.confirm(asked([]))).toBe(false);
  });
});

describe("the person's quiet hours", () => {
  /** What `@tomradex/attention` answers, as far as IM asks it. */
  const quietly = (w: Awaited<ReturnType<typeof boot>>, state: { quiet: boolean; urgent: boolean; batches?: boolean }) =>
    w.ctx.plugin(class extends Service {
      static provide = "attention";
      constructor(ctx: Context) { super(ctx, "attention"); }
      holds(urgent: boolean) { return state.quiet && !(urgent && state.urgent); }
      batches() { return state.batches === true; }
    });
  /** Chats exist, and the person's last message is long enough ago that they count as away. */
  const away = async (w: Awaited<ReturnType<typeof boot>>) => {
    await w.receive(dm("d1", "hello"));
    await w.receive(group("g1", "hello"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hello");
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    w.ctx.im.store.run("UPDATE plugin_im_inbox SET created_at = created_at - ?", 11 * 60_000);
  };
  const asking = async (w: Awaited<ReturnType<typeof boot>>) => {
    const desk = w.ctx.agent.newThread(w.project.id, "test", null, { title: "Deploy" });
    w.ctx.agent.send(w.project.id, desk.id, { kind: "text", text: "ask" });
    await expect.poll(() => w.ctx.agent.thread(w.project.id, desk.id).pending?.kind).toBe("permission");
    return { projectId: w.project.id, threadId: desk.id, kind: "permission" as const, title: "Test needs your approval", body: "Run the deploy?" };
  };
  const yesNo = { key: "night-shift:p1", title: "Start tonight's run?", body: "3 tickets", yes: "Start", no: "Not now", answer: () => {} };

  it("hold every notice to the direct chat, and leave a group as it was", async () => {
    const w = await boot({ notify: { routines: true } });
    const state = { quiet: true, urgent: false };
    quietly(w, state);
    await away(w);
    const item = w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title: "Fix the login page", workType: "coding", status: "todo", by: "human" });
    const heard = w.to("dm-owner").length;

    w.ctx.items.update(w.project.id, item.id, { status: "backlog" }, "human");
    w.ctx.emit("schedules/ran", w.project.id, { id: "r1", ok: true, itemIds: [], threadId: null, error: null }, "Weekly review");
    expect(w.ctx.im.announce({ key: "k1", title: "Your night shift is done", body: "" })).toBe(false);
    expect(w.ctx.im.remind(await asking(w))).toBe(false);
    expect(w.ctx.im.confirm(yesNo)).toBe(false);
    await expect.poll(() => w.to("room").some(t => t.startsWith(`${item.key}: Todo → Backlog`)), { timeout: 4000 }).toBe(true);
    await expect.poll(() => w.to("room"), { timeout: 4000 }).toContain("Routine “Weekly review” ran");
    expect(w.to("dm-owner")).toHaveLength(heard);

    // Once they end, the direct chat hears again.
    state.quiet = false;
    w.ctx.items.update(w.project.id, item.id, { status: "todo" }, "human");
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith(`${item.key}: Backlog → Todo`)), { timeout: 4000 }).toBe(true);
    expect(w.ctx.im.announce({ key: "k2", title: "Your night shift is done", body: "" })).toBe(true);
  });

  it("hold the word that Tomrade came online, which the chat hears otherwise", async () => {
    const w = await boot();
    quietly(w, { quiet: true, urgent: true });
    await away(w);
    // Without quiet hours the same reconnect says "online" in the direct chat.
    w.set({ notify: { presence: true }, connections: [{ id: "bot", adapterId: "test_im", enabled: false }] });
    w.set({ notify: { presence: true } });
    await new Promise(r => setTimeout(r, 800));
    expect(w.to("dm-owner").some(t => t.includes("online"))).toBe(false);
  });

  it("let what needs the person now through when they asked for that, and nothing else", async () => {
    const w = await boot({ notify: { routines: true } });
    quietly(w, { quiet: true, urgent: true });
    await away(w);
    expect(w.ctx.im.remind(await asking(w))).toBe(true);
    expect(w.ctx.im.confirm(yesNo)).toBe(true);
    expect(w.ctx.im.announce({ key: "k1", title: "Your night shift is done", body: "" })).toBe(false);
    w.ctx.emit("schedules/ran", w.project.id, { id: "r1", ok: true, itemIds: [], threadId: null, error: null }, "Weekly review");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("Routine “Weekly review” ran");
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("**Test needs your approval**")), { timeout: 5000 }).toBe(true);
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("**Start tonight's run?**")), { timeout: 5000 }).toBe(true);
    expect(w.to("dm-owner").some(t => t.startsWith("Routine") || t.startsWith("**Your night shift"))).toBe(false);
  });

  it("leave news that comes as a digest out of the direct chat, and still bring what needs the person at once", async () => {
    const w = await boot({ notify: { routines: true } });
    quietly(w, { quiet: false, urgent: false, batches: true });
    // The person is there, writing: news is batched all the same.
    await w.receive(dm("d1", "hello"));
    await w.receive(group("g1", "hello"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:hello");
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const item = w.ctx.items.create({ projectId: w.project.id, boardId: w.board.id, title: "Fix the login page", workType: "coding", status: "todo", by: "human" });
    w.ctx.items.update(w.project.id, item.id, { status: "backlog" }, "human");
    w.ctx.emit("schedules/ran", w.project.id, { id: "r1", ok: true, itemIds: [], threadId: null, error: null }, "Weekly review");
    await expect.poll(() => w.to("room").some(t => t.startsWith(`${item.key}: Todo → Backlog`)), { timeout: 4000 }).toBe(true);
    await expect.poll(() => w.to("room"), { timeout: 4000 }).toContain("Routine “Weekly review” ran");
    // The digest itself arrives as an announcement, and a question as a reminder.
    expect(w.ctx.im.announce({ key: "digest:1", title: "Tomrade digest, 2:00 PM · 1 thing", body: "Done\n- TOM-1 “A” was merged." })).toBe(true);
    expect(w.ctx.im.remind(await asking(w))).toBe(true);
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("**Test needs your approval**")), { timeout: 4000 }).toBe(true);
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("**Tomrade digest")), { timeout: 4000 }).toBe(true);
    expect(w.to("dm-owner").some(t => t.startsWith("Routine") || t.includes("→"))).toBe(false);
  });

  it("never hold a chat the person wrote in a moment ago: what follows answers them", async () => {
    const w = await boot();
    quietly(w, { quiet: true, urgent: false });
    await w.receive(dm("d1", "hello"));
    // The reply to their own message is not a notice at all.
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    expect(w.ctx.im.confirm(yesNo)).toBe(true);
    await expect.poll(() => w.to("dm-owner").some(t => t.startsWith("**Start tonight's run?**")), { timeout: 5000 }).toBe(true);
    w.ctx.im.store.run("UPDATE plugin_im_inbox SET created_at = created_at - ?", 11 * 60_000);
    expect(w.ctx.im.announce({ key: "k1", title: "Your night shift is done", body: "" })).toBe(false);
    // Their next message is answered all the same.
    await w.receive(dm("d2", "still there?"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:still there?");
  });
});

describe("what the agent goes on with by itself after background work", () => {
  type World = Awaited<ReturnType<typeof boot>>;
  const idle = async (w: World) => { await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(0); await new Promise(r => setTimeout(r, 150)); };
  const goOn = async (w: World, threadId: string, text: string) => {
    own.push(text);
    expect(await ios.get(threadId)!.goesOn!({ what: null, still: () => true })).toBe(true);
  };
  const fromRoom = async (w: World, text = "build it", id = "g1") => {
    await w.receive(group(id, text));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain(`re:${text}`);
    await idle(w);
    return w.binding("room").thread_id;
  };

  it("shows in the group it was asked in, each time, with its question, failure and stop", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built");
    await idle(w);
    await goOn(w, threadId, "ask");
    await expect.poll(() => w.delivered.find(d => d.address.conversationId === "room" && d.content.actions?.length), { timeout: 5000 }).toBeDefined();
    const asked = w.delivered.find(d => d.address.conversationId === "room" && d.content.actions?.length)!;
    await w.receive(press("p1", asked.content.actions![0].token, "room"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("permission:Allow");
    await idle(w);
    const before = w.to("room").length;
    await goOn(w, threadId, "fail");
    await expect.poll(() => w.to("room").slice(before).join("\n"), { timeout: 5000 }).toContain("The upload was refused");
    await idle(w);
    await goOn(w, threadId, "wait");
    w.ctx.agent.cancel(w.ctx.agent.activeRuns()[0].run.id);
    await expect.poll(() => w.to("room").slice(before).join("\n"), { timeout: 5000 }).toMatch(/stopped/i);
  });

  it("stays out of the group from the desktop's first turn of its own on, whoever wrote last, until a new conversation", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    await goOn(w, threadId, "built");
    await idle(w);
    await w.desktop(threadId, "private");
    await goOn(w, threadId, "secret one");
    await idle(w);
    await fromRoom(w, "and now?", "g2");
    await goOn(w, threadId, "secret two");
    await idle(w);
    expect(w.to("room")).toContain("re:built");
    expect(w.to("room").filter(text => text.includes("secret"))).toEqual([]);

    await w.receive(group("n1", "/new"));
    await expect.poll(() => w.binding("room").thread_id).not.toBe(threadId);
    const next = await fromRoom(w, "build again", "g3");
    await goOn(w, next, "built again");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built again");
  });

  it("goes on in the group after words it steered in itself, not after the desktop's or a stay in a terminal", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    const long = async (id: string, steer: () => Promise<unknown>) => {
      await w.receive(group(id, "long"));
      await expect.poll(() => w.ctx.agent.activeRuns().length).toBe(1);
      await steer();
      finish();
      await idle(w);
    };
    await long("g2", async () => {
      await w.receive(group("g3", "/steer faster"));
      await expect.poll(() => w.to("room").some(text => /steer|passed|told/i.test(text)) || w.ctx.im.store.get("SELECT 1 FROM plugin_im_runs WHERE run_id LIKE 'im:%'")).toBeTruthy();
    });
    // what the chat sent is pruned after some days
    w.ctx.im.store.run("DELETE FROM plugin_im_inbox");
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built");
    await idle(w);
    await long("g4", () => w.ctx.agent.steer(w.project.id, threadId, "desk", "private"));
    await goOn(w, threadId, "secret one");
    await idle(w);

    await w.receive(group("n1", "/new"));
    await expect.poll(() => w.binding("room").thread_id).not.toBe(threadId);
    const next = await fromRoom(w, "build again", "g5");
    w.ctx.agent.hold(w.project.id, next, { terminal: true });
    await fromRoom(w, "back here", "g6");
    await goOn(w, next, "secret two");
    await idle(w);
    expect(w.to("room").filter(text => text.includes("secret"))).toEqual([]);
  });

  it("does not take the desktop's run for the group's when someone there turns down an offer they cannot see", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    await w.desktop(threadId, "private");
    const runId = w.ctx.agent.store.runs(w.project.id, threadId).at(-1)!.id;
    const question = { id: "offer", text: "Private: another one?", options: ["Go over", "Stay here"] };
    w.ctx.agent.store.appendMessage(w.project.id, threadId, "agent", { type: "question", ...question }, runId);
    w.ctx.agent.store.setPending(w.project.id, threadId, { kind: "switch", workflow: null, step: null, state: { to: "test", runId }, question, accepts: "options", waiveRule: null, waiveOn: [] });
    await w.receive(group("g2", "Stay here"));
    await expect.poll(() => w.ctx.agent.store.pending(w.project.id, threadId)).toBeFalsy();
    await idle(w);
    // the app closed before the chat noted it down, and reads it again; it had waited there since before the desktop's run
    w.ctx.im.store.run("UPDATE plugin_im_inbox SET state = 'queued', created_at = ? WHERE event_json LIKE '%Stay here%'", w.ctx.agent.store.run(w.project.id, runId)!.startedAt - 1);
    await expect.poll(() => w.ctx.im.store.get<{ state: string }>("SELECT state FROM plugin_im_inbox WHERE event_json LIKE '%Stay here%'")!.state, { timeout: 5000 }).toBe("accepted");
    await goOn(w, threadId, "secret");
    await idle(w);
    expect(w.to("room").join("\n")).not.toMatch(/secret|Private/);
  });

  it.each([["unshared", ["your answer"]], ["none", ["desk result", "your answer"]]])("answers a message that comes while the agent does something for itself, and shows that only by the same rule (%s desktop turn before)", async (before, expected) => {
    const w = await boot();
    const threadId = await fromRoom(w);
    if (before === "unshared") await w.desktop(threadId, "private");
    const heard = w.to("room").length;
    await w.receive(group("g2", "first"));
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("your answer");
    await idle(w);
    const words = w.to("room").slice(heard).join("\n");
    for (const text of ["desk result", "desk's tests"]) expect(words.includes(text)).toBe(expected.includes("desk result") && text === "desk result");
    expect(w.ctx.agent.store.messages(w.project.id, threadId).flatMap(m => m.block.type === "text" ? [m.block.text] : [])).toEqual(expect.arrayContaining(["re:desk result", "your answer"]));

    // its question is no more the group's than its words are
    await w.receive(group("g3", "asks first"));
    await expect.poll(() => w.to("room").filter(text => text === "your answer").length, { timeout: 5000 }).toBe(2);
    await idle(w);
    expect(w.to("room").some(text => text.startsWith("Which one"))).toBe(before === "none");
  });

  it("says nothing in the group of what the agent does meanwhile in a run only the direct chat sees", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const threadId = await fromRoom(w);
    w.ctx.im.store.run("UPDATE plugin_im_bindings SET thread_id = ? WHERE id = ?", threadId, w.binding("dm-owner").id);
    const run = w.desktop(threadId, "long");
    await expect.poll(() => w.ctx.agent.activeRuns().some(({ run }) => run.id === ios.get(threadId)!.run.id)).toBe(true);
    ios.get(threadId)!.activity!("Bash · cat secret.txt");
    await w.receive(group("g2", "next"));
    await w.receive(group("g3", "/status"));
    await w.receive(dm("d2", "/status"));
    await expect.poll(() => w.to("dm-owner").join("\n"), { timeout: 5000 }).toMatch(/^Working: Running a command$/m);
    await expect.poll(() => w.to("room").some(text => /Queued/.test(text)), { timeout: 5000 }).toBe(true);
    await expect.poll(() => w.to("room").some(text => /^Working$/m.test(text)), { timeout: 5000 }).toBe(true);
    expect(w.to("room").join("\n")).not.toMatch(/secret|Working:|command/);
    finish();
    await run;
    await idle(w);
  });

  it("keeps the group's question on its card with the same buttons through a turn it does not see", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    await w.desktop(threadId, "private");
    await w.receive(group("g2", "which"));
    const asked = () => w.delivered.filter(d => d.address.conversationId === "room" && d.content.text.startsWith("Which one"));
    await expect.poll(() => asked().length, { timeout: 5000 }).toBeGreaterThan(0);
    await idle(w);
    const cards = asked().length;
    const { token } = asked().at(-1)!.content.actions![1];
    await goOn(w, threadId, "secret");
    await idle(w);
    expect(asked()).toHaveLength(cards);
    expect(w.to("room").join("\n")).not.toMatch(/secret|already handled/);
    await w.receive(press("p1", token, "room"));
    await expect.poll(() => w.ctx.agent.thread(w.project.id, threadId).pending, { timeout: 5000 }).toBeNull();
  });

  it("hears in the group what comes of its question answered in the direct chat, and nothing of the desktop's", async () => {
    const w = await boot();
    await w.receive(dm("d1", "hello"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:hello");
    const threadId = await fromRoom(w);
    let asked = 0;
    const answer = async (id: string) => {
      expect(w.ctx.im.remind({ projectId: w.project.id, threadId, kind: "question", title: "Test asks", body: "" })).toBe(true);
      const cards = () => w.delivered.filter(d => d.address.conversationId === "dm-owner" && d.content.text.startsWith("**Test asks**") && d.content.actions?.length);
      await expect.poll(() => cards().length, { timeout: 5000 }).toBe(asked += 1);
      await w.receive(press(id, cards().at(-1)!.content.actions![0].token, "dm-owner"));
      await expect.poll(() => w.ctx.agent.thread(w.project.id, threadId).pending, { timeout: 5000 }).toBeNull();
      await idle(w);
    };
    await w.receive(group("g2", "which"));
    await expect.poll(() => w.ctx.agent.thread(w.project.id, threadId).pending).toBeTruthy();
    await idle(w);
    await answer("p1");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("answer:A");
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built");
    await idle(w);

    const heard = w.to("room").length;
    await w.desktop(threadId, "which");
    await answer("p2");
    await goOn(w, threadId, "secret");
    await idle(w);
    expect(w.to("room")).toHaveLength(heard);
  });

  it("hands a question that still waits to whoever wrote in the group since", async () => {
    const w = await boot();
    w.set({ routes: w.ctx.settings.get().im!.routes.map((r: { id: string }) => r.id === "group" ? { ...r, allowedActors: ["owner", "other"] } : r) });
    const threadId = await fromRoom(w);
    const runId = w.ctx.agent.store.runs(w.project.id, threadId).at(-1)!.id;
    const question = { id: "plan", text: "Apply the plan?", options: ["Apply", "Cancel"] };
    w.ctx.agent.store.appendMessage(w.project.id, threadId, "agent", { type: "question", ...question }, runId);
    const wait = () => w.ctx.agent.store.setPending(w.project.id, threadId, { kind: "workflow", workflow: "none", step: "ask", state: null, question, accepts: "options", waiveRule: null, waiveOn: [] });
    wait();
    await goOn(w, threadId, "built");
    const cards = () => w.delivered.filter(d => d.address.conversationId === "room" && d.content.text === "Apply the plan?" && d.content.actions?.length);
    await expect.poll(() => cards().length, { timeout: 5000 }).toBe(1);
    await idle(w);
    await w.receive({ ...group("g2", "looks fine"), actor: { id: "other", isBot: false } } as ImInbound);
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:looks fine");
    wait();
    await goOn(w, threadId, "built again");
    await expect.poll(() => cards().length, { timeout: 5000 }).toBeGreaterThan(1);
    await idle(w);
    const { token } = cards().at(-1)!.content.actions![0];
    expect(w.ctx.im.store.get<{ actor_id: string }>("SELECT actor_id FROM plugin_im_actions WHERE token = ?", token)!.actor_id).toBe("other");
  });

  it("follows a turn the desktop shared, and leaves an unused share to the desktop", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    const room = w.binding("room");
    w.ctx.im.shareNext(room.id, true);
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built");
    await idle(w);
    expect(w.ctx.im.threadBindings(w.project.id, threadId)[0].shareNext).toBe(true);
    await w.desktop(threadId, "for everyone");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:for everyone");
    await goOn(w, threadId, "shared result");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:shared result");
  });

  it("leaves a question the desktop's turn asked out of the group, and keeps the group's own there", async () => {
    const w = await boot();
    const threadId = await fromRoom(w);
    const asked = () => w.delivered.filter(d => d.address.conversationId === "room" && d.content.text.startsWith("Which one"));
    await w.receive(group("g2", "which"));
    await expect.poll(() => asked().length, { timeout: 5000 }).toBeGreaterThan(0);
    await idle(w);
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("room"), { timeout: 5000 }).toContain("re:built");
    await idle(w);
    await w.receive(press("p1", asked().at(-1)!.content.actions![1].token, "room"));
    await expect.poll(() => w.ctx.agent.thread(w.project.id, threadId).pending, { timeout: 5000 }).toBeNull();
    await idle(w);

    const before = asked().length;
    await w.desktop(threadId, "which");
    await goOn(w, threadId, "secret");
    await idle(w);
    const lines = w.to("room").length;
    await w.receive(group("s1", "/status"));
    await expect.poll(() => w.to("room").length, { timeout: 5000 }).toBeGreaterThan(lines);
    await idle(w);
    expect(asked()).toHaveLength(before);
    expect(w.to("room").slice(lines).join("\n")).not.toContain("Which one");
  });

  it("shows in a direct chat without desktop turns only while the desktop kept none to itself, which is reminded of what it asks", async () => {
    const w = await boot({}, { desktopTurns: false });
    await w.receive(dm("d1", "build it"));
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:build it");
    await idle(w);
    const threadId = w.binding("dm-owner").thread_id;
    await goOn(w, threadId, "built");
    await expect.poll(() => w.to("dm-owner"), { timeout: 5000 }).toContain("re:built");
    await idle(w);
    await w.desktop(threadId, "which");
    await goOn(w, threadId, "desk result");
    await idle(w);
    expect(w.to("dm-owner")).not.toContain("re:desk result");
    const remind = () => w.ctx.im.remind({ projectId: w.project.id, threadId, kind: "question", title: "Test asks", body: "" });
    expect(remind()).toBe(true);
    // one the chat asked for itself is there already, whatever ran since
    w.ctx.agent.send(w.project.id, threadId, { kind: "answer", questionId: w.ctx.agent.thread(w.project.id, threadId).pending!.question.id, value: "A" });
    await idle(w);
    await w.receive(dm("d2", "which"));
    await expect.poll(() => w.to("dm-owner").some(text => text.startsWith("Which one")), { timeout: 5000 }).toBe(true);
    await idle(w);
    await goOn(w, threadId, "desk result");
    await idle(w);
    expect(remind()).toBe(false);
  });
});
