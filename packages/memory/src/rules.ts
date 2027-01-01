import { commonRun } from "@tomradex/domain";
import { contentHash, isConfirmed } from "./entry.js";
import { idsFor, isItem, join, splitWhole, type Piece } from "./split.js";
import { visible } from "./text.js";
import type { Change, Entry, Stored } from "./types.js";

/** Where a project's rules have always been, in its `.tomrade`. */
export const RULES_FILE = "rules.md";
const TITLE_MAX = 120;

/** The text a person edits: rules are kept without the white space around them. */
export const tidy = (text: string): string => text.replace(/\r\n/g, "\n").trim();

/** The words of a rule's first line, without what marks it. */
export const titleOf = (body: string): string => {
  const line = body.split("\n").find((l) => l.trim()) ?? "";
  const said = line.replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+/, "").replace(/^#+\s+/, "").trim();
  return said.length > TITLE_MAX ? `${said.slice(0, TITLE_MAX - 1)}…` : said;
};

const said = (piece: Piece): Pick<Entry, "title" | "body"> => ({ title: titleOf(piece.body), body: piece.body });
/** The first of a text has nothing before it, and may not stay the first. */
const leadOf = (entry: Entry, before: string): string => (typeof entry.meta.lead === "string" && /[\r\n]/.test(entry.meta.lead) ? entry.meta.lead : apart(before, entry.body));

function ruleOf(id: string, piece: Piece, order: number, now: number): Entry {
  const entry: Entry = { id, kind: "rule", order, ...said(piece), status: "active", areas: [], confirmed: null, meta: { lead: piece.lead }, updatedAt: now };
  // Only the person's own text comes this way: their file as it was, or what they saved.
  return { ...entry, confirmed: contentHash(entry) };
}

/** The project's rules file as entries. Every machine that takes in the same text comes to the same ones. */
export function takeRules(projectId: string, file: string, now: number): Entry[] {
  const pieces = splitWhole(tidy(file));
  const ids = idsFor(projectId, "rule", pieces.map((piece) => piece.body));
  return pieces.map((piece, i) => ruleOf(ids[i]!, piece, i + 1, now));
}

/** The text its entries make, in order; the first begins it, whatever stood before it once. */
export const rulesText = (entries: readonly Entry[]): string => join(entries.map((entry, i) => ({ lead: i ? leadOf(entry, entries[i - 1]!.body) : "", body: entry.body })));

/**
 * What changes when a person saves `text` over the rules `there`: an entry whose words still stand keeps all it is, one
 * that reads much like a new one is that one changed, and any other is taken away. `rulesText` is then `text`.
 * `own`: the words that are the person's, where they did not have all of it before them. No other is agreed to by that:
 * it may have been changed without them, and differ now only in how it was cleaned or cut.
 */
export function rulesEdited(there: readonly Stored[], text: string, newId: () => string, now: number, own?: ReadonlySet<string>): Change[] {
  const confirmedAs = (entry: Entry, old: Stored | null): string | null =>
    !own || own.has(entry.body.trimEnd()) || (old && isConfirmed(old) && visible(old.body).trimEnd() === entry.body.trimEnd()) ? contentHash(entry) : (old?.confirmed ?? null);
  const pieces = splitWhole(tidy(text));
  const from = pair(there.map((entry) => entry.body), pieces.map((piece) => piece.body));
  const kept = new Set(from);
  const changes: Change[] = there.flatMap((entry, i) => (kept.has(i) ? [] : [{ op: "remove" as const, id: entry.id, expected: entry.rev }]));
  const places = placesFor(from.map((at) => (at === null ? null : there[at]!.order)));
  pieces.forEach((piece, i) => {
    const old = from[i] === null ? null : there[from[i]!]!;
    const order = places[i]!;
    if (!old) {
      const entry = ruleOf(newId(), piece, order, now);
      changes.push({ op: "put", entry: { ...entry, confirmed: confirmedAs(entry, null) }, expected: null });
      return;
    }
    // The first has nothing before it: what it had once stays with it.
    const lead = i ? piece.lead : old.meta.lead;
    if (old.body === piece.body && old.order === order && (!i || leadOf(old, pieces[i - 1]!.body) === lead)) return;
    const { rev, ...entry } = old;
    const changed: Entry = { ...entry, ...said(piece), order, meta: { ...entry.meta, lead }, updatedAt: now };
    changes.push({ op: "put", entry: { ...changed, confirmed: confirmedAs(changed, old) }, expected: rev });
  });
  return changes;
}

/** A place for each of a list, from those they had: kept where they still go up, so that adding one is one change and not all of them. */
export function placesFor(had: readonly (number | null)[]): number[] {
  // The greatest from each on: most often none is left to go before, which is not to be looked for each time.
  const most: number[] = [];
  for (let i = had.length - 1; i >= 0; i--) most[i] = Math.max(most[i + 1] ?? 0, had[i] ?? 0);
  const nextAfter = (i: number, last: number): number | null => {
    if ((most[i + 1] ?? 0) <= last) return null;
    for (let j = i + 1; j < had.length; j++) if (had[j] !== null && had[j]! > last) return had[j]!;
    return null;
  };
  let last = 0;
  return had.map((own, i) => {
    if (own !== null && own > last) return (last = own);
    const next = nextAfter(i, last);
    return (last = next === null ? Math.floor(last) + 1 : (last + next) / 2);
  });
}

