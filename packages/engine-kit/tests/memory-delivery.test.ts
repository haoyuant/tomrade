/** Where the project's memory sits in what a coding agent run by Tomrade reads: in every turn's message, never in the session's own prompt. */
import { expect, it } from "vitest";
import type { TurnIO, TurnInput } from "@tomradex/agent";
import { REMEMBERED, memoryOutline } from "@tomradex/testkit";
import { sessionSystem, turnPrompt } from "../src/system.js";

const io = { playbooks: { index: () => [{ id: "backlog.intake", when: "a new requirement" }] } } as unknown as TurnIO;
const turn = (over: Partial<TurnInput> = {}) =>
  ({ threadId: "t", projectId: "p", project: { name: "Shop", keyPrefix: "SH" }, purpose: "backlog", input: { kind: "text", text: "hi" }, messages: [], cards: [], brief: null, pending: null, options: undefined, ...over }) as TurnInput;

it("puts the rules and the brief in the message of a turn, before what the person said", () => {
  const input = turn({ rules: REMEMBERED.rules, brief: REMEMBERED.brief, filesIndex: { markdown: "Files: spec.md", digest: "d" } });
  expect(memoryOutline(turnPrompt(input, io))).toMatchInlineSnapshot(`
    "· Current Tomrade state…

    · This conversation belongs to the…

    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome

    · This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…

    · Playbooks — methodology for multi-step…
    · - backlog.intake — a new…

    Project brief:
    Shop: a storefront for small bakeries.

    ## Stack
    Vue and Vite; run it with \`pnpm dev\`.

    ## Data
    Products come from the supplier feed, never edited here.

    · No workflow is currently waiting…

    · USER MESSAGE:…

    · hi…"
  `);
  expect(sessionSystem(input, { title: "Claude Code" })).toBe(sessionSystem(turn({ filesIndex: input.filesIndex }), { title: "Claude Code" }));
});

it("says in the message that no brief is recorded, and nothing of rules", () => {
  expect(memoryOutline(turnPrompt(turn(), io))).toMatchInlineSnapshot(`
    "· Current Tomrade state…

    · This conversation belongs to the…

    · This is the project…
    · Before saying the project lacks…
    · No workstream has a repository…

    · Playbooks — methodology for multi-step…
    · - backlog.intake — a new…

    No project brief is recorded yet: nothing is known about what the code already does until you read it.

    · No workflow is currently waiting…

    · USER MESSAGE:…

    · hi…"
  `);
});

it("puts them in the message of a ticket's turn too, after what the ticket asks, and says nothing where there is neither", () => {
  const ticket = { key: "SH-1", title: "Add a cart", branch: "sh-1/cart", completionPolicy: "merge" };
  const working = (over: Partial<TurnInput> = {}) => turn({ purpose: "code", ticket: ticket as never, ...over });
  expect(memoryOutline(turnPrompt(working({ rules: REMEMBERED.rules, brief: REMEMBERED.brief }), io))).toMatchInlineSnapshot(`
    "· Current Tomrade state…

    · This conversation belongs to the…

    Project rules — the person set these for every agent working in this project; follow them throughout. A repository's CLAUDE.md or AGENTS.md still decides how code is written there; these decide everything else:
    - Write tickets in Chinese
    - Never touch billing
    * Keep a ticket to one outcome

    · Use display_media to show generated…

    · Playbooks — methodology for multi-step…
    · - backlog.intake — a new…

    · You are implementing ticket SH-…
    · Code conventions: stay on this…

    Project brief:
    Shop: a storefront for small bakeries.

    ## Stack
    Vue and Vite; run it with \`pnpm dev\`.

    ## Data
    Products come from the supplier feed, never edited here.

    · No workflow is currently waiting…

    · USER MESSAGE:…

    · hi…"
  `);
  expect(memoryOutline(turnPrompt(working(), io))).toMatchInlineSnapshot(`
    "· Current Tomrade state…

    · This conversation belongs to the…

    · Use display_media to show generated…

    · Playbooks — methodology for multi-step…
    · - backlog.intake — a new…

    · You are implementing ticket SH-…
    · Code conventions: stay on this…

    · No workflow is currently waiting…

    · USER MESSAGE:…

    · hi…"
  `);
});
