/**
 * What an agent running inside Tomrade is handed of the project's memory, word for word: the rules, the brief, and
 * where they sit. Decisions are on record throughout and are never told here. These texts are pinned
 * so that a rewrite of what is behind them can be held to them.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import type { Context } from "cordis";
import { Agent, promptParts, type TurnInput, type TurnIO } from "@tomradex/agent";
import { BRIEF_MAX_CHARS, RULES_MAX_CHARS } from "@tomradex/memory";
import { Settings } from "@tomradex/settings";
import { briefNow, folderStorage, fresh, memoryOutline, mentions, REMEMBERED, setBrief, setRules, settle, writeDecisions } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";

const { rules, prose, brief } = REMEMBERED;

async function boot() {
  const artifact = fs.mkdtempSync(path.join(os.tmpdir(), "tomrade-memory-delivery-"));
  writeDecisions(artifact);
  const fakeStorage = folderStorage(() => artifact);
  const f = await fresh({ plugins: [Tools, [Settings, { path: path.join(artifact, "settings.json") }], fakeStorage, Agent] });
  await settle();
  onTestFinished(async () => {
    await f.ctx.fiber.dispose();
    fs.rmSync(artifact, { recursive: true, force: true });
  });
  const turns: { input: TurnInput; parts: ReturnType<typeof promptParts> }[] = [];
  f.ctx.agent.engine({ id: "listen", title: "Listener", author: "ai:test", capabilities: ["backlog", "code", "general"], available: async () => ({ ok: true }),
    async turn(input: TurnInput, io: TurnIO) {
      const parts = promptParts(input, io);
      turns.push({ input, parts });
      return { stop: "end" };
    } });
  const { agent, tools } = f.ctx;
  const projectId = f.project.id;
  /** One turn of the assistant, as the two parts of the prompt it was handed. */
  const say = async (threadId = agent.newThread(projectId, "listen").id) => {
    const before = turns.length;
    const { runId } = agent.send(projectId, threadId, { kind: "text", text: "plan the week" });
    await expect.poll(() => agent.store.run(projectId, runId)?.status).toBe("done");
    expect(turns).toHaveLength(before + 1);
    const { stable, volatile } = turns.at(-1)!.parts;
    expect(mentions([...stable, ...volatile].join("\n"))).not.toContain("decisions");
    return { stable: stable.map((part) => memoryOutline(part)), volatile: volatile.map((part) => memoryOutline(part)) };
  };
  const tool = (name: string, args: Record<string, unknown>, inv: Record<string, unknown> = {}) => tools.execute(name, args, { by: "ai:test", projectId, connection: "terminal", ...inv } as never);
  return { ...f, agent, projectId, artifact, turns, say, tool };
}

it("hands the assistant no rules and says that no brief is recorded, when there is neither", async () => {
  const t = await boot();
  expect(await t.say()).toMatchInlineSnapshot(`
    {
      "stable": [
        "· This conversation belongs to the…",
        "· This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…",
        "· Playbooks — methodology for multi-step…
    · - design.create — Explore and…
    · - document.write — Produce or…
    · - media.generate — Generate music,…
    · - task.assist — Prepare, carry…",
        "No project brief is recorded yet: nothing is known about what the code already does until you read it.",
      ],
      "volatile": [],
    }
  `);
});

it("hands the assistant the rules second and the brief last, in the part a provider caches", async () => {
  const t = await boot();
  await setRules(t.ctx, t.projectId, rules);
  await setBrief(t.ctx, t.projectId, brief);
  expect(await t.say()).toMatchInlineSnapshot(`
    {
      "stable": [
        "· This conversation belongs to the…",
        "Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome",
        "· This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…",
        "· Playbooks — methodology for multi-step…
    · - design.create — Explore and…
    · - document.write — Produce or…
    · - media.generate — Generate music,…
    · - task.assist — Prepare, carry…",
        "Project brief:
    Shop: a storefront for small bakeries.

    ## Stack
    Vue and Vite; run it with \`pnpm dev\`.

    ## Data
    Products come from the supplier feed, never edited here.",
      ],
      "volatile": [],
    }
  `);
});

