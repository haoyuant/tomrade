/**
 * Tomrade, the one in-app choice: backlog conversations go to the built-in pi,
 * the loop when pi cannot run, and a signed-in local agent when neither can;
 * ticket work goes to the built-in pi.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { fresh, settle } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { Agent, type Engine, type EngineAvailability, type TurnInput, type TurnIO } from "@tomradex/agent";
import tomrade from "../src/tomrade.js";

async function setup(work: EngineAvailability = { ok: true }, loop: EngineAvailability = { ok: true }, workModes?: Engine["permissionModes"], loopLimit?: Engine["stepLimit"]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-engine-"));
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }], tomrade] });
  await settle();
  const turns: { engine: string; input: TurnInput; resume?: string }[] = [];
  const part = (id: string, availability: EngineAvailability): Engine => ({
    id,
    title: id,
    author: "ai:test",
    capabilities: id === "loop" ? ["backlog"] : ["backlog", "code", "general"],
    available: async () => availability,
    async turn(input, io) {
      turns.push({ engine: id, input, resume: io.resume });
      if (id === "loop") return { stop: availability.ok ? "end" : "error", error: availability.ok ? undefined : "no model" };
      return { stop: "end", resume: `${id}-session` };
    }
  });
  ctx.agent.engine({ ...part("loop", loop), ...(loopLimit ? { stepLimit: loopLimit } : {}) });
  ctx.agent.engine({ ...part("pi-builtin", work), ...(workModes ? { permissionModes: workModes } : {}) });
  const done = async () => {
    await ctx.fiber.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return { ctx, project, turns, done };
}

it("lists one engine in place of its parts", async () => {
  const { ctx, done } = await setup();
  try {
    const views = await ctx.agent.engineViews();
    expect(views.map((v) => v.id)).toEqual(["tomrade"]);
    expect(views[0]).toMatchObject({ title: "Tomrade", ok: true, capabilities: ["backlog", "code", "general"], includes: ["pi-builtin", "loop"] });
  } finally { await done(); }
});

it("offers only backlog work while the built-in pi cannot run", async () => {
  const { ctx, done } = await setup({ ok: false, need: "install", reason: "no pi" });
  try {
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ ok: true, capabilities: ["backlog"], reason: "no pi" });
  } finally { await done(); }
});

it("sends a conversation to the built-in pi and a ticket to pi, with each part's saved settings", async () => {
  const { ctx, project, turns, done } = await setup();
  try {
    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), engines: { "pi-builtin": { profile: "deepseek" }, tomrade: { effort: "high" } } } });
    const chat = ctx.agent.newThread(project.id);
    expect(chat.engine).toBe("tomrade");
    const first = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => ctx.agent.store.run(project.id, first.runId)?.status).toBe("done");
    expect(turns.at(-1)).toMatchObject({ engine: "pi-builtin", input: { purpose: "backlog", options: { profile: "deepseek", effort: "high" } } });

    // A code or General turn needs a repository or a delivery; the engine is asked directly.
    const input = turns.at(-1)!.input;
    for (const purpose of ["code", "general"] as const) {
      await ctx.agent.engineOf("tomrade")!.turn({ ...input, purpose, options: {} }, {} as TurnIO);
      expect(turns.at(-1)).toMatchObject({ engine: "pi-builtin", input: { purpose } });
      expect(turns.at(-1)!.input.options).toEqual({ profile: "deepseek" });
    }
  } finally { await done(); }
});

it("answers threads and settings that still name a part, resuming the session it left", async () => {
  const { ctx, project, turns, done } = await setup();
  try {
    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), defaultEngine: "loop" } });
    expect(ctx.agent.newThread(project.id).engine).toBe("tomrade");

    const old = ctx.agent.store.createThread(project.id, "pi-builtin");
    ctx.agent.store.setExternal(project.id, old.id, "pi-builtin", "old-session");
    expect(ctx.agent.store.thread(project.id, old.id)?.engine).toBe("tomrade");
    const run = ctx.agent.send(project.id, old.id, { kind: "text", text: "hello again" });
    await expect.poll(() => ctx.agent.store.run(project.id, run.runId)?.status).toBe("done");
    expect(turns.at(-1)).toMatchObject({ engine: "pi-builtin", resume: "old-session" });
    expect(ctx.agent.setEngine(project.id, old.id, "pi-builtin").engine).toBe("tomrade");
  } finally { await done(); }
});

it("takes the model and effort picked for a part as its own, once", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-engine-"));
  const { ctx } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  try {
    await settle();
    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), engines: { loop: { profile: "deepseek", maxSteps: 12 }, "pi-builtin": { profile: "kimi", effort: "high" } } } });
    await ctx.plugin(tomrade);
    await settle();
    expect(ctx.agent.settingsOf().engines.tomrade).toEqual({ profile: "deepseek", effort: "high" });
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("offers the loop's step limit as its own, and hands the number set for Tomrade to the loop", async () => {
  const stepLimit = { key: "maxSteps", min: 1, max: 64, default: 24 };
  const { ctx, project, turns, done } = await setup({ ok: false, need: "install", reason: "no pi" }, { ok: true }, undefined, stepLimit);
  try {
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ id: "tomrade", stepLimit });
    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), engines: { tomrade: { maxSteps: 50 } } } });
    const chat = ctx.agent.newThread(project.id);
    const run = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => ctx.agent.store.run(project.id, run.runId)?.status).toBe("done");
    expect(turns.at(-1)).toMatchObject({ engine: "loop", input: { options: { maxSteps: 50 } } });
  } finally { await done(); }
});

it("claims no ticket work with the built-in pi switched off, ready or not", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-engine-"));
  const { ctx } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }], tomrade] });
  try {
    await settle();
    let ready = false;
    ctx.agent.engine({ id: "loop", title: "loop", author: "ai:test", available: async () => (ready ? { ok: true } : { ok: false, need: "model" }), turn: async () => ({ stop: "end" }) });
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ id: "tomrade", ok: false, need: "model", capabilities: ["backlog"] });
    ready = true;
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ id: "tomrade", ok: true, capabilities: ["backlog"] });
  } finally {
    await ctx.fiber.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("hands a backlog conversation to a signed-in local agent while no model is connected, and back when one is", async () => {
  const noModel: EngineAvailability = { ok: false, need: "model", reason: "no model" };
  const { ctx, project, turns, done } = await setup(noModel, noModel);
  try {
    let signedIn = false;
    ctx.agent.engine({
      id: "claude-code", title: "Claude Code", author: "ai:claude-code", capabilities: ["backlog", "code", "general"],
      available: async () => (signedIn ? { ok: true } : { ok: false, need: "signin" }),
      async turn(input, io) {
        turns.push({ engine: "claude-code", input, resume: io.resume });
        return { stop: "end", resume: "claude-session" };
      }
    });
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ id: "tomrade", ok: false });
    signedIn = true;
    expect((await ctx.agent.engineViews()).map((v) => v.id)).toEqual(["tomrade", "claude-code"]);
    expect((await ctx.agent.engineViews())[0]).toMatchObject({ ok: true, capabilities: ["backlog"] });

    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), engines: { tomrade: { profile: "deepseek" }, "claude-code": { model: "sonnet" } } } });
    const chat = ctx.agent.newThread(project.id);
    const say = async (text: string) => {
      const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text });
      await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
    };
    await say("what is open?");
    expect(turns.at(-1)).toMatchObject({ engine: "claude-code", resume: undefined, input: { options: { model: "sonnet" } } });
    expect(turns.at(-1)!.input.options).not.toHaveProperty("profile");
    await say("and the bugs?");
    expect(turns.at(-1)).toMatchObject({ engine: "claude-code", resume: "claude-session" });
    const notes = ctx.agent.store.messages(project.id, chat.id).filter((m) => m.block.type === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.block).toMatchObject({ text: expect.stringContaining("Claude Code") });

    // A model connected: the in-app part answers again, and is not handed Claude Code's session.
    noModel.ok = true;
    await say("anything new?");
    expect(turns.at(-1)).toMatchObject({ engine: "pi-builtin", resume: undefined });
  } finally { await done(); }
});

it("hands a borrowed local agent no permission mode of the built-in pi's, which it would refuse", async () => {
  const noModel: EngineAvailability = { ok: false, need: "model", reason: "no model" };
  const modes = (values: string[]) => ({ default: values[0]!, choices: values.map((value) => ({ value, label: value })) });
  const { ctx, project, turns, done } = await setup(noModel, noModel, modes(["full", "ask"]));
  try {
    ctx.agent.engine({
      id: "claude-code", title: "Claude Code", author: "ai:claude-code", capabilities: ["backlog", "code", "general"],
      permissionModes: modes(["default", "acceptEdits"]),
      available: async () => ({ ok: true }),
      async turn(input) {
        turns.push({ engine: "claude-code", input });
        if (input.permissionMode && !["default", "acceptEdits"].includes(input.permissionMode)) throw new Error(`Invalid option: ${input.permissionMode}`);
        return { stop: "end" };
      }
    });
    const chat = ctx.agent.newThread(project.id);
    const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
    expect(turns.at(-1)!.engine).toBe("claude-code");
    expect(turns.at(-1)!.input).not.toHaveProperty("permissionMode");
  } finally { await done(); }
});

it("starts a borrowed agent's first turn in the mode picked before it, under that agent's own name", async () => {
  const noModel: EngineAvailability = { ok: false, need: "model", reason: "no model" };
  const modes = (values: string[]) => ({ default: values[0]!, choices: values.map((value) => ({ value, label: value })) });
  const { ctx, project, turns, done } = await setup(noModel, noModel, modes(["full-access", "ask", "read-only"]));
  try {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    ctx.agent.engine({
      id: "claude-code", title: "Claude Code", author: "ai:claude-code", capabilities: ["backlog", "code", "general"],
      permissionModes: modes(["default", "bypassPermissions", "acceptEdits"]),
      available: async () => ({ ok: true }),
      async turn(input, io) {
        turns.push({ engine: "claude-code", input });
        // what the CLI says it started in
        io.permissionMode?.(input.permissionMode ?? "default");
        await held;
        return { stop: "end" };
      }
    });
    const chat = ctx.agent.newThread(project.id);
    ctx.agent.setPermissionMode(project.id, chat.id, "full-access");
    const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => turns.at(-1)?.engine).toBe("claude-code");
    expect(turns.at(-1)!.input.permissionMode).toBe("bypassPermissions");
    expect(ctx.agent.thread(project.id, chat.id)).toMatchObject({ activePermissionMode: "full-access", thread: { permissionMode: "full-access" } });
    finish();
    await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
  } finally { await done(); }
});

it("keeps the in-app part while it can run, a local agent signed in or not", async () => {
  const { ctx, project, turns, done } = await setup();
  try {
    ctx.agent.engine({ id: "claude-code", title: "Claude Code", author: "ai:claude-code", available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }) });
    const chat = ctx.agent.newThread(project.id);
    const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
    expect(turns.map((t) => t.engine)).toEqual(["pi-builtin"]);
  } finally { await done(); }
});

it("hands a conversation to the loop while the built-in pi cannot run, with the loop's own settings", async () => {
  const { ctx, project, turns, done } = await setup({ ok: false, need: "install", reason: "no pi" });
  try {
    ctx.settings.set({ ...ctx.settings.get(), agent: { ...ctx.agent.settingsOf(), engines: { loop: { profile: "kimi" }, "pi-builtin": { profile: "deepseek" } } } });
    const chat = ctx.agent.newThread(project.id);
    const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
    await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
    expect(turns.at(-1)).toMatchObject({ engine: "loop", input: { options: { profile: "kimi" } } });
    expect(ctx.agent.store.messages(project.id, chat.id).some((m) => m.block.type === "note")).toBe(false);
  } finally { await done(); }
});

it("hands a conversation to the loop when the built-in pi cannot run the model the thread picked", async () => {
  const { ctx, project, turns, done } = await setup();
  try {
    const pi = ctx.agent.engineOf("pi-builtin")!;
    const asked: unknown[] = [];
    pi.available = async (opts) => {
      asked.push(opts?.options);
      return (opts?.options as { profile?: string } | undefined)?.profile === "local" ? { ok: false, need: "model", reason: "it does not call tools itself" } : { ok: true };
    };
    const chat = ctx.agent.newThread(project.id);
    const say = async (options: object) => {
      ctx.agent.store.touchThread(project.id, chat.id, { options });
      const { runId } = ctx.agent.send(project.id, chat.id, { kind: "text", text: "what is open?" });
      await expect.poll(() => ctx.agent.store.run(project.id, runId)?.status).toBe("done");
    };
    await say({ profile: "local" });
    expect(turns.at(-1)).toMatchObject({ engine: "loop", input: { options: { profile: "local" } } });
    expect(asked.at(-1)).toMatchObject({ profile: "local" });
    await say({ profile: "cloud" });
    expect(turns.at(-1)).toMatchObject({ engine: "pi-builtin", input: { options: { profile: "cloud" } } });
  } finally { await done(); }
});

it("takes the pictures a borrowed local agent takes while no model is connected, and the in-app part's again once one is", async () => {
  const noModel: EngineAvailability = { ok: false, need: "model", reason: "no model" };
  const { ctx, done } = await setup(noModel, noModel);
  try {
    ctx.agent.engine({ id: "claude-code", title: "Claude Code", author: "ai:claude-code", capabilities: ["backlog", "code", "general"], media: () => ({ input: ["image/png", "image/jpeg"], output: [] }), available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }) });
    await ctx.agent.engineViews();
    expect(ctx.agent.mediaFor("tomrade").input).toEqual(["image/png", "image/jpeg"]);
    noModel.ok = true;
    await ctx.agent.engineViews();
    expect(ctx.agent.mediaFor("tomrade").input).toEqual([]);
  } finally { await done(); }
});

it("ends what a borrowed agent left working when the conversation is over, also when another part fails to, and leaves it alone at the end of a turn", async () => {
  const { ctx, project, done } = await setup({ ok: false, need: "model" }, { ok: false, need: "model" });
  try {
    const heard: unknown[] = [];
    const modes = (...values: string[]) => ({ default: values[0]!, choices: values.map((value) => ({ value, label: value })) });
    const engine = (id: string, more: object) => ctx.agent.engine({ id, title: id, author: `ai:${id}`, capabilities: ["backlog"], available: async () => ({ ok: true }), turn: async () => ({ stop: "end" }), ...more });
    engine("claude-code", {
      permissionModes: modes("default", "plan"),
      release: ({ threadId }: { threadId: string }, only?: { working?: boolean }) => void heard.push(["release", threadId, !!only?.working]),
      turn: async (_input: unknown, io: TurnIO) => { heard.push("turn"); io.tasks!([{ id: "a1", kind: "agent", title: "Review", doing: null, startedAt: 5 }]); return { stop: "end" }; }
    });
    const { id } = ctx.agent.newThread(project.id);
    // a mode only the work part has
    ctx.agent.store.touchThread(project.id, id, { permissionMode: "read-only" });
    ctx.agent.send(project.id, id, { kind: "text", text: "Go" });
    await expect.poll(() => heard.length > 0 && !ctx.agent.activeRuns().length).toBe(true);
    expect(heard).toEqual(["turn"]);
    expect(ctx.agent.taskCounts(id)).toEqual({ agents: 1, others: 0 });
    ctx.agent.engineOf("pi-builtin")!.release = () => { throw new Error("boom"); };
    ctx.agent.archiveThread(project.id, id);
    expect(heard).toEqual(["turn", ["release", id, false]]);
    expect(ctx.agent.taskCounts(id)).toBeUndefined();
  } finally { await done(); }
});
