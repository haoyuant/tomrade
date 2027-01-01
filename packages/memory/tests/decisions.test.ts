import { expect, it } from "vitest";
import { covered, decisionOf, fileOf, newNote, noteEntry, takeDecisions, withStatus } from "@tomradex/memory";

const day = new Date("2026-12-31T10:00:00Z");
const input = { title: "Routing by file: v2", context: " Deep links. ", decision: "File routes.", areas: [" routing ", ""] };

it("writes the next note past every number there is, the notes that do not read included", () => {
  const { name, text } = newNote({ ...input, supersedes: "0002" }, ["0002-a.md", "0007-broken.md", "README.md"], day);
  expect(name).toBe("0008-routing-by-file-v2.md");
  expect(decisionOf(noteEntry("x", name, text, 1))).toEqual({ id: "0008", title: "Routing by file: v2", status: "accepted", areas: ["routing"], date: "2026-12-31" });
  expect(text).toContain('supersedes: "0002"\n---\n\n# Routing by file: v2\n\n## Context\n\nDeep links.\n');
});

it("takes notes in as they are, whoever wrote them, and leaves what does not read", () => {
  const notes = new Map([["0002-by-hand.md", "# Just prose\r\n"], ["0001-state.md", "---\r\ntitle: State\r\nstatus: superseded\r\nareas: [state]\r\n---\r\nText"], ["0003-broken.md", "---\ntitle: [\n---\n"], ["README.md", "no note"]]);
  const { entries, unreadable } = takeDecisions("p", notes, 1);
  expect(entries.map(fileOf)).toEqual(["0001-state.md", "0002-by-hand.md"]);
  for (const entry of entries) expect(entry.body).toBe(notes.get(fileOf(entry)));
  expect(entries.map(decisionOf)).toEqual([{ id: "0001", title: "State", status: "superseded", areas: ["state"], date: "" }, { id: "0002", title: "by hand", status: "accepted", areas: [], date: "" }]);
  // A person's word is not claimed for what was only found there.
  expect(entries.map((e) => e.confirmed)).toEqual([null, null]);
  expect(unreadable).toEqual(["0003-broken.md"]);
  expect(takeDecisions("p", notes, 9).entries.map((e) => e.id)).toEqual(entries.map((e) => e.id));
});

it("changes a note's standing and not a letter beside", () => {
  const of = (text: string) => withStatus(noteEntry("x", "0001-a.md", text, 1), "superseded", 2).body;
  expect(of("---\r\ntitle: A\r\nstatus: accepted\r\n---\r\n\r\nstatus: of the union\r\n")).toBe("---\r\ntitle: A\r\nstatus: superseded\r\n---\r\n\r\nstatus: of the union\r\n");
  expect(of("---\ntitle: A\n---\n\nstatus: of the union\n")).toBe("---\nstatus: superseded\ntitle: A\n---\n\nstatus: of the union\n");
  expect(of("Prose\n")).toBe("---\nstatus: superseded\n---\n\nProse\n");
});

it("finds what settles an area among those in force", () => {
  const { entries } = takeDecisions("p", new Map([["0001-a.md", "---\nstatus: superseded\nareas: [routing]\n---\n"], ["0002-b.md", "---\nareas: [State management]\n---\n"]]), 1);
  const decisions = entries.map(decisionOf);
  expect([covered(decisions, "state"), covered(decisions, "routing")]).toEqual([true, false]);
});
