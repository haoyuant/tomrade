import { describe, expect, it } from "vitest";
import { MAX_OUTAGES, MAX_RESUMES, MERGE_WAIT_MS, OUTAGE_WAIT_MAX_MS, OUTAGE_WAIT_MS, OVERTIME_MS, STALL_MS, START_GRACE_MS, advance, failTicket, outOfEngines, settingsFor, stepsBetween, takeOverLine, triedEngines, type NightShift, type SessionFacts, type ShiftSettings, type ShiftTicket, type TicketFacts } from "../src/rules.js";
import { requeued } from "../src/edit.js";

const T0 = 1_000_000;
const ticket = (key: string, over: Partial<ShiftTicket> = {}): ShiftTicket => ({ itemId: key, key, title: key, state: "queued", why: null, threadId: null, branch: null, startedAt: null, nudgedAt: null, resumes: 0, limitedUntil: null, merge: "none", mergeAt: null, mergeWaits: 0, conflictRetried: false, ...over });
const shiftOf = (tickets: ShiftTicket[], settings: Partial<ShiftSettings> = {}, over: Partial<NightShift> = {}): NightShift => ({
  id: "s", projectId: "p", tickets, status: "running", halt: null, startedAt: T0, deadlineAt: T0 + 3_600_000, endedAt: null, failStreak: 0, spentUsd: 0, briefPath: null,
  settings: { mode: "run", concurrency: 2, maxMinutes: 60, maxUsd: null, maxFailures: 3, autoMerge: false, keepAwake: true, judge: true, ...settings }, ...over
});
const facts = (over: Partial<TicketFacts> = {}): TicketFacts => ({ status: "todo", blockers: [], session: null, parkedUntil: null, interrupted: false, outOfBalance: false, outage: false, ...over });
const session = (state: SessionFacts["state"], over: Partial<SessionFacts> = {}): SessionFacts => ({ state, engine: "a", headless: true, blocked: false, asks: false, summary: null, lastEventAt: null, ...over });
const world = (map: Record<string, Partial<TicketFacts>>) => (id: string) => facts(map[id]);
const started = (key: string, over: Partial<ShiftTicket> = {}) => ticket(key, { state: "running", startedAt: T0, nudgedAt: T0, ...over });

