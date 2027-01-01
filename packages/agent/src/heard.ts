import { personalTold, type Memory, type Outlet } from "@tomradex/memory";
import type { AgentStore, Asker } from "./store.js";
import type { ThreadSummary } from "./thread.js";

/** Says of a conversation shown elsewhere whether others hear it, as in a group chat. */
export type Hearer = (projectId: string, threadId: string) => boolean;
/** Conversations at work: each may have an agent that connects or starts another. */
export type AtWork = () => { projectId: string; id: string }[];
/** A session of an agent's own, as in a terminal: by Tomrade's id for it, and by its agent's once that is known. */
export interface OwnSession { id: string; threadId: string | null; externalId: string | null }

/** Whether what someone sets going is for others than the person: they asked for it, or they hear what comes of it. */
export const forOthers = (by: Asker): boolean => !!(by.guest || by.unpaired || by.overheard);

/**
 * Who hears a conversation, and whether it was told what is the person's own: the one place either is asked and noted.
 * Both go by the whole of it: the conversations it was opened under, which it reports to, and any other that goes on
 * with the same session of its agent's.
 */
export class Heard {
  private readonly hearers = new Set<Hearer>();
  private readonly working = new Set<AtWork>();

  constructor(
    private readonly store: AgentStore,
    private readonly memory: () => Pick<Memory, "deliver">,
    private readonly warn: (error: unknown) => void
  ) {}

  by(hearer: Hearer): () => void {
    this.hearers.add(hearer);
    return () => void this.hearers.delete(hearer);
  }

  /** Has whoever runs conversations say which are at work. */
  atWork(work: AtWork): () => void {
    this.working.add(work);
    return () => void this.working.delete(work);
  }

  /** Whether others hear what a conversation says, or once did: what is the person's own is told to it no more. */
  overheard(projectId: string, threadId: string): boolean {
    const all = this.store.wholeOf(projectId, threadId);
    let unsure = false;
    const heard = this.store.marked("overheard", projectId, all) || [...this.hearers].some((hears) => all.some((id) => {
      try {
        return hears(projectId, id);
      } catch (error) {
        this.warn(error);
        unsure = true;
        return false;
      }
    }));
    // Noted for good only when somebody said so: a hearer that failed may answer the next time.
    if (heard) this.store.setOverheard(projectId, threadId);
    return heard || unsure;
  }

  /**
   * Whether a conversation others hear is at work, in whichever project: a session that connects and says nothing of
   * itself may be its agent, or one that agent started.
   */
  maybeOverheard(): boolean {
    return [...this.working].some((work) => work().some(({ projectId, id }) => this.store.isOpen(projectId) && this.overheard(projectId, id)));
  }

  /** Whether it knows what is the person's own, and may say so where others come to hear it. */
  told(projectId: string, threadId: string): boolean {
    return this.store.marked("told", projectId, this.store.wholeOf(projectId, threadId));
  }

  /** The same of a session of an agent's own, and of the conversation it goes on with. */
  toldSession(projectId: string, { threadId, externalId }: OwnSession): boolean {
    return (!!threadId && this.told(projectId, threadId)) || (!!externalId && this.store.sessionMarked("told", externalId));
  }

  /** Others have a part in a session of an agent's own from now on: noted before their words are in it. */
  joinSession(projectId: string, { id, threadId, externalId }: OwnSession): void {
    if (threadId) this.store.setOverheard(projectId, threadId);
    for (const known of [id, externalId]) if (known) this.store.markSession("overheard", known);
  }

  /** Whether they had; it may have got its agent's id only since. */
  joinedSession({ id, externalId }: Pick<OwnSession, "id" | "externalId">): boolean {
    return [id, externalId].some((known) => !!known && this.store.sessionMarked("overheard", known));
  }

  /** Whether it is the person's alone to go on with, and `by` is somebody else. */
  closedTo(projectId: string, threadId: string, by: Asker): boolean {
    return !!(by.guest || by.unpaired) && this.told(projectId, threadId);
  }

  /**
   * Of the conversations on the same work, newest first, the one that what `by` asks for goes on in: for others never one
   * that knows what is the person's own, for the person that one before any other, and `asked` where it may be had.
   * `left` is the one a new conversation stands in for, when there is none to go on in.
   */
  choose(projectId: string, threads: readonly ThreadSummary[], by: Asker, asked?: string): { on: ThreadSummary | null; left: ThreadSummary | null } {
    const wanted = [...threads].sort((a, b) => Number(b.id === asked) - Number(a.id === asked));
    const knows = (one: ThreadSummary) => this.told(projectId, one.id);
    if (forOthers(by)) {
      const on = wanted.find((one) => !knows(one)) ?? null;
      return { on, left: on ? null : wanted[0] ?? null };
    }
    return { on: wanted.find((one) => one.id === asked || knows(one)) ?? wanted[0] ?? null, left: null };
  }

  /** For what a terminal's agent is started with, which others at this computer may read: where to ask for it, not the words. */
  pointer(projectId: string, threadId: string): string | null {
    if (this.overheard(projectId, threadId) || !personalTold(this.memory(), { projectId, audience: "person" }, "ticket")) return null;
    return "The user has rules of their own for all their projects: call get_project_rules before you start, and keep to them.";
  }

  /** What is the person's own, for this conversation to be told now; null where others hear it, or there is none. */
  tell(projectId: string, threadId: string, outlet: Outlet): string | null {
    if (this.overheard(projectId, threadId)) return null;
    const text = personalTold(this.memory(), { projectId, audience: "person" }, outlet);
    if (text) this.store.setTold(projectId, threadId);
    return text;
  }
}
