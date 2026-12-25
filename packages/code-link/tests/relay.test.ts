/**
 * What the person says to a ticket's session from another conversation reaches
 * it once, wherever it runs: in its turn, as its next message, in the answer to
 * its own hooks, or typed — only where nothing the person typed is in the way.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Agent, type Engine, type TurnIO } from "@tomradex/agent";
import { CodeLinkStore, MIGRATIONS, Relay, Sessions, TABLES } from "@tomradex/code-link";
import { CODE_WORDS } from "../src/words.js";
import { inputBoxOnScreen } from "@tomradex/code-link/prompt";
import { Settings } from "@tomradex/settings";
import { disposeFresh, fresh } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-relay-"));
afterAll(async () => {
  await disposeFresh();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Claude Code 2.1.358's input box as herdr reads it with styling (2026-12-25), what is in it between two rules. */
const RULE = `\x1b[0m\x1b[38;2;136;136;136m${"─".repeat(60)}\x1b[0m\r`;
const FOOT = "  \x1b[0m\x1b[2m\x1b[38;2;168;168;168mme@example.com\x1b[0m\x1b[38;2;168;168;168m \x1b[0m\x1b[38;5;5mOpus\x1b[0m\r\n  \x1b[0m\x1b[38;2;255;193;7m⏵⏵ auto mode on\x1b[0m\x1b[38;2;168;168;168m (shift+tab to cycle)\x1b[0m";
const box = (...lines: string[]) => ["  some answer\r", RULE, ...lines.map((l) => `${l}\r`), RULE, FOOT].join("\n");

describe("Claude Code's input box on a pane's screen", () => {
  it("is empty with nothing in it, or only words drawn dim", () => {
    expect(inputBoxOnScreen(box("\x1b[0m\x1b[38;2;168;168;168m❯\xa0\x1b[0m"))).toBe("empty");
    expect(inputBoxOnScreen(box("❯ "))).toBe("empty");
    expect(inputBoxOnScreen(box('❯\xa0\x1b[2mTry "fix typecheck errors"\x1b[0m'))).toBe("empty");
    expect(inputBoxOnScreen(box('❯\xa0\x1b[0;2mTry "fix typecheck errors"\x1b[0m'))).toBe("empty");
    // the rule above carries the conversation's name
    expect(inputBoxOnScreen(box("❯ ").replace(RULE, `${"─".repeat(40)} my session ──`))).toBe("empty");
  });

  it("holds a draft for anything typed, on one line or several, in any colour", () => {
    expect(inputBoxOnScreen(box("❯\xa0hello draft"))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0hello", "  lines"))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0", "  "))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0/"))).toBe("draft");
    // a colour whose numbers hold a 2 is not dim
    expect(inputBoxOnScreen(box("❯\xa0\x1b[38;5;2mgreen\x1b[0m"))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0\x1b[38;2;2;2;2mdark\x1b[0m"))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0\x1b[2mghost\x1b[22m typed"))).toBe("draft");
  });

  it("is not told from shell mode, a menu, another agent or a box further up", () => {
    expect(inputBoxOnScreen(box("!\xa0\x1b[2mTry\x1b[0m"))).toBeNull();
    expect(inputBoxOnScreen("Do you want to proceed?\n❯ 1. Yes\n  2. No")).toBeNull();
    expect(inputBoxOnScreen("› \x1b[2mAsk Codex to do anything\x1b[0m\n  GPT")).toBeNull();
    expect(inputBoxOnScreen(`${box("❯ ")}\n${"more\n".repeat(12)}`)).toBeNull();
    expect(inputBoxOnScreen(`${RULE}\n${RULE}`)).toBeNull();
    expect(inputBoxOnScreen("")).toBeNull();
  });
});