describe("starting tickets", () => {
  it("starts no more than the concurrency allows, in the order given", () => {
    const { shift, actions } = advance(shiftOf([ticket("A"), ticket("B"), ticket("C")]), world({}), T0);
    expect(actions).toEqual([{ kind: "start", itemId: "A" }, { kind: "start", itemId: "B" }]);
    expect(shift.tickets.map((t) => t.state)).toEqual(["running", "running", "queued"]);
  });

  it("a ticket that went to asking frees its place for the next", () => {
    const { actions } = advance(shiftOf([started("A"), ticket("B")], { concurrency: 1 }), world({ A: { status: "doing", session: session("waiting", { asks: true }) } }), T0 + 1000);
    expect(actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("holds new tickets while a usage limit is on: they would only hit it too", () => {
    const { shift, actions } = advance(shiftOf([started("A"), ticket("B")]), world({ A: { status: "doing", parkedUntil: T0 + 60_000, session: session("idle") } }), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift.tickets[0]).toMatchObject({ state: "limited", limitedUntil: T0 + 60_000 });
    expect(shift.status).toBe("running");
  });
});

describe("dependencies", () => {
  const chain = () => [ticket("A"), ticket("B")];
  const onA = { blockers: [{ itemId: "A", key: "A" }] };

  it("with automatic merging, a dependant starts once its upstream lands", () => {
    const first = advance(shiftOf(chain(), { autoMerge: true }), world({ B: onA }), T0);
    expect(first.actions).toEqual([{ kind: "start", itemId: "A" }]);
    expect(first.shift.tickets[1]).toMatchObject({ state: "queued", why: { kind: "waits-upstream", keys: ["A"] } });
    const merged = advance(first.shift, world({ A: { status: "done" } }), T0 + 1000);
    expect(merged.actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("without it, each delivery is a review gate: the dependant waits for the person's merge, then starts", () => {
    const first = advance(shiftOf(chain()), world({ B: onA }), T0);
    const gated = advance(first.shift, world({ A: { status: "verifying", session: session("idle") }, B: onA }), T0 + 1000);
    expect(gated.shift.status).toBe("running");
    expect(gated.shift.tickets[0]).toMatchObject({ state: "delivered", why: { kind: "review-gate" } });
    expect(gated.shift.tickets[1]).toMatchObject({ state: "queued", why: { kind: "waits-merge", keys: ["A"] } });
    expect(gated.shift.failStreak).toBe(0);
    const merged = advance(gated.shift, world({ A: { status: "done" } }), T0 + 2000);
    expect(merged.actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("a review gate nobody merged by the deadline leaves the dependant unstarted, which is no failure", () => {
    const first = advance(shiftOf(chain()), world({ B: onA }), T0);
    const gated = advance(first.shift, world({ A: { status: "verifying", session: session("idle") }, B: onA }), T0 + 1000);
    const { shift } = advance(gated.shift, world({ A: { status: "verifying", session: session("idle") }, B: onA }), gated.shift.deadlineAt);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "waits-merge", keys: ["A"] } });
    expect(shift.failStreak).toBe(0);
  });

  it("a review gate with nothing waiting on it does not keep the run open", () => {
    const { shift } = advance(shiftOf([started("A")]), world({ A: { status: "verifying", session: session("idle") } }), T0 + 1000);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[0]).toMatchObject({ state: "delivered", why: { kind: "review-gate" } });
  });

  it("an agent that merges its own work is waited for", () => {
    const first = advance(shiftOf(chain()), world({ B: onA }), T0);
    const { shift } = advance(first.shift, world({ A: { status: "verifying", session: session("running") }, B: onA }), T0 + 1000);
    expect(shift.status).toBe("running");
  });

  it("leaves a dependant of a failed ticket unstarted and says who stopped it", () => {
    const first = advance(shiftOf(chain(), { autoMerge: true }), world({ B: onA }), T0);
    const { shift } = advance(first.shift, world({ A: { status: "doing", session: session("error", { summary: "boom" }) }, B: onA }), T0 + 1000);
    expect(shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "error", text: "boom" } });
    expect(shift.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "upstream-stuck", keys: ["A"] } });
    expect(shift.status).toBe("ended");
  });

  it("holds a dependant, and the run, while an upstream that turned to the person still has its session, and starts it once that lands", () => {
    const first = advance(shiftOf(chain(), { autoMerge: true, mode: "terminal" }), world({ B: onA }), T0);
    const quiet = { status: "doing" as const, session: session("waiting", { headless: false }) };
    const second = advance(first.shift, world({ A: quiet, B: onA }), T0 + 1000);
    expect(second.shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "stopped" } });
    expect(second.shift.tickets[1]).toMatchObject({ state: "queued", why: { kind: "waits-person", keys: ["A"] } });
    expect(second.shift.status).toBe("running");
    const back = advance(second.shift, world({ A: { status: "doing", session: session("running", { headless: false }) }, B: onA }), T0 + 2000);
    expect(back.shift.tickets[0]!.state).toBe("running");
    const landed = advance(back.shift, world({ A: { status: "done" } }), T0 + 3000);
    expect(landed.actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("does not hold a dependant for an upstream that turned to the person once the run is stopped", () => {
    const first = advance(shiftOf(chain(), { autoMerge: true }), world({ B: onA }), T0);
    const { shift } = advance({ ...first.shift, halt: "stopped" }, world({ A: { status: "doing", session: session("idle") }, B: onA }), T0 + START_GRACE_MS + 1000);
    expect(shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "stopped" } });
    expect(shift.tickets[1]!.state).toBe("skipped");
    expect(shift.status).toBe("ended");
  });

  it("says when the wait is on a ticket outside the shift", () => {
    const { shift } = advance(shiftOf([ticket("B")]), world({ B: { blockers: [{ itemId: "Z", key: "Z" }] } }), T0);
    expect(shift.tickets[0]).toMatchObject({ state: "skipped", why: { kind: "waits-outside", keys: ["Z"] } });
    expect(shift.status).toBe("ended");
  });

  it("waits for a ticket at work outside the shift, and starts once it lands", () => {
    const away = { blockers: [{ itemId: "Z", key: "Z", elsewhere: true }] };
    const first = advance(shiftOf([ticket("B")]), world({ B: away }), T0);
    expect(first.actions).toEqual([]);
    expect(first.shift.status).toBe("running");
    expect(first.shift.tickets[0]).toMatchObject({ state: "queued", why: { kind: "waits-elsewhere", keys: ["Z"] } });
    const landed = advance(first.shift, world({}), T0 + 1000);
    expect(landed.actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("an outside ticket nobody works on still ends the wait, even beside one at work", () => {
    const { shift } = advance(shiftOf([ticket("B")]), world({ B: { blockers: [{ itemId: "Z", key: "Z", elsewhere: true }, { itemId: "Y", key: "Y" }] } }), T0);
    expect(shift.tickets[0]).toMatchObject({ state: "skipped", why: { kind: "waits-outside", keys: ["Y"] } });
    expect(shift.status).toBe("ended");
  });

  it("the deadline still ends a wait on a ticket at work elsewhere", () => {
    const { shift } = advance(shiftOf([ticket("B")]), world({ B: { blockers: [{ itemId: "Z", key: "Z", elsewhere: true }] } }), T0 + 3_600_000);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[0]!.state).toBe("skipped");
  });

  it("a cycle ends the shift rather than waiting forever", () => {
    const { shift } = advance(shiftOf(chain(), { autoMerge: true }), world({ A: { blockers: [{ itemId: "B", key: "B" }] }, B: onA }), T0);
    expect(shift.status).toBe("ended");
  });
});

describe("what a session says", () => {
  const after = (f: Partial<TicketFacts>, mode: ShiftSettings["mode"] = "run", at = T0 + START_GRACE_MS + 1) => advance(shiftOf([started("A")], { mode }), world({ A: { status: "doing", ...f } }), at).shift.tickets[0]!;

  it("a question is the person's", () => expect(after({ session: session("waiting", { asks: true, summary: "Which?" }) })).toMatchObject({ state: "needs-you", why: { kind: "asked", text: "Which?" } }));
  it("a credentials stop is the person's", () => expect(after({ session: session("error", { blocked: true, summary: "no access" }) }).state).toBe("needs-you"));
  it("a session that ended undelivered failed", () => expect(after({ session: session("ended") })).toMatchObject({ state: "failed", why: { kind: "ended" } }));
  it("a background session at rest without delivering stopped short", () => expect(after({ session: session("idle") })).toMatchObject({ state: "needs-you", why: { kind: "stopped" } }));
  it("a background session is not judged in its first minute", () => expect(after({ session: session("idle") }, "run", T0 + 1000).state).toBe("running"));
  it("a terminal session that only went quiet is still at work", () => expect(after({ session: session("idle", { headless: false }) }, "terminal").state).toBe("running"));
  it("a terminal agent that stopped its turn without delivering is the person's", () => expect(after({ session: session("waiting", { headless: false }) }, "terminal")).toMatchObject({ state: "needs-you", why: { kind: "stopped" } }));

  it("a ticket stopped at a gate stays failed: it has no session to speak for it", () => {
    const { shift } = advance(shiftOf([started("A", { state: "failed", why: { kind: "gate", text: "no agent" } }), started("B")]), world({ A: { status: "todo" }, B: { status: "doing", session: session("running") } }), T0 + 1000);
    expect(shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "gate" } });
    expect(shift.failStreak).toBe(0);
  });

  it("a session that never showed up is a failure, in time", () => {
    const quiet = advance(shiftOf([started("A")]), world({ A: { status: "doing" } }), T0 + 1000);
    expect(quiet.shift.tickets[0]!.state).toBe("running");
    const gone = advance(shiftOf([started("A")]), world({ A: { status: "doing" } }), T0 + 6 * 60_000);
    expect(gone.shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "never-started" } });
  });

  it("a failed ticket that delivers after all counts as delivered", () => {
    const { shift } = advance(shiftOf([started("A", { state: "failed" }), started("B")]), world({ A: { status: "verifying" }, B: { status: "doing", session: session("running") } }), T0 + 1000);
    expect(shift.tickets[0]!.state).toBe("delivered");
  });
});

