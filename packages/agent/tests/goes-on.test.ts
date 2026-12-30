/** An agent that goes on by itself once its turn is over (a command it left in the background finished) is heard as a run. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { fresh } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { Settings } from "@tomradex/settings";
import { Agent, type TurnInput, type TurnIO } from "@tomradex/agent";

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-goes-on-"));
  const { ctx, project } = await fresh({ plugins: [Tools, [Settings, { path: path.join(root, "settings.json") }], [Agent, { mediaDir: path.join(root, "media") }]] });
  const turns: TurnInput[] = [];
  const released: string[] = [];
  let io!: TurnIO;
  let hold: Promise<void> | undefined;
  const engine = (id: string) => ctx.agent.engine({
    id, title: id === "coder" ? "Coder" : "Other", author: `ai:${id}`,
    available: async () => ({ ok: true }),
    release: ({ threadId }) => void released.push(threadId),
    async turn(input, given) {
      turns.push(input);
      io = given;
      given.emit({ type: "text", text: input.onward ? "Uploaded." : "Waiting for the tests." });
      await hold;
      return given.signal.aborted ? { stop: "cancelled" } : { stop: "end" };
    }
  });
  engine("coder"); engine("other");
  const thread = ctx.agent.newThread(project.id, "coder");
  const idle = () => expect.poll(() => ctx.agent.activeRuns().length).toBe(0);
  const send = async (text = "Release it") => { const { runId } = ctx.agent.send(project.id, thread.id, { kind: "text", text }); await expect.poll(() => turns.length).toBeGreaterThan(0); return runId; };
  return {
    ctx, project, thread, turns, released, idle, send,
    goesOn: (what: string | null = null, still = () => true) => io.goesOn!({ what, still }),
    holding: (until: Promise<void> | undefined) => { hold = until; },
    said: () => ctx.agent.store.messages(project.id, thread.id).map((m) => [m.role, "text" in m.block ? m.block.text : m.block.type]),
    done: async () => { await ctx.fiber.dispose(); fs.rmSync(root, { recursive: true, force: true }); }
  };
}

it("opens a run that says what set the agent going, and leaves a question to the person waiting", async () => {
  const t = await setup();
  try {
    await t.send();
    await t.idle();
    t.ctx.agent.store.setPending(t.project.id, t.thread.id, { kind: "ask", workflow: null, step: null, state: null, question: { id: "q", text: "Which one?", options: ["A", "B"] }, accepts: "text", waiveRule: null, waiveOn: [] });
    expect(await t.goesOn("the tests passed")).toBe(true);
    await t.idle();
    expect(t.turns.map((turn) => !!turn.onward)).toEqual([false, true]);
    expect(t.said()).toEqual([["user", "Release it"], ["agent", "Waiting for the tests."], ["system", "A background task is over, and Coder goes on: the tests passed"], ["agent", "Uploaded."]]);
    expect(t.ctx.agent.store.pending(t.project.id, t.thread.id)?.question.id).toBe("q");
  } finally { await t.done(); }
});

it("waits for the turn before to settle, and opens nothing once another turn listens", async () => {
  const t = await setup();
  try {
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    await t.send();
    let still = true;
    const waits = t.goesOn(null, () => still);
    const goes = t.goesOn();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(t.turns).toHaveLength(1);
    still = false;
    expect(await waits).toBe(true);
    expect(t.turns).toHaveLength(1);
    t.holding(undefined);
    release();
    expect(await goes).toBe(true);
    await t.idle();
    expect(t.turns).toHaveLength(2);
  } finally { await t.done(); }
});

it("refuses where the person stopped the work, a plugin holds the conversation, it is archived or on another engine", async () => {
  const t = await setup();
  try {
    let release!: () => void;
    t.holding(new Promise((resolve) => { release = resolve; }));
    const runId = await t.send();
    t.ctx.agent.cancel(runId);
    release();
    await t.idle();
    expect(await t.goesOn()).toBe(false);

    t.holding(undefined);
    await t.send("Go on then");
    await t.idle();
    const off = t.ctx.on("agent/before-send", () => "in a terminal");
    expect(await t.goesOn()).toBe(false);
    off();
    expect(await t.goesOn()).toBe(true);
    await t.idle();
    t.ctx.agent.setEngine(t.project.id, t.thread.id, "other");
    expect(await t.goesOn()).toBe(false);
    t.ctx.agent.setEngine(t.project.id, t.thread.id, "coder");
    t.ctx.agent.archiveThread(t.project.id, t.thread.id);
    expect(await t.goesOn()).toBe(false);
  } finally { await t.done(); }
});

it("closes the agent's process when the conversation is archived, deleted or handed to another engine", async () => {
  const t = await setup();
  try {
    const { agent } = t.ctx;
    agent.setEngine(t.project.id, t.thread.id, "coder");
    expect(t.released).toEqual([]);
    agent.setEngine(t.project.id, t.thread.id, "other");
    agent.archiveThread(t.project.id, t.thread.id);
    agent.deleteThread(t.project.id, t.thread.id);
    expect(t.released).toEqual([t.thread.id, t.thread.id, t.thread.id]);
  } finally { await t.done(); }
});
