import { describe, expect, it } from "vitest";
import { idsFor, join, split, splitWhole } from "@tomradex/memory";

const bodies = (text: string) => split(text).map((piece) => piece.body);

/** The same pieces every run: a failure can be run again. */
function* texts(count: number): Generator<string> {
  let seed = 20261231;
  const next = (below: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % below;
  const parts = ["- one", "* two", "+ three", "1. first", "2) second", "-", "-not an item", "plain words", "# Heading", "```", "~~~~", "````ts", "  - nested", "\tunder a tab", "    four spaces", " ", "\t", "", "", "> quoted", "| a | b |", "---", "规则：先问", "🙂", "\u2028", "\f", "\v"];
  const ends = ["\n", "\n", "\n", "\r\n", "\r", ""];
  for (let i = 0; i < count; i++) yield Array.from({ length: next(12) }, () => parts[next(parts.length)]! + ends[next(ends.length)]!).join("");
}

describe("a text taken apart", () => {
  it("comes back character for character", () => {
    for (const text of texts(20_000)) expect(join(split(text)), JSON.stringify(text)).toBe(text);
  });

  it("is a piece an item, with what is under it, and a piece a paragraph elsewhere", () => {
    expect(bodies("Read this first.\nAll of it.\n\n- one\n- two\n  more of two\n\n  and a paragraph of two\n- three\n\nLast words.")).toEqual([
      "Read this first.\nAll of it.",
      "- one",
      "- two\n  more of two\n\n  and a paragraph of two",
      "- three",
      "Last words."
    ]);
  });

  it("does not cut a fence, whatever its lines look like", () => {
    expect(bodies("- run\n  ```sh\n- not an item\n\n# nor a heading\n  ```\n- next")).toEqual(["- run\n  ```sh\n- not an item\n\n# nor a heading\n  ```", "- next"]);
    expect(bodies("```\n- a\n\n- b\n```\n\nafter")).toEqual(["```\n- a\n\n- b\n```", "after"]);
  });

  it("is nothing where there is nothing", () => {
    expect(splitWhole("")).toEqual([]);
  });
});

describe("the ids of what is taken in", () => {
  it("are the same on every machine, and differ for the same words said twice, in another project or of another kind", () => {
    const ids = idsFor("p", "rule", ["- a", "- b", "- a"]);
    expect(idsFor("p", "rule", ["- a", "- b", "- a"])).toEqual(ids);
    expect(new Set([...ids, ...idsFor("q", "rule", ["- a"]), ...idsFor("p", "fact", ["- a"])]).size).toBe(5);
  });
});
