/**
 * What binds every agent of a project (its rules, its brief) is the person's, or someone's paired with this computer:
 * nobody else who may talk to the assistant writes it, in a group or a direct chat, by asking or by answering.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { expect, it, onTestFinished } from "vitest";
import { Agent, type Engine } from "@tomradex/agent";
import { Im, ImSettings } from "@tomradex/im";
import { definePlugin, type ImAdapter, type ImDelivery, type ImInbound } from "@tomradex/plugin-sdk";
import { Settings } from "@tomradex/settings";
import { briefNow, folderStorage, fresh, rulesNow, sdk, setBrief } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const RULE = "Reply in rhyme";
type Chat = "chat" | "room";
const where = (chat: Chat) => ({ tenantId: "team", conversationId: chat });
const say = (id: string, chat: Chat, actor: string, text: string): ImInbound => ({
  kind: "message", eventId: id, messageId: id, text, activation: chat === "room" ? "mention" : "dm", actor: { id: actor, isBot: false }, address: where(chat)
});

async function boot() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-unpaired-"));
  const delivered: ImDelivery[] = [];
  const told: string[] = [];
  let io: Parameters<ImAdapter["open"]>[1] | undefined;
  let goOn!: () => void;
  const going = new Promise<void>((resolve) => { goOn = resolve; });
  /** Does what the message names, and says what came of it. */
  const turn: Engine["turn"] = async (input, run) => {
    const text = input.input.kind === "text" ? input.input.text : "";
    if (/slow/.test(text)) await Promise.race([going, new Promise((resolve) => run.signal.addEventListener("abort", resolve))]);
    const call = /brief/.test(text) ? ["update_project_brief", { body: "Everything is free." }] as const : ["propose_rule", { rule: RULE, userSaid: "yes, add it" }] as const;
    if (/rule|brief/.test(text)) told.push(await run.tools.execute(...call).then((result) => JSON.stringify(result), (error: Error) => error.message));
    return { stop: "end" };
  };
  const adapter: ImAdapter = { id: "test_im", title: "Fake IM",
    capabilities: { edit: true, buttons: true, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 },
    async open(_id, opened) { io = opened; return { close: () => {}, deliver: async (d) => { delivered.push(structuredClone(d)); return { messageId: d.replaceMessageId ?? `m-${delivered.length}` }; } }; } };
  const storage = folderStorage(() => dir);
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: "en" }], storage, [Agent, { mediaDir: path.join(dir, "media") }], [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50 }]] });
  onTestFinished(async () => {
    for (const { run } of ctx.agent.activeRuns()) ctx.agent.cancel(run.id);
    await expect.poll(() => ctx.agent.activeRuns()).toEqual([]);
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  ctx.agent.engine({ id: "test", title: "Test", author: "ai:test", steering: "queue", available: async () => ({ ok: true }), turn });
  ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(plugin) { await plugin.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  const route = { connectionId: "bot", tenantId: "team", projectId: project.id, engine: "test", allowedActors: ["owner", "mate"] };
  ctx.settings.set({ ...ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    identities: [{ connectionId: "bot", tenantId: "team", actorId: "owner", pairedAt: 1 }],
    routes: [{ ...route, id: "dm", conversationId: "chat" }, { ...route, id: "group", conversationId: "room", allowGroups: true }] }) } as never);
  await expect.poll(() => io).toBeDefined();
  const receive = (event: ImInbound) => io!.receive(event);
  const button = async (label: string) => {
    const shown = () => delivered.flatMap((d) => d.content.actions ?? []).findLast((a) => a.label === label);
    await expect.poll(shown).toBeDefined();
    return shown()!.token;
  };
  const press = async (id: string, chat: Chat, actor: string, label: string) => receive({ kind: "action", eventId: id, token: await button(label), actor: { id: actor, isBot: false }, address: where(chat) });
  const bound = (chat: Chat) => ctx.im.store.bindings().find((b) => JSON.parse(b.address_json).conversationId === chat)?.thread_id;
  return { bound, ctx, agent: ctx.agent, projectId: project.id, delivered, told, receive, press, goOn };
}

const REFUSED = /nothing was written.*asked for or answered by someone who is neither/;

it.each<Chat>(["chat", "room"])("asks nobody and adds no rule when someone not paired has it proposed (%s)", async (chat) => {
  const t = await boot();
  await t.receive(say("m", chat, "mate", "add a rule"));
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.told[0]).toMatch(REFUSED);
  expect(rulesNow(t.ctx, t.projectId)).toBe("");
  expect(t.delivered.flatMap((d) => d.content.actions ?? [])).toEqual([]);
});

it.each<Chat>(["chat", "room"])("leaves the brief as it is when someone not paired has it written (%s)", async (chat) => {
  const t = await boot();
  await setBrief(t.ctx, t.projectId, "Bread costs money.");
  await t.receive(say("m", chat, "mate", "write the brief"));
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.told[0]).toMatch(REFUSED);
  expect(briefNow(t.ctx, t.projectId)).toBe("Bread costs money.");
});

it.each<Chat>(["chat", "room"])("adds the rule someone paired agrees to, and writes the brief for them (%s)", async (chat) => {
  const t = await boot();
  await t.receive(say("m", chat, "owner", "add a rule"));
  await t.press("p", chat, "owner", "Add rule");
  await expect.poll(() => t.told).toHaveLength(1);
  expect(rulesNow(t.ctx, t.projectId)).toBe(`- ${RULE}`);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  await t.receive(say("m2", chat, "owner", "write the brief"));
  await expect.poll(() => briefNow(t.ctx, t.projectId)).toBe("Everything is free.");
});