describe("limits", () => {
  it("stops starting at the deadline and lets what is at work finish", () => {
    const { shift, actions } = advance(shiftOf([started("A"), ticket("B")]), world({ A: { status: "doing", session: session("running") } }), T0 + 3_600_000);
    expect(shift).toMatchObject({ halt: "deadline", status: "running" });
    expect(actions).toEqual([]);
    const done = advance(shift, world({ A: { status: "verifying", session: session("idle") } }), T0 + 3_700_000).shift;
    expect(done).toMatchObject({ status: "ended", halt: "deadline" });
    expect(done.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "halted", halt: "deadline" } });
  });

  it("stops starting past the spending limit", () => {
    const { shift, actions } = advance(shiftOf([started("A"), ticket("B")], { maxUsd: 5 }, { spentUsd: 5 }), world({ A: { status: "doing", session: session("running") } }), T0 + 1000);
    expect(shift.halt).toBe("budget");
    expect(actions).toEqual([]);
  });

  it("stops after failures in a row, and a delivery in between clears the count", () => {
    const failing = { status: "doing" as const, session: session("error") };
    const two = advance(shiftOf([started("A"), started("B"), ticket("C")], { concurrency: 1, maxFailures: 2 }), world({ A: failing, B: failing }), T0 + 1000).shift;
    expect(two.halt).toBe("failures");
    const cleared = advance(shiftOf([started("A"), started("B"), ticket("C")], { maxFailures: 2 }, { failStreak: 1 }), world({ A: { status: "verifying" }, B: failing }), T0 + 1000).shift;
    expect(cleared.halt).toBeNull();
  });

  it("failTicket counts against the shift", () => {
    expect(failTicket(shiftOf([started("A")]), "A", { kind: "gate", text: "no agent" })).toMatchObject({ failStreak: 1, tickets: [{ state: "failed", why: { kind: "gate" } }] });
  });

  it("stopped: nothing new, nothing merged", () => {
    const { actions } = advance(shiftOf([ticket("A", { state: "delivered" }), ticket("B")], { autoMerge: true }, { halt: "stopped" }), world({ A: { status: "verifying" } }), T0);
    expect(actions).toEqual([]);
  });
});

describe("agents that never finish", () => {
  it("a terminal agent gone quiet gives up its place, and counts again if it speaks up", () => {
    const at = T0 + STALL_MS + 1000;
    const quiet = advance(shiftOf([started("A"), ticket("B")], { mode: "terminal", concurrency: 1 }), world({ A: { status: "doing", session: session("idle", { headless: false, lastEventAt: T0 }) } }), at);
    expect(quiet.shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "stalled" } });
    expect(quiet.actions).toEqual([{ kind: "start", itemId: "B" }]);
    expect(advance(quiet.shift, world({ A: { status: "doing", session: session("running", { headless: false }) }, B: { status: "doing", session: session("running") } }), at + 1000).shift.tickets[0]!.state).toBe("running");
  });

  it("a shift stops watching an hour past its deadline, so it cannot stay open for good", () => {
    const hung = { A: { status: "doing" as const, session: session("running") } };
    const late = advance(shiftOf([started("A"), ticket("B")]), world(hung), T0 + 3_600_000 + OVERTIME_MS - 1000).shift;
    expect(late.status).toBe("running");
    const over = advance(late, world(hung), T0 + 3_600_000 + OVERTIME_MS).shift;
    expect(over).toMatchObject({ status: "ended", halt: "deadline" });
    expect(over.tickets.map((t) => [t.state, t.why?.kind])).toEqual([["needs-you", "overtime"], ["skipped", "halted"]]);
  });
});

describe("going on", () => {
  it("a terminal agent is told to go on once its limit lifts; a background one goes on by itself", () => {
    const limited = started("A", { state: "limited", limitedUntil: T0 + 1000 });
    const terminal = advance(shiftOf([limited], { mode: "terminal" }), world({ A: { status: "doing", session: session("error", { headless: false }) } }), T0 + 2000);
    expect(terminal.actions).toEqual([{ kind: "continue", itemId: "A" }]);
    expect(terminal.shift.tickets[0]).toMatchObject({ state: "running", resumes: 1, limitedUntil: null });
    const run = advance(shiftOf([limited]), world({ A: { status: "doing", session: session("running") } }), T0 + 2000);
    expect(run.actions).toEqual([]);
    expect(run.shift.tickets[0]!.state).toBe("running");
  });

  it("gives up on a ticket that keeps stopping", () => {
    const { shift, actions } = advance(shiftOf([started("A", { state: "limited", limitedUntil: T0, resumes: MAX_RESUMES })], { mode: "terminal" }), world({ A: { status: "doing", session: session("error") } }), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "resumes-spent" } });
  });

  it("takes up a run the app's closing interrupted, not a second one", () => {
    const { actions, shift } = advance(shiftOf([started("A", { threadId: "th" })]), world({ A: { status: "doing", interrupted: true, session: session("running") } }), T0 + START_GRACE_MS + 1);
    expect(actions).toEqual([{ kind: "continue", itemId: "A" }]);
    expect(shift.tickets[0]!.startedAt).toBe(T0);
  });

  it("takes up a background session a restart cut off, whether it was at work or waiting on a permission", () => {
    const cut = { status: "doing" as const, interrupted: true, session: session("lost") };
    const { actions, shift } = advance(shiftOf([started("A"), started("B", { state: "needs-you", why: { kind: "asked", text: "?" } })]), world({ A: cut, B: cut }), T0 + START_GRACE_MS + 1);
    expect(actions).toEqual([{ kind: "continue", itemId: "A" }, { kind: "continue", itemId: "B" }]);
    expect(shift).toMatchObject({ failStreak: 0, tickets: [{ state: "running", resumes: 1 }, { state: "running", why: null }] });
    const spent = advance(shiftOf([started("A", { resumes: MAX_RESUMES })]), world({ A: cut }), T0 + START_GRACE_MS + 1);
    expect(spent.shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "resumes-spent" } });
    const stopped = advance(shiftOf([started("A")], {}, { halt: "stopped" }), world({ A: cut }), T0 + START_GRACE_MS + 1);
    expect(stopped).toMatchObject({ actions: [], shift: { status: "ended", tickets: [{ state: "failed" }] } });
  });

  it("after a restart, one that had turned to the person still waits for them, and holds what depends on it", () => {
    const { shift } = advance(shiftOf([started("A", { state: "needs-you", why: { kind: "stopped" } }), ticket("B")], { autoMerge: true }), world({ A: { status: "doing", session: session("lost") }, B: { blockers: [{ itemId: "A", key: "A" }] } }), T0 + START_GRACE_MS + 1);
    expect(shift).toMatchObject({ status: "running", failStreak: 0, tickets: [{ state: "needs-you", why: { kind: "stopped" } }, { state: "queued", why: { kind: "waits-person" } }] });
  });
});

