import { contentHash, inOrder, isConfirmed } from "./entry.js";
import { placesFor, titleOf } from "./rules.js";
import { hashOf } from "./split.js";
import { clip, quoted, visible } from "./text.js";
import type { Change, Entry, Stored } from "./types.js";

/**
 * What is so about a project: its brief, a text in which every `## Heading` is one fact and what stands before the
 * first is one too. The text is what is kept and travels, as it always was; the facts are read from it, and going back
 * to it loses no character.
 */

/** The brief rides in every run's prompt: this keeps it to roughly 1,500 tokens. */
export const BRIEF_MAX_CHARS = 6000;
export const briefTooLong = (size: number): string =>
  `The project brief is kept under ${BRIEF_MAX_CHARS} characters (about ${Math.round(BRIEF_MAX_CHARS / 4)} tokens) because every run reads it; this would make it ${size}. Shorten it — merge or drop sections, keep facts over prose — or compact it.`;

/** Of a line without the blanks at its end. Neither may look at the same text twice: a brief may come from anybody's push. */
const HEADING = /^##\s+(\S[\s\S]*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

interface Part {
  /** Null for what stands before the first heading. */
  heading: string | null;
  /** The blanks before it, and its heading's own line with those up to the text. */
  lead: string;
  head: string;
  body: string;
}

const tailOf = (text: string): string => text.slice(text.trimEnd().length);

interface Fence {
  mark: string;
  /** Whether it may end one: nothing stands after it. */
  ends: boolean;
}

function fenceOf(line: string): Fence | null {
  const mark = FENCE.exec(line)?.[1];
  const after = mark && line.trim().slice(mark.length);
  // Backticks with more of them after are words in a line.
  return !mark || (mark[0] === "`" && after!.includes("`")) ? null : { mark, ends: !after };
}

/** For each line, whether it stands in a block of code. One that never ends hides nothing: a text that was cut has those. */
function codeIn(lines: readonly string[]): { code: boolean[]; open: string | null } {
  const fences = lines.map(fenceOf);
  // How long the longest is that still ends one, by what it is made of.
  const longest = { "`": 0, "~": 0 };
  const closes: boolean[] = [];
  for (let i = fences.length - 1; i >= 0; i--) {
    const fence = fences[i];
    if (!fence) continue;
    const of = fence.mark[0] as "`" | "~";
    closes[i] = longest[of] >= fence.mark.length;
    if (fence.ends) longest[of] = Math.max(longest[of], fence.mark.length);
  }
  let within: string | null = null;
  let open: string | null = null;
  const code = fences.map((fence, i) => {
    if (within) {
      if (fence?.ends && fence.mark[0] === within[0] && fence.mark.length >= within.length) within = null;
      return true;
    }
    if (fence && closes[i]) within = fence.mark;
    else if (fence) open ??= fence.mark;
    return !!within;
  });
  return { code, open };
}

const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** With a block of code that was left open ended, so that it does not run on into what follows it. */
export function closed(text: string): string {
  const { open } = codeIn(linesOf(text));
  return open ? `${text.trimEnd()}\n${open}` : text;
}

function partsOf(text: string): Part[] {
  const parts: { heading: string | null; lines: string[] }[] = [{ heading: null, lines: [] }];
  const lines = linesOf(text);
  const { code } = codeIn(lines);
  lines.forEach((line, i) => {
    const heading = code[i] ? null : HEADING.exec(line.trimEnd())?.[1];
    if (heading) parts.push({ heading, lines: [line] });
    else parts.at(-1)!.lines.push(line);
  });
  let lead = "";
  return parts.flatMap(({ heading, lines: own }): Part[] => {
    const whole = own.join("");
    const tail = tailOf(whole);
    const said = whole.slice(0, whole.length - tail.length);
    const before = lead;
    lead = said ? tail : lead + tail;
    if (!said) return [];
    const head = heading === null ? /^\s*/.exec(said)![0] : /^[^\n]*(?:\n\s*)?/.exec(said)![0];
    return [{ heading, lead: before, head, body: said.slice(head.length) }];
  });
}

