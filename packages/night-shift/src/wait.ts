import { requeued } from "./edit.js";
import type { NightShift, ShiftTicket } from "./rules.js";

/**
 * Why a run does not wait for another ticket on an agent's word. `again`: one wait a ticket a run. `cycle`: that
 * ticket waits on this one. `halted`: the run starts nothing more. `unworked`: nobody is working that ticket, or it
 * stopped. `unmerged`: no longer given, now that a run holds at a review gate for what waits on it; kept for runs
 * that recorded it.
 */
export type WaitRefused = "again" | "cycle" | "halted" | "unworked" | "unmerged";

/** The ticket an agent says its own cannot be delivered before, as the backlog has it when it says so. */
export interface WaitOn {
  itemId: string;
  key: string;
  /** Outside the run and at work there: Doing or Verifying. */
  elsewhere: boolean;
  /** It waits on the asking ticket, directly or through others. */
  cycle: boolean;
}

/**
 * Whether a run may put a ticket back in its queue because its agent says another must land first. Nothing here
 * asks whether that is true: waiting costs nothing, and going on once is all it can spend. What it does ask is
 * whether the wait can end: one on a ticket at its review gate ends when the person merges it, as a planned
 * dependant's does.
 */
export function cannotWait(shift: NightShift, ticket: Pick<ShiftTicket, "waited">, on: WaitOn): WaitRefused | null {
  if (ticket.waited) return "again";
  if (on.cycle) return "cycle";
  if (shift.halt) return "halted";
  const upstream = shift.tickets.find((t) => t.itemId === on.itemId);
  if (!upstream) return on.elsewhere ? null : "unworked";
  if (upstream.state === "failed" || upstream.state === "needs-you" || upstream.state === "skipped") return "unworked";
  if (upstream.state === "delivered" && (upstream.merge === "refused" || upstream.approval === "person")) return "unworked";
  return null;
}

/** A ticket as it waits for another: back in the queue as a retried one is, with what it waits on. */
export function parked(ticket: ShiftTicket, on: Pick<WaitOn, "itemId" | "key">, text: string, now: number): ShiftTicket {
  const { retriedAt: _retried, waitRefused: _refused, ...rest } = requeued(ticket, now);
  return { ...rest, waited: { itemId: on.itemId, key: on.key, at: now, text } };
}

/** What the asking agent reads when the run cannot wait; the person reads the same in their own language. */
export const REFUSED_TO_AGENT: Record<WaitRefused, string> = {
  again: "this ticket has waited once in this run already",
  cycle: "that ticket waits on this one in turn",
  halted: "the run starts nothing more",
  unworked: "nobody is working on that ticket, in this run or elsewhere",
  unmerged: "this run does not merge that ticket by itself"
};

/** What a ticket's agent is told about waiting, beside what it is told about findings. */
export const waitLine = (key: string): string =>
  `If this ticket cannot be delivered until another ticket lands, do not work around it: call wait_for_ticket with from: "${key}", on: that ticket's key, and why, then end your turn.`;

/** What the agent of a ticket that waited is told when its turn comes again. */
export const waitedLine = (key: string): string =>
  `${key}, which this ticket waited on, has merged. Bring your branch up to date with the default branch first, then carry on from where the work stopped.`;
