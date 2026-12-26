import type { EngineView } from "@tomradex/agent";
import type { QuotaBalance, QuotaKeyCap, QuotaReading, QuotaWindow } from "@tomradex/llm";

export type QuotaLevel = "ok" | "low" | "out";

/** From here on an allowance is nearly gone. */
const LOW_FROM = 80;

/** Whole percent, where 100 is said only of an allowance that is really gone. */
export const shownPercent = (usedPercent: number): number => (usedPercent >= 100 ? 100 : Math.min(99, Math.max(0, Math.round(usedPercent))));

/** Goes by the percent as shown, so the colour never disagrees with the number beside it. */
export const quotaLevel = (usedPercent: number): QuotaLevel => {
  const shown = shownPercent(usedPercent);
  return shown >= 100 ? "out" : shown >= LOW_FROM ? "low" : "ok";
};

/** An account is out of money when no currency it holds has any left. */
export const balanceLevel = (balances: QuotaBalance[]): QuotaLevel => (balances.some((b) => b.amount > 0) ? "ok" : "out");

/** Whether asking again soon could end differently: not where there is nothing to ask, or no limit to be told. */
export const worthAskingAgain = (reading: QuotaReading): boolean => !reading.ok && !["unsupported", "no-plan", "address"].includes(reading.why);

/** How full a key's cap is. Its spend counts from the day it was made while its cap may start over, so only what remains can tell. */
export const keyLevel = (key: QuotaKeyCap): QuotaLevel =>
  key.limit === null || key.remaining === null ? "ok" : key.remaining <= 0 ? "out" : quotaLevel((1 - key.remaining / key.limit) * 100);

/** A limit's length in the unit it is spoken of in; null when the service did not say. */
export function windowSpan(minutes: QuotaWindow["minutes"]): { unit: "week" | "days" | "hours"; n: number } | null {
  if (!minutes) return null;
  if (minutes === 7 * 1440) return { unit: "week", n: 1 };
  return minutes % 1440 === 0 ? { unit: "days", n: minutes / 1440 } : { unit: "hours", n: Math.round((minutes / 60) * 10) / 10 };
}

/** The agents with a sign-in of their own to ask about: their CLI is on this machine, and they do not run on Tomrade's model profiles. */
export const quotaEngines = (engines: EngineView[] | undefined): EngineView[] => (engines ?? []).filter((e) => e.capabilities.length > 0 && !e.usesModels && e.cli?.state === "ready");

/** An amount in its currency; a code Intl does not take is written after the number. */
export function money(amount: number, currency: string, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency, currencyDisplay: "narrowSymbol" }).format(amount);
  } catch {
    return `${amount.toLocaleString(locale)} ${currency}`;
  }
}
