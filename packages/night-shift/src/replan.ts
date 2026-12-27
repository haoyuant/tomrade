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

/** Characters nobody sees and a model may read. What emoji are joined and styled with counts only where it is piled up. */
const HIDDEN = /(?![\u200D\uFE0F\t\n\r])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u2800]|(?<=\u200D)[\u200D\uFE0F]|(?<=\uFE0F)\uFE0F/gu;
const MAX_CELLS = 1_000_000;

/** What a rewrite put into a description and what it took out, sentence by sentence, wherever they stand, and how many characters in it cannot be seen. */
export function difference(was: string, now: string): { added: string; gone: string; hidden: number } {
  const sentences = (text: string) => text.split(/(?<=[\n。！？；])|(?<=[.!?;]\s)/u).map((one) => one.replace(/\s+/g, " ").trim()).filter(Boolean);
  let [a, b] = [sentences(was), sentences(now)];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  [a, b] = [a.slice(start, a.length - end), b.slice(start, b.length - end)];
  const added: string[] = [];
  const gone: string[] = [];
  if (a.length * b.length > MAX_CELLS) {
    added.push(...b);
    gone.push(...a);
  } else {
    // The longest run of sentences both share, in order; the rest is what changed.
    const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    let [i, j] = [0, 0];
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) [i, j] = [i + 1, j + 1];
      else if (j < b.length && (i === a.length || common[i]![j + 1]! >= common[i + 1]![j]!)) added.push(b[j++]!);
      else gone.push(a[i++]!);
    }
  }
  const unseen = (text: string) => text.match(HIDDEN) ?? [];
  return { added: plain(added.join(" ")), gone: plain(gone.join(" ")), hidden: unseen(now).join("") === unseen(was).join("") ? 0 : unseen(now).length };
}

// Long enough for nearly any ticket: what is cut may be markdown the ticket itself does not show.
const [HEAD, TAIL] = [8000, 4000];

/** Both ends of a long change, and how much between them is not shown: nothing is put last to go unseen. */
export function bothEnds(text: string): { head: string; tail: string; more: number } | null {
  const all = [...text];
  return all.length > HEAD + TAIL ? { head: all.slice(0, HEAD).join(""), tail: all.slice(-TAIL).join(""), more: all.length - HEAD - TAIL } : null;
}
