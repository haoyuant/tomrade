/** A ticket a change files before it joins the run. The change names it by `ref`, since it has no key yet. */
export interface NewTicket {
  ref: string;
  title: string;
  body: string;
  workType?: "coding" | "general";
  priority?: 0 | 1 | 2 | 3 | 4;
  boardId?: string;
}

/** `ticket` starts once `on` is done; each is a ticket's id, or the `ref` of one the change files. */
export interface Wait {
  ticket: string;
  on: string;
}

/**
 * Why a dependency cannot be recorded. `begun`: the waiting ticket is past its queue, so it would hold nothing back.
 * `elsewhere`: the waiting ticket is not in the run, so its dependencies are not this change's. `closed`: what it would
 * wait on is over.
 */
export type WaitProblem = "begun" | "elsewhere" | "closed" | "cycle";

export interface PlanFacts {
  /** What each ticket waits on already, by id; a new one waits on nothing. */
  blockedBy(id: string): readonly string[];
  open(id: string): boolean;
  /** Whether the ticket stands in the run once the change is made, and whether it has yet to start. */
  standing(id: string): "queued" | "begun" | "out";
}

/** Every dependency that cannot hold, each checked with the ones before it in place, so two that close a loop together are caught too. */
export function waitProblems(waits: readonly Wait[], facts: PlanFacts): { wait: Wait; problem: WaitProblem }[] {
  const added = new Map<string, string[]>();
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const walk = [from];
    for (let id = walk.pop(); id !== undefined; id = walk.pop()) {
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      walk.push(...facts.blockedBy(id), ...(added.get(id) ?? []));
    }
    return false;
  };
  return waits.flatMap((wait) => {
    if (facts.blockedBy(wait.ticket).includes(wait.on)) return [];
    const standing = facts.standing(wait.ticket);
    const problem: WaitProblem | null = standing === "out" ? "elsewhere" : standing === "begun" ? "begun" : !facts.open(wait.on) ? "closed" : reaches(wait.on, wait.ticket) ? "cycle" : null;
    if (problem) return [{ wait, problem }];
    added.set(wait.ticket, [...(added.get(wait.ticket) ?? []), wait.on]);
    return [];
  });
}

/** Why a change is put to the person first. Anything else is made on the words that asked for it. */
export type AskFirst = "outside" | "stops" | "unknown" | "unasked";

export interface ChangeRisk {
  /** An outsider's words would reach an agent: a ticket of theirs joins or goes on, or the one who asks has read them, and any ticket it files or names may carry them by now. */
  outside: boolean;
  /** It ends an agent at work. */
  stops: boolean;
  /** It does more than take tickets off: one joins, goes back in the queue, or is made to wait. */
  reaches: boolean;
  /** Who asks could not be told. */
  unknown: boolean;
  /** The turn that asks is not the person's: a wake-up or a schedule began it. */
  unasked: boolean;
}

export function askFirst(risk: ChangeRisk): AskFirst[] {
  return [
    ...(risk.outside ? ["outside" as const] : []),
    ...(risk.stops ? ["stops" as const] : []),
    ...(risk.unknown && risk.reaches ? ["unknown" as const] : []),
    ...(risk.unasked ? ["unasked" as const] : [])
  ];
}

/** An agent's text on one line of what the person is asked, where neither a line break, markdown nor HTML of its own can pass for another line or hide where a link goes. */
export const plain = (text: string): string =>
  text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().replaceAll("](", "] (").replaceAll("<", "‹");

const EXCERPT = 300;

/** The start of a new ticket's description, and how much more of it there is: the person cannot open a ticket that is not filed. */
export function excerpt(body: string): { text: string; more: number } {
  const all = [...plain(body)];
  return all.length > EXCERPT ? { text: `${all.slice(0, EXCERPT).join("")}…`, more: all.length - EXCERPT } : { text: all.join(""), more: 0 };
}

const CHANGED = 1200;

/** What a description says now that it did not, from its first change to its last, or what was taken out where nothing was put in. */
export function difference(was: string, now: string): { text: string; gone: boolean; more: number } {
  const [a, b] = [[...plain(was)], [...plain(now)]];
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const gone = b.length - end <= start;
  const side = gone ? a : b;
  // Whole words where the script has them, so a change inside one can be read.
  const letter = (at: number) => /[\p{L}\p{N}]/u.test(side[at] ?? "") && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(side[at] ?? "");
  for (let n = 0; n < 40 && start > 0 && letter(start - 1) && letter(start); n += 1) start -= 1;
  for (let n = 0; n < 40 && end > 0 && letter(side.length - end) && letter(side.length - end - 1); n += 1) end -= 1;
  const all = side.slice(start, side.length - end);
  const text = all.slice(0, CHANGED).join("").trim();
  return { text: text && `${start ? "…" : ""}${text}${end || all.length > CHANGED ? "…" : ""}`, gone, more: Math.max(0, all.length - CHANGED) };
}
