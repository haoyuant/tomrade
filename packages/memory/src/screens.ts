import type {} from "@tomradex/ipc";
import { hasSecret, type UndoRunResult } from "@tomradex/domain";
import type { Context } from "cordis";
import type { Brief, BriefView } from "./brief.js";
import { supersededBy } from "./decisions.js";
import { rests, type Seen, type Doubt, type Due } from "./due.js";
import { isConfirmed } from "./entry.js";
import type { LookAnswer, Looks } from "./looks.js";
import { PERSON, RULES_MAX_CHARS, seenOf, type BrokenOf, type Keeper, type Verdict } from "./keeper.js";
import type { WaitReason } from "./ledger.js";
import { LESSONS_TOLD_MAX, ruleLineOf, whenOf, type LessonFrom } from "./lessons.js";
import { RULES_FILE } from "./rules.js";
import { hashOf } from "./split.js";
import { shown, withoutGaps } from "./text.js";
import type { Entry, Kind } from "./types.js";

export interface RulesView {
  body: string;
  file: string | null;
  max: number;
  /** The file is there and cannot be read. */
  unread: boolean;
  /** How many rules and decisions are kept that do not read, and which, to name them by. */
  broken: number;
  brokenSeen: string;
  /** How many entries are of no kind this version knows. */
  unknown: number;
  /** Rules that look as if they held a key. */
  secrets: string[];
}

/** Something the person is to look at. `why` beside the reasons to wait: `proposed`, a decision told as not agreed on; `changed`, a rule whose words changed without them. */
export interface WaitingView {
  id: string;
  /** Another whenever anything shown here is: the answer names what it was given to. */
  rev: string;
  /** The ticket a lesson is to hold until. */
  until: string | null;
  why: WaitReason | "proposed" | "changed";
  kind: Kind;
  title: string;
  areas: string[];
  /** The decision that a yes to this one replaces. */
  supersedes: { id: string; title: string | null } | null;
  /** What it would say; null for something taken away. */
  text: string | null;
  /** What is told now. */
  now: string | null;
  file: string | null;
  by: string | null;
  said: string | null;
  at: number;
}

export type LessonStanding = "unconfirmed" | "confirmed" | "resting" | "withdrawn";

export interface LessonView {
  id: string;
  /** Another whenever anything of it is: the person's answer names what they read. */
  rev: string;
  title: string;
  when: string;
  body: string;
  standing: LessonStanding;
  from: LessonFrom;
  ticket: string | null;
  at: number;
  /** How often an agent opened it on this computer. */
  reads: number;
  /** Unconfirmed and unread for so long that no agent is told of it. */
  idle: boolean;
  /** Why the person is to look at it again. */
  due: Due | null;
  /** How many conversations ran into it. */
  hits: number;
  /** The ticket it is to hold until is closed. */
  until: string | null;
  doubt: Doubt | null;
  /** What it would say as a rule. */
  rule: string;
}

export interface LessonsView {
  /** Whether agents leave lessons and are given them, by this computer's settings. */
  on: boolean;
  lessons: LessonView[];
  /** How many are in use, and how many of those agents are given. */
  used: number;
  max: number;
  /** How many are kept that do not read, and which, to name them by. */
  broken: number;
  brokenSeen: string;
  /** How many a newer Tomrade may know, and this one does not. */
  unknown: number;
  /** Whether anybody can read the rule or the ticket a lesson is made into. */
  isPublic: boolean;
}

/** What one conversation had written, on the word it passed on. */
export interface RecordedView {
  session: string;
  by: string;
  at: number;
  entries: { label: string; said: string | null }[];
}

