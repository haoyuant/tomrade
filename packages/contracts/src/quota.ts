import { errorMessage } from "./errors.js";

/** One allowance of a plan that fills up and starts over. */
export interface QuotaWindow {
  /** How long it runs: 300 for five hours, 10080 for a week; null when the service does not say. */
  minutes: number | null;
  /** The model or meter it covers, in the service's words; absent, everything on the plan. */
  scope?: string;
  /** 0–100, and past it where the service counts on. */
  usedPercent: number;
  /** Epoch ms. */
  resetsAt: number | null;
}

/** `currency`: an ISO code, or "credits" where the service sells its own unit. */
export interface QuotaBalance {
  amount: number;
  currency: string;
}

/** What one API key may still spend, which is not what its account holds. `limit` null: the key has no cap. */
export interface QuotaKeyCap {
  used: number;
  limit: number | null;
  remaining: number | null;
  currency: string;
}

/**
 * Why nothing can be said. `unsupported`: no way to ask this service. `no-plan`: signed in in a way that has no plan
 * limit to show, such as an API key. `sign-in`: there is no sign-in, or it no longer works. `withheld`: the service
 * gave the agent no limits and no reason, which an ended sign-in looks like too. `key`: there is no key, or it is refused. `address`: the profile talks to
 * an address that is not the provider's own, which is never sent a balance request.
 */
export type QuotaProblem = "unsupported" | "no-plan" | "sign-in" | "withheld" | "key" | "address" | "failed";

export type QuotaReading =
  | { ok: true; windows: QuotaWindow[]; balances: QuotaBalance[]; key?: QuotaKeyCap }
  | { ok: false; why: QuotaProblem; detail?: string };

/** How a service is asked what is left on an account, and where the person sees it themselves. */
export interface QuotaSource<Args extends unknown[] = []> {
  /** The service's own usage or billing page. */
  page?: string;
  /** Costs nothing and starts no model turn. Absent: the service has no way to ask. */
  read?(...args: Args): Promise<QuotaReading>;
}

export interface QuotaView {
  reading: QuotaReading;
  page?: string;
}

/** Past this, a service is not going to answer. */
export const QUOTA_TIMEOUT_MS = 20_000;

export const quotaProblem = (why: QuotaProblem, detail?: string): QuotaReading => ({ ok: false, why, ...(detail ? { detail: detail.slice(0, 300) } : {}) });

/** A reading that always comes: a source that throws or hangs is a failed one. */
export async function settleQuota(read: () => Promise<QuotaReading>, timeoutMs = QUOTA_TIMEOUT_MS): Promise<QuotaReading> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<QuotaReading>((resolve) => { timer = setTimeout(() => resolve(quotaProblem("failed", `no answer within ${timeoutMs / 1000}s`)), timeoutMs); });
  try {
    return await Promise.race([read(), late]);
  } catch (err) {
    return quotaProblem("failed", errorMessage(err));
  } finally {
    clearTimeout(timer);
  }
}
