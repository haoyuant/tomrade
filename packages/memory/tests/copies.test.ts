import { describe, expect, it } from "vitest";
import { copyId, editsInFolder as edits, editsOfMerge, textHash, type Copies } from "@tomradex/memory";
import type { FoundCopies } from "@tomradex/storage";

const RULES = "rules.md";
const files = (rules?: string): Copies => new Map(rules === undefined ? [] : [[RULES, rules]]);
const place = (rules?: string, unread: string[] = []): FoundCopies => ({ files: files(rules), unread, rows: null, away: false });
const placed = (rules?: string) => new Map(rules === undefined ? [] : [[RULES, textHash(rules)]]);
/** What Tomrade wrote on some machine, at some time. */
const known = new Set(["- a\n", "- a\n- b\n", "- a\n- c\n"].map((text) => copyId(RULES, text)));

describe("a copy found in the folder", () => {
  const editsInFolder = (there: FoundCopies, own: Copies, last: ReadonlyMap<string, string>, known: ReadonlySet<string>, now = own) => edits(there, own, now, last, known);

  it("is nobody's edit where it is what the folder's own rows say, or another machine wrote it", () => {
    expect(editsInFolder(place("- z\n"), files("- z\n"), placed("- a\n"), known)).toEqual([]);
    for (const text of ["- a\n", "- a\n- b\n", "- a\n- c\n"]) expect(editsInFolder(place(text), files("- z\n"), placed(), known)).toEqual([]);
  });

  it("is nobody's edit where only the line endings changed", () => {
    expect(editsInFolder(place("- z\r\n- y\r\n"), files("- z\n- y\n"), placed(), known)).toEqual([]);
  });

  it("is an edit where no machine wrote it, and keeps what it was made from", () => {
    expect(editsInFolder(place("- a\n- mine\n"), files("- a\n"), placed("- a\n"), known)).toEqual([{ path: RULES, text: "- a\n- mine\n", was: "- a\n" }]);
    expect(editsInFolder(place("- new\n"), files(), placed(), known)).toEqual([{ path: RULES, text: "- new\n", was: null }]);
  });

  it("is an edit where somebody put words of long ago back by hand", () => {
    expect(editsInFolder(place("- a\n"), files("- a\n- b\n"), placed("- a\n- b\n"), known)).toEqual([{ path: RULES, text: "- a\n", was: "- a\n- b\n" }]);
  });

  it("is made from what lay there last, though the rows are not written out yet", () => {
    expect(editsInFolder(place("- a\n- mine\n"), files(), placed("- a\n- b\n"), known, files("- a\n- b\n"))).toEqual([{ path: RULES, text: "- a\n- mine\n", was: "- a\n- b\n" }]);
    expect(editsInFolder(place(), files(), placed("- a\n"), known, files("- a\n"))).toEqual([{ path: RULES, text: null, was: "- a\n" }]);
  });

  it("was taken away only where it was in this very folder", () => {
    expect(editsInFolder(place(), files("- a\n"), placed("- a\n"), known)).toEqual([{ path: RULES, text: null, was: "- a\n" }]);
    expect(editsInFolder(place(), files("- a\n"), placed(), known)).toEqual([]);
    expect(editsInFolder(place(), files(), placed("- a\n"), known)).toEqual([]);
    // Nor on a branch the project is not on.
    expect(editsInFolder({ ...place(), away: true }, files("- a\n"), placed("- a\n"), known)).toEqual([]);
    // There, and not to be read: nothing is known of it.
    expect(editsInFolder(place(undefined, [RULES]), files("- a\n"), placed("- a\n"), known)).toEqual([]);
  });

  it("is another copy under another name", () => {
    const moved: FoundCopies = { ...place(), files: new Map([["other.md", "- a\n"]]) };
    expect(editsInFolder(moved, files("- a\n"), placed("- a\n"), known).map((e) => [e.path, e.text])).toEqual([["other.md", "- a\n"], [RULES, null]]);
  });
});

describe("the copies of two sides that are merged", () => {
  /** `own` is what each side's rows say; undefined for a side from before there were any. */
  const merged = (base: string | undefined, ...sides: { has?: string; own?: string }[]) =>
    editsOfMerge(sides.map(({ has, own }) => ({ place: place(has), own: own === undefined ? null : files(own) })), place(base), known);

  it("are nobody's edit where each is what its own rows say", () => {
    expect(merged("- a\n", { has: "- x\n", own: "- x\n" }, { has: "- y\n", own: "- y\n" })).toEqual([]);
  });

  it("tell of the side that was edited, whichever it is", () => {
    const edit = [{ path: RULES, text: "- a\n- mine\n", was: "- a\n" }];
    const [wrote, edited] = [{ has: "- a\n- b\n", own: "- a\n- b\n" }, { has: "- a\n- mine\n", own: "- a\n" }];
    expect(merged("- a\n", wrote, edited)).toEqual(edit);
    expect(merged("- a\n", edited, wrote)).toEqual(edit);
  });

  it("tell of both where both were edited, and once where both say the same", () => {
    expect(merged("- a\n", { has: "- x\n" }, { has: "- y\n" }).map((e) => e.text)).toEqual(["- x\n", "- y\n"]);
    expect(merged("- a\n", { has: "- x\n" }, { has: "- x\r\n" })).toHaveLength(1);
  });

  it("do not tell again of an edit both had already", () => {
    expect(merged("- old edit\n", { has: "- old edit\n", own: "- a\n" }, { has: "- a\n", own: "- a\n" })).toEqual([]);
  });

  it("tell of a file that was in neither before as one its side may never have had", () => {
    const own = new Map([["docs/decisions/0002-stores.md", "x\n"]]);
    expect(editsOfMerge([{ place: place(), own }, { place: place(), own: files() }], place(), known)).toEqual([{ path: "docs/decisions/0002-stores.md", text: null, was: "x\n", missing: true }]);
  });

  it("tell of a file one side took away, beside the other's edit of it", () => {
    expect(merged("- a\n", { own: "- a\n" }, { has: "- y\n", own: "- a\n" }).map((e) => e.text)).toEqual([null, "- y\n"]);
  });
});