declare module "@tomradex/ipc" {
  interface Channels {
    "memory.brief": (projectId: string) => BriefView;
    /** `seen`: the text the editor began from; what others changed since stands. */
    "memory.setBrief": (projectId: string, body: string, seen: string) => BriefView;
    "memory.restoreBrief": (projectId: string) => BriefView;
    /** Has a model write it shorter, which then waits for the person. False where there is nothing to cut. */
    "memory.shortenBrief": (projectId: string) => boolean;
    /** `rev`: of the part as the person read it. */
    "memory.confirmFact": (projectId: string, id: string, rev: string) => BriefView;
    "memory.rules": (projectId: string) => RulesView;
    /** `seen`: the text the editor began from; other rules by now are not written over. */
    "memory.setRules": (projectId: string, body: string, seen: string) => RulesView;
    /** Removes what does not read: rules and decisions, or lessons. `seen`: `brokenSeen` as the person had it; others by now are not removed. */
    "memory.dropBroken": (projectId: string, of: BrokenOf, seen: string) => void;
    "memory.waiting": (projectId: string) => WaitingView[];
    /** `rev`: of the view the person answered. */
    "memory.settle": (projectId: string, id: string, yes: boolean, rev: string) => void;
    "memory.lessons": (projectId: string) => LessonsView;
    /** `rev`: of the lesson as the person read it; `seen`: what they were shown beside it. */
    "memory.judge": (projectId: string, id: string, rev: string, verdict: Verdict, seen: Seen) => LessonsView;
    "memory.lookAgain": (projectId: string, id: string, rev: string, answer: LookAnswer, seen: Seen) => LessonsView;
    "memory.recorded": (projectId: string) => RecordedView[];
    "memory.takeBack": (projectId: string, session: string) => UndoRunResult;
  }
  interface Broadcasts {
    "memory.changed": (projectId: string) => void;
    "memory.personalChanged": () => void;
  }
}

const RECORDED = 100;

/** Writes of a project go one at a time, each made on what the one before left. */
export type InTurn = <T>(projectId: string, run: () => Promise<T>) => Promise<T>;

export interface ScreensHost {
  lessonsOn(): boolean;
  inTurn: InTurn;
}

/** The person's own side of the memory: what Tomrade's screens show of it, and what is done with an answer given there. */
export class Screens {
  constructor(
    private readonly home: Context,
    private readonly keeper: Keeper,
    private readonly looks: Looks,
    private readonly brief: Brief,
    private readonly host: ScreensHost
  ) {}

  private rulesView(projectId: string): RulesView {
    const dir = this.home.get("storage")?.artifactDirFor(projectId);
    const { entries, unread } = this.keeper.now(projectId);
    const broken = this.keeper.broken(projectId, "rules");
    return {
      body: this.keeper.rulesAsWritten(projectId),
      file: dir ? `${dir}/${RULES_FILE}` : null,
      max: RULES_MAX_CHARS,
      unread: unread.includes(RULES_FILE),
      broken: broken.length,
      brokenSeen: seenOf(broken),
      unknown: this.keeper.unknown(projectId, "rules"),
      secrets: entries.filter((entry) => entry.kind === "rule" && hasSecret(entry.body)).map((entry) => entry.title)
    };
  }

