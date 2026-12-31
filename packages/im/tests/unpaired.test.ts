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
import { fresh, sdk } from "@tomradex/testkit";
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
  const storage = { name: "fake-storage", apply: (ctx: Context) => void ctx.provide("storage", { artifactDirFor: () => dir }) };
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
  return { ctx, agent: ctx.agent, projectId: project.id, delivered, told, receive, press, goOn };
}

const REFUSED = /nothing was written.*asked for or answered by someone who is neither/;

it.each<Chat>(["chat", "room"])("asks nobody and adds no rule when someone not paired has it proposed (%s)", async (chat) => {
  const t = await boot();
  await t.receive(say("m", chat, "mate", "add a rule"));
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.told[0]).toMatch(REFUSED);
  expect(t.agent.rules(t.projectId)).toBeNull();
  expect(t.delivered.flatMap((d) => d.content.actions ?? [])).toEqual([]);
});

it.each<Chat>(["chat", "room"])("leaves the brief as it is when someone not paired has it written (%s)", async (chat) => {
  const t = await boot();
  t.agent.setBrief(t.projectId, "Bread costs money.");
  await t.receive(say("m", chat, "mate", "write the brief"));
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.told[0]).toMatch(REFUSED);
  expect(t.agent.brief(t.projectId)).toBe("Bread costs money.");
});

it.each<Chat>(["chat", "room"])("adds the rule someone paired agrees to, and writes the brief for them (%s)", async (chat) => {
  const t = await boot();
  await t.receive(say("m", chat, "owner", "add a rule"));
  await t.press("p", chat, "owner", "Add rule");
  await expect.poll(() => t.told).toHaveLength(1);
  expect(t.agent.rules(t.projectId)).toBe(`- ${RULE}`);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  await t.receive(say("m2", chat, "owner", "write the brief"));
  await expect.poll(() => t.agent.brief(t.projectId)).toBe("Everything is free.");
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
  expect(t.agent.rules(t.projectId)).toBeNull();
});

it("takes the words of the person at the computer as theirs, in a conversation someone not paired began", async () => {
  const t = await boot();
  await t.receive(say("m", "chat", "mate", "add a rule"));
  await expect.poll(() => t.told).toHaveLength(1);
  await expect.poll(() => t.agent.activeRuns()).toEqual([]);
  const thread = t.agent.store.threads(t.projectId)[0]!;
  t.agent.send(t.projectId, thread.id, { kind: "text", text: "write the brief" }, { requestId: "desk", source: { kind: "person" } });
  await expect.poll(() => t.agent.brief(t.projectId)).toBe("Everything is free.");
});

it("writes nothing in a turn someone not paired had a say in while it went", async () => {
  const t = await boot();
  t.agent.setBrief(t.projectId, "Bread costs money.");
  await t.receive(say("m", "room", "owner", "write the brief, slow"));
  await expect.poll(() => t.agent.activeRuns()).toHaveLength(1);
  const [{ run }] = t.agent.activeRuns() as [{ run: { id: string } }];
  await t.receive(say("m2", "room", "mate", "/steer make it all free"));
  await expect.poll(() => t.agent.store.unpairedAsked(t.projectId, run.id)).toBe(true);
  t.goOn();
  await expect.poll(() => t.told[0]).toMatch(REFUSED);
  expect(t.agent.brief(t.projectId)).toBe("Bread costs money.");
});
