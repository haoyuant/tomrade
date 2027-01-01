import { describe, expect, it } from "vitest";
import { inOrder, isConfirmed, rulesEdited, rulesFile, rulesMerged, rulesText, stored, takeRules, type Change, type Stored } from "@tomradex/memory";

const TEXT = "How we work here.\n\n- Write tickets in Chinese\n- Never touch billing\n  unless asked\n* Keep a ticket to one outcome";
const taken = (text: string) => takeRules("p", text, 1).map(stored);

let n = 0;
const newId = () => `new-${++n}`;
const apply = (there: Stored[], changes: Change[]): Stored[] => {
  const kept = new Map(there.map((e) => [e.id, e]));
  for (const c of changes) {
    if (c.op === "remove") kept.delete(c.id);
    else kept.set(c.entry.id, stored(c.entry));
  }
  return inOrder([...kept.values()]);
};
const edit = (there: Stored[], text: string) => apply(there, rulesEdited(there, text, newId, 2));

describe("a rules file taken in", () => {
  it("is written back as it was, and counts as the person's word", () => {
    const entries = taken(`${TEXT}\n`);
    expect(entries.map((e) => e.title)).toEqual(["How we work here.", "Write tickets in Chinese", "Never touch billing", "Keep a ticket to one outcome"]);
    expect(rulesFile(entries)).toBe(`${TEXT}\n`);
    expect(entries.every(isConfirmed)).toBe(true);
    expect(rulesFile(taken(" \n"))).toBeNull();
  });
});