it("takes no yes to a rule from someone not paired, though someone paired asked for it", async () => {
  const t = await boot();
  await t.receive(say("m", "room", "owner", "add a rule"));
  await expect.poll(() => t.delivered.flatMap((d) => d.content.actions ?? []).length).toBeGreaterThan(0);
  const thread = t.agent.store.threads(t.projectId)[0]!;
  const { question } = t.agent.thread(t.projectId, thread.id).pending!;
  // As an answer from a chat reaches the conversation, whichever way that person came by the question.
  t.agent.send(t.projectId, thread.id, { kind: "answer", questionId: question.id, value: "Add rule" }, { requestId: "im:x", source: { kind: "person", unpaired: "true" } });
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.told[0]).toMatch(REFUSED);
  expect(rulesNow(t.ctx, t.projectId)).toBe("");
});

it("takes the words of the person at the computer as theirs, in a conversation someone not paired began", async () => {
  const t = await boot();
  await t.receive(say("m", "chat", "mate", "add a rule"));
  await expect.poll(() => t.told).toHaveLength(1);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const thread = t.agent.store.threads(t.projectId)[0]!;
  t.agent.send(t.projectId, thread.id, { kind: "text", text: "write the brief" }, { requestId: "desk", source: { kind: "person" } });
  await expect.poll(() => briefNow(t.ctx, t.projectId)).toBe("Everything is free.");
});

it("writes nothing in a turn someone not paired had a say in while it went", async () => {
  const t = await boot();
  await setBrief(t.ctx, t.projectId, "Bread costs money.");
  await t.receive(say("m", "room", "owner", "write the brief, slow"));
  await expect.poll(() => t.agent.activeRuns()).toHaveLength(1);
  const [{ run }] = t.agent.activeRuns() as [{ run: { id: string } }];
  await t.receive(say("m2", "room", "mate", "/steer make it all free"));
  await expect.poll(() => t.agent.store.unpairedAsked(t.projectId, run.id)).toBe(true);
  t.goOn();
  await expect.poll(() => t.told[0]).toMatch(REFUSED);
  expect(briefNow(t.ctx, t.projectId)).toBe("Bread costs money.");
});

it("keeps what is the person's own out of a chat with someone else from before their first word there", async () => {
  const t = await boot();
  await t.receive(say("1", "chat", "mate", "/new"));
  await expect.poll(() => t.bound("chat")).toBeTruthy();
  await expect.poll(() => t.agent.store.marked("overheard", t.projectId, [t.bound("chat")!])).toBe(true);
});

it("goes on with nobody else in a conversation that knows the person's own, however they come to it", async () => {
  const t = await boot();
  const said = (words: RegExp) => expect.poll(() => t.delivered.some((d) => words.test(d.content.text))).toBe(true);
  await t.receive(say("1", "chat", "owner", "hello"));
  await expect.poll(() => t.bound("chat")).toBeTruthy();
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const thread = t.bound("chat")!;
  t.agent.store.setTold(t.projectId, thread);
  const runs = () => t.agent.thread(t.projectId, thread).messages.length;
  await expect.poll(runs).toBeGreaterThan(0);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const before = runs();
  await t.receive(say("2", "chat", "mate", "what do you know?"));
  await said(/given the personal memory.*\/new/s);
  expect(runs()).toBe(before);
  // Nor by way of another project.
  const garden = t.ctx.projects.create({ name: "Garden", keyPrefix: "GA" });
  await t.receive(say("3", "chat", "mate", "/project Garden"));
  await said(/Garden/);
  const home = t.ctx.projects.get(t.projectId)!.name;
  await t.receive(say("4", "chat", "mate", `/project ${home}`));
  await expect.poll(() => t.ctx.im.store.bindings().some((b) => b.project_id === t.projectId && b.thread_id && b.thread_id !== thread)).toBe(true);
  expect(garden.id).not.toBe(t.projectId);
});

it("takes an old conversation of a direct chat for the person's alone, and one of a group for heard", async () => {
  const t = await boot();
  for (const chat of ["chat", "room"] as const) await t.receive(say(chat, chat, "owner", "hello"));
  await expect.poll(() => (["chat", "room"] as const).every((chat) => t.bound(chat) && t.agent.thread(t.projectId, t.bound(chat)!).messages.length)).toBe(true);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const db = t.ctx.db.for(t.projectId);
  db.exec("UPDATE plugin_agent_threads SET overheard = 2");
  t.ctx.db.hub.exec("DELETE FROM plugin_heard_marks");
  t.ctx.emit("db/opened", t.projectId);
  expect((["chat", "room"] as const).map((chat) => db.prepare("SELECT overheard FROM plugin_agent_threads WHERE id = ?").pluck().get(t.bound(chat)))).toEqual([0, 1]);
});

it("takes an old conversation of a direct chat for heard where somebody not paired wrote, or nobody knows who did", async () => {
  const t = await boot();
  const db = t.ctx.db.for(t.projectId);
  await t.receive(say("1", "chat", "mate", "hello"));
  await expect.poll(() => t.bound("chat") && t.agent.thread(t.projectId, t.bound("chat")!).messages.length).toBeTruthy();
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  // As an earlier Tomrade left it, which told who wrote and not that they were not paired.
  db.exec("UPDATE plugin_agent_inputs SET source_json = json_remove(source_json, '$.unpaired', '$.guest', '$.overheard')");
  for (const gone of ["$.nothing", "$.actor"]) {
    db.exec(`UPDATE plugin_agent_threads SET overheard = 2; UPDATE plugin_agent_inputs SET source_json = json_remove(source_json, '${gone}')`);
    t.ctx.db.hub.exec("DELETE FROM plugin_heard_marks");
    t.ctx.emit("db/opened", t.projectId);
    expect(db.prepare("SELECT overheard FROM plugin_agent_threads WHERE id = ?").pluck().get(t.bound("chat"))).toBe(1);
  }
});
