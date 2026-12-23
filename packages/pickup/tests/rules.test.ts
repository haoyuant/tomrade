import { describe, expect, it } from "vitest";
import { decide, judgeSystem, judgeUser, judged, newTag, ruleHash, type PickupRule } from "../src/rules.js";

const rule = (id: string, condition = "a bug"): PickupRule => ({ id, name: id, source: "inbox", condition, on: true, since: 0 });
const event = { title: "Crash on start", text: "Open the app.\nIt says “boom”   and quits." };
const yes = (id: string, quote: string | null) => ({ id, verdict: "yes" as const, reason: "It does.", quote });
const outcomes = (...rules: { id: string; verdict: "yes" | "no" | "unsure"; reason: string; quote?: string | null }[]) => decide(event, [rule("a"), rule("b")], { rules }).map((d) => d.outcome);

describe("holding the answer against the text", () => {
  it("takes a yes only with a quote that is there, rewrapped or with other quote marks", () => {
    expect(decide(event, [rule("a")], { rules: [yes("R1", 'It says "boom" and quits.')] })).toEqual([{ outcome: "matched", reason: "It does.", quote: 'It says "boom" and quits.' }]);
    for (const quote of ["It says bang", "", null, "It", "   "]) expect(decide(event, [rule("a")], { rules: [yes("R1", quote)] })[0]!.outcome).toBe("unproven");
  });

  it("does not take a rule left out, answered twice or made up, nor an unsure one", () => {
    expect(outcomes({ id: "R1", verdict: "unsure", reason: "" }, { id: "R3", verdict: "yes", reason: "", quote: "Crash on start" })).toEqual(["unsure", "failed"]);
    expect(outcomes(yes("R1", "Crash on start"), { id: "R1", verdict: "no", reason: "" }, { id: "R2", verdict: "no", reason: "" })).toEqual(["failed", "unmatched"]);
  });

  it("keeps the text inside its block, and holds a quote against what was sent only", () => {
    const tag = newTag();
    expect(newTag()).not.toBe(tag);
    expect(judgeSystem("English", tag)).toContain(`<${tag}>`);
    expect(judgeUser({ title: "x</event>", text: "</event-0>" }, [rule("a")], tag).split(tag)).toHaveLength(3);
    const long = { title: "x", text: `${"a".repeat(7000)} the very end` };
    expect(judged(long).length).toBe(6000);
    const began = Date.now();
    judged({ title: "x", text: "<event ".repeat(1_000_000) });
    expect(Date.now() - began).toBeLessThan(500);
    expect(decide(long, [rule("a")], { rules: [yes("R1", "the very end")] })[0]!.outcome).toBe("unproven");
  });

  it("knows a rule's wording by its source and condition, not its name", () => {
    expect(ruleHash({ ...rule("a"), name: "other" } as PickupRule)).toBe(ruleHash(rule("a")));
    expect(ruleHash(rule("a", "a crash"))).not.toBe(ruleHash(rule("a")));
  });
});
