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