/** The heading is what a part goes by, so that every machine, and an earlier Tomrade's text, has the same. */
function idsOf(projectId: string): (heading: string | null) => string {
  const seen = new Map<string, number>();
  return (heading) => {
    const name = heading?.trim().toLowerCase() ?? "";
    const nth = seen.get(name) ?? 0;
    seen.set(name, nth + 1);
    return hashOf(JSON.stringify([projectId, "fact", name, nth])).slice(0, 32);
  };
}

/** One fact for each part. */
export function factsOf(projectId: string, text: string, at: number): Entry[] {
  const idOf = idsOf(projectId);
  return partsOf(text).map(({ heading, lead, head, body }, i) => ({
    id: idOf(heading), kind: "fact", order: i + 1, title: heading ?? titleOf(body), body, status: "active", areas: [], confirmed: null, meta: { lead, head }, updatedAt: at
  }));
}

/** False for what stands before the first heading. */
export const hasHeading = (fact: Entry): boolean => /^##\s/.test(String(fact.meta.head));

/** The brief its facts make. */
export const briefText = (facts: readonly Entry[]): string =>
  facts.map(({ meta, body }, i) => `${i ? (typeof meta.lead === "string" && meta.lead.includes("\n") ? meta.lead : "\n\n") : ""}${String(meta.head ?? "")}${body}`).join("");

/**
 * A brief as it is written anew: nothing in it that does not show, no blanks around it, and no part that runs on into the
 * next. Cleaned before it is taken apart, compared or put together: what is taken out may be all that kept a heading from being one.
 */
export function tidyBrief(text: string): string {
  const said = visible(text.replace(/[\u2028\u2029]/g, "\n")).trim();
  if (!codeIn(linesOf(said)).open) return said;
  return partsOf(said).map(({ lead, head, body }) => lead + closed(head + body)).join("");
}

/** One write to the brief: the whole text, or one `## Heading` section replaced, added or removed. */
export type FactInput = { body: string } | { section: string; text: string } | { section: string; remove: true };

const sameHeading = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The brief as that write leaves it; the other sections stand as they were. */
export function briefWith(brief: string, input: FactInput): string {
  if ("body" in input) return tidyBrief(input.body);
  const parts = partsOf(tidyBrief(brief));
  const at = parts.findIndex(({ heading }) => heading !== null && sameHeading(heading, input.section));
  const text = "remove" in input ? null : tidyBrief(input.text);
  const next = text === null ? null : { lead: parts[at]?.lead ?? "\n\n", text: `## ${at >= 0 ? parts[at]!.heading! : input.section.trim()}\n${text}`.trim() };
  const said = parts.map(({ lead, head, body }) => ({ lead, text: head + body }));
  if (at >= 0) said.splice(at, 1, ...(next ? [next] : []));
  else if (next) said.push(next);
  return tidyBrief(said.map(({ lead, text: part }, i) => `${i ? (lead.includes("\n") ? lead : "\n\n") : ""}${part}`).join(""));
}

/** What a fact says, wherever it stands and however it is spaced. */
const says = (fact: Entry): string => JSON.stringify([hasHeading(fact), fact.title, fact.body]);
/** As it is once it is written anew. What stands before the first heading has its title from its words. */
export function cleanFact<T extends Entry>(fact: T): T {
  const body = tidyBrief(fact.body);
  return { ...fact, title: hasHeading(fact) ? tidyBrief(fact.title) : titleOf(body), body };
}
const reads = (fact: Entry): string => says(cleanFact(fact));
const isScan = (fact: Entry): boolean => fact.meta.from === "scan";

export function agreedFact(fact: Entry): Entry {
  const { from: _from, ...meta } = fact.meta;
  return { ...fact, confirmed: contentHash(fact), meta };
}

/**
 * What changes when `text` takes the place of the facts `there`. Words that stood there, under whatever id, are still
 * what they were taken for; `mark` is for new ones. `known`: others that are taken for what they were, before those there.
 */
