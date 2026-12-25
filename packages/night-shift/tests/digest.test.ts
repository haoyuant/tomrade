import { expect, it } from "vitest";
import { aheadFacts } from "../src/digest.js";
import type { NightShift, ShiftTicket, TicketFacts } from "../src/rules.js";

const ticket = (key: string, state: ShiftTicket["state"], more: Partial<ShiftTicket> = {}) => ({ itemId: `id-${key}`, key, title: `Title ${key}`, state, ...more }) as ShiftTicket;
const shift = (tickets: ShiftTicket[], halt: NightShift["halt"] = null) => ({ tickets, halt }) as NightShift;
const on = (...keys: string[]): TicketFacts["blockers"] => keys.map((key) => ({ itemId: `id-${key}`, key, ...(key.startsWith("AWAY") ? { elsewhere: true } : {}) }));

it("tells the queued tickets whose every open blocker is under way, and names them all", () => {
  const run = [
    ticket("RUNS", "running"), ticket("GATE", "delivered"), ticket("REFUSED", "delivered", { merge: "refused" }), ticket("FAILED", "failed"), ticket("ASKS", "needs-you"),
    ticket("T-1", "queued"), ticket("T-2", "queued"), ticket("T-3", "queued"), ticket("T-4", "queued"), ticket("T-5", "queued"), ticket("T-6", "queued"), ticket("T-7", "queued"), ticket("T-8", "queued"), ticket("T-9", "queued")
  ];
  const waits: Record<string, TicketFacts["blockers"]> = {
    "id-T-1": on("RUNS", "GATE", "AWAY-1"),
    "id-T-2": on("T-1"),
    // one of several that may never land is enough
    "id-T-3": on("GATE", "FAILED"),
    "id-T-4": on("AWAY-1", "OUTSIDE"),
    // through another that waits on work nobody took up
    "id-T-5": on("RUNS", "T-4"),
    "id-T-6": on("REFUSED"),
    "id-T-7": on("ASKS"),
    // only out of room, or its blocker landed a moment ago
    "id-T-8": [],
    "id-T-9": on("AWAY-1")
  };
  const told = (halt: NightShift["halt"] = null) => aheadFacts(shift(run, halt), (id) => waits[id] ?? []);
  expect(told().map((f) => [f.key, f.data.blockers])).toEqual([["T-1", ["RUNS", "GATE", "AWAY-1"]], ["T-2", ["T-1"]], ["T-9", ["AWAY-1"]]]);
  expect(told()[0]).toEqual({ id: "queued:id-T-1:RUNS,GATE,AWAY-1", section: "ahead", itemId: "id-T-1", key: "T-1", title: "Title T-1", data: { kind: "queued", blockers: ["RUNS", "GATE", "AWAY-1"] } });
  expect(told("stopped")).toEqual([]);
  expect(aheadFacts(null, () => [])).toEqual([]);
});