  private waitingViews(projectId: string): WaitingView[] {
    const { entries } = this.keeper.now(projectId);
    const rules = this.keeper.rulesAsWritten(projectId);
    const replaced = (number: string | null) => number === null ? null : { id: number, title: entries.find((entry) => entry.kind === "decision" && entry.meta.number === number)?.title ?? null };
    const view = (item: Omit<WaitingView, "rev">): WaitingView => {
      const said = {
        ...item, title: shown(item.title), areas: item.areas.map(shown), text: item.text === null ? null : withoutGaps(shown(item.text)), now: item.now === null ? null : withoutGaps(shown(item.now)),
        said: item.said === null ? null : shown(item.said), supersedes: item.supersedes && { id: shown(item.supersedes.id), title: item.supersedes.title && shown(item.supersedes.title) }
      };
      return { ...said, rev: hashOf(JSON.stringify([said.why, said.title, said.areas, said.supersedes, said.text, said.now, said.until])) };
    };
    const waiting = this.keeper.ledger.waiting(projectId).map((item): WaitingView => {
      const kind: Kind = item.entry?.kind ?? (item.about === "fact" ? "fact" : item.about === RULES_FILE ? "rule" : "decision");
      const file = item.why === "outside" ? item.about : null;
      const old = file ? this.keeper.changedBy(projectId, item) : item.why === "contested" ? entries.find((entry) => entry.id === item.entry?.id) : undefined;
      const isRules = file === RULES_FILE;
      const isBrief = kind === "fact" && !item.entry;
      return view({
        id: item.id, why: item.why, until: this.untilOf(projectId, item.entry), kind, title: item.entry?.title ?? old?.title ?? (isBrief ? this.keeper.words()("brief") : item.about), areas: item.entry?.areas ?? [], supersedes: replaced(item.supersedes),
        text: isRules && item.text !== null ? this.keeper.rulesWith(projectId, item) : isBrief ? this.keeper.briefWith(projectId, item) : item.text, now: isRules ? rules : isBrief ? this.brief.body(projectId) : (old?.body ?? null), file,
        by: item.origin?.by ?? null, said: item.origin?.said ?? null, at: item.at
      });
    });
    const agreed = this.keeper.ledger.agreed(projectId);
    const unconfirmed = this.keeper.unconfirmed(projectId).map((entry) => view({
      id: entry.id, until: this.untilOf(projectId, entry), why: entry.kind === "rule" ? "changed" : "proposed", kind: entry.kind, title: entry.title, areas: entry.areas,
      supersedes: entry.kind === "decision" ? replaced(supersededBy(entry.body)) : null, text: entry.body,
      now: agreed.get(entry.id)?.body ?? null, file: null, by: null, said: null, at: entry.updatedAt
    }));
    return [...waiting, ...unconfirmed].sort((a, b) => a.at - b.at);
  }

  private untilOf(projectId: string, entry: Entry | null | undefined): string | null {
    const key = entry?.kind === "lesson" ? this.looks.untilKey(projectId, entry) : null;
    return key && shown(key);
  }

  /** The person's answer to what they were shown, and to nothing it became since. */
  private async answer(projectId: string, id: string, yes: boolean, rev: string): Promise<void> {
    const view = this.waitingViews(projectId).find((item) => item.id === id);
    if (view && view.rev !== rev) throw new Error(this.keeper.words()("reviewMoved"));
    await this.keeper.settle(projectId, id, yes);
  }

  private lessonsView(projectId: string): LessonsView {
    const traceOf = this.keeper.ledger.traces(projectId);
    const dueOf = this.looks.due(projectId);
    const now = Date.now();
    const lessons = this.keeper.lessons(projectId).map((entry): LessonView => {
      const trace = traceOf(entry.id);
      const due = dueOf(entry, trace);
      const doubt = due === "doubted" ? trace.doubt : null;
      const until = this.looks.untilKey(projectId, entry);
      const standing: LessonStanding = entry.status === "dormant" ? "resting" : entry.status !== "active" ? "withdrawn" : isConfirmed(entry) ? "confirmed" : "unconfirmed";
      return {
        id: entry.id, rev: entry.rev, title: shown(entry.title), when: shown(whenOf(entry)), body: shown(entry.body), standing, from: entry.meta.from === "person" ? "person" : "found",
        ticket: typeof entry.meta.ticket === "string" ? shown(entry.meta.ticket) : null, at: entry.updatedAt, reads: trace.reads,
        idle: rests(entry, trace, now), due, hits: trace.hits, until: until && shown(until),
        rule: shown(ruleLineOf(entry)),
        doubt: doubt && { ...doubt, title: shown(doubt.title), when: shown(doubt.when), body: shown(doubt.body) }
      };
    });
    const broken = this.keeper.broken(projectId, "lessons");
    return { on: this.host.lessonsOn(), lessons: lessons.sort((a, b) => b.at - a.at), used: lessons.filter((lesson) => lesson.standing !== "withdrawn" && lesson.standing !== "resting" && !lesson.idle).length, max: LESSONS_TOLD_MAX, broken: broken.length, brokenSeen: seenOf(broken), unknown: this.keeper.unknown(projectId, "lessons"), isPublic: this.keeper.isPublic(projectId) };
  }