export function factsEdited(projectId: string, there: readonly Stored[], text: string, mark: (fact: Entry) => Entry, now: number, known: readonly Entry[] = []): Change[] {
  const old = new Map(there.map((fact) => [fact.id, fact]));
  // First as they are once cleaned: a part may fall into two by that, and neither is anybody's new words.
  const taken = new Map([...factsOf(projectId, tidyBrief(briefText(there)), now), ...there, ...known].map((fact) => [reads(fact), fact]));
  const next = factsOf(projectId, tidyBrief(text), now);
  const places = placesFor(next.map(({ id }) => old.get(id)?.order ?? null));
  const kept = new Set(next.map(({ id }) => id));
  const heads = new Set(there.filter((fact) => hasHeading(fact) && !isConfirmed(fact)).map(({ title }) => tidyBrief(title)));
  const standing = (fact: Entry): Entry => {
    const as = taken.get(reads(fact));
    // With a part in it that stood by itself, unchecked, it is not all of whoever wrote the rest.
    if (!as) return fact.body.split("\n").some((line) => heads.has(HEADING.exec(line.trimEnd())?.[1] ?? "")) ? fact : mark(fact);
    return isConfirmed(as) ? agreedFact(fact) : isScan(as) ? { ...fact, meta: { ...fact.meta, from: "scan" } } : fact;
  };
  return [
    ...there.filter(({ id }) => !kept.has(id)).map(({ id, rev }): Change => ({ op: "remove", id, expected: rev })),
    ...next.flatMap((fact, i): Change[] => {
      const was = old.get(fact.id);
      // The first has nothing before it: what it had once stays with it.
      const entry = standing({ ...fact, order: places[i]!, meta: { ...fact.meta, ...(i || !was ? {} : { lead: was.meta.lead }) } });
      const same = was && says(was) === says(entry) && isConfirmed(was) === isConfirmed(entry) && isScan(was) === isScan(entry) && was.order === entry.order && was.meta.lead === entry.meta.lead && was.meta.head === entry.meta.head;
      return same ? [] : [{ op: "put", entry, expected: was?.rev ?? null }];
    })
  ];
}

const nameOf = (fact: Entry): string => (hasHeading(fact) ? fact.title.trim().toLowerCase() : "");

const addTo = <K, V>(lists: Map<K, V[]>, key: K, value: V): void => {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
};

/** What each of `from` is in `to`: the part under the same heading that says the same, or else the next one there. */
export function pairs(from: readonly Entry[], to: readonly Entry[]): Map<Entry, Entry> {
  const found = new Map<Entry, Entry>();
  const taken = new Set<Entry>();
  for (const key of [says, nameOf]) {
    const left = new Map<string, Entry[]>();
    for (const fact of [...to].reverse()) if (!taken.has(fact)) addTo(left, key(fact), fact);
    for (const fact of from) {
      const twin = found.has(fact) ? undefined : left.get(key(fact))?.pop();
      if (!twin) continue;
      found.set(fact, twin);
      taken.add(twin);
    }
  }
  return found;
}

/** Those of `there` that nothing in `text` takes the place of, or only a heading does. */
export function takenOut<T extends Entry>(projectId: string, there: readonly T[], text: string): T[] {
  const kept = pairs(there, factsOf(projectId, tidyBrief(text), 0));
  return there.filter((fact) => !kept.get(fact)?.body && (fact.body || !kept.has(fact)));
}

/** `unsettled`: what `text` made of a part that the brief has otherwise, both having changed it. */
export interface Merged {
  text: string;
  unsettled: Entry[];
}

interface Placed {
  fact: Entry;
  /** The part of the written text it answers to, and whether that one lost to it. */
  to?: Entry | undefined;
  lost?: boolean;
  /** Put there meanwhile. */
  own: boolean;
}

/**
 * The brief as it is (`now`), with what `text` changed of `was` done to it, part by part. Where both changed one, the
 * side that is `first` has it; one taken away on one side and written anew on the other is there.
 */
