import { contract, errorMessage } from "@tomradex/contracts";
import { CLOSED_STATUSES, type Item } from "@tomradex/domain";
import type { Context } from "cordis";
import { dueOf, untilOf, type Due, type Seen, type Trace } from "./due.js";
import { contentHash } from "./entry.js";
import { PERSON, type Keeper, type Verdict } from "./keeper.js";
import type { Origin } from "./ledger.js";
import { ruleLineOf, whenOf } from "./lessons.js";
import { shown } from "./text.js";
import type { Entry } from "./types.js";

/**
 * The person's answer to a lesson they are to look at again. `keep`: it stands as it is. `amend`: in the words the agent
 * that doubts it gave. `rule`: a rule from now on, and the lesson set aside. `ticket`: one is filed for what is behind it.
 */
export type LookAnswer = "keep" | "amend" | "rule" | "ticket";

const isOpen = (item: Item): boolean => !(CLOSED_STATUSES as readonly string[]).includes(item.status);
/** What a lesson says of the ticket that ends the need for it. The id stays when a merge gives the ticket another key. */
export const untilMeta = (item: Item) => ({ until: item.key, untilId: item.id });

/** What is done with a lesson that is due for another look. Nothing here happens but by the person's own press. */
export class Looks {
  constructor(
    private readonly home: Context,
    private readonly keeper: Keeper
  ) {}

  private ticketOf(projectId: string, entry: Entry): Item | null {
    const items = contract(this.home, "items");
    const [key, id] = [untilOf(entry), entry.meta.untilId];
    if (!items || key === null) return null;
    return (typeof id === "string" ? items.get(projectId, id) : null) ?? this.byKey(projectId, key);
  }

  /** Tickets are found by their number, so the rest of the key is compared here. */
  private byKey(projectId: string, key: string): Item | null {
    const item = contract(this.home, "items")?.getByKey(projectId, key);
    return item?.key.toLowerCase() === key.toLowerCase() ? item : null;
  }

  openTicket(projectId: string, key: string): Item | null {
    const item = this.byKey(projectId, key);
    return item && isOpen(item) ? item : null;
  }

  /** The key the ticket has now; the one it had where it is gone. */
  untilKey(projectId: string, entry: Entry): string | null {
    return this.ticketOf(projectId, entry)?.key ?? untilOf(entry);
  }

  /** Whether the ticket is closed, or gone. Without the tickets at hand none is known to be. */
  private isOver(projectId: string, entry: Entry): boolean {
    try {
      const item = this.ticketOf(projectId, entry);
      return untilOf(entry) !== null && !!contract(this.home, "items") && !(item && isOpen(item));
    } catch (error) {
      this.home.logger.warn(`memory: the ticket of a lesson was not looked up: ${errorMessage(error)}`);
      return false;
    }
  }

  due(projectId: string): (entry: Entry, trace: Trace) => Due | null {
    const now = Date.now();
    return (entry, trace) => dueOf(entry, trace, (one) => this.isOver(projectId, one), now);
  }

  /** The words against it that the person is shown, if any: none for one that is withdrawn. */
  private doubtOf(projectId: string, lesson: Entry) {
    const trace = this.keeper.ledger.traces(projectId)(lesson.id);
    return this.due(projectId)(lesson, trace) === "doubted" ? trace.doubt : null;
  }

  /** The doubt the person had before them; another may have come since. */
  private read(projectId: string, lesson: Entry, seen: Seen) {
    const now = this.doubtOf(projectId, lesson);
    if ((now?.id ?? null) !== seen.doubt) throw new Error(this.keeper.words()("reviewMoved"));
    return now;
  }

  /** The person's word on a lesson. `seen` left out where they were shown neither doubt nor reason: then those stay. */
  async judge(projectId: string, id: string, rev: string, verdict: Verdict, seen?: Seen, origin: Origin = PERSON): Promise<void> {
    const looked = verdict !== "withdraw";
    const lesson = this.keeper.lessonAt(projectId, id, rev);
    if (looked && seen) this.read(projectId, lesson, seen);
    const whole = this.isWhole(projectId, lesson, seen);
    await this.keeper.judge(projectId, id, rev, verdict, origin);
    if (!looked) return;
    if (verdict !== "rest" && seen?.due === "closed") await this.passOver(projectId, id);
    this.keeper.ledger.look(projectId, id, seen?.doubt ?? null, whole);
  }

  /** Whether the person was told that conversations ran into it, where they did: else that is still to be asked. */
  private isWhole(projectId: string, lesson: Entry, seen?: Seen): boolean {
    const left = dueOf(lesson, { ...this.keeper.ledger.traces(projectId)(lesson.id), doubt: null }, () => false, Date.now());
    return (left !== "often" && left !== "again") || seen?.due === left;
  }

  /** The person was told its ticket is closed, and said it holds: they are not asked for that again. */
  private async passOver(projectId: string, id: string): Promise<void> {
    const lesson = this.keeper.lessons(projectId).find((one) => one.id === id);
    if (!lesson || !this.isOver(projectId, lesson)) return;
    await this.keeper.rewrite(projectId, id, lesson.rev, ({ meta: { until: _until, untilId: _id, ...meta }, ...entry }) => ({ ...entry, meta, updatedAt: Date.now() }));
  }

  /** `rev` and `seen` name what the person had before them. */
  async answer(projectId: string, id: string, rev: string, answer: LookAnswer, seen: Seen): Promise<void> {
    const { keeper } = this;
    const lesson = keeper.lessonAt(projectId, id, rev);
    const said = this.read(projectId, lesson, seen);
    const whole = this.isWhole(projectId, lesson, seen);
    const now = Date.now();
    if (answer === "keep") {
      if (seen.due === "closed") await this.passOver(projectId, id);
    } else if (answer === "amend") {
      if (!said) throw new Error(keeper.words()("reviewMoved"));
      await keeper.rewrite(projectId, id, rev, (entry) => {
        const next = { ...entry, title: said.title, body: said.body, areas: said.when ? [said.when] : [], updatedAt: now };
        return { ...next, confirmed: contentHash(next) };
      });
    } else if (answer === "rule") {
      const line = ruleLineOf(lesson);
      if (!keeper.sameRule(projectId, line)) await keeper.addRule(projectId, line, PERSON);
      await keeper.judge(projectId, id, rev, "rest");
    } else {
      const item = this.file(projectId, lesson);
      await keeper.rewrite(projectId, id, rev, (entry) => ({ ...entry, meta: { ...entry.meta, ...untilMeta(item) }, updatedAt: now }));
    }
    keeper.ledger.look(projectId, id, seen.doubt, whole);
  }

  private file(projectId: string, lesson: Entry): Item {
    const w = this.keeper.words();
    const [items, boards] = [contract(this.home, "items"), contract(this.home, "boards")];
    if (!items || !boards) throw new Error(w("noTickets"));
    const title = w("causeTitle", { title: shown(lesson.title) });
    // Filed before, where the lesson could not be written afterwards.
    const there = items.list({ projectId }).find((item) => item.title === title && isOpen(item));
    if (there) return there;
    const when = whenOf(lesson);
    const body = [w("causeBody"), ...(when ? [w("when", { when: shown(when) })] : []), shown(lesson.body)].join("\n\n");
    return items.create({ projectId, boardId: boards.defaultFor(projectId).id, title, body, by: "human" });
  }
}
