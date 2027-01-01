/** A conversation from a chat hears the same of the project's memory whoever is in it: a direct one, a group, and a group's guest. What is the person's own only their direct chat hears. */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Context } from "cordis";
import { expect, it, onTestFinished } from "vitest";
import { Agent, promptParts } from "@tomradex/agent";
import { Im, ImSettings } from "@tomradex/im";
import { definePlugin, type ImAdapter, type ImInbound } from "@tomradex/plugin-sdk";
import { Settings } from "@tomradex/settings";
import { personalOf } from "@tomradex/memory";
import { folderStorage, fresh, memoryOutline, mentions, REMEMBERED, sdk, setBrief, setRules, writeDecisions } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const message = (id: string, conversationId: string, actorId: string): ImInbound => ({
  kind: "message", eventId: id, messageId: id, text: "hello", activation: conversationId === "room" ? "mention" : "dm",
  actor: { id: actorId, isBot: false }, address: { tenantId: "team", conversationId }
});

it("hands a direct chat, a group and a group's guest the rules and the brief alike", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tomrade-im-memory-"));
  writeDecisions(dir);
  const ios = new Map<string, Parameters<ImAdapter["open"]>[1]>();
  const adapter: ImAdapter = { id: "test_im", title: "Fake IM",
    capabilities: { edit: true, buttons: true, inboundFiles: false, outboundFiles: false, maxTextLength: 4000, maxFileBytes: 0 },
    async open(id, io) { ios.set(id, io); return { close: () => {}, deliver: async (d) => ({ messageId: d.replaceMessageId ?? d.operationId }) }; } };
  const storage = folderStorage(() => dir);
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json"), locale: "en" }], storage, [Agent, { mediaDir: path.join(dir, "media") }], [Im, { pollMs: 10, retryMs: 10, progressMs: 100, sweepMs: 50 }]] });
  onTestFinished(async () => {
    await expect.poll(() => ctx.agent.activeRuns()).toEqual([]);
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const heard: string[] = [];
  const told: string[][] = [];
  const personal: (string | undefined)[] = [];
  ctx.agent.engine({ id: "test", title: "Test", author: "ai:test", available: async () => ({ ok: true }), async turn(input, io) {
    const { stable, volatile } = promptParts(input, io);
    told.push(mentions([...stable, ...volatile].join("\n")));
    heard.push(memoryOutline(stable.filter((part) => part !== input.personal).join("\n\n")));
    personal.push(input.personal);
    return { stop: "end" };
  } });
  ctx.plugin(sdk(definePlugin({ inject: ["im"], async apply(plugin) { await plugin.im.register(adapter); } }), { id: "test/im", namespace: "test", origin: "extension" }));
  const route = { connectionId: "bot", tenantId: "team", projectId: project.id, engine: "test", allowedActors: ["owner", "guest"] };
  ctx.settings.set({ ...ctx.settings.get(), im: ImSettings.parse({ connections: [{ id: "bot", adapterId: "test_im" }],
    identities: [{ connectionId: "bot", tenantId: "team", actorId: "owner", pairedAt: 1 }],
    routes: [{ ...route, id: "dm", conversationId: "dm" }, { ...route, id: "group", conversationId: "room", allowGroups: true }] }) } as never);
  await expect.poll(() => ios.has("bot")).toBe(true);
  await setRules(ctx, project.id, REMEMBERED.rules);
  await setBrief(ctx, project.id, REMEMBERED.brief);
  await personalOf(ctx).save(null, null, { kind: "rule", text: "Always answer in Chinese.", projects: null });
  for (const [i, [conversation, actor]] of [["dm", "owner"], ["room", "owner"], ["room", "guest"]].entries()) {
    await ios.get("bot")!.receive(message(`m${i}`, conversation!, actor!));
    await expect.poll(() => heard.length, { timeout: 5000 }).toBe(i + 1);
    await expect.poll(() => ctx.agent.activeRuns()).toEqual([]);
  }
  expect(heard[0]).toMatchInlineSnapshot(`
    "· This conversation belongs to the…

    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome

    · This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…

    · Playbooks — methodology for multi-step…
    · - design.create — Explore and…
    · - document.write — Produce or…
    · - media.generate — Generate music,…
    · - task.assist — Prepare, carry…

    Project brief:
    Shop: a storefront for small bakeries.

    ## Stack
    Vue and Vite; run it with \`pnpm dev\`.

    ## Data
    Products come from the supplier feed, never edited here."
  `);
  expect(told).toEqual([["rules", "brief"], ["rules", "brief"], ["rules", "brief"]]);
  expect(heard[1]).toBe(heard[0]);
  expect(heard[2]).toBe(heard[0]);
  expect(personal.map((text) => !!text?.includes("Always answer in Chinese."))).toEqual([true, false, false]);
  // Once a group has heard it, the same conversation gets nothing on the desktop either; nor does work it moves to the background.
  const thread = ctx.agent.store.threads(project.id, null).find((th) => ctx.agent.heard.overheard(project.id, th.id))!;
  ctx.agent.send(project.id, thread.id, { kind: "text", text: "from the desktop" });
  await expect.poll(() => personal.length).toBe(4);
  await expect.poll(() => ctx.agent.activeRuns()).toEqual([]);
  await ctx.agent.toBackground(project.id, thread.id);
  await expect.poll(() => personal.length).toBe(5);
  expect(personal.slice(3)).toEqual([undefined, undefined]);
});