describe("an outage", () => {
  const down = { status: "doing" as const, outage: true, session: session("error", { summary: "stopped: fetch failed" }) };

  it("is waited out: no failure is counted, nothing new starts meanwhile, and the ticket is tried again", () => {
    const first = advance(shiftOf([started("A"), started("B"), ticket("C")], { concurrency: 3, whenLimited: "switch" }), world({ A: down, B: down }), T0 + 1000);
    expect(first).toMatchObject({ actions: [], shift: { failStreak: 0, halt: null, status: "running" } });
    expect(first.shift.tickets).toMatchObject([{ state: "limited", why: { kind: "outage", text: "stopped: fetch failed" }, limitedUntil: T0 + 1000 + OUTAGE_WAIT_MS }, { state: "limited" }, { state: "queued" }]);
    expect(stepsBetween(shiftOf([started("A")]), { ...first.shift, tickets: first.shift.tickets.slice(0, 1) }, T0).map((s) => s.kind)).toEqual(["outage"]);
    const again = advance(first.shift, world({ A: down, B: down }), T0 + 1000 + OUTAGE_WAIT_MS);
    expect(again.actions).toEqual([{ kind: "continue", itemId: "A" }, { kind: "continue", itemId: "B" }, { kind: "start", itemId: "C" }]);
    expect(again.shift.tickets[0]).toMatchObject({ state: "running", why: null, resumes: 0, outages: 1 });
    expect(again.shift.tickets[0]!.limit).toBeUndefined();
  });

  it("waits longer each time, up to a cap, and out of tries fails the ticket", () => {
    let shift = shiftOf([started("A")]);
    let now = T0;
    const waits: number[] = [];
    for (let i = 0; i < MAX_OUTAGES; i++) {
      shift = advance(shift, world({ A: down }), now).shift;
      waits.push(shift.tickets[0]!.limitedUntil! - now);
      now = shift.tickets[0]!.limitedUntil!;
      shift = { ...advance(shift, world({ A: down }), now).shift, deadlineAt: Number.MAX_SAFE_INTEGER };
    }
    expect(waits.slice(0, 3)).toEqual([OUTAGE_WAIT_MS, 2 * OUTAGE_WAIT_MS, 4 * OUTAGE_WAIT_MS]);
    expect(waits.at(-1)).toBe(OUTAGE_WAIT_MAX_MS);
    expect(advance(shift, world({ A: down }), now).shift).toMatchObject({ failStreak: 1, tickets: [{ state: "failed", why: { kind: "error" } }] });
  });

  it("is not waited out by a run the person stopped, and survives a restart", () => {
    const limited = started("A", { state: "limited", limit: { cause: "outage" }, limitedUntil: T0 + 60_000, why: { kind: "outage", text: "down" }, outages: 1 });
    expect(advance(shiftOf([limited], {}, { halt: "stopped" }), world({ A: down }), T0).shift).toMatchObject({ status: "ended", tickets: [{ state: "failed", why: { kind: "error", text: "down" } }] });
    const reopened = { status: "doing" as const, session: session("lost") };
    expect(advance(shiftOf([limited]), world({ A: reopened }), T0).shift.tickets[0]).toMatchObject({ state: "limited" });
    expect(advance(shiftOf([limited]), world({ A: reopened }), T0 + 60_000).actions).toEqual([{ kind: "continue", itemId: "A" }]);
  });

  it("holds through a terminal agent's word that it is idle, and ends when it works or asks", () => {
    const limited = started("A", { state: "limited", limit: { cause: "outage" }, limitedUntil: T0 + 60_000, why: { kind: "outage", text: "down" }, outages: 1 });
    const state = (s: SessionFacts) => advance(shiftOf([limited], { mode: "terminal" }), world({ A: { status: "doing", session: { ...s, headless: false } } }), T0).shift.tickets[0]!.state;
    expect([session("waiting"), session("idle"), session("running"), session("waiting", { asks: true })].map(state)).toEqual(["limited", "limited", "running", "needs-you"]);
  });

  it("met while starting again holds, though the ticket's last session still says idle", () => {
    const limited = started("A", { state: "limited", nudgedAt: T0, limit: { cause: "outage" }, limitedUntil: T0 + 60_000, why: { kind: "outage", text: "down" }, outages: 1 });
    const state = (lastEventAt: number) => advance(shiftOf([limited]), world({ A: { status: "doing", session: session("idle", { lastEventAt }) } }), T0 + 1000).shift.tickets[0]!.state;
    expect([state(T0 - 5000), state(T0 + 500)]).toEqual(["limited", "running"]);
  });

  it("keeps its count through work in between, so the tries end, until the person puts the ticket back", () => {
    const back = started("A", { outages: 4 });
    const at = (now: number) => advance(shiftOf([back]), world({ A: { status: "doing", session: session("running") } }), now).shift.tickets[0]!.outages;
    expect([at(T0 + 60_000), at(T0 + OUTAGE_WAIT_MAX_MS + 1)]).toEqual([4, 4]);
    expect(requeued(back, T0).outages).toBeUndefined();
    expect(requeued({ ...back, reviewWaits: 45, reviewQueued: 9 }, T0)).toMatchObject({ reviewWaits: 0, reviewQueued: 0 });
  });

  it("met by the run that a lifted limit took up again is waited out too", () => {
    const limited = started("A", { state: "limited", limit: { cause: "limit" }, limitedUntil: T0 });
    expect(advance(shiftOf([limited]), world({ A: down }), T0 + 60_000).shift.tickets[0]).toMatchObject({ limit: { cause: "outage" }, outages: 1 });
  });

  it("gives way to a usage limit met later", () => {
    const limited = started("A", { state: "limited", limit: { cause: "outage" }, limitedUntil: T0, outages: 1 });
    expect(advance(shiftOf([limited]), world({ A: { status: "doing", parkedUntil: T0 + 60_000, session: session("idle") } }), T0).shift.tickets[0]).toMatchObject({ limit: { cause: "limit" }, why: null });
  });
});

