/** Whether a run may wait for another ticket on an agent's word: the four checks, from state alone. */
import { expect, it } from "vitest";
import { cannotWait, type NightShift, type ShiftTicket, type WaitOn } from "@tomradex/night-shift";

const ticket = (itemId: string, over: Partial<ShiftTicket> = {}): ShiftTicket => ({
  itemId, key: `TOM-${itemId}`, title: itemId, state: "running", why: null, threadId: null, branch: null, startedAt: null, nudgedAt: null, resumes: 0, limitedUntil: null, merge: "none", mergeAt: null, mergeWaits: 0, conflictRetried: false, ...over
});
const shift = (tickets: ShiftTicket[], over: Partial<NightShift> = {}, autoMerge = true): NightShift => ({
  id: "s", projectId: "p", tickets, status: "running", halt: null, startedAt: 0, deadlineAt: 1, endedAt: null, failStreak: 0, spentUsd: 0, briefPath: null,
  settings: { mode: "run", concurrency: 2, maxMinutes: 60, maxUsd: null, maxFailures: 3, autoMerge, keepAwake: false, judge: false },
  ...over
});
const on = (over: Partial<WaitOn> = {}): WaitOn => ({ itemId: "b", key: "TOM-b", elsewhere: false, cycle: false, ...over });
const a = ticket("a");

it("waits for a ticket of the run that will land and be merged, whatever stage it is at", () => {
  for (const b of [ticket("b", { state: "queued" }), ticket("b"), ticket("b", { state: "limited" }), ticket("b", { state: "delivered", merge: "waiting" }), ticket("b", { state: "delivered", approval: "model" })]) {
    expect(cannotWait(shift([a, b]), a, on())).toBeNull();
  }
});

it("does not wait for one nobody will finish", () => {
  expect(cannotWait(shift([a]), a, on())).toBe("unworked");
  for (const b of [ticket("b", { state: "failed" }), ticket("b", { state: "needs-you" }), ticket("b", { state: "skipped" }), ticket("b", { state: "delivered", merge: "refused" }), ticket("b", { state: "delivered", approval: "person" })]) {
    expect(cannotWait(shift([a, b]), a, on())).toBe("unworked");
  }
});

it("waits for one at work outside the run", () => {
  expect(cannotWait(shift([a]), a, on({ elsewhere: true }))).toBeNull();
});

it("waits for one the person is to merge at its review gate: the run's setting, or the node's own", () => {
  expect(cannotWait(shift([a, ticket("b")], {}, false), a, on())).toBeNull();
  expect(cannotWait(shift([a, ticket("b", { config: { autoMerge: false } })]), a, on())).toBeNull();
  expect(cannotWait(shift([a, ticket("b", { state: "delivered", config: { autoMerge: false }, why: { kind: "review-gate" } })]), a, on())).toBeNull();
});

it("does not wait in a circle, twice, or in a run that starts nothing more", () => {
  const b = ticket("b");
  expect(cannotWait(shift([a, b]), a, on({ cycle: true }))).toBe("cycle");
  expect(cannotWait(shift([a, b]), { waited: { itemId: "c", key: "TOM-c", at: 1, text: "" } }, on())).toBe("again");
  expect(cannotWait(shift([a, b], { halt: "failures" }), a, on())).toBe("halted");
});
