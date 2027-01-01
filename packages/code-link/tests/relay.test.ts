/**
 * What the person says to a ticket's session from another conversation reaches
 * it once, wherever it runs: in its turn, as its next message, or typed into its
 * terminal — only where nothing the person typed is in the way.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Agent, type Engine, type TurnIO } from "@tomradex/agent";
import { CodeLinkStore, MIGRATIONS, Relay, Sessions, TABLES } from "@tomradex/code-link";
import { CODE_WORDS } from "../src/words.js";
import { inputBoxOnScreen as typedOnScreen } from "@tomradex/code-link/prompt";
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

const inputBoxOnScreen = (screen: string) => {
  const typed = typedOnScreen(screen);
  return typed === null ? null : typed ? "draft" : "empty";
};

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
    expect(inputBoxOnScreen(box("❯\xa0\x1b[38:2::9:9:2mcolon\x1b[0m"))).toBe("draft");
    expect(inputBoxOnScreen(box("❯\xa0\x1b[4:2munderlined\x1b[0m"))).toBe("draft");
    expect(typedOnScreen(box("❯\xa0hello", "  lines"))).toBe("hello\nlines");
  });

  it("is not one left behind above a shell, a password or a menu", () => {
    for (const below of ["me@host % ", "zsh: suspended  claude\nme@host % rm -rf build", "Password:", " me@host  ~/x ", "❯ 1. Yes\n  2. No"]) expect(inputBoxOnScreen(`${box("❯ ")}\n${below}`)).toBeNull();
  });

  it("is not one a command draws inside a permission prompt", () => {
    const rule = "─".repeat(60);
    expect(inputBoxOnScreen([rule, " Bash command", "", "   : x", `   ${rule}`, "   ❯ [Pasted text #1]", `   ${rule}`, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"].join("\n"))).toBeNull();
    // with nothing but lines further in below it, its own indent tells
    expect(inputBoxOnScreen([`  ${rule}`, "  ❯ ", `  ${rule}`, "    2. No"].join("\n"))).toBeNull();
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
  /** A pane as Claude Code would have it: what is pasted shows in the box, Enter sends it. */
  const pane = { box: "" as string | null, at: [] as string[], pastes: 0, enters: 0, takes: true, answers: true, onLook: undefined as (() => unknown) | undefined, onPaste: undefined as (() => unknown) | undefined, onEnter: undefined as (() => unknown) | undefined, exited: false };
  const make = () =>
    new Relay({
      ctx: w.ctx,
      store,
      panel: {
        inputBox: async () => (await pane.onLook?.(), pane.box),
        paste: async (_p, id, text) => {
          pane.at.push(id);
          pane.pastes++;
          if (pane.takes) pane.box = (pane.box ?? "") + text;
          await pane.onPaste?.();
          return pane.answers;
        },
        enter: async () => {
          pane.enters++;
          if (pane.box) typed.push(pane.box);
          pane.box = "";
          await pane.onEnter?.();
          return pane.answers;
        },
        hasInputBox: (s) => !!s.herdrPane && s.agent === "claude-code"
      },
      exited: () => pane.exited,
      fileOf: (projectId) => path.join(dir, `${projectId}.json`),
      words: () => CODE_WORDS("en"),
      say: (_p, _t, text) => void said.push(text),
      retryMs: 5,
      lookMs: 1,
      graceMs: 60,
      steerMs: 20
    });
  const relay = make();
  const sessions = new Sessions(w.ctx, store, { dirOf: (id) => path.join(dir, id), onChange: () => {} });
  const device = w.ctx.hub.deviceId;
  const ticket = (title: string) => w.items.create({ projectId: w.project.id, boardId: w.board.id, title, by: "human" });
  const item = ticket("Ship it");
  const open = (over: Partial<Parameters<CodeLinkStore["createSession"]>[1]> = {}, herdrPane: string | null = "w1:p1") => {
    const s = store.createSession(w.project.id, { repoId: "repo", branch: "b", itemIds: [item.id], mode: "terminal", agent: "claude-code", threadId: null, device, externalId: "c1", ...over });
    if (s.mode === "terminal" && herdrPane) store.patchSession(w.project.id, s.id, { herdrPane });
    return s;
  };
  const hook = (id: string, payload: Record<string, unknown>) => sessions.hook(w.project.id, id, { session_id: "c1", cwd: "/w", ...payload }, true);
  const tell = (text = "say Save", it = item) => relay.send(w.project.id, it, text, { threadId: "asker", title: "Buttons" });
  return { ...w, dir, store, relay, make, sessions, said, typed, pane, item, ticket, open, hook, tell, p: w.project.id };
}