  private recorded(projectId: string): RecordedView[] {
    const views = new Map<string, RecordedView>();
    const { ledger } = this.keeper;
    const doubts = ledger.doubts(projectId);
    // Taken back whole, a conversation is shown whole, however long ago it wrote.
    const rows = new Map(ledger.history(projectId, RECORDED).map((row) => [row.seq, row]));
    for (const session of new Set(doubts.map((doubt) => doubt.session))) for (const row of ledger.of(projectId, { session })) rows.set(row.seq, row);
    for (const row of [...rows.values()].sort((a, b) => b.seq - a.seq)) {
      const { session, by, said } = row.origin;
      if (row.undoneAt !== null || !session) continue;
      const view = views.get(session) ?? { session, by, at: row.at, entries: [] };
      view.entries.push({ label: shown(row.label), said: said === null ? null : shown(said) });
      views.set(session, view);
    }
    // One that only doubted something is taken back like any other.
    for (const { session, by, title, at } of doubts) {
      const view = views.get(session) ?? { session, by, at, entries: [] };
      view.entries.push({ label: shown(title), said: null });
      views.set(session, { ...view, at: Math.max(view.at, at) });
    }
    return [...views.values()].sort((a, b) => b.at - a.at);
  }

  serve(ctx: Context): void {
    const { keeper } = this;
    ctx.ipc.handle("memory.rules", (projectId) => this.rulesView(projectId));
    ctx.ipc.handle("memory.setRules", (projectId, body, seen) => this.host.inTurn(projectId, async () => {
      await keeper.editRules(projectId, body, PERSON, seen);
      return this.rulesView(projectId);
    }));
    ctx.ipc.handle("memory.brief", (projectId) => this.brief.view(projectId));
    const written = (projectId: string, write: () => Promise<void>) => this.host.inTurn(projectId, async () => {
      await write();
      return this.brief.view(projectId);
    });
    ctx.ipc.handle("memory.setBrief", (projectId, body, seen) => written(projectId, () => this.brief.save(projectId, body, seen)));
    ctx.ipc.handle("memory.restoreBrief", (projectId) => written(projectId, () => this.brief.back(projectId)));
    ctx.ipc.handle("memory.shortenBrief", (projectId) => this.brief.shorten(projectId, PERSON));
    ctx.ipc.handle("memory.confirmFact", (projectId, id, rev) => written(projectId, () => keeper.confirmFact(projectId, id, rev)));
    ctx.ipc.handle("memory.dropBroken", (projectId, of, seen) => this.host.inTurn(projectId, () => keeper.dropBroken(projectId, of, seen)));
    ctx.ipc.handle("memory.waiting", (projectId) => this.waitingViews(projectId));
    ctx.ipc.handle("memory.settle", (projectId, id, yes, rev) => this.host.inTurn(projectId, () => this.answer(projectId, id, yes, rev)));
    ctx.ipc.handle("memory.lessons", (projectId) => this.lessonsView(projectId));
    ctx.ipc.handle("memory.judge", (projectId, id, rev, verdict, seen) => this.host.inTurn(projectId, async () => {
      await this.looks.judge(projectId, id, rev, verdict, seen);
      return this.lessonsView(projectId);
    }));
    ctx.ipc.handle("memory.lookAgain", (projectId, id, rev, answer, seen) => this.host.inTurn(projectId, async () => {
      await this.looks.answer(projectId, id, rev, answer, seen);
      return this.lessonsView(projectId);
    }));
    ctx.ipc.handle("memory.recorded", (projectId) => this.recorded(projectId));
    ctx.ipc.handle("memory.takeBack", (projectId, session) => this.host.inTurn(projectId, () => keeper.takeBack(projectId, { session })));
  }
}