describe("rules saved as one text", () => {
  it("change only the entry whose words changed", () => {
    const there = taken(TEXT);
    const changes = rulesEdited(there, TEXT.replace("billing", "billing code"), newId, 2);
    expect(changes).toMatchObject([{ op: "put", expected: there[2]!.rev, entry: { id: there[2]!.id, title: "Never touch billing code", updatedAt: 2 } }]);
    expect(isConfirmed((changes[0] as { entry: Stored }).entry)).toBe(true);
    expect(rulesEdited(there, `\n${TEXT}\r\n`, newId, 2)).toEqual([]);
  });

  it("add one as one change, wherever it goes", () => {
    const there = taken(TEXT);
    for (const line of ["- Reply in English\n", ""]) {
      const text = line ? TEXT.replace("- Never", `${line}- Never`) : `${TEXT}\n- Reply in English`;
      const changes = rulesEdited(there, text, newId, 2);
      expect(changes).toMatchObject([{ op: "put", expected: null, entry: { title: "Reply in English" } }]);
      expect(rulesText(apply(there, changes))).toBe(text);
    }
  });

  it("take away what is no longer there, and leave the rest alone", () => {
    const there = taken(TEXT);
    const changes = rulesEdited(there, TEXT.replace("- Write tickets in Chinese\n", ""), newId, 2);
    expect(changes.filter((c) => c.op === "remove")).toEqual([{ op: "remove", id: there[1]!.id, expected: there[1]!.rev }]);
    expect(edit(there, "")).toEqual([]);
  });

  it("know an entry that moved, and do not take an unlike one for it", () => {
    const there = taken("- one thing\n- another matter\n- quite different");
    const after = edit(there, "- quite different\n- one thing\n- another matter");
    expect(after.map((e) => e.id)).toEqual([there[2]!.id, there[0]!.id, there[1]!.id]);
    const replaced = edit(there, "- one thing\n- 用中文写工单\n- quite different");
    expect(replaced.map((e) => e.id).includes(there[1]!.id)).toBe(false);
  });

  it("make the text that was saved, whatever was there before", () => {
    let seed = 7;
    const next = (below: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % below;
    const lines = ["- one", "- two", "- two", "- three\n  more", "prose here", "", "# Head", "1. first", "```\n- code\n```", "- 规则", "- 规则二"];
    let there: Stored[] = [];
    for (let i = 0; i < 3000; i++) {
      const text = Array.from({ length: next(9) }, () => lines[next(lines.length)]!).join(next(4) ? "\n" : "\n\n").trim();
      there = edit(there, text);
      expect(rulesText(there)).toBe(text);
      expect(new Set(there.map((e) => e.id)).size).toBe(there.length);
    }
  });
});

describe("a changed text taken over", () => {
  it("is just the difference it makes, wherever the rules went meanwhile", () => {
    const [was, now] = ["- One\n- Two\n- Three", "- Zero\n- One\n- Two\n- Three, better"];
    // As it is where nobody changed them since.
    expect(rulesMerged(was, "- One\n\n- Two", was)).toBe("- One\n\n- Two");
    expect(rulesMerged(was, "- One\n- Between\n- Two\n- Three", now)).toBe("- Zero\n- One\n- Between\n- Two\n- Three, better");
    expect(rulesMerged(was, "- One\n- Two, and more\n- Three", now)).toBe("- Zero\n- One\n- Two, and more\n- Three, better");
    expect(rulesMerged(was, "- One\n- Three", now)).toBe("- Zero\n- One\n- Three, better");
    expect(rulesMerged(was, "", now)).toBe("- Zero\n- Three, better");
    // Both have it already, and nothing is told twice.
    expect(rulesMerged("", "- One\n- Two\n- New", "- One\n- Two\n- Later")).toBe("- One\n- Two\n- New\n- Later");
  });

  it("takes away the one under its own heading, where two say the same", () => {
    const twins = "## Front\n\n- Run tests\n\n## Back\n\n- Run tests\n- Lint";
    expect(rulesMerged(twins, "## Front\n\n- Run tests\n\n## Back\n\n- Lint", `${twins}\n- Later`)).toBe("## Front\n\n- Run tests\n\n## Back\n\n- Lint\n- Later");
  });

  it("adds a line under its heading, though the same is added under another", () => {
    const was = "## Front\n\n- Lint\n\n## Back\n\n- Build";
    const back = "## Back\n\n- Build\n- Run tests\n- Back only";
    expect(rulesMerged(was, `## Front\n\n- Lint\n- Run tests\n\n${back}`, `${was}\n- Later`)).toBe(`## Front\n\n- Lint\n- Run tests\n\n${back}\n- Later`);
    const parts = (x: string, y: string) => `## X\n\n### Notes\n\n- a${x}\n\n## Y\n\n### Notes\n\n- b${y}`;
    expect(rulesMerged(parts("", ""), parts("", "\n- Run tests"), parts("\n- Run tests", ""))).toBe(parts("\n- Run tests", "\n- Run tests"));
    expect(rulesMerged(was, `## Front\n\n- Lint\n\n${back}`, "## Front\n\n- Lint\n- Run tests\n\n## Back\n\n- Build")).toBe(`## Front\n\n- Lint\n- Run tests\n\n${back}`);
    // Done there already, it is not done twice.
    expect(rulesMerged(was, `${was}\n- Run tests`, `${was}\n- Run tests\n- Later`)).toBe(`${was}\n- Run tests\n- Later`);
  });

  it("adds a line under its heading, though another has the same", () => {
    const was = "## Front\n\n- Run tests\n\n## Back\n\n- Lint";
    expect(rulesMerged(was, `${was}\n- Run tests\n- New one`, `${was}\n- Later`)).toMatch(/## Back\n\n- Lint\n- Run tests\n- New one\n- Later$/);
  });

  it("keeps paragraphs apart that had nothing before them", () => {
    expect(rulesMerged("Be nice.", "- Use tabs\n\nBe nice.", "Be nice.\n- Later")).toBe("- Use tabs\n\nBe nice.\n- Later");
  });

  it("begins with no blank line where the first rule went", () => {
    expect(rulesMerged("- One\n\n- Two", "- Two", "- One\n\n- Two\n- Three")).toBe("- Two\n- Three");
  });
});
