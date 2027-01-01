import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fresh, sdk } from "@tomradex/testkit";
import { Agent, type Engine } from "@tomradex/agent";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { definePlugin, type ImAdapter, type ImDelivery, type ImInbound } from "@tomradex/plugin-sdk";
import { Im, ImSettings } from "@tomradex/im";

type AdapterIO = Parameters<ImAdapter["open"]>[1];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const message = (id: string, text: string, extra: Partial<ImInbound & { kind: "message" }> = {}): ImInbound => ({
  kind: "message", eventId: id, messageId: id, text, activation: "dm",
  actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId: "chat" }, ...extra
});

/** A turn that works until released, reading steers as it goes, and answers with what it was told. */
function gated() {
  let release: () => void = () => {};
  const steered: string[] = [];
  const engine = (steers: boolean, available: Engine["available"] = async () => ({ ok: true })): Parameters<Agent["engine"]>[0] => ({
    id: "gated", title: "Gated", author: "ai:test", available, steers,
    turn: (async (input, io) => {
      const text = input.input.kind === "text" ? input.input.text : "";
      // Says nothing at all until released, like an engine waiting on a sign-in.
      // The agent does something for itself first, and is as silent then.
      if (text.startsWith("hush after")) await io.goesOn!({ what: null, still: () => true, within: true });
      if (input.onward) { await new Promise(r => setTimeout(r, 30)); return { stop: "end" }; }
      if (text.startsWith("hush")) await new Promise<void>(r => { release = r; });
      if (text.startsWith("long")) {
        let done = false;
        const gate = new Promise<void>(r => { release = () => { done = true; r(); }; });
        while (!done) {
          io.activity?.("reading the backlog");
          steered.push(...(io.takeSteers?.() ?? []));
          await Promise.race([gate, new Promise(r => setTimeout(r, 30))]);
        }
      }
      io.emit({ type: "text", text: `done:${text}` });
      return { stop: "end" };
    }) as Engine["turn"]
  });
  return { engine, steered, release: () => release() };
}

async function boot(opts: { edit?: boolean; steers?: boolean; locale?: "en" | "zh"; available?: Engine["available"]; stallMs?: number } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-running-"));
  const delivered: (ImDelivery & { messageId: string })[] = [];
  const ios = new Map<string, AdapterIO>();
  const adapter: ImAdapter = {
    id: "test_im", title: "Fake IM",
    capabilities: { edit: opts.edit ?? true, buttons: false, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 },
    async open(id, io) {
      ios.set(id, io);
      return { deliver: async d => { const messageId = d.replaceMessageId ?? `m-${delivered.length + 1}`; delivered.push({ ...structuredClone(d), messageId }); return { messageId }; }, close: () => {} };
    }
  };
  const world = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: opts.locale ?? "en" }], [Agent, { mediaDir: path.join(dir, "media") }], [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50, ...(opts.stallMs ? { stallMs: opts.stallMs } : {}) }]] });
  cleanups.push(async () => { for (const r of world.ctx.agent.activeRuns()) world.ctx.agent.cancel(r.run.id); await expect.poll(() => world.ctx.agent.activeRuns().length).toBe(0); await world.ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const g = gated();
  world.ctx.agent.engine(g.engine(opts.steers ?? true, opts.available));
  world.ctx.agent.engine({ id: "spare", title: "Spare", author: "ai:test", available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }) });
  world.ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(ctx) { await ctx.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  world.ctx.settings.set({ ...world.ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    routes: [{ id: "route", connectionId: "bot", tenantId: "team", conversationId: "chat", projectId: world.project.id, engine: "gated", allowedActors: ["owner", "mate"] }] }) });
  await expect.poll(() => ios.has("bot")).toBe(true);
  const receive = (e: ImInbound) => ios.get("bot")!.receive(e);
  const said = (text: string | RegExp) => delivered.some(d => typeof text === "string" ? d.content.text === text : text.test(d.content.text));
  const userTexts = () => world.ctx.agent.store.threads(world.project.id).flatMap(th =>
    world.ctx.agent.thread(world.project.id, th.id).messages.filter(m => m.role === "user" && m.block.type === "text").map(m => (m.block as { text: string }).text));
  const running = () => expect.poll(() => world.ctx.agent.activeRuns().length).toBe(1);
  /** The latest text of the message an operation id prefix was sent as. */
  const latest = (prefix: string) => delivered.filter(d => d.operationId.startsWith(prefix)).at(-1)?.content.text;
  return { ...world, ...g, delivered, receive, said, userTexts, running, latest };
}

