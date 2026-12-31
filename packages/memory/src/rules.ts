import { contentHash } from "./entry.js";
import { idsFor, join, splitWhole, type Piece } from "./split.js";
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
const leadOf = (entry: Entry): string => (typeof entry.meta.lead === "string" && /[\r\n]/.test(entry.meta.lead) ? entry.meta.lead : "\n");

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
export const rulesText = (entries: readonly Entry[]): string => join(entries.map((entry, i) => ({ lead: i ? leadOf(entry) : "", body: entry.body })));

/**
 * What changes when a person saves `text` over the rules `there`: an entry whose words still stand keeps all it is, one
 * that reads much like a new one is that one changed, and any other is taken away. `rulesText` is then `text`.
 */
export function rulesEdited(there: readonly Stored[], text: string, newId: () => string, now: number): Change[] {
  const pieces = splitWhole(tidy(text));
  const from = pair(there.map((entry) => entry.body), pieces.map((piece) => piece.body));
  const kept = new Set(from);
  const changes: Change[] = there.flatMap((entry, i) => (kept.has(i) ? [] : [{ op: "remove" as const, id: entry.id, expected: entry.rev }]));
  // Places are kept where they still go up, so that adding one rule is one change and not all of them.
  let last = 0;
  pieces.forEach((piece, i) => {
    const old = from[i] === null ? null : there[from[i]!]!;
    const next = from.slice(i + 1).map((at) => (at === null ? null : there[at]!.order)).find((order) => order !== null && order > last) ?? null;
    const order = old && old.order > last ? old.order : next === null ? Math.floor(last) + 1 : (last + next) / 2;
    last = order;
    if (!old) {
      changes.push({ op: "put", entry: ruleOf(newId(), piece, order, now), expected: null });
      return;
    }
    const lead = i ? piece.lead : leadOf(old);
    if (old.body === piece.body && old.order === order && leadOf(old) === lead) return;
    const { rev, ...entry } = old;
    const changed: Entry = { ...entry, ...said(piece), order, meta: { ...entry.meta, lead }, updatedAt: now };
    changes.push({ op: "put", entry: { ...changed, confirmed: contentHash(changed) }, expected: rev });
  });
  return changes;
}

/**
 * The rules that hold (`now`), with what `text` changed of `was` done to them: a rule added, changed or taken away since
 * by somebody else stays as they left it.
 */
export function rulesMerged(was: string, text: string, now: string): string {
  const [old, next, held] = [was, text, now].map((said) => splitWhole(tidy(said)));
  if (tidy(was) === tidy(now)) return tidy(text);
  const out = held!.map((piece) => ({ ...piece }));
  const from = pair(old!.map((piece) => piece.body), next!.map((piece) => piece.body));
  const at = (body: string) => out.findIndex((piece) => piece.body === body);
  old!.forEach((piece, i) => {
    const there = from.includes(i) ? -1 : at(piece.body);
    if (there >= 0) out.splice(there, 1);
  });
  let after = -1;
  next!.forEach((piece, j) => {
    const before = from[j] === null ? null : old![from[j]!]!.body;
    const there = before === null ? -1 : at(before);
    const same = there >= 0 ? -1 : at(piece.body);
    if (there >= 0) {
      out[there]!.body = piece.body;
      after = there;
    } else if (same >= 0) after = same;
    else if (before !== piece.body) out.splice(++after, 0, { lead: piece.lead || "\n", body: piece.body });
  });
  return tidy(join(out.map((piece, i) => ({ body: piece.body, lead: i ? piece.lead || "\n" : "" }))));
}

const LIKE = 0.5;

/** For each new text the old one it goes on from, or null: the same words first, in order, then the most alike between those. */
function pair(old: string[], next: string[]): (number | null)[] {
  const from: (number | null)[] = next.map(() => null);
  const taken = new Set<number>();
  for (const [i, j] of common(old, next)) {
    from[j] = i;
    taken.add(i);
  }
  // Moved past others, but word for word what it was.
  next.forEach((body, j) => {
    const i = from[j] === null ? old.findIndex((was, k) => !taken.has(k) && was === body) : -1;
    if (i < 0) return;
    from[j] = i;
    taken.add(i);
  });
  const alike = next.flatMap((body, j) => (from[j] === null ? old.flatMap((was, i) => (taken.has(i) ? [] : [{ i, j, score: likeness(was, body) }])) : [])).filter((p) => p.score >= LIKE);
  for (const { i, j } of alike.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j)) {
    if (from[j] !== null || taken.has(i)) continue;
    from[j] = i;
    taken.add(i);
  }
  return from;
}

/** The longest run of the same words in the same order, as pairs of places. */
function common(a: string[], b: string[]): [number, number][] {
  const best = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) best[i]![j] = a[i] === b[j] ? best[i + 1]![j + 1]! + 1 : Math.max(best[i + 1]![j]!, best[i]![j + 1]!);
  const pairs: [number, number][] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) pairs.push([i++, j++]);
    else if (best[i + 1]![j]! >= best[i]![j + 1]!) i++;
    else j++;
  }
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

