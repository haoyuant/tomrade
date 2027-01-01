import { newGoal } from "./goal.js";
import type { NightShift, NodeConfig, ShiftStep, ShiftTicket, TicketState } from "./rules.js";

/** A change to a run's plan, already checked once: a pass applies it, so nothing else writes the run. */
export interface ShiftEdit {
  add: ShiftTicket[];
  /** `stop` is the person's word to end an agent at work; without it, only a ticket not begun leaves. */
  remove: { itemId: string; stop: boolean }[];
  /** A node's config by ticket id; null clears it back to the run's. */
  nodes: Record<string, NodeConfig | null>;
  /** Tickets that stopped, to put back in the queue. */
  retry?: string[];
  /** What the run is for from now on; null ends its goal, absent leaves it. */
  goal?: string | null;
  /** It was asked for where others hear: from now on its agents are not told what is the person's own. */
  overheard?: true;
}

const AT_WORK = new Set<TicketState>(["running", "limited", "needs-you"]);

/** Why a ticket cannot leave as asked; null when it can. What is settled stays, as the run's history. */
export function cannotRemove(ticket: Pick<ShiftTicket, "state">, stop: boolean): "settled" | "working" | null {
  if (ticket.state === "queued") return null;
  if (!AT_WORK.has(ticket.state)) return "settled";
  return stop ? null : "working";
}

/** Why a ticket cannot go back in the queue; null when it can. Only one that stopped short of a delivery has anything to go back for. */
export function cannotRetry(ticket: Pick<ShiftTicket, "state">): "going" | "settled" | null {
  if (ticket.state === "failed" || ticket.state === "skipped" || ticket.state === "needs-you") return null;
  return ticket.state === "delivered" || ticket.state === "done" ? "settled" : "going";
}

/** A stopped ticket as it waits again: its conversation, branch, config and the agent it moved to stay, what the run counted against it does not. */
export function requeued(ticket: ShiftTicket, now: number): ShiftTicket {
  const { limit: _limit, approval: _approval, judged: _judged, judgement: _judgement, outages: _outages, sessionId: _sessionId, ...rest } = ticket;
  return { ...rest, state: "queued", why: null, startedAt: null, nudgedAt: null, resumes: 0, limitedUntil: null, merge: "none", mergeAt: null, mergeWaits: 0, reviewWaits: 0, reviewQueued: 0, mergeHead: undefined, conflictRetried: false, retriedAt: now };
}

/**
 * The change as the run stands when a pass reaches it. The run may have moved on since it was checked:
 * a ticket that has started since is left alone and said so, never stopped on a word about a ticket not begun.
 */
export function applyEdit(shift: NightShift, edit: ShiftEdit, now: number): { shift: NightShift; steps: ShiftStep[]; stopping: ShiftTicket[] } {
  const steps: ShiftStep[] = [];
  const stopping: ShiftTicket[] = [];
  const removed: string[] = [];
  const say = (kind: ShiftStep["kind"], t: ShiftTicket, why: ShiftStep["why"] = null) => steps.push({ at: now, kind, itemId: t.itemId, key: t.key, title: t.title, why });
  const leaving = new Map(edit.remove.map((r) => [r.itemId, r.stop]));
  const retrying = new Set(edit.retry ?? []);
  const tickets = shift.tickets.flatMap((t): ShiftTicket[] => {
    if (retrying.has(t.itemId)) {
      if (cannotRetry(t)) {
        say("edit-refused", t, { kind: "edit-late" });
        return [t];
      }
      say("retried", t);
      return [requeued(t, now)];
    }
    const stop = leaving.get(t.itemId);
    if (stop !== undefined) {
      if (cannotRemove(t, stop)) {
        say("edit-refused", t, { kind: "edit-late" });
        return [t];
      }
      say("removed", t);
      if (t.state === "queued") {
        removed.push(t.itemId);
        return [];
      }
      stopping.push(t);
      const { limit: _limit, ...rest } = t;
      return [{ ...rest, state: "skipped", why: { kind: "removed" }, limitedUntil: null }];
    }
    if (!(t.itemId in edit.nodes)) return [t];
    if (t.state !== "queued") {
      say("edit-refused", t, { kind: "edit-late" });
      return [t];
    }
    say("reconfigured", t);
    const { config: _config, configFrom: _from, ...rest } = t;
    const config = edit.nodes[t.itemId];
    return [config && Object.keys(config).length ? { ...rest, config, configFrom: { kind: "manual" } } : rest];
  });
  const known = new Set(tickets.map((t) => t.itemId));
  for (const t of edit.add) {
    if (known.has(t.itemId)) continue;
    known.add(t.itemId);
    tickets.push({ ...t, joinedAt: now });
    say("joined", t);
  }
  const { goal: before, ...run } = shift;
  const goal = edit.goal === undefined || edit.goal === before?.text ? before : edit.goal === null ? undefined : newGoal(edit.goal);
  return { shift: { ...run, ...(edit.overheard ? { overheard: true as const } : {}), ...(goal ? { goal } : {}), tickets, ...(removed.length ? { removed: [...new Set([...(shift.removed ?? []), ...removed])] } : {}) }, steps, stopping };
}