describe("merging", () => {
  const delivered = (over: Partial<ShiftTicket> = {}) => started("A", { state: "delivered", ...over });

  it("asks for a merge once the agent has let go", () => {
    expect(advance(shiftOf([delivered()], { autoMerge: true }), world({ A: { status: "verifying", session: session("idle") } }), T0).actions).toEqual([{ kind: "merge", itemId: "A" }]);
    expect(advance(shiftOf([delivered()], { autoMerge: true }), world({ A: { status: "verifying", session: session("running") } }), T0).actions).toEqual([]);
  });

  it("waits out the checks, and stays open while it does", () => {
    const waiting = delivered({ merge: "waiting", mergeAt: T0 + MERGE_WAIT_MS });
    const early = advance(shiftOf([waiting], { autoMerge: true }), world({ A: { status: "verifying" } }), T0 + 1000);
    expect(early.actions).toEqual([]);
    expect(early.shift.status).toBe("running");
    expect(advance(shiftOf([waiting], { autoMerge: true }), world({ A: { status: "verifying" } }), T0 + MERGE_WAIT_MS).actions).toEqual([{ kind: "merge", itemId: "A" }]);
  });

  it("a conflict its agent could not resolve is the person's, counts as a failure, and holds what depends on it", () => {
    const back = started("A", { conflictRetried: true });
    const { shift } = advance(shiftOf([back, ticket("B")], { autoMerge: true }), world({ A: { status: "doing", session: session("ended") }, B: { blockers: [{ itemId: "A", key: "A" }] } }), T0 + 1000);
    expect(shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "conflict-unresolved" } });
    expect(shift.failStreak).toBe(1);
    expect(shift.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "upstream-stuck", keys: ["A"] } });
  });

  it("a ticket sent back delivers again and goes round to the merge", () => {
    const { actions, shift } = advance(shiftOf([started("A", { conflictRetried: true })], { autoMerge: true }), world({ A: { status: "verifying", session: session("idle") } }), T0 + 1000);
    expect(shift.tickets[0]!.state).toBe("delivered");
    expect(actions).toEqual([{ kind: "merge", itemId: "A" }]);
  });

  it("a conflict left with the person stays with them while the ticket sits in Verifying", () => {
    const left = started("A", { state: "needs-you", merge: "refused", conflictRetried: true, why: { kind: "conflict-unresolved" } });
    const { shift, actions } = advance(shiftOf([left], { autoMerge: true }), world({ A: { status: "verifying" } }), T0 + 1000);
    expect(shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "conflict-unresolved" } });
    expect(actions).toEqual([]);
    expect(shift.failStreak).toBe(0);
  });

  it("a refused merge ends the wait and stops what depends on it", () => {
    const { shift } = advance(shiftOf([delivered({ merge: "refused", why: { kind: "checks-failed" } }), ticket("B")], { autoMerge: true }), world({ A: { status: "verifying" }, B: { blockers: [{ itemId: "A", key: "A" }] } }), T0);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[0]!.why).toEqual({ kind: "checks-failed" });
    expect(shift.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "upstream-stuck", keys: ["A"] } });
  });
});

describe("a node's own settings", () => {
  const run = shiftOf([]).settings;

  it("goes as the run goes when it says nothing", () => {
    expect(settingsFor({ ...run, engine: "a", permissionMode: "auto" }, {})).toMatchObject({ mode: "run", engine: "a", permissionMode: "auto", autoMerge: false });
  });

  it("does not inherit another engine's options or permissions", () => {
    const settings = { ...run, engine: "a", options: { model: "big" }, permissionMode: "auto" };
    const own = settingsFor(settings, { config: { engine: "b" } });
    expect(own.engine).toBe("b");
    expect(own.options).toBeUndefined();
    expect(own.permissionMode).toBeUndefined();
  });

  it("drops permissions in a terminal, where the agent's own apply", () => {
    expect(settingsFor({ ...run, permissionMode: "auto" }, { config: { mode: "terminal" } }).permissionMode).toBeUndefined();
  });

  it("merges one ticket and leaves the next for the person", () => {
    const { actions } = advance(shiftOf([started("A", { state: "delivered" }), started("B", { state: "delivered", config: { autoMerge: true } })]), world({ A: { status: "verifying", session: session("idle") }, B: { status: "verifying", session: session("idle") } }), T0);
    expect(actions).toEqual([{ kind: "merge", itemId: "B" }]);
  });

  it("a ticket that says no merge is not merged by a run that does", () => {
    const { actions } = advance(shiftOf([started("A", { state: "delivered", config: { autoMerge: false } })], { autoMerge: true }), world({ A: { status: "verifying", session: session("idle") } }), T0);
    expect(actions).toEqual([]);
  });

  it("a review gate on one ticket stops there while the run merges the rest", () => {
    const { shift, actions } = advance(shiftOf([started("A", { state: "delivered", config: { autoMerge: false } }), started("B", { state: "delivered" })], { autoMerge: true }), world({ A: { status: "verifying", session: session("idle") }, B: { status: "verifying", session: session("idle") } }), T0);
    expect(actions).toEqual([{ kind: "merge", itemId: "B" }]);
    expect(shift.tickets[0]!.why).toEqual({ kind: "review-gate" });
    expect(shift.tickets[1]!.why).toBeNull();
  });

  it("what waits on an unmerged node says so, whatever the run does", () => {
    const { shift } = advance(shiftOf([started("A", { state: "delivered", config: { autoMerge: false } }), ticket("B")], { autoMerge: true }), world({ A: { status: "verifying", session: session("running") }, B: { blockers: [{ itemId: "A", key: "A" }] } }), T0);
    expect(shift.tickets[1]!.why).toEqual({ kind: "waits-merge", keys: ["A"] });
  });

  it("a terminal node goes on after a limit, in a run of sessions", () => {
    const { actions } = advance(shiftOf([started("A", { state: "limited", limitedUntil: T0 - 1, config: { mode: "terminal" } })]), world({ A: { status: "doing" } }), T0);
    expect(actions).toEqual([{ kind: "continue", itemId: "A" }]);
  });
});