export function briefMerged(projectId: string, was: string, text: string, now: string, first: "text" | "now"): Merged {
  const [before, written, there] = [was, text, now].map(tidyBrief) as [string, string, string];
  if (before === there || written === there) return { text: written, unsettled: [] };
  if (before === written) return { text: there, unsettled: [] };
  const [old, next, held] = [before, written, there].map((said) => factsOf(projectId, said, 0)) as [Entry[], Entry[], Entry[]];
  const [toNext, toHeld] = [pairs(old, next), pairs(old, held)];
  const came = new Map([...toHeld].map(([from, fact]) => [fact, from]));
  const changed = new Set(toNext.values());
  const both = pairs(held.filter((fact) => !came.has(fact)), next.filter((fact) => !changed.has(fact)));
  const out = held.flatMap((fact): Placed[] => {
    const from = came.get(fact);
    const own = !from;
    const to = from ? toNext.get(from) : both.get(fact);
    const theirs = from ? !to || says(from) !== says(to) : !!to;
    if (!theirs || (to && says(to) === says(fact))) return [{ fact, to, own }];
    const ours = !from || says(from) !== says(fact);
    if (!to) return ours ? [{ fact, own }] : [];
    return ours && first === "now" ? [{ fact, to, own, lost: true }] : [{ fact: { ...to, meta: { ...to.meta, lead: fact.meta.lead } }, to, own }];
  });
  // What is new goes after the part it was written after, and after what was put there meanwhile.
  const placed = new Set(out.map(({ to }) => to));
  const gone = new Set([...toNext].flatMap(([from, to]) => (!toHeld.has(from) && says(from) === says(to) ? [to] : [])));
  const after = new Map<Entry | null, Placed[]>();
  let last: Entry | null = null;
  for (const fact of next) {
    if (placed.has(fact)) last = fact;
    else if (!gone.has(fact)) addTo(after, last, { fact, to: fact, own: false });
  }
  const all: Placed[] = [];
  let due = after.get(null) ?? [];
  const put = () => {
    for (const one of due) all.push(one);
    due = [];
  };
  if (due[0] && !hasHeading(due[0].fact)) all.push(due.shift()!);
  for (const one of out) {
    if (!one.own && hasHeading(one.fact)) put();
    all.push(one);
    for (const next of (one.to && after.get(one.to)) ?? []) due.push(next);
  }
  put();
  // Asked about by where it stands now.
  const idOf = idsOf(projectId);
  const unsettled = all.flatMap(({ fact, to, lost }) => {
    const id = idOf(hasHeading(fact) ? fact.title : null);
    return lost ? [{ ...to!, id }] : [];
  });
  return { text: briefText(all.map(({ fact }) => fact)), unsettled };
}

/** With `changes` done to them, in the order they stand. One put where another is goes before it. */
export function factsAfter(there: readonly Entry[], changes: readonly Change[]): Entry[] {
  const now = new Map(there.map((fact) => [fact.id, fact]));
  const put = new Set<string>();
  for (const change of changes) {
    if (change.op === "remove") now.delete(change.id);
    else {
      now.set(change.entry.id, change.entry);
      put.add(change.entry.id);
    }
  }
  return inOrder([...now.values()]).sort((a, b) => a.order - b.order || Number(put.has(b.id)) - Number(put.has(a.id)));
}

const NAMED_MAX = 20;
/** What the brief is about, for a session that is not given it whole: its headings are anybody's words, and the person may have read none of it. */
export function namesOf(facts: readonly Entry[]): string {
  const named = (some: readonly Entry[]) => some.map((fact) => quoted(clip(fact.title, 80), 80)).join(", ");
  const told = facts.slice(0, NAMED_MAX);
  const [checked, unchecked] = [told.filter(isConfirmed), told.filter((fact) => !isConfirmed(fact))].map(named);
  return [checked, unchecked && `not checked by the user: ${unchecked}`].filter(Boolean).join("; ");
}

/** How a session is told of a brief it is not given whole. */
export const factsLine = (names: string): string =>
  `This project has a brief about the product. Its parts: ${names}. Read what touches your work with recall, such a name as its text, before you take it from the code.`;

/** The brief whole, as a run is given it, or a model Tomrade itself asks something; null where there is none. */
export const briefTold = (memory: { deliver(reader: { projectId: string }, outlet: "turn" | "model"): { kind: string; text: string }[] }, projectId: string, outlet: "turn" | "model" = "model"): string | null =>
  memory.deliver({ projectId }, outlet).find(({ kind }) => kind === "fact")?.text || null;