it("hands rules in prose over as they were written", async () => {
  const t = await boot();
  await setRules(t.ctx, t.projectId, prose);
  expect((await t.say()).stable).toMatchInlineSnapshot(`
    [
      "· This conversation belongs to the…",
      "Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    This team works in small steps.

    Ask before adding a dependency; say what it costs.",
      "· This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…",
      "· Playbooks — methodology for multi-step…
    · - design.create — Explore and…
    · - document.write — Produce or…
    · - media.generate — Generate music,…
    · - task.assist — Prepare, carry…",
      "No project brief is recorded yet: nothing is known about what the code already does until you read it.",
    ]
  `);
});

it("hands the same words to every turn of a conversation, and what changed to the next", async () => {
  const t = await boot();
  await setRules(t.ctx, t.projectId, rules);
  await setBrief(t.ctx, t.projectId, brief);
  const thread = t.agent.newThread(t.projectId, "listen").id;
  await t.say(thread);
  await t.say(thread);
  expect(t.turns[1]!.parts.stable).toEqual(t.turns[0]!.parts.stable);
  await setRules(t.ctx, t.projectId, "- Reply in English");
  await t.say(thread);
  expect(t.turns[2]!.parts.stable[1]!.split("\n").slice(1)).toEqual(["- Reply in English"]);
});

it("cuts rules past the limit where a hand-made file has them, and drops nothing of a brief at its own", async () => {
  const t = await boot();
  const long = `- ${"r".repeat(RULES_MAX_CHARS + 50)}`;
  fs.writeFileSync(path.join(t.artifact, "rules.md"), `${long}\n`);
  const full = "b".repeat(BRIEF_MAX_CHARS);
  await setBrief(t.ctx, t.projectId, full);
  await t.say();
  const { stable } = t.turns[0]!.parts;
  expect(stable[1]!.slice(stable[1]!.indexOf("\n") + 1)).toBe(long.slice(0, RULES_MAX_CHARS));
  expect(stable.at(-1)).toBe(`Project brief:\n${full}`);
});

it("hands general work in the background the rules and the brief, with what the ticket needs between them", async () => {
  const t = await boot();
  await setRules(t.ctx, t.projectId, rules);
  await setBrief(t.ctx, t.projectId, brief);
  const item = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Prepare the workshop", workType: "general", by: "human" });
  const { runId } = await t.agent.startGeneral(t.projectId, item.id, { engine: "listen" });
  await expect.poll(() => t.agent.store.run(t.projectId, runId)?.status).not.toBe("running");
  const { stable, volatile } = t.turns[0]!.parts;
  expect(volatile).toEqual([]);
  expect(mentions(stable.join("\n"))).toEqual(["rules", "brief"]);
  expect(outlineWithoutMethod(stable)).toMatchInlineSnapshot(`
    [
      "· This conversation belongs to the…",
      "Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome",
      "· Use display_media to show generated…",
      "· Playbooks — methodology for multi-step…
    · - design.create — Explore and…
    · - document.write — Produce or…
    · - media.generate — Generate music,…
    · - task.assist — Prepare, carry…",
      "· You are delivering TOM-…

    · Work only toward this ticket…
    · A successful agent turn does…
    · Call get_item to read current…
    · Working directory:…",
      "· Selected playbook task.assist…
    ",
      "Project brief:
    Shop: a storefront for small bakeries.

    ## Stack
    Vue and Vite; run it with \`pnpm dev\`.

    ## Data
    Products come from the supplier feed, never edited here.",
    ]
  `);
});

it("hands general work in a terminal the headings of the brief and the rules in its one file", async () => {
  const t = await boot();
  await setRules(t.ctx, t.projectId, rules);
  await setBrief(t.ctx, t.projectId, brief);
  const item = t.items.create({ projectId: t.projectId, boardId: t.board.id, title: "Prepare the workshop", workType: "general", by: "human" });
  const { prompt } = await t.agent.prepareGeneral(t.projectId, item.id, { engine: "listen", surface: "code" });
  expect(outlineWithoutMethod([prompt])[0]).toMatchInlineSnapshot(`
    "· Work on TOM-…

    · You are delivering TOM-…

    · Work only toward this ticket…
    · A successful agent turn does…
    · Call get_item to read current…
    · Working directory:…

    · Selected playbook task.assist…
    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome

    · Tomrade…"
  `);
  expect(mentions(prompt)).toEqual(["rules", "brief"]);
  await setRules(t.ctx, t.projectId, "");
  expect((await t.agent.prepareGeneral(t.projectId, item.id, { engine: "listen", surface: "code" })).prompt).not.toContain("Project rules");
});