describe("a delivery with no pull request", () => {
  const onA = { blockers: [{ itemId: "A", key: "A" }] };
  const handed = (submission: string | null = "s1", over: Partial<TicketFacts> = {}) => ({ status: "verifying" as const, session: session("idle"), handover: { submission }, ...over });
  const chain = (over: Partial<ShiftTicket> = {}) => [started("A", over), ticket("B")];

  it("is never sent to merge: it waits for the person, and what depends on it waits with it", () => {
    const { shift, actions } = advance(shiftOf(chain(), { autoMerge: true }), world({ A: handed(), B: onA }), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift.tickets[0]).toMatchObject({ state: "delivered", merge: "none", approval: "person", why: { kind: "accept-yours" } });
    expect(shift.tickets[1]).toMatchObject({ state: "queued", why: { kind: "waits-accept", keys: ["A"] } });
    expect(shift.status).toBe("running");
    expect(shift.failStreak).toBe(0);
    const accepted = advance(shift, world({ A: { status: "done" } }), T0 + 2000);
    expect(accepted.actions).toEqual([{ kind: "start", itemId: "B" }]);
  });

  it("waits the same without automatic merging, where a pull request would end the run", () => {
    const { shift } = advance(shiftOf(chain()), world({ A: handed(), B: onA }), T0 + 1000);
    expect(shift.status).toBe("running");
    expect(shift.tickets[1]!.why).toEqual({ kind: "waits-accept", keys: ["A"] });
  });

  it("with nothing waiting on it, the run ends and leaves it for review", () => {
    const { shift } = advance(shiftOf([started("A")]), world({ A: handed() }), T0 + 1000);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[0]).toMatchObject({ state: "delivered", approval: "person" });
  });

  it("a run out of time stops waiting, and says what the dependant waited for", () => {
    const waiting = advance(shiftOf(chain()), world({ A: handed(), B: onA }), T0 + 1000).shift;
    const { shift } = advance(waiting, world({ A: handed(), B: onA }), waiting.deadlineAt);
    expect(shift.status).toBe("ended");
    expect(shift.tickets[1]).toMatchObject({ state: "skipped", why: { kind: "waits-accept", keys: ["A"] } });
  });

  it("set so, the run's model is asked once the agent has stopped, and the run stays open for its answer", () => {
    const busy = advance(shiftOf(chain(), { approver: "model" }), world({ A: handed("s1", { session: session("running") }), B: onA }), T0 + 1000);
    expect(busy.actions).toEqual([]);
    const { shift, actions } = advance(shiftOf([started("A")], { approver: "model" }), world({ A: handed() }), T0 + 1000);
    expect(actions).toEqual([{ kind: "approve", itemId: "A" }]);
    expect(shift.tickets[0]).toMatchObject({ state: "delivered", approval: "model", why: null });
    expect(shift.status).toBe("running");
    const chained = advance(shiftOf(chain(), { approver: "model" }), world({ A: handed(), B: onA }), T0 + 1000).shift;
    expect(chained.tickets[1]!.why).toEqual({ kind: "waits-upstream", keys: ["A"] });
  });

  it("what the model left to the person is not asked about again, and keeps its reason", () => {
    const left = { state: "delivered" as const, approval: "person" as const, judged: "s1", why: { kind: "accept-risk" as const } };
    const { shift, actions } = advance(shiftOf(chain(left), { approver: "model" }), world({ A: handed(), B: onA }), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift.tickets[0]).toMatchObject(left);
    expect(shift.tickets[1]!.why).toEqual({ kind: "waits-accept", keys: ["A"] });
    expect(shift.status).toBe("running");
  });

  it("a new submission is a new question for the model", () => {
    const again = started("A", { approval: "person", judged: "s1" });
    expect(advance(shiftOf([again], { approver: "model" }), world({ A: handed("s2") }), T0 + 1000).actions).toEqual([{ kind: "approve", itemId: "A" }]);
  });

  it("a ticket's own word beats the run's, both ways", () => {
    const gated = advance(shiftOf([started("A", { config: { approver: "person" } })], { approver: "model" }), world({ A: handed() }), T0 + 1000);
    expect(gated.actions).toEqual([]);
    expect(gated.shift.tickets[0]!.approval).toBe("person");
    const let_ = advance(shiftOf([started("A", { config: { approver: "model" } })]), world({ A: handed() }), T0 + 1000);
    expect(let_.actions).toEqual([{ kind: "approve", itemId: "A" }]);
    expect(settingsFor(shiftOf([]).settings, ticket("A")).approver).toBe("person");
  });

  it("the model accepts nothing in a stopped run, nor a review nobody submitted", () => {
    expect(advance(shiftOf([started("A")], { approver: "model" }, { halt: "stopped" }), world({ A: handed() }), T0 + 1000).actions).toEqual([]);
    const bare = advance(shiftOf([started("A")], { approver: "model" }), world({ A: handed(null) }), T0 + 1000);
    expect(bare.actions).toEqual([]);
    expect(bare.shift.tickets[0]).toMatchObject({ approval: "person", why: { kind: "accept-yours" } });
  });

  it("a pull request still goes the way of merging", () => {
    const { actions } = advance(shiftOf([started("A")], { autoMerge: true, approver: "model" }), world({ A: { status: "verifying", session: session("idle") } }), T0 + 1000);
    expect(actions).toEqual([{ kind: "merge", itemId: "A" }]);
  });

  it("says once that it waits for the person, and who accepted it", () => {
    const steps = (before: ShiftTicket[], after: ShiftTicket[]) => stepsBetween(shiftOf(before), shiftOf(after), T0).map((s) => [s.kind, s.why?.kind ?? null]);
    const waits = started("A", { state: "delivered", approval: "person", why: { kind: "accept-yours" } });
    expect(steps([started("A")], [waits])).toEqual([["awaits-you", "accept-yours"]]);
    expect(steps([waits], [waits])).toEqual([]);
    expect(steps([started("A", { state: "delivered", approval: "model" })], [started("A", { state: "delivered", approval: "person", why: { kind: "accept-unmet" } })])).toEqual([["awaits-you", "accept-unmet"]]);
    expect(steps([waits], [started("A", { state: "done", approval: "person" })])).toEqual([["accepted", null]]);
    expect(steps([started("A", { state: "delivered", approval: "accepted" })], [started("A", { state: "done", approval: "accepted" })])).toEqual([["accepted", "accepted-by-model"]]);
  });
});

describe("the steps of a run", () => {
  const steps = (before: ShiftTicket[], after: ShiftTicket[]) => stepsBetween(shiftOf(before), shiftOf(after), T0).map((s) => [s.key, s.kind]);

  it("says each change of a ticket once", () => {
    expect(steps([ticket("A")], [started("A")])).toEqual([["A", "started"]]);
    expect(steps([started("A")], [started("A", { state: "delivered" })])).toEqual([["A", "delivered"]]);
    expect(steps([started("A", { state: "delivered" })], [started("A", { state: "done" })])).toEqual([["A", "merged"]]);
    expect(steps([started("A")], [started("A", { state: "needs-you" })])).toEqual([["A", "needs-you"]]);
    expect(steps([started("A")], [started("A", { state: "failed" })])).toEqual([["A", "failed"]]);
    expect(steps([ticket("A")], [ticket("A", { state: "skipped" })])).toEqual([["A", "skipped"]]);
    expect(steps([started("A")], [started("A", { state: "limited" })])).toEqual([["A", "limited"]]);
  });

  it("says once that a delivery waits at its review gate, and that it merged", () => {
    const gate = started("A", { state: "delivered", why: { kind: "review-gate" } });
    expect(steps([started("A")], [gate])).toEqual([["A", "gate"]]);
    expect(steps([gate], [gate])).toEqual([]);
    expect(steps([gate], [started("A", { state: "done" })])).toEqual([["A", "merged"]]);
  });

  it("says nothing of a ticket that stayed where it was", () => {
    expect(steps([started("A")], [started("A", { nudgedAt: T0 + 5 })])).toEqual([]);
    expect(steps([started("A", { state: "delivered", merge: "waiting" })], [started("A", { state: "delivered", merge: "waiting", mergeWaits: 2 })])).toEqual([]);
  });

  it("does not call an agent going on a new start", () => {
    expect(steps([started("A", { state: "limited" })], [started("A")])).toEqual([]);
    expect(steps([started("A", { state: "needs-you" })], [started("A")])).toEqual([]);
  });

  it("says a refused merge once, though the ticket stays delivered", () => {
    const refused = started("A", { state: "delivered", merge: "refused", why: { kind: "checks-failed" } });
    expect(steps([started("A", { state: "delivered" })], [refused])).toEqual([["A", "refused"]]);
    expect(steps([refused], [refused])).toEqual([]);
  });

  it("carries the reason with the step", () => {
    const why = { kind: "stalled" as const };
    expect(stepsBetween(shiftOf([started("A")]), shiftOf([started("A", { state: "needs-you", why })]), T0)[0]).toMatchObject({ at: T0, why });
  });
});

