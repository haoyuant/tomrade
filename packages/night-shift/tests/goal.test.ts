import { expect, it } from "vitest";
import { GoalReply, advance, goalUser, type NightShift, type TicketFacts } from "@tomradex/night-shift";

it("reads what it can of an answer, and takes none that does not say whether the goal is met", () => {
  expect(GoalReply.parse({ met: false, tickets: [{ ref: "a", title: "A", body: "x", workType: "odd" }, { title: "no ref" }, "text"], add: ["TOM-1", 3], waits: "none" })).toEqual({ met: false, why: "", tickets: [{ ref: "a", title: "A", body: "x", workType: undefined }], add: ["TOM-1"], waits: [], person: [] });
  expect(GoalReply.safeParse({ why: "Looks done" }).success).toBe(false);
  expect(GoalReply.safeParse({ met: "yes" }).success).toBe(false);
});

it("keeps every ticket of a long run in view, its delivery ahead of its own words", () => {
  const tickets = Array.from({ length: 80 }, (_, i) => ({ key: `T-${i}`, title: "x", state: "done" as const, note: null, merged: true, round: null, body: "b".repeat(5000), said: { last: "s".repeat(5000), earlier: "" }, delivery: { prUrl: null, stat: null, lines: null, judgement: { criteria: [{ text: "Works", met: "yes" as const, evidence: "e" }], outOfScope: [], unverified: [], risk: "low" as const } } }));
  const text = goalUser({ text: "G", rounds: 0, looks: 0, checks: [] }, tickets, [], [], null);
  expect(text.length).toBeLessThan(70_000);
  for (const t of tickets) expect(text).toContain(`- ${t.key} (merged): x\n  Seen in its delivery: [yes] Works (e)`);
});

it("shows both ends of what an agent said, and what is not met, however many tickets the run has", () => {
  const ticket = { key: "T-1", title: "x", state: "done" as const, note: null, merged: true, round: null, body: "b".repeat(5000), delivery: undefined };
  const goal = { text: "G", rounds: 0, looks: 0, checks: [] };
  const one = (last: string, earlier = "") => goalUser(goal, [{ ...ticket, said: { last, earlier } }], [], [], null);
  expect(one("Done.\nℹ pass 3")).toContain('Its agent said last, in its own words: "Done. ℹ pass 3"');
  expect(one("Pushed.", "npm test\nℹ pass 41")).toContain('It said earlier, before its last work: "npm test ℹ pass 41"');
  expect(one(`Done. ${"y".repeat(9000)} ℹ pass 3`)).toMatch(/words: "Done\. y+ \[… \d+ characters left out …\] y+ ℹ pass 3"/);
  for (const count of [1, 16, 50, 80]) {
    for (const filler of ["y".repeat(5700), '{"a": "b\\c"} '.repeat(400)]) {
      const criteria = [...Array.from({ length: 12 }, () => ({ text: "c".repeat(150), met: "yes" as const, evidence: "e".repeat(150) })), { text: "The last one", met: "no" as const, evidence: "" }];
      const many = Array.from({ length: count }, (_, i) => ({ ...ticket, key: `T-${i}`, said: { last: `Done. ${filler} ℹ pass 3`, earlier: "w ".repeat(2000) }, delivery: { prUrl: null, stat: "a.ts | 2 +- ".repeat(100), lines: null, judgement: { criteria, outOfScope: [], unverified: ["u".repeat(400)], risk: "low" as const } } }));
      const text = goalUser(goal, many, [], [], null);
      expect(text.match(/ℹ pass 3"/g)).toHaveLength(count);
      expect(text.match(/\[no\] The last one/g)).toHaveLength(count);
      expect(text.match(/Not shown to work/g)).toHaveLength(count);
      expect(text.length).toBeLessThan(70_000);
    }
  }
});

it("is checked at rest only: not while there is work, and not once a limit or a Stop has ended the run", () => {
  const facts: TicketFacts = { status: "done", blockers: [], session: null, parkedUntil: null, interrupted: false, outOfBalance: false, outage: false };
  const run = (over: Partial<NightShift> = {}): NightShift => ({
    id: "s", projectId: "p", status: "running", halt: null, startedAt: 0, deadlineAt: 1000, endedAt: null, failStreak: 0, spentUsd: 0, briefPath: null, goal: { text: "G", rounds: 0, looks: 0, checks: [] },
    settings: { mode: "run", concurrency: 1, maxMinutes: 60, maxUsd: 5, maxFailures: 3, autoMerge: true, keepAwake: true, judge: true },
    tickets: [{ itemId: "A", key: "A", title: "A", state: "running", why: null, threadId: null, branch: null, startedAt: 0, nudgedAt: 0, resumes: 0, limitedUntil: null, merge: "none", mergeAt: null, mergeWaits: 0, conflictRetried: false }], ...over
  });
  expect(advance(run(), () => ({ ...facts, status: "doing" }), 1).shift.goal).not.toHaveProperty("checking");
  const rest = advance(run(), () => facts, 1).shift;
  expect(rest).toMatchObject({ status: "running", goal: { checking: true } });
  // asked about the same run, nothing changes until an answer
  expect(JSON.stringify(advance(rest, () => facts, 2).shift)).toBe(JSON.stringify(rest));
  for (const [ends, now, halt] of [[{}, 1000, "deadline"], [{ spentUsd: 5 }, 3, "budget"], [{ failStreak: 3 }, 3, "failures"], [{ halt: "stopped" as const }, 3, "stopped"]] as const) {
    const { shift } = advance({ ...rest, ...ends }, () => facts, now);
    expect(shift).toMatchObject({ status: "ended", halt, goal: { text: "G" } });
    expect(shift.goal).not.toHaveProperty("checking");
  }
  expect(advance(run({ goal: { text: "G", rounds: 0, looks: 12, checks: [] } }), () => facts, 1).shift).toMatchObject({ status: "ended", halt: null, goal: { outcome: "spent" } });
  expect(advance(run({ goal: undefined }), () => facts, 1).shift).toMatchObject({ status: "ended", halt: null });
});
