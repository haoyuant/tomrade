import { describe, expect, it } from "vitest";
import { copyHash, mergedEdits, outsideEdits, type Copies } from "@tomradex/memory";

const RULES = "rules.md";
const files = (rules?: string): Copies => new Map(rules === undefined ? [] : [[RULES, rules]]);
/** What Tomrade wrote on some machine, at some time. */
const known = new Set(["- a\n", "- a\n- b\n", "- a\n- c\n"].map(copyHash));

describe("a copy found in the folder", () => {
  it("is nobody's edit where any machine wrote it, an older one from another branch included", () => {
    for (const text of ["- a\n", "- a\n- b\n", "- a\n- c\n"]) expect(outsideEdits(files(text), files("- a\n"), known)).toEqual([]);
  });

  it("is nobody's edit where only the line endings changed", () => {
    expect(outsideEdits(files("- a\r\n- b\r\n"), files("- a\n- b\n"), known)).toEqual([]);
  });

  it("is an edit where no machine wrote it, or where it was taken away", () => {
    expect(outsideEdits(files("- a\n- mine\n"), files("- a\n"), known)).toEqual([{ path: RULES, text: "- a\n- mine\n" }]);
    expect(outsideEdits(files(), files("- a\n"), known)).toEqual([{ path: RULES, text: null }]);
    expect(outsideEdits(files(), files(), known)).toEqual([]);
  });

  it("is an edit where there was none before", () => {
    expect(outsideEdits(files("- new\n"), files(), known)).toEqual([{ path: RULES, text: "- new\n" }]);
  });
});

describe("the copies of two sides that are merged", () => {
  it("are nobody's edit where Tomrade wrote both", () => {
    expect(mergedEdits(files("- a\n"), files("- a\n- b\n"), files("- a\n- c\n"), known)).toEqual([]);
  });

  it("tell of the side that was edited, whichever it is", () => {
    const edit = [{ path: RULES, text: "- a\n- mine\n" }];
    expect(mergedEdits(files("- a\n"), files("- a\n- b\n"), files("- a\n- mine\n"), known)).toEqual(edit);
    expect(mergedEdits(files("- a\n"), files("- a\n- mine\n"), files("- a\n- b\n"), known)).toEqual(edit);
  });

  it("tell of both where both were edited, and once where both say the same", () => {
    expect(mergedEdits(files("- a\n"), files("- x\n"), files("- y\n"), known).map((e) => e.text)).toEqual(["- x\n", "- y\n"]);
    expect(mergedEdits(files("- a\n"), files("- x\n"), files("- x\r\n"), known)).toHaveLength(1);
  });

  it("do not tell again of an edit both had already", () => {
    expect(mergedEdits(files("- old edit\n"), files("- old edit\n"), files("- a\n"), known)).toEqual([]);
  });

  it("tell of a file one side took away, beside the other's edit of it", () => {
    expect(mergedEdits(files("- a\n"), files(), files("- y\n"), known).map((e) => e.text)).toEqual([null, "- y\n"]);
  });
});