const PASSED = (key: string, text = "say Save") => `Passed on to ${key}: “${text}”`;
const pause = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe("a message to a terminal session", () => {
  it("is typed once into an empty input box, working or resting, saying where it came from", async () => {
    for (const event of ["PreToolUse", "Stop"]) {
      const w = await world();
      const s = w.open();
      await w.hook(s.id, { hook_event_name: event, tool_name: "Read" });
      expect(await w.tell("say\r\nSave")).toEqual({ state: "delivered" });
      expect(w.typed).toHaveLength(1);
      expect(w.typed[0]).toContain(`about ${w.item.key}, written by the assistant from what the person said in the conversation "Buttons"`);
      expect(w.typed[0]).toContain("“say Save”");
      expect(w.typed[0]).toContain("approves nothing");
      expect(w.typed[0]).not.toContain("\n");
      await pause();
      expect(w.pane).toMatchObject({ pastes: 1, enters: 1 });
      // the assistant said so itself
      expect(w.said).toEqual([]);
    }
  });

  it("carries no key a terminal would act on, from the text or the conversation's title", async () => {
    const w = await world();
    w.open();
    await w.relay.send(w.p, w.item, "a\x1b[201~\r!rm\x07\x9b\u202e\u200b\u{e0041}\u{e0101}\u3164\u2028", { threadId: "asker", title: "b\x1b[Z\x03" });
    expect(w.typed[0]).toContain("a[201~ !rm”");
    expect(w.typed[0]).not.toMatch(/[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028]/u);
    expect(() => w.tell("\x1b\x03")).toThrow(/no text/);
  });

  it("leaves a draft alone, and a screen it cannot read, until the box is empty again", async () => {
    for (const [box, on] of [["half a thought", "draft"], [null, "unclear"]] as const) {
      const w = await world();
      w.open();
      w.pane.box = box;
      expect(await w.tell()).toEqual({ state: "waiting", on });
      expect(await w.tell("and bold")).toEqual({ state: "waiting", on });
      await pause();
      expect(w.relay.pending(w.p, w.item.id).map((m) => m.text)).toEqual(["say Save", "and bold"]);
      expect(w.pane).toMatchObject({ pastes: 0, enters: 0, box });
      w.pane.box = "";
      await expect.poll(() => w.typed.length).toBe(1);
      expect(w.typed[0]!.indexOf("and bold")).toBeGreaterThan(w.typed[0]!.indexOf("say Save"));
      await expect.poll(() => w.said).toEqual([PASSED(w.item.key), PASSED(w.item.key, "and bold")]);
      expect(w.relay.pending(w.p, w.item.id)).toEqual([]);
    }
  });

  it("answers for each of several sent at once, on one pane or two tickets of it", async () => {
    const w = await world();
    w.open();
    const side = w.ticket("Side");
    w.open({ itemIds: [side.id] }, null);
    expect(await Promise.all([w.tell("one"), w.tell("two"), w.tell("three", side)])).toEqual(Array(3).fill({ state: "delivered" }));
    expect(w.typed.map((t) => /“(\w+)”/.exec(t)![1])).toEqual(["one", "two", "three"]);
    expect(w.said).toEqual([]);
  });

  it("is never the answer to a question or a permission: it goes in after", async () => {
    const w = await world();
    const s = w.open();
    await w.hook(s.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } });
    expect(await w.tell()).toEqual({ state: "waiting", on: "answer" });
    await pause();
    expect(w.pane).toMatchObject({ pastes: 0, enters: 0 });
    await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Bash" });
    await expect.poll(() => w.typed.length).toBe(1);
  });

  it("presses no Enter on what opened after it was pasted, or on what the person added; the text goes once the box holds it alone", async () => {
    const w = await world();
    const s = w.open();
    const pasted = { text: "" };
    const asks = () => w.hook(s.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } });
    // it opens just after the text is seen there
    w.pane.onPaste = () => { pasted.text = w.pane.box!; w.pane.onLook = asks; };
    expect(await w.tell()).toEqual({ state: "waiting", on: "answer" });
    w.pane.onLook = undefined;
    w.pane.box = null;
    await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Bash" });
    // not said to be in the box, where only the first one is
    expect(await w.tell("and bold")).toEqual({ state: "waiting", on: "unclear" });
    expect(JSON.parse(fs.readFileSync(path.join(w.dir, `${w.p}.json`), "utf8"))).toMatchObject([{ typed: s.id, shown: pasted.text }, { text: "and bold" }]);
    for (const other of ["[Pasted text #7 +40 lines]", pasted.text.slice(0, 90)]) {
      w.pane.box = other;
      await pause(100);
    }
    w.pane.box = `${pasted.text} and mine`;
    await pause();
    // the screen shows it, a hook says a permission is asked
    await asks();
    w.pane.box = pasted.text;
    await pause();
    expect(w.pane).toMatchObject({ pastes: 1, enters: 0 });
    await w.hook(s.id, { hook_event_name: "PostToolUse", tool_name: "Bash" });
    w.pane.onPaste = undefined;
    await expect.poll(() => w.typed[0]).toBe(pasted.text);
    await expect.poll(() => w.said).toEqual([PASSED(w.item.key), PASSED(w.item.key, "and bold")]);
    expect(w.pane.pastes).toBe(2);
  });

  it("says to look there when a long text's placeholder shows only after a while, and lets later words wait for the box", async () => {
    const w = await world();
    w.open();
    w.pane.onPaste = () => { w.pane.box = null; };
    expect(await w.tell("word ".repeat(80))).toEqual({ state: "waiting", on: "typed" });
    w.pane.box = "[Pasted text #1]";
    await expect.poll(() => w.said).toEqual([expect.stringContaining("not seen to go in")]);
    expect(w.pane.enters).toBe(0);
    expect(await w.tell()).toEqual({ state: "waiting", on: "draft" });
  });

  it("asks again whether the person is asked something once the screen was read", async () => {
    const w = await world();
    const s = w.open();
    w.pane.onLook = () => { w.pane.onLook = undefined; return w.hook(s.id, { hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "ls" } }); };
    expect(await w.tell()).toEqual({ state: "waiting", on: "answer" });
    expect(w.pane.pastes).toBe(0);
  });

  it("stays in the box, not sent, when the ticket is locked, done or left meanwhile", async () => {
    for (const how of ["locked", "done", "left"]) {
      const w = await world();
      const s = w.open();
      let text = "";
      w.pane.onPaste = () => { text = w.pane.box!; w.pane.box = null; };
      expect(await w.tell()).toEqual({ state: "waiting", on: "typed" });
      if (how === "locked") w.items.update(w.p, w.item.id, { humanLocked: true }, "human");
      if (how === "done") w.items.update(w.p, w.item.id, { status: "done" }, "human");
      if (how === "left") w.store.patchSession(w.p, s.id, { itemIds: [w.ticket("Another").id] });
      w.pane.box = text;
      await expect.poll(() => w.said).toEqual([expect.stringContaining("not seen to go in")]);
      expect(w.pane).toMatchObject({ pastes: 1, enters: 0, box: text });
    }
  });

  it("says nothing false of an Enter whose effect was not seen", async () => {
    const w = await world();
    w.open();
    w.pane.onEnter = () => { w.pane.box = null; };
    expect(await w.tell()).toEqual({ state: "waiting", on: "typed" });
    w.pane.box = "";
    await expect.poll(() => w.said).toEqual([expect.stringContaining("not seen to go in")]);
    expect(w.pane).toMatchObject({ pastes: 1, enters: 1 });
  });

  it("waits for a session that stopped on a problem, and takes no more than five", async () => {
    const w = await world();
    const s = w.open();
    w.store.patchSession(w.p, s.id, { state: "error" });
    for (let i = 0; i < 5; i++) expect(await w.tell(`n${i}`)).toEqual({ state: "waiting", on: "stopped" });
    expect(await w.tell("one more")).toMatchObject({ state: "refused", why: expect.stringContaining("5 messages") });
    expect(w.pane.pastes).toBe(0);
  });

  it("goes to no pane whose agent exited, before or after the paste", async () => {
    const w = await world();
    w.open();
    w.pane.exited = true;
    expect(await w.tell()).toMatchObject({ state: "refused" });
    w.pane.exited = false;
    w.pane.onPaste = () => { w.pane.exited = true; };
    expect(await w.tell()).toEqual({ state: "unsure" });
    expect(w.pane).toMatchObject({ pastes: 1, enters: 0 });
  });

  it("does nothing more once Tomrade closed it", async () => {
    const w = await world();
    w.open();
    let disposed: Promise<unknown> | undefined;
    w.pane.onLook = () => { disposed ??= w.ctx.fiber.dispose(); };
    expect(await w.tell()).toMatchObject({ state: "waiting" });
    await disposed;
    await pause();
    expect(w.pane).toMatchObject({ pastes: 0, enters: 0 });
  });

  it("knows a long text by its placeholder or the part of it on screen", async () => {
    for (const show of [() => "[Pasted text #1]", () => "[Pasted text #2 +12 lines]", (text: string) => `${text.slice(200, 260)}\n${text.slice(260)}`]) {
      const w = await world();
      w.open();
      w.pane.onPaste = () => { w.pane.box = show(w.pane.box!); };
      expect(await w.tell("word ".repeat(80))).toEqual({ state: "delivered" });
    }
  });

  it("is never typed twice when the terminal's answer is lost, and says so when nobody saw it go in", async () => {
    const lost = await world();
    lost.open();
    lost.pane.answers = false;
    expect(await lost.tell()).toEqual({ state: "delivered" });
    await pause();
    expect(lost.pane.pastes).toBe(1);

    const w = await world();
    w.open();
    w.pane.takes = false;
    expect(await w.tell()).toEqual({ state: "waiting", on: "typed" });
    await expect.poll(() => w.said).toEqual([expect.stringContaining(`Typed into ${w.item.key}'s terminal, but not seen to go in`)]);
    await pause();
    expect(w.pane).toMatchObject({ pastes: 1, enters: 0 });
    expect(w.relay.pending(w.p, w.item.id)).toEqual([]);
  });

  it("outlives a restart, whether it was still to be typed or typed already", async () => {
    for (const typed of [false, true]) {
      const w = await world();
      const s = w.open();
      const kept = { id: "relay:1", itemId: w.item.id, key: w.item.key, text: "from before", from: "asker", title: null, at: Date.now(), ...(typed ? { typed: s.id } : {}) };
      fs.writeFileSync(path.join(w.dir, `${w.p}.json`), JSON.stringify([kept]));
      const next = w.make();
      expect(next.pending(w.p, w.item.id).map((m) => m.text)).toEqual(["from before"]);
      await expect.poll(() => w.said.length).toBe(1);
      expect(w.pane.pastes).toBe(typed ? 0 : 1);
      expect(w.said[0]).toContain(typed ? "not seen to go in" : "Passed on");
      expect(fs.existsSync(path.join(w.dir, `${w.p}.json`))).toBe(false);
    }
  });

  it("is told once as lost when the session ends or turns to another ticket, the ticket is done, or a day went by", async () => {
    for (const how of ["ends", "turns", "done", "old"]) {
      const w = await world();
      const s = w.open();
      w.pane.box = "draft";
      await w.tell();
      if (how === "ends") w.pane.onLook = () => { w.pane.onLook = undefined; return w.hook(s.id, { hook_event_name: "SessionEnd" }); };
      if (how === "turns") w.store.patchSession(w.p, s.id, { itemIds: [w.ticket("Another").id] });
      if (how === "done") w.items.update(w.p, w.item.id, { status: "done" }, "human");
      if (how === "old") w.relay.pending(w.p, w.item.id)[0]!.at -= 25 * 3600_000;
      await expect.poll(() => w.said).toEqual([expect.stringContaining(`Not passed on to ${w.item.key}`)]);
      w.pane.box = "";
      await pause();
      expect(w.pane.pastes).toBe(0);
      expect(w.said).toHaveLength(1);
    }
  });

  it("follows the ticket to the session that takes it over", async () => {
    const w = await world();
    const s = w.open();
    w.pane.box = "draft";
    await w.tell();
    await w.hook(s.id, { hook_event_name: "SessionEnd" });
    await pause(20);
    // its row is there before its pane is
    const next = w.open({ externalId: "c2" }, null);
    await pause(20);
    expect(w.said).toEqual([]);
    w.pane.box = "";
    w.store.patchSession(w.p, next.id, { herdrPane: "w1:p2" });
    await expect.poll(() => w.pane.at).toEqual([next.id]);
    await expect.poll(() => w.said).toEqual([PASSED(w.item.key)]);
  });

  it("keeps what waits when the project closes under it", async () => {
    const w = await world();
    w.open();
    w.pane.box = "draft";
    await w.tell();
    const file = path.join(w.dir, `${w.p}.json`);
    let closed = false;
    w.pane.onLook = () => { if (!closed) { closed = true; w.ctx.db.close(w.p); } };
    await expect.poll(() => closed).toBe(true);
    await pause();
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject([{ text: "say Save" }]);
    expect(w.said).toEqual([]);
  });

  it("reaches an agent on several tickets through the pane one of its sessions knows", async () => {
    const w = await world();
    const first = w.open();
    const side = w.ticket("Side");
    w.open({ itemIds: [side.id] }, null);
    expect(await w.tell("for the side one", side)).toEqual({ state: "delivered" });
    expect(w.pane.at).toEqual([first.id]);
  });

  it("is refused where nobody would hear it, with what to do instead", async () => {
    const w = await world();
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("start the ticket") });
    w.open({ device: "another", externalId: "x" });
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("another computer") });
    w.open({ agent: "codex", externalId: "g" });
    expect(await w.tell()).toMatchObject({ state: "refused", why: expect.stringContaining("cannot safely type") });
    const done = w.ticket("Done");
    w.items.update(w.p, done.id, { status: "done" }, "human");
    expect(await w.tell("x", w.items.get(w.p, done.id)!)).toMatchObject({ state: "refused", why: expect.stringContaining("finished") });
    const locked = w.ticket("Locked");
    w.items.update(w.p, locked.id, { humanLocked: true }, "human");
    expect(await w.tell("x", locked)).toMatchObject({ state: "refused", why: expect.stringContaining("locked") });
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
    // the assistant's words are not the person writing there
    expect(w.agent.lastPersonInputAt(w.p, w.thread.id)).toBeNull();
    w.turns[0]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(w.heard).toEqual(["go"]);
  });

  it("is answered as delivered, and told of no second time, when the turn reads it before the engine says it took it", async () => {
    const w = await background(true);
    await w.start();
    const steer = w.agent.steer.bind(w.agent);
    w.agent.steer = async (...args) => { const ok = await steer(...args); w.turns[0]!.io.takeSteers?.(); await pause(5); return ok; };
    expect(await w.tell()).toEqual({ state: "delivered" });
    expect(w.said).toEqual([]);
    w.turns[0]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
  });

  it("holds up no other ticket's while an engine takes its time, and goes in order, each once", async () => {
    const w = await background(true);
    await w.start();
    const steers: { text: string; answer: (ok: boolean) => void }[] = [];
    w.agent.steer = (_p, _t, _id, text) => new Promise((answer) => { steers.push({ text, answer }); });
    expect(await w.tell("one")).toEqual({ state: "waiting", on: "step" });
    expect(await w.tell("two")).toEqual({ state: "waiting", on: "step" });
    const side = w.ticket("Side");
    w.open({ itemIds: [side.id] });
    expect(await w.tell("meanwhile", side)).toEqual({ state: "delivered" });
    await pause();
    expect(steers).toHaveLength(1);
    steers[0]!.answer(false);
    await expect.poll(() => steers.length).toBe(2);
    expect(steers[1]!.text).toContain("one");
    steers[1]!.answer(true);
    await expect.poll(() => steers.length).toBe(3);
    expect(steers[2]!.text).toContain("two");
    // the turn ends with neither read: they are the next message, and a late refusal changes nothing
    w.turns[0]!.end();
    await expect.poll(() => w.heard.length).toBe(2);
    steers[2]!.answer(false);
    await pause();
    expect(w.heard[1]!.match(/“(one|two)”/g)).toEqual(["“one”", "“two”"]);
    w.turns[1]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    expect(w.heard).toHaveLength(2);
  });

  it("is not said to be lost while a turn that took it may read it, nor typed in a terminal opened since", async () => {
    for (const how of ["done", "locked", "terminal"]) {
      const w = await background(true);
      await w.start();
      await w.tell();
      if (how === "done") w.items.update(w.p, w.item.id, { status: "done" }, "human");
      if (how === "locked") w.items.update(w.p, w.item.id, { humanLocked: true }, "human");
      if (how === "terminal") { await pause(5); w.open({ externalId: "c9" }); }
      await pause();
      expect(w.said).toEqual([]);
      expect(w.pane.pastes).toBe(0);
      expect(w.turns[0]!.io.takeSteers?.()).toHaveLength(1);
      expect(w.said).toEqual([PASSED(w.item.key)]);
      w.turns[0]!.end();
      await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    }
  });

  it("is not read twice when Tomrade took up its messages again meanwhile", async () => {
    const w = await background(true);
    await w.start();
    await w.tell();
    const file = path.join(w.dir, `${w.p}.json`);
    const kept = fs.readFileSync(file, "utf8");
    expect(w.turns[0]!.io.takeSteers?.()).toHaveLength(1);
    fs.writeFileSync(file, kept);
    w.said.length = 0;
    w.make();
    await expect.poll(() => fs.existsSync(file)).toBe(false);
    expect(w.said).toEqual([PASSED(w.item.key)]);
    expect(w.turns[0]!.io.takeSteers?.() ?? []).toHaveLength(0);
    w.turns[0]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
    expect(w.heard).toEqual(["go"]);
  });

  it("waits out a usage limit, and is lost after a while when the conversation keeps refusing it", async () => {
    const w = await background(false);
    w.agent.parked = () => true as never;
    expect(await w.tell()).toEqual({ state: "waiting", on: "limit" });
    w.agent.parked = () => null as never;
    w.agent.send = () => { throw new Error("runs elsewhere"); };
    await expect.poll(() => w.said).toEqual([expect.stringContaining("Not passed on")]);
    expect(await w.tell("again")).toEqual({ state: "refused", why: "runs elsewhere" });
    expect(w.relay.pending(w.p, w.item.id)).toEqual([]);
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

  it("passes on what each waiting person said in a turn of its own, in the order it was said, and a guest's last", async () => {
    const w = await background(false);
    await w.start();
    const from = { threadId: "asker", title: "Chat" };
    await w.relay.send(w.p, w.item, "from a guest", { ...from, guest: true, unpaired: true });
    await w.relay.send(w.p, w.item, "from a direct chat", { ...from, unpaired: true });
    await w.tell("from the person");
    for (const [i, said] of ["from a direct chat", "from the person", "from a guest"].entries()) {
      w.turns[i]!.end();
      await expect.poll(() => w.heard.length).toBe(i + 2);
      expect(w.heard[i + 1]).toContain(said);
      expect(w.heard[i + 1]!.match(/from (a guest|a direct chat|the person)/g)).toEqual([said]);
    }
    w.turns[3]!.end();
    await expect.poll(() => w.relay.pending(w.p, w.item.id)).toEqual([]);
  });

  it("gives a guest's words a turn of their own, so refusing them loses nobody else's", async () => {
    const w = await background(false);
    await w.start();
    await w.relay.send(w.p, w.item, "from a guest", { threadId: "asker", title: "Room", guest: true });
    await w.tell("from the person");
    w.ctx.on("agent/before-send", (_thread, asked) => (asked?.guest ? "no mode as strict" : undefined));
    w.turns[0]!.end();
    await expect.poll(() => w.heard.length).toBe(2);
    expect(w.heard[1]).toContain("from the person");
    expect(w.heard[1]).not.toContain("from a guest");
    w.turns[1]!.end();
    await expect.poll(() => w.said).toEqual([expect.stringContaining("Passed on"), expect.stringMatching(/Not passed on.*from a guest/s)]);
    expect(w.heard).toHaveLength(2);
    expect(w.relay.pending(w.p, w.item.id)).toEqual([]);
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
    // dismissed with no run to say so, its word is heard of all the same
    w.agent.store.clearPending(w.p, w.thread.id);
    await expect.poll(() => w.heard.length).toBe(1);
    w.turns[0]!.end();
    await expect.poll(() => w.agent.activeRuns().length).toBe(0);
  });
});