describe("IM while a turn runs", () => {
  it("acknowledges queued messages with their place, keeps it current, and runs them in order", async () => {
    const w = await boot();
    await w.receive(message("a", "long job"));
    await w.running();
    await w.receive(message("b", "second"));
    await w.receive(message("c", "third"));
    await expect.poll(() => w.latest("queued:")).toBeDefined();
    await expect.poll(() => w.delivered.filter(d => d.operationId.startsWith("queued:")).map(d => d.content.text))
      .toEqual(expect.arrayContaining([expect.stringMatching(/^Queued \(1 in line\)/), expect.stringMatching(/^Queued \(2 in line\)/)]));
    await w.receive(message("q", "/queue"));
    await expect.poll(() => w.said("1. second\n2. third")).toBe(true);
    await w.receive(message("s", "/status"));
    await expect.poll(() => w.said(`Project: ${w.project.name}\nWorking: reading the backlog\n2 waiting`)).toBe(true);

    w.release();
    await expect.poll(() => w.userTexts()).toEqual(["long job", "second", "third"]);
    // The receipt of the message that ran says so in place.
    await expect.poll(() => w.delivered.some(d => d.content.text === "Running now" && d.replaceMessageId)).toBe(true);
    await expect.poll(() => w.said("done:third")).toBe(true);
  });

  it("queues what comes while another conversation is at work in the same folder", async () => {
    const w = await boot();
    await w.receive(message("a", "first"));
    await expect.poll(() => w.said("done:first")).toBe(true);
    const beside = vi.spyOn(w.ctx.agent, "busyBeside").mockReturnValue(true);
    await w.receive(message("b", "second"));
    await expect.poll(() => w.latest("queued:")).toMatch(/^Queued \(1 in line\)/);
    expect(w.userTexts()).toEqual(["first"]);
    beside.mockReturnValue(false);
    await expect.poll(() => w.said("done:second")).toBe(true);
  });

  it("says a receipt once where the platform can't edit", async () => {
    const w = await boot({ edit: false });
    await w.receive(message("a", "long job"));
    await w.running();
    await w.receive(message("b", "second"));
    await w.receive(message("c", "third"));
    await expect.poll(() => w.delivered.filter(d => d.operationId.startsWith("queued:")).length).toBe(2);
    // "third" moves up a place once "second" is withdrawn; a non-editing chat isn't told again.
    await w.receive(message("u", "/unqueue 1"));
    await expect.poll(() => w.said("Withdrawn: second")).toBe(true);
    await new Promise(r => setTimeout(r, 150));
    expect(w.delivered.filter(d => d.operationId.startsWith("queued:"))).toHaveLength(2);
    w.release();
    await expect.poll(() => w.userTexts()).toEqual(["long job", "third"]);
  });

  it("ends at once, saying why and what to do, when the engine cannot start; later messages do the same instead of queueing", async () => {
    const w = await boot({ locale: "zh", available: async () => ({ ok: false, reason: "Authentication required", need: "sign-in" }) });
    await w.receive(message("a", "hello"));
    await expect.poll(() => w.said("Gated 需要先在电脑上登录（Authentication required）。\n发 /engine spare 换一个引擎，或者在电脑上处理好后再发。")).toBe(true);
    await w.receive(message("b", "again"));
    await expect.poll(() => w.delivered.filter(d => d.operationId.startsWith("unready:")).length).toBe(2);
    expect(w.delivered.some(d => d.operationId.startsWith("queued:"))).toBe(false);
    expect(w.ctx.agent.store.threads(w.project.id).flatMap(th => w.ctx.agent.store.runs(w.project.id, th.id))).toHaveLength(0);
  });

  it("says once when a turn has shown nothing for a while, what it waits on and how to end it, and tells messages queued behind it", async () => {
    const w = await boot({ stallMs: 150 });
    await w.receive(message("a", "hush"));
    await w.running();
    await expect.poll(() => w.said(/^Gated hasn't answered yet \(started just now\)\. It may need signing in on the computer, or be stuck\.\nSend \/stop to end this turn, then \/engine spare to switch\.$/)).toBe(true);
    await w.receive(message("b", "second"));
    await expect.poll(() => w.latest("queued:")).toBe("Queued (1 in line); it runs after the current turn. /queue lists, /unqueue 1 withdraws.\nThe turn ahead has been quiet for a while; /stop ends it.");
    await new Promise(r => setTimeout(r, 300));
    expect(w.delivered.filter(d => d.operationId.startsWith("stalled:"))).toHaveLength(1);
    w.release();
    await expect.poll(() => w.said("done:second")).toBe(true);
  });

  it("says so too of a turn that waited for something the agent did for itself first", async () => {
    const w = await boot({ stallMs: 150 });
    await w.receive(message("a", "hush after"));
    await expect.poll(() => w.said(/^Gated hasn't answered yet/), { timeout: 4000 }).toBe(true);
    w.release();
    await expect.poll(() => w.said("done:hush after")).toBe(true);
  });

  it("steers the running turn with /steer and with a reply to its progress message", async () => {
    const w = await boot();
    await w.receive(message("a", "long job"));
    await w.running();
    await w.receive(message("s1", "/steer focus on bugs"));
    await expect.poll(() => w.steered).toEqual(["focus on bugs"]);
    await expect.poll(() => w.said("Sent into the current turn")).toBe(true);

    await expect.poll(() => w.delivered.find(d => d.content.text === "reading the backlog")).toBeDefined();
    const progress = w.delivered.find(d => d.content.text === "reading the backlog")!;
    await w.receive(message("s2", "only open ones", { replyTo: progress.messageId }));
    await expect.poll(() => w.steered).toEqual(["focus on bugs", "only open ones"]);

    w.release();
    await expect.poll(() => w.said("done:long job")).toBe(true);
    // Steers belong to the turn they reached; nothing was queued for another.
    expect(w.ctx.agent.store.threads(w.project.id).flatMap(th => w.ctx.agent.store.runs(w.project.id, th.id))).toHaveLength(1);
  });

  it("queues a steer the assistant can't take, and says so", async () => {
    const w = await boot({ steers: false, locale: "zh" });
    await w.receive(message("a", "long job"));
    await w.running();
    await w.receive(message("s", "/steer focus on bugs"));
    await expect.poll(() => w.said("当前助手不支持运行中插话，已改为排队，本轮结束后执行。")).toBe(true);
    expect(w.steered).toEqual([]);
    w.release();
    await expect.poll(() => w.userTexts()).toEqual(["long job", "focus on bugs"]);
  });

  it("never runs a queued message its sender withdrew on the platform, and doesn't rerun edits", async () => {
    const w = await boot();
    await w.receive(message("a", "long job"));
    await w.running();
    await w.receive(message("b", "never mind this"));
    await expect.poll(() => w.latest("queued:")).toMatch(/^Queued/);
    // Someone else can't withdraw it.
    await w.receive({ kind: "retract", eventId: "r0", messageId: "b", actor: { id: "mate", isBot: false }, address: { tenantId: "team", conversationId: "chat" } });
    await w.receive({ kind: "retract", eventId: "r1", messageId: "b", actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId: "chat" } });
    await expect.poll(() => w.latest("queued:")).toBe("Withdrawn; it won't run.");
    await w.receive({ kind: "edit", eventId: "e1", messageId: "a", actor: { id: "owner", isBot: false }, address: { tenantId: "team", conversationId: "chat" } });
    await expect.poll(() => w.said(/^Edits don't rerun a message/)).toBe(true);
    w.release();
    await expect.poll(() => w.said("done:long job")).toBe(true);
    await new Promise(r => setTimeout(r, 200));
    expect(w.userTexts()).toEqual(["long job"]);
  });

  it("lists the commands it takes, the project and the assistant, in the desktop's language", async () => {
    for (const locale of ["en", "zh"] as const) {
      const w = await boot({ locale });
      await w.receive(message("h", "/help"));
      await expect.poll(() => w.delivered.length).toBeGreaterThan(0);
      const text = w.delivered[0].content.text;
      for (const command of ["/stop", "/status", "/new", "/answer", "/steer", "/queue", "/unqueue", "/help"]) expect(text).toContain(command);
      expect(text).toContain(locale === "en" ? "Assistant: Gated" : "助手：Gated");
      expect(text).toContain(locale === "en" ? "Project: " : "项目：");
    }
  });
});

it("does not go over a conversation again for each step of a subagent", async () => {
  const w = await boot();
  const [im, thread] = [w.ctx.im as unknown as { dirty: Set<string> }, w.ctx.agent.newThread(w.project.id, "gated")];
  im.dirty.clear();
  w.ctx.emit("agent/event", thread.id, { type: "tasks", tasks: [], changed: true });
  expect(im.dirty.has(thread.id)).toBe(false);
  w.ctx.emit("agent/event", thread.id, { type: "pending", pending: null });
  expect(im.dirty.has(thread.id)).toBe(true);
});