/** An engine whose turns last until told to end; `steering` decides whether it takes a message meanwhile. */
function slow(id: string, steering: boolean) {
  const heard: string[] = [];
  const turns: { io: TurnIO; end(stop?: "end" | "asked"): void }[] = [];
  const engine: Engine = {
    id,
    title: id,
    author: `ai:${id}`,
    ...(steering ? { steering: "queue" as const } : {}),
    turn: (input, io) => {
      heard.push(input.input.kind === "text" ? input.input.text : "answer");
      return new Promise((resolve) => {
        turns.push({ io, end: (stop = "end") => resolve({ stop }) });
        io.signal.addEventListener("abort", () => resolve({ stop: "cancelled" }));
      });
    }
  };
  return { engine, heard, turns };
}

async function world(opts: { dir?: string } = {}) {
  const dir = opts.dir ?? fs.mkdtempSync(path.join(tmp, "s-"));
  const w = await fresh({ plugins: [Tools, [Settings, { path: path.join(dir, "settings.json") }], [Agent, { mediaDir: path.join(dir, "media") }]] });
  w.ctx.db.migrate("code_link", MIGRATIONS, { tables: TABLES });
  const store = new CodeLinkStore(w.ctx.db);
  const said: string[] = [];
  const typed: string[] = [];
  const pane = { box: "empty" as "empty" | "draft" | null, takes: true, looks: 0 };
  const make = () =>
    new Relay({
      ctx: w.ctx,
      store,
      panel: {
        inputBox: async () => (pane.looks++, pane.box),
        submit: async (_p, _s, text) => (pane.takes ? (typed.push(text), true) : false)
      },
      sessionDir: (id) => path.join(dir, id),
      words: () => CODE_WORDS("en"),
      say: (_p, _t, text) => void said.push(text),
      settleMs: 5
    });
  const relay = make();
  const sessions = new Sessions(w.ctx, store, {
    dirOf: (id) => path.join(dir, id),
    onChange: (projectId, change) => { if (change === "moved") relay.sweep(projectId); },
    onAnswer: (session, event) => relay.take(session, event),
    onEnded: (session) => relay.ended(session)
  });
  const device = w.ctx.hub.deviceId;
  const ticket = (title: string) => w.items.create({ projectId: w.project.id, boardId: w.board.id, title, by: "human" });
  const item = ticket("Ship it");
  const open = (over: Partial<Parameters<CodeLinkStore["createSession"]>[1]> = {}) =>
    store.createSession(w.project.id, { repoId: "repo", branch: "b", itemIds: [item.id], mode: "terminal", agent: "claude-code", threadId: null, device, externalId: "c1", ...over });
  const hook = (id: string, payload: Record<string, unknown>) => sessions.hook(w.project.id, id, { session_id: "c1", cwd: "/w", ...payload }, true);
  const tell = (text = "say Save", it = item) => relay.send(w.project.id, it, text, { threadId: "asker", title: "Buttons" });
  return { ...w, dir, store, relay, make, sessions, said, typed, pane, item, ticket, open, hook, tell, p: w.project.id };
}

