/** The brief as facts: a text taken apart at its headings and put together again, and two people's changes to it. */
import { expect, it } from "vitest";
import { briefMerged, briefText, briefWith, factsEdited, factsOf, type Entry } from "@tomradex/memory";

const facts = (text: string) => factsOf("p", text, 1);
const body = "Shop: a storefront.\n\n## Data\nProducts come from the feed.\n\n## Stack\nVue 3.";

it.each([
  ["", []],
  ["Only words.", ["Only words."]],
  [body, ["Shop: a storefront.", "Data", "Stack"]],
  ["## Data\n## Stack\nVue.", ["Data", "Stack"]],
  ["Intro\n## Data   \n\n\n  indented\n\n\n\n##   Stack\n- a\n- b", ["Intro", "Data", "Stack"]],
  ["## Commands\n```sh\n## not a heading\npnpm dev\n```\n\n## Data\nx", ["Commands", "Data"]],
  ["## Commands\n~~~~\n~~~\n## still code\n~~~~\n## Data\nx", ["Commands", "Data"]],
  // Cut in the middle of its code, it hides nothing.
  ["## Open\n```\n## never closed", ["Open", "never closed"]],
  ["## Open\n````\n```\n## still not closed\n~~~", ["Open", "still not closed"]],
  ["## Commands\n```pnpm dev``` starts it\n\n## Data\nx\n```\ny\n```", ["Commands", "Data"]],
  ["## Odd\r## x\u2028y   \n\u2029## no\n## Data", ["Odd\r## x\u2028y", "Data"]],
  ["#### Deep\n##NoSpace\n### Three", ["Deep"]],
  ["## Same\none\n\n## same\ntwo", ["Same", "same"]],
  ["Words\r\n\r\n## Data\r\nx\r\ny", ["Words", "Data"]]
])("takes a brief apart and loses no character of it: %j", (text, titles) => {
  const made = facts(text);
  expect(briefText(made)).toBe(text);
  expect(made.map(({ title }) => title.replace(/^#+ /, ""))).toEqual(titles);
  expect(new Set(made.map(({ id }) => id)).size).toBe(made.length);
});

it("gives a part the same id wherever it stands, whoever wrote it and however its heading is cased", () => {
  const [intro, data, stack] = facts(body);
  const moved = facts("## STACK\nSvelte.\n\n## Data\nProducts come from the feed.");
  expect(moved.map(({ id }) => id)).toEqual([stack!.id, data!.id]);
  expect(factsOf("other", body, 1)[0]!.id).not.toBe(intro!.id);
});

it("replaces, adds and removes one section, and leaves the others as they were", () => {
  expect(briefWith(body, { section: "data", text: "Products are pulled hourly.\n" })).toBe("Shop: a storefront.\n\n## Data\nProducts are pulled hourly.\n\n## Stack\nVue 3.");
  expect(briefWith(body, { section: "Commands", text: "pnpm test" })).toBe(`${body}\n\n## Commands\npnpm test`);
  expect(briefWith(body, { section: "Stack", remove: true })).toBe("Shop: a storefront.\n\n## Data\nProducts come from the feed.");
  expect(briefWith(body, { section: "Nothing", remove: true })).toBe(body);
  expect(briefWith("", { section: "Data", text: "x" })).toBe("## Data\nx");
  expect(briefWith("## Data\nold\n## Stack\nVue", { section: "Data", text: "new" })).toBe("## Data\nnew\n## Stack\nVue");
});

it("changes only the parts that say something else", () => {
  const there = facts(body).map((fact) => ({ ...fact, rev: fact.id }));
  const mark = (fact: Entry) => ({ ...fact, meta: { ...fact.meta, marked: true } });
  const ids = (text: string) => factsEdited("p", there, text, mark, 2).map((change) => (change.op === "put" ? `${change.entry.title}${change.entry.meta.marked ? " marked" : ""}` : `-${there.find(({ id }) => id === change.id)!.title}`));
  expect(ids(body)).toEqual([]);
  expect(ids(body.replace("Vue 3.", "Svelte."))).toEqual(["Stack marked"]);
  expect(ids("Shop: a storefront.\n\n## Stack\nVue 3.")).toEqual(["-Data"]);
  expect(ids(`${body}\n\n## New\nx`)).toEqual(["New marked"]);
});

const merged = (was: string, text: string, now: string, first: "text" | "now" = "text") => {
  const { text: out, unsettled } = briefMerged("p", was, text, now, first);
  return [out, unsettled.map(({ body: words }) => words)];
};

it("puts two people's changes to different parts together", () => {
  const mine = body.replace("Vue 3.", "Svelte.");
  const theirs = `${body.replace("the feed", "an API")}\n\n## Words\nA batch is one oven load.`;
  const both = "Shop: a storefront.\n\n## Data\nProducts come from an API.\n\n## Stack\nSvelte.\n\n## Words\nA batch is one oven load.";
  expect(merged(body, mine, theirs)).toEqual([both, []]);
  expect(merged(body, theirs, mine)).toEqual([both, []]);
  // Taken away by one, untouched by the other.
  expect(merged(body, "Shop: a storefront.\n\n## Stack\nVue 3.", mine.replace("Vue 3.", "Svelte."))).toEqual(["Shop: a storefront.\n\n## Stack\nSvelte.", []]);
  // A first paragraph goes first.
  expect(merged("## Data\nx", "Shop.\n\n## Data\nx", "## Data\nx\n\n## Stack\ny")).toEqual(["Shop.\n\n## Data\nx\n\n## Stack\ny", []]);
});

it("gives a part both changed to the one that comes first, and names what is lost", () => {
  const mine = body.replace("Vue 3.", "Svelte.");
  const theirs = body.replace("Vue 3.", "React.");
  expect(merged(body, mine, theirs, "text")).toEqual([mine, []]);
  expect(merged(body, mine, theirs, "now")).toEqual([theirs, ["Svelte."]]);
  // Taken away on one side and rewritten on the other, it is there.
  const gone = "Shop: a storefront.\n\n## Data\nProducts come from the feed.";
  expect(merged(body, gone, theirs, "now")).toEqual([theirs, []]);
  expect(merged(body, mine, gone, "now")).toEqual([mine, []]);
  // Both wrote the same new section in other words.
  expect(merged(body, `${body}\n\n## New\nmine`, `${body}\n\n## New\ntheirs`, "now")).toEqual([`${body}\n\n## New\ntheirs`, ["mine"]]);
});

it.each([
  ["a heading of blanks that do not end its line", (n: number) => `##${" ".repeat(n)}x\ry`],
  ["blanks all through", (n: number) => `a${" ".repeat(n)}b${"\n".repeat(n)}c`],
  ["the same heading over and over", (n: number) => `${"## a\nx\n".repeat(n / 8)}x`],
  ["code that never closes", (n: number) => Array.from({ length: n / 50 }, (_, i) => "`".repeat(3 + (i % 50))).reverse().join("\n")],
  ["backticks in a row", (n: number) => `${"`".repeat(n)}x\``]
])("reads a text made to hold it up: %s", (_, made) => {
  const text = made(200_000);
  const at = performance.now();
  expect(briefText(facts(text))).toBe(text);
  briefMerged("p", "was", text, "now", "now");
  briefWith(text, { section: "a", text: "b" });
  expect(performance.now() - at).toBeLessThan(5_000);
});

it("ends the code a section leaves open, so that the next part stays one", () => {
  const made = briefWith("## Run\nx\n\n## Code\n```\ny\n```", { section: "Run", text: "```sh\npnpm dev" });
  expect(made).toBe("## Run\n```sh\npnpm dev\n```\n\n## Code\n```\ny\n```");
  expect(facts(made).map(({ title }) => title)).toEqual(["Run", "Code"]);
});

it("tells parts under one heading apart by their words", () => {
  const two = "## S\nmine\n\n## S\ntheirs";
  // The first is taken away while it was written anew: it is there.
  expect(merged(two, "## S\ntheirs", "## S\nmine too\n\n## S\ntheirs")).toEqual(["## S\nmine too\n\n## S\ntheirs", []]);
  expect(merged("## S\nmine", "## S\nnew\n\n## S\nmine", "## S\nmine too")).toEqual(["## S\nnew\n\n## S\nmine too", []]);
  expect(merged(two, "## S\ntheirs", "## S\nmine\n\n## S\ntheirs too", "now")).toEqual(["## S\ntheirs too", []]);
});

it("puts a part back where it was written, among what came meanwhile", () => {
  const full = ["Shop.", "## A\na", "## B\nb", "## C\nc", "## D\nd"];
  const text = (...parts: number[]) => parts.map((i) => full[i]).join("\n\n");
  for (const left of [[0, 1, 4], [3, 4], [4], [0, 4, 1, 2, 3], []]) {
    expect(merged(text(...left), text(0, 1, 2, 3, 4), text(...left))).toEqual([text(0, 1, 2, 3, 4), []]);
  }
  expect(merged(text(0, 1, 4), text(0, 1, 2, 3, 4), `${text(0)}\n\n## N\nn\n\n${text(1, 4)}`)).toEqual([`${text(0)}\n\n## N\nn\n\n${text(1, 2, 3, 4)}`, []]);
});
