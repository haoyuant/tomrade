import { describe, expect, it } from "vitest";
import type { EngineView } from "@tomradex/agent";
import { balanceLevel, keyLevel, money, quotaEngines, quotaLevel, shownPercent, windowSpan, worthAskingAgain } from "../src/lib/quota";

describe("how full an allowance reads", () => {
  it("warns from 80% and says gone only at 100%", () => {
    expect([0, 79.4, 79.6, 80, 99.9, 100, 130].map(quotaLevel)).toEqual(["ok", "ok", "low", "low", "low", "out", "out"]);
    expect([12.4, 99.7, 100, 130, -1].map(shownPercent)).toEqual([12, 99, 100, 100, 0]);
  });

  it("goes by what a key may still spend, not by what it ever spent", () => {
    const key = (limit: number | null, remaining: number | null) => keyLevel({ used: 500, limit, remaining, currency: "USD" });
    expect([key(10, 9), key(10, 2), key(10, 0), key(null, null)]).toEqual(["ok", "low", "out", "ok"]);
  });

  it("calls an account empty only when every currency is", () => {
    const held = (...amounts: number[]) => balanceLevel(amounts.map((amount, i) => ({ amount, currency: ["CNY", "USD"][i]! })));
    expect([held(110, 0), held(0, 0), held(-2)]).toEqual(["ok", "out", "out"]);
  });

  it("asks again soon only where the answer could change", () => {
    const why = (["failed", "sign-in", "withheld", "key", "unsupported", "no-plan", "address"] as const).filter((w) => worthAskingAgain({ ok: false, why: w }));
    expect(why).toEqual(["failed", "sign-in", "withheld", "key"]);
    expect(worthAskingAgain({ ok: true, windows: [], balances: [] })).toBe(false);
  });

  it("names a limit by the unit it is spoken of in", () => {
    expect([300, 10080, 43200, 90, null].map(windowSpan)).toEqual([{ unit: "hours", n: 5 }, { unit: "week", n: 1 }, { unit: "days", n: 30 }, { unit: "hours", n: 1.5 }, null]);
  });
});

it("asks the agents whose CLI is here and signs in itself", () => {
  const engine = (id: string, over: object) => ({ id, title: id, capabilities: ["code"], ok: true, cli: { state: "ready" }, ...over }) as unknown as EngineView;
  const engines = [engine("here", {}), engine("signed-out", { ok: false }), engine("missing", { cli: { state: "missing" } }), engine("on-models", { usesModels: true }), engine("in-app", { cli: undefined }), engine("hidden", { capabilities: [] })];
  expect(quotaEngines(engines).map((e) => e.id)).toEqual(["here", "signed-out"]);
  expect(quotaEngines(undefined)).toEqual([]);
});

it("writes an amount in its currency, and a code Intl does not know after the number", () => {
  expect(money(110, "CNY", "zh-CN")).toBe("¥110.00");
  expect(money(3, "not-a-code", "en")).toBe("3 not-a-code");
});