describe("when quota runs out", () => {
  const onLimit = (until = T0 + 60_000) => ({ status: "doing" as const, parkedUntil: until, session: session("idle") });
  const spent = { status: "doing" as const, outOfBalance: true, session: session("error", { summary: "stopped: credit balance too low" }) };
  const later = T0 + 120_000;

  it("configured to switch, a ticket that hit a limit goes to the next agent instead of holding the run", () => {
    const { shift, actions } = advance(shiftOf([started("A")], { whenLimited: "switch" }), world({ A: onLimit() }), T0 + 1000);
    expect(actions).toEqual([{ kind: "switch", itemId: "A" }]);
    expect(shift.tickets[0]).toMatchObject({ state: "limited", limit: { cause: "limit" } });
  });

  it("configured to switch, an empty account is no failure while another agent may take the ticket", () => {
    const { shift, actions } = advance(shiftOf([started("A")], { whenLimited: "switch" }), world({ A: spent }), later);
    expect(actions).toEqual([{ kind: "switch", itemId: "A" }]);
    expect(shift.failStreak).toBe(0);
    expect(shift.tickets[0]).toMatchObject({ state: "limited", limitedUntil: null, limit: { cause: "balance" } });
  });

  it("set to wait, or on a run from before there was a choice, it goes as it always did", () => {
    for (const settings of [{ whenLimited: "wait" as const }, {}]) {
      const waited = advance(shiftOf([started("A")], settings), world({ A: onLimit() }), T0 + 1000);
      expect(waited.actions).toEqual([]);
      expect(waited.shift.tickets[0]).toMatchObject({ state: "limited", limitedUntil: T0 + 60_000 });
      const failed = advance(shiftOf([started("A")], settings), world({ A: spent }), later);
      expect(failed.actions).toEqual([]);
      expect(failed.shift.tickets[0]).toMatchObject({ state: "failed", why: { kind: "error" } });
      expect(failed.shift.failStreak).toBe(1);
    }
  });

  it("a node's own word beats the run's, both ways", () => {
    const wait = started("A", { config: { whenLimited: "wait" } });
    expect(advance(shiftOf([wait], { whenLimited: "switch" }), world({ A: onLimit() }), T0 + 1000).actions).toEqual([]);
    const move = started("A", { config: { whenLimited: "switch" } });
    expect(advance(shiftOf([move], { whenLimited: "wait" }), world({ A: onLimit() }), T0 + 1000).actions).toEqual([{ kind: "switch", itemId: "A" }]);
  });

  it("with no agent left, a limit is waited out, once asked, and goes on as before", () => {
    const limited = advance(shiftOf([started("A")], { whenLimited: "switch" }), world({ A: onLimit() }), T0 + 1000).shift.tickets[0]!;
    const waiting = outOfEngines(limited, "a");
    expect(waiting).toMatchObject({ state: "limited", limit: { cause: "limit", noEngine: true } });
    const asked = advance(shiftOf([waiting], { whenLimited: "switch" }), world({ A: onLimit() }), T0 + 2000);
    expect(asked.actions).toEqual([]);
    expect(asked.shift.tickets[0]).toMatchObject({ limit: { noEngine: true } });
    const lifted = advance(shiftOf([waiting], { whenLimited: "switch", mode: "terminal" }), world({ A: { status: "doing", session: session("error", { headless: false }) } }), T0 + 61_000);
    expect(lifted.actions).toEqual([{ kind: "continue", itemId: "A" }]);
    expect(lifted.shift.tickets[0]!.limit).toBeUndefined();
  });

  it("with no agent left, an empty account stops the ticket for the person, says why, and stays stopped", () => {
    const limited = advance(shiftOf([started("A")], { whenLimited: "switch" }), world({ A: spent }), later).shift.tickets[0]!;
    const stuck = outOfEngines(limited, "a");
    expect(stuck).toMatchObject({ state: "needs-you", why: { kind: "no-engine", engine: "a" }, limitedUntil: null });
    const { shift, actions } = advance(shiftOf([stuck], { whenLimited: "switch" }, { failStreak: 1 }), world({ A: spent }), later + 1000);
    expect(actions).toEqual([]);
    expect(shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "no-engine" } });
    expect(shift.failStreak).toBe(1);
  });

  it("counts what stopped for good against the run, so a dry machine does not burn through the plan", () => {
    const { shift } = advance(shiftOf([started("A", { why: { kind: "no-engine", engine: "a" }, state: "needs-you" }), ticket("B")], { whenLimited: "switch", maxFailures: 1 }, { failStreak: 1 }), world({ A: spent }), later);
    expect(shift.halt).toBe("failures");
  });

  it("past the spending limit no other agent is brought in: a limit waits, an empty account stops", () => {
    const over = { whenLimited: "switch" as const, maxUsd: 5 };
    const waiting = advance(shiftOf([started("A")], over, { spentUsd: 6 }), world({ A: onLimit() }), T0 + 1000);
    expect(waiting.shift.halt).toBe("budget");
    expect(waiting.actions).toEqual([]);
    expect(waiting.shift.tickets[0]).toMatchObject({ state: "limited" });
    const stopped = advance(shiftOf([started("A")], over, { spentUsd: 6 }), world({ A: spent }), later);
    expect(stopped.actions).toEqual([]);
    expect(stopped.shift.tickets[0]).toMatchObject({ state: "needs-you", why: { kind: "no-engine", engine: "a" } });
  });

  it("never goes back to an agent the ticket already stopped on", () => {
    const moved = { switches: [{ from: "a", to: "b", cause: "limit" as const, at: T0 }] };
    expect(triedEngines({}, "a")).toEqual(["a"]);
    expect(triedEngines(moved, "b")).toEqual(["a", "b"]);
  });

  it("the agent it moved to goes without the options and permissions of the one it left", () => {
    const settings = shiftOf([]).settings;
    const run = { ...settings, engine: "a", options: { model: "big" }, permissionMode: "full" };
    const left = { config: { engine: "c", options: { effort: "high" }, permissionMode: "ask", autoMerge: true }, switches: [{ from: "c", to: "b", cause: "balance" as const, at: T0 }] };
    expect(settingsFor(run, left)).toEqual({ mode: "run", engine: "b", autoMerge: true, approver: "person" });
  });

  it("records the move once, with where from, where to and why", () => {
    const before = shiftOf([started("A", { state: "limited" })]);
    const moved = started("A", { switches: [{ from: "a", to: "b", cause: "balance", at: T0 }] });
    expect(stepsBetween(before, { ...before, tickets: [moved] }, T0)).toEqual([expect.objectContaining({ kind: "switched", why: { kind: "switched", from: "a", to: "b", cause: "balance" } })]);
    expect(stepsBetween({ ...before, tickets: [moved] }, { ...before, tickets: [moved] }, T0)).toEqual([]);
  });

  it("keeps the agent's last word through the stop that overwrites it, for whoever takes over", () => {
    const working = advance(shiftOf([started("A")]), world({ A: { status: "doing", session: session("running", { summary: "tests green" }) } }), T0 + 1000);
    expect(working.shift.tickets[0]!.said).toBe("tests green");
    expect(takeOverLine("Claude Code", "balance", "tests green")).toMatch(/Claude Code stopped.*no balance left[\s\S]*tests green[\s\S]*git log/);
    expect(takeOverLine("Codex", "limit", undefined)).toMatch(/usage limit/);
  });
});