it("answers get_project_rules with the rules alone, or an empty text", async () => {
  const t = await boot();
  expect(await t.tool("get_project_rules", {})).toEqual({ rules: "" });
  await setRules(t.ctx, t.projectId, `\n${rules}\n\n`);
  expect(await t.tool("get_project_rules", {})).toEqual({ rules });
  await setRules(t.ctx, t.projectId, prose);
  expect(await t.tool("get_project_rules", {})).toEqual({ rules: prose });
});

it("writes a proposed rule as one more line of the file, once the person agreed", async () => {
  const t = await boot();
  const file = path.join(t.artifact, "rules.md");
  const asked: unknown[] = [];
  const ask = (answer: string) => async (...question: unknown[]) => { asked.push(question); return answer; };
  expect(await t.tool("propose_rule", { rule: " *  Reply\n in   English " }, { ask: ask("Don't add") })).toEqual({
    added: false, note: "The user did not add it. Follow it for this conversation only if they asked you to."
  });
  expect(fs.existsSync(file)).toBe(false);
  expect(asked).toMatchInlineSnapshot(`
    [
      [
        "Add this to the project's rules, for every agent from now on?

    Reply in English",
        [
          "Add rule",
          "Don't add",
        ],
        {
          "whole": true,
        },
      ],
    ]
  `);
  expect(await t.tool("propose_rule", { rule: " *  Reply\n in   English " }, { ask: ask("Add rule") })).toEqual({ added: true, file });
  expect(fs.readFileSync(file, "utf8")).toBe("- Reply in English\n");
  // Under prose too it is a line of its own list, right after the text.
  await setRules(t.ctx, t.projectId, prose);
  expect(await t.tool("propose_rule", { rule: "Reply in English", userSaid: "yes, add it" })).toEqual({ added: true, file });
  expect(fs.readFileSync(file, "utf8")).toBe(`${prose}\n- Reply in English\n`);
  await expect(t.tool("propose_rule", { rule: "Reply in French" })).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: Tomrade cannot ask the user to confirm a rule from here. Show them the rule and ask whether to add it to the project's rules; once they agree, call propose_rule again with their words in userSaid. They can also add it themselves in Project settings → Rules.]`);
});

it("writes the brief whole or by section, and answers with its size and its headings", async () => {
  const t = await boot();
  const stored = () => briefNow(t.ctx, t.projectId);
  // Of a terminal whose conversation nobody knows, the words wait.
  expect(await t.tool("update_project_brief", { body: brief })).toMatchObject({ ok: false, waits: true });
  t.ctx.memory.witness(() => ({ session: "terminal" }));
  expect(await t.tool("update_project_brief", { body: brief })).toEqual({ ok: true, size: brief.length, max: BRIEF_MAX_CHARS, sections: ["Stack", "Data"] });
  expect(stored()).toBe(brief);
  await t.tool("update_project_brief", { section: "stack", text: "Svelte.\n" });
  expect(await t.tool("update_project_brief", { section: "Words", text: "A batch is one oven load." })).toMatchObject({ sections: ["Stack", "Data", "Words"] });
  expect(stored()).toMatchInlineSnapshot(`
    "Shop: a storefront for small bakeries.

    ## Stack
    Svelte.

    ## Data
    Products come from the supplier feed, never edited here.

    ## Words
    A batch is one oven load."
  `);
  expect(await t.tool("update_project_brief", { section: "Data", remove: true })).toMatchObject({ sections: ["Stack", "Words"] });
  await expect(t.tool("update_project_brief", {})).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: update_project_brief: pass body, or section with text (or remove: true), or compact: true]`);
  await expect(t.tool("update_project_brief", { body: "b".repeat(BRIEF_MAX_CHARS + 1) })).rejects.toThrowErrorMatchingInlineSnapshot(`[Error: The project brief is kept under 6000 characters (about 1500 tokens) because every run reads it; this would make it 6001. Shorten it — merge or drop sections, keep facts over prose — or compact it.]`);
  expect(stored()).toBe("Shop: a storefront for small bakeries.\n\n## Stack\nSvelte.\n\n## Words\nA batch is one oven load.");
});

/** A playbook's own text is its author's to change: one line stands for it. */
function outlineWithoutMethod(parts: string[]): string[] {
  return parts.map((part) => memoryOutline(part).replace(/(· Selected playbook[^\n]*\n)(?:(?!Project rules)[^\n]*\n?)*/, "$1"));
}