describe("a message to a terminal session", () => {
  it("goes in the answer to its next tool while it works, once, saying where it came from, and nothing is typed", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "PreToolUse", tool_name: "Read" });
    expect(await w.tell()).toEqual({ state: "waiting", on: "hook" });
    // a subagent's tool answers the subagent
    expect(await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Read", agent_id: "sub-1" })).toEqual({});
    const reply = await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Read" });
    const context = (reply.hookSpecificOutput as { additionalContext: string }).additionalContext;
    expect(context).toContain(`about ${w.item.key}, passed on by the assistant from the conversation "Buttons"`);
    expect(context).toContain("say Save");
    expect(context).toContain("approves nothing");
    expect(reply.systemMessage).toContain("say Save");
    expect(w.said).toEqual([`Passed on to ${w.item.key}: “say Save”`]);
    expect(await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Read" })).toEqual({});
    expect(await w.hook(s.id, { hook_event_name: "Stop" })).toEqual({});
    expect(w.typed).toEqual([]);
    expect(w.pane.looks).toBe(0);
  });

  it("keeps an agent that would stop going with it", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "PreToolUse", tool_name: "Read" });
    await w.tell();
    expect(await w.hook(s.id, { hook_event_name: "Stop" })).toMatchObject({ decision: "block", reason: expect.stringContaining("say Save") });
    expect(w.store.session(w.p, s.id)?.state).toBe("running");
    await new Promise((r) => setTimeout(r, 30));
    expect(w.typed).toEqual([]);
    expect(await w.hook(s.id, { hook_event_name: "Stop" })).toEqual({});
  });

  it("is typed where it rests with an empty input box, and not handed over again by the prompt's own hook", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "Stop" });
    expect(await w.tell()).toEqual({ state: "delivered" });
    expect(w.typed).toEqual([expect.stringContaining("say Save")]);
    expect(await w.hook(s.id, { hook_event_name: "UserPromptSubmit", prompt: w.typed[0] })).toEqual({});
    expect(w.said).toEqual([]);
  });

  it("leaves a draft alone, and a screen it cannot read, and goes in with what the person sends next", async () => {
    for (const [box, on] of [["draft", "draft"], [null, "unclear"]] as const) {
      const w = await world();
      const s = w.open();
      await w.hook(s.id, { hook_event_name: "Stop" });
      w.pane.box = box;
      expect(await w.tell()).toEqual({ state: "waiting", on });
      expect(w.relay.pending(w.p, w.item.id).map((m) => m.text)).toEqual(["say Save"]);
      expect(w.typed).toEqual([]);
      expect(await w.hook(s.id, { hook_event_name: "UserPromptSubmit", prompt: "my own words" })).toMatchObject({ additionalContext: expect.stringContaining("say Save") });
      expect(w.relay.pending(w.p, w.item.id)).toEqual([]);
    }
  });

  it("is never the answer to a question or a permission: it goes in after", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(await w.tell()).toEqual({ state: "waiting", on: "answer" });
    await new Promise((r) => setTimeout(r, 30));
    expect(w.pane.looks).toBe(0);
    expect(await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Bash" })).toMatchObject({ additionalContext: expect.stringContaining("say Save") });
  });

  it("waits again when the pane would not take it, and is typed once the session next rests without a hook to answer", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "Stop" });
    w.pane.takes = false;
    expect(await w.tell()).toEqual({ state: "waiting", on: "unclear" });
    w.pane.takes = true;
    // interrupted by hand: no hook says so, the screen does
    w.sessions.touch(w.p, s.id, { state: "running" });
    w.sessions.touch(w.p, s.id, { state: "waiting" });
    await expect.poll(() => w.typed.length).toBe(1);
    expect(w.said).toEqual([`Passed on to ${w.item.key}: “say Save”`]);
  });

  it("outlives a restart, and is told as lost when the session ends or turns to another ticket first", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "PreToolUse", tool_name: "Read" });
    await w.tell();
    const again = w.make();
    expect(again.pending(w.p, w.item.id).map((m) => m.text)).toEqual(["say Save"]);
    await w.hook(s.id, { hook_event_name: "SessionEnd" });
    expect(w.said).toEqual([expect.stringContaining(`Not passed on to ${w.item.key}`)]);
    expect(w.make().pending(w.p, w.item.id)).toEqual([]);

    const other = w.open({ externalId: "c2" });
    await w.hook(other.id, { hook_event_name: "PreToolUse", tool_name: "Read", session_id: "c2" });
    await w.tell("second");
    w.store.patchSession(w.p, other.id, { itemIds: [w.ticket("Another").id] });
    expect(await w.hook(other.id, { hook_event_name: "PostToolUse", tool_name: "Read", session_id: "c2" })).toEqual({});
    expect(w.said.at(-1)).toContain("second");
  });

  it("reaches a conversation's other ticket through whichever of its sessions the hook named", async () => {
    const w = await world();
    const first = w.open();
    const side = w.ticket("Side");
    const second = w.open({ itemIds: [side.id] });
    await w.hook(second.id, { hook_event_name: "PreToolUse", tool_name: "Read" });
    expect(await w.tell("for the side one", side)).toEqual({ state: "waiting", on: "hook" });
    expect(await w.hook(first.id, { hook_event_name: "PostToolUse", tool_name: "Read" })).toMatchObject({ additionalContext: expect.stringContaining(`about ${side.key}`) });
  });

  it("is refused where nobody would hear it, with what to do instead", async () => {
    const w = await world();
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("start the ticket") });
    w.open({ device: "another", externalId: "x" });
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("another computer") });
    w.open({ agent: "gemini", externalId: "g" });
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("takes no messages") });
    const done = w.ticket("Done");
    w.items.update(w.p, done.id, { status: "done" }, "human");
    expect(await w.tell("x", w.items.get(w.p, done.id)!)).toMatchObject({ state: "refused", why: expect.stringContaining("finished") });
  });
});