describe("a run the person stopped", () => {
  const halted = (tickets: ShiftTicket[], over: Partial<NightShift> = {}) => shiftOf(tickets, { mode: "terminal", autoMerge: true, whenLimited: "switch" }, { halt: "stopped", ...over });

  it("says which tickets it still waits for, and nothing once it has ended", () => {
    const at = { A: { status: "doing" as const, session: session("running") }, B: { status: "verifying" as const, session: session("running") } };
    const { shift } = advance(halted([started("A"), started("B"), ticket("C")]), world(at), T0 + 1000);
    expect(shift).toMatchObject({ status: "running", waitsFor: ["A", "B"] });
    const ended = advance(shift, world({ A: { status: "done" }, B: { status: "verifying", session: session("idle") } }), T0 + 2000).shift;
    expect(ended.status).toBe("ended");
    expect(ended.waitsFor).toBeUndefined();
    expect(advance(shiftOf([started("A")]), world(at), T0 + 1000).shift.waitsFor).toBeUndefined();
  });

  it.each([
    ["the limit still holds", { parkedUntil: T0 + 3_000_000, session: session("idle") }],
    ["the limit has lifted and its session stands in an error", { session: session("error", { headless: false }) }]
  ])("does not wait for a ticket on a usage limit: %s", (_, world1) => {
    const limited = started("A", { state: "limited", limit: { cause: "limit" }, limitedUntil: T0 + 500 });
    const before = halted([limited, started("B")]);
    const at = { A: { status: "doing" as const, ...world1 }, B: { status: "doing" as const, session: session("running") } };
    const { shift, actions } = advance(before, world(at), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift).toMatchObject({ failStreak: 0, waitsFor: ["B"], tickets: [{ state: "needs-you", why: { kind: "limit-left" }, limitedUntil: null }, {}] });
    expect(stepsBetween(before, shift, T0).map((s) => s.kind)).toEqual(["cut"]);
    // its thread let go, an errored session does not turn it into a failure
    const later = advance(shift, world({ A: { status: "doing", session: session("error") }, B: { status: "done" } }), T0 + 2000).shift;
    expect(later).toMatchObject({ status: "ended", failStreak: 0, tickets: [{ state: "needs-you", why: { kind: "limit-left" } }, {}] });
  });

  it("names nobody it waits for once overtime has ended it", () => {
    const at = world({ A: { status: "doing", session: session("running") } });
    const waiting = advance(halted([started("A")]), at, T0 + 1000).shift;
    expect(waiting.waitsFor).toEqual(["A"]);
    const ended = advance(waiting, at, waiting.deadlineAt + 61 * 60_000).shift;
    expect(ended.status).toBe("ended");
    expect(ended.waitsFor).toBeUndefined();
  });

  it("still waits a limit out when only the time is up", () => {
    const limited = started("A", { state: "limited", limit: { cause: "limit" }, limitedUntil: T0 + 90_000 });
    expect(advance(halted([limited], { halt: "deadline" }), world({ A: { status: "doing", parkedUntil: T0 + 90_000 } }), T0 + 1000).shift).toMatchObject({ status: "running", tickets: [{ state: "limited" }], waitsFor: ["A"] });
  });

  it("ends at once when the agents are ended too: what was at work is the person's, what was settled stays as it was", () => {
    const failed = started("F", { state: "failed", why: { kind: "never-started" } });
    const asks = started("Q", { state: "needs-you", why: { kind: "asked", text: "Which?" } });
    const before = halted([started("A"), asks, failed, started("D", { state: "delivered" }), ticket("W")], { cut: true });
    const { shift, actions } = advance(before, world({ A: { status: "doing", session: session("running") }, Q: { status: "doing", session: session("ended") }, F: { status: "doing" }, D: { status: "verifying", session: session("running") } }), T0 + 1000);
    expect(actions).toEqual([]);
    expect(shift.status).toBe("ended");
    expect(shift.failStreak).toBe(0);
    expect(shift.tickets.map((t) => [t.key, t.state, t.why?.kind])).toEqual([["A", "needs-you", "cut"], ["Q", "needs-you", "asked"], ["F", "failed", "never-started"], ["D", "delivered", undefined], ["W", "skipped", "halted"]]);
    expect(stepsBetween(before, shift, T0).map((s) => [s.key, s.kind])).toEqual([["A", "cut"], ["W", "skipped"]]);
  });
});
