import { expect, it } from "vitest";
import { aheadFacts } from "../src/digest.js";
import type { NightShift, ShiftTicket, Why } from "../src/rules.js";

const ticket = (key: string, state: ShiftTicket["state"], why: Why | null = null) => ({ itemId: `id-${key}`, key, title: `Title ${key}`, state, why }) as ShiftTicket;
const shift = (tickets: ShiftTicket[], halt: NightShift["halt"] = null) => ({ tickets, halt }) as NightShift;

it("tells the queued tickets that start once what they wait on lands, and none whose wait nobody ends", () => {
  const run = [
    ticket("T-1", "running"),
    ticket("T-2", "queued", { kind: "waits-upstream", keys: ["T-1"] }),
    ticket("T-3", "queued", { kind: "waits-upstream", keys: ["T-2"] }),
    ticket("T-4", "queued", { kind: "waits-outside", keys: ["T-90"] }),
    // behind one that waits on work nobody took up
    ticket("T-5", "queued", { kind: "waits-upstream", keys: ["T-4"] }),
    ticket("T-6", "failed", { kind: "error", text: "" }),
    ticket("T-7", "queued", { kind: "upstream-stuck", keys: ["T-6"] }),
    // only out of room
    ticket("T-8", "queued")
  ];
  expect(aheadFacts(shift(run))).toEqual([
    { id: "queued:id-T-2:T-1", section: "ahead", itemId: "id-T-2", key: "T-2", title: "Title T-2", data: { kind: "queued", blockers: ["T-1"] } },
    { id: "queued:id-T-3:T-2", section: "ahead", itemId: "id-T-3", key: "T-3", title: "Title T-3", data: { kind: "queued", blockers: ["T-2"] } }
  ]);
  expect(aheadFacts(shift(run, "stopped"))).toEqual([]);
  expect(aheadFacts(null)).toEqual([]);
});
