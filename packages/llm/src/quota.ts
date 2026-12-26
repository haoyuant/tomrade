import { quotaProblem, type QuotaReading } from "@tomradex/contracts";
import { z } from "zod";

/** The address's origin when it is one of the provider's own over https; null for a proxy or anything else. */
function ownOrigin(address: string, hosts: readonly string[]): string | null {
  try {
    const { origin } = new URL(address);
    return hosts.some((host) => origin === `https://${host}`) ? origin : null;
  } catch {
    return null;
  }
}

/** A provider's balance endpoint, asked with the profile's key at the provider's own hosts and nowhere else. */
export function keyQuota(spec: { hosts: readonly string[]; path: string; parse(body: unknown, origin: string): QuotaReading }) {
  return async (endpoint: { baseURL: string; apiKey: string }): Promise<QuotaReading> => {
    const origin = ownOrigin(endpoint.baseURL, spec.hosts);
    if (!origin) return quotaProblem("address");
    const key = endpoint.apiKey.trim();
    if (!key) return quotaProblem("key");
    // What fetch and the parser throw can quote the key or the answer, and a reading's detail is shown: neither goes on.
    // A redirect would take the key somewhere the check above did not see.
    const res = await fetch(`${origin}${spec.path}`, { headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (!res) return quotaProblem("failed", "the service could not be reached");
    if (res.status === 401 || res.status === 403) return quotaProblem("key", `HTTP ${res.status}`);
    if (!res.ok) return quotaProblem("failed", `HTTP ${res.status}`);
    return spec.parse(await res.json().catch(() => null), origin);
  };
}

const unread = (): QuotaReading => quotaProblem("failed", "the answer was not in the expected form");

// Not coerced: an empty or missing amount would read as a zero balance.
const Amount = z.string().regex(/^-?\d+(\.\d+)?$/).transform(Number);
const DeepSeekBalance = z.object({ balance_infos: z.array(z.object({ currency: z.string(), total_balance: Amount })) });

export function deepseekBalance(body: unknown): QuotaReading {
  const parsed = DeepSeekBalance.safeParse(body);
  if (!parsed.success || !parsed.data.balance_infos.length) return unread();
  return { ok: true, windows: [], balances: parsed.data.balance_infos.map((b) => ({ amount: b.total_balance, currency: b.currency })) };
}

const KimiBalance = z.object({ data: z.object({ available_balance: z.number() }) });

/** The answer names no currency: the mainland service counts in yuan, the international one in dollars. */
export function kimiBalance(body: unknown, origin: string): QuotaReading {
  const parsed = KimiBalance.safeParse(body);
  if (!parsed.success) return unread();
  return { ok: true, windows: [], balances: [{ amount: parsed.data.data.available_balance, currency: origin.endsWith(".cn") ? "CNY" : "USD" }] };
}

const OpenRouterKey = z.object({ data: z.object({ usage: z.number(), limit: z.number().nullish(), limit_remaining: z.number().nullish() }) });

/** An ordinary key reads its own cap and spend; the account's balance needs a management key. */
export function openRouterKeyCap(body: unknown): QuotaReading {
  const parsed = OpenRouterKey.safeParse(body);
  if (!parsed.success) return unread();
  const { usage, limit, limit_remaining } = parsed.data.data;
  return { ok: true, windows: [], balances: [], key: { used: usage, limit: limit ?? null, remaining: limit_remaining ?? null, currency: "USD" } };
}