describe("a message to a background session", () => {
  async function background(steering: boolean) {
    const w = await world();
    const agent = w.ctx.get("agent") as Agent;
    const { engine, heard, turns } = slow("slow", steering);
    agent.engine(engine);
    const thread = agent.newThread(w.p, "slow");
    w.open({ mode: "headless", agent: "slow", threadId: thread.id, externalId: null });
    const start = async () => {
      const n = turns.length;
      agent.send(w.p, thread.id, { kind: "text", text: "go" });
      await expect.poll(() => turns.length).toBe(n + 1);
    };
    return { ...w, agent, heard, turns, thread, start };
  }

  it("goes into the running turn of an engine that takes one, once", async () => {
    const w = await background(true);
    await w.start();
    expect(await w.tell()).toEqual({ state: "waiting", on: "step" });
    expect(w.said).toEqual([]);
    expect(w.turns[0]!.io.takeSteers?.()).toEqual([expect.stringContaining("say Save")]);
    expect(w.said).toEqual([`Passed on to ${w.item.key}: “say Save”`]);
    w.turns[0]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(w.heard).toEqual(["go"]);
  });

  it("becomes the next message when the turn ended before reading it, or takes none", async () => {
    for (const steering of [true, false]) {
      const w = await background(steering);
      await w.start();
      expect(await w.tell()).toEqual({ state: "waiting", on: steering ? "step" : "turn" });
      w.turns[0]!.end();
      await expect.poll(() => w.heard.length).toBe(2);
      expect(w.heard[1]).toContain("say Save");
      expect(w.said).toEqual([`Passed on to ${w.item.key}: “say Save”`]);
      w.turns[1]!.end();
      await expect.poll(() => w.agent.activeRuns().length).toBe(0);
      expect(w.heard).toHaveLength(2);
    }
  });

  it("goes on a resting conversation at once, but does not undo the person's stop", async () => {
    const w = await background(false);
    await w.start();
    await w.tell("before the stop");
    w.agent.cancel(w.turns[0]!.io.run.id);
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(w.heard).toEqual(["go"]);
    expect(w.relay.pending(w.p, w.item.id)).toHaveLength(1);
    expect(await w.tell("after the stop")).toEqual({ state: "delivered" });
    await expect.poll(() => w.heard.length).toBe(2);
    // together, the earlier word first
    expect(w.heard[1]!.indexOf("before the stop")).toBeGreaterThan(0);
    expect(w.heard[1]!.indexOf("after the stop")).toBeGreaterThan(w.heard[1]!.indexOf("before the stop"));
    expect(w.said).toEqual([expect.stringContaining("before the stop")]);
    w.turns[1]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    expect(w.heard).toHaveLength(2);
  });

  it("does not answer a question the conversation is waiting on", async () => {
    const w = await background(false);
    w.agent.store.setPending(w.p, w.thread.id, { kind: "engine", workflow: null, step: null, state: null, question: { id: "q1", text: "Which?" }, accepts: "text", waiveRule: null, waiveOn: [] } as never);
    expect(await w.tell()).toEqual({ state: "waiting", on: "answer" });
    expect(w.heard).toEqual([]);
  });
});