/** The words `text` has that `was` had not, or not as often; blanks they end in are none. */
export function ownWords(was: string, text: string): Set<string> {
  const wordsOf = (said: string) => splitWhole(tidy(visible(said))).map(({ body }) => body.trimEnd());
  const left = new Map<string, number>();
  for (const body of wordsOf(was)) left.set(body, (left.get(body) ?? 0) + 1);
  const own = new Set<string>();
  for (const body of wordsOf(text)) {
    const times = left.get(body) ?? 0;
    if (times) left.set(body, times - 1);
    else own.add(body);
  }
  return own;
}

/** A rule as it was last agreed to, at the place it has now. */
export const asAgreed = (last: Entry, { order, meta }: Entry): Entry => ({ ...last, order, meta: { ...last.meta, lead: meta.lead } });

/**
 * The rules that hold (`now`), with what `text` changed of `was` done to them: a rule added, changed or taken away since
 * by somebody else stays as they left it, and so does their order.
 */
export function rulesMerged(was: string, text: string, now: string): string {
  const [old, next, held] = [was, text, now].map((said) => splitWhole(tidy(said)));
  if (tidy(was) === tidy(now)) return tidy(text);
  const bodies = (pieces: Piece[]) => pieces.map((piece) => piece.body);
  // By place and not by words alone: the same line may stand under two headings.
  const heldAt = new Map(sameWords(bodies(old!), bodies(held!)));
  const from = pair(bodies(old!), bodies(next!));
  const gone = new Set(old!.flatMap((_, i) => (from.includes(i) || !heldAt.has(i) ? [] : [heldAt.get(i)!])));
  const out = held!.map((piece, at) => ({ ...piece, at }));
  // The same words are this line only under the same headings, and not where they are another line of either text.
  const paired = new Set(heldAt.values());
  const has = (j: number) => out.findIndex(({ body, at }, k) => at >= 0 && !paired.has(at) && body === next![j]!.body && (isHead(body) || headsOver(out, k) === headsOver(next!, j)));
  let after = -1;
  next!.forEach((piece, j) => {
    const i = from[j] ?? null;
    const there = i === null || !heldAt.has(i) ? -1 : out.findIndex((other) => other.at === heldAt.get(i));
    const same = there >= 0 ? -1 : has(j);
    if (there >= 0) {
      out[there]!.body = piece.body;
      if (piece.lead !== old![i!]!.lead) out[there]!.lead = piece.lead;
      after = there;
    } else if (same >= 0) after = same;
    else if (i === null || old![i]!.body !== piece.body) out.splice(++after, 0, { lead: piece.lead, body: piece.body, at: -1 });
  });
  const left = out.filter((piece) => !gone.has(piece.at));
  return tidy(join(left.map((piece, i) => ({ body: piece.body, lead: i ? piece.lead || apart(left[i - 1]!.body, piece.body) : "" }))));
}

const isHead = (body: string): boolean => /^ {0,3}#/.test(body);

/** The headings a piece stands under, from the widest in: two parts may each have one of the same words. */
function headsOver(pieces: readonly { body: string }[], at: number): string {
  const over: { level: number; body: string }[] = [];
  for (const { body } of pieces.slice(0, at)) {
    const level = /^ {0,3}(#+)/.exec(body)?.[1]!.length;
    if (!level) continue;
    while (over.length && over.at(-1)!.level >= level) over.pop();
    over.push({ level, body });
  }
  return JSON.stringify(over.map(({ body }) => body));
}

/** What goes between two that did not stand together before: only list items may follow each other without a blank line. */
const apart = (before: string, body: string): string => (isItem(before) && isItem(body) ? "\n" : "\n\n");

const LIKE = 0.5;

/** For each new text the old one it goes on from, or null: the same words first, in order, then the most alike between those. */
function pair(old: string[], next: string[]): (number | null)[] {
  const from: (number | null)[] = next.map(() => null);
  const taken = new Set<number>();
  for (const [i, j] of sameWords(old, next)) {
    from[j] = i;
    taken.add(i);
  }
  const alike = next.flatMap((body, j) => (from[j] === null ? old.flatMap((was, i) => (taken.has(i) ? [] : [{ i, j, score: likeness(was, body) }])) : [])).filter((p) => p.score >= LIKE);
  for (const { i, j } of alike.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j)) {
    if (from[j] !== null || taken.has(i)) continue;
    from[j] = i;
    taken.add(i);
  }
  return from;
}

/** Which of the old is which of the new, word for word: those in order first, then those moved past others. */
function sameWords(old: string[], next: string[]): [number, number][] {
  const pairs = commonRun(old, next);
  const [taken, found] = [new Set(pairs.map(([i]) => i)), new Set(pairs.map(([, j]) => j))];
  next.forEach((body, j) => {
    const i = found.has(j) ? -1 : old.findIndex((was, k) => !taken.has(k) && was === body);
    if (i < 0) return;
    pairs.push([i, j]);
    taken.add(i);
  });
  return pairs;
}

/** By the pairs of letters two texts share, which serves Chinese as well as English. */
function likeness(a: string, b: string): number {
  const pairs = (text: string) => {
    const counts = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i++) counts.set(text.slice(i, i + 2), (counts.get(text.slice(i, i + 2)) ?? 0) + 1);
    return counts;
  };
  const [x, y] = [pairs(a), pairs(b)];
  let shared = 0;
  for (const [two, n] of x) shared += Math.min(n, y.get(two) ?? 0);
  const all = Math.max(0, a.length - 1) + Math.max(0, b.length - 1);
  return all ? (2 * shared) / all : a === b ? 1 : 0;
}

/** The file as Tomrade writes it, or null where there is no rule to write. */
export const rulesFile = (entries: readonly Entry[]): string | null => (entries.length ? `${rulesText(entries)}\n` : null);

