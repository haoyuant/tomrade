import type { Context } from "cordis";
import { z } from "zod";
import { errorMessage, quotaProblem, type QuotaReading, type QuotaWindow } from "@tomradex/contracts";
import { chosenCommand, localCli, RpcError, type CliLaunch } from "@tomradex/engine-kit";
import { askCodex } from "./account.js";

const Window = z.object({ usedPercent: z.number(), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish() }).nullish();
const Bucket = z.object({
  limitName: z.string().nullish(),
  primary: Window,
  secondary: Window,
  credits: z.object({ hasCredits: z.boolean(), balance: z.string().nullish() }).nullish().catch(null)
});
const RateLimits = z.object({ rateLimits: Bucket, rateLimitsByLimitId: z.record(z.string(), Bucket).nullish() });

/** The main meter's id: its windows are the plan's own and need no name. */
const MAIN = "codex";

export function codexQuotaOf(answer: unknown): QuotaReading {
  const parsed = RateLimits.safeParse(answer);
  if (!parsed.success) return quotaProblem("failed", "Codex answered in a form Tomrade does not know");
  const { rateLimits, rateLimitsByLimitId } = parsed.data;
  const byId = Object.entries(rateLimitsByLimitId ?? {});
  const buckets = byId.length ? byId.sort(([a], [b]) => Number(b === MAIN) - Number(a === MAIN)) : [[MAIN, rateLimits] as const];
  const windows = buckets.flatMap(([id, bucket]) => [bucket.primary, bucket.secondary].flatMap((w): QuotaWindow[] =>
    w ? [{ minutes: w.windowDurationMins ?? null, ...(id === MAIN ? {} : { scope: bucket.limitName ?? id }), usedPercent: w.usedPercent, resetsAt: w.resetsAt ? w.resetsAt * 1000 : null }] : []));
  const credits = rateLimits.credits;
  const amount = credits?.hasCredits && credits.balance ? Number(credits.balance) : NaN;
  const balances = Number.isFinite(amount) ? [{ amount, currency: "credits" }] : [];
  return windows.length || balances.length ? { ok: true, windows, balances } : quotaProblem("no-plan");
}

/** What is left of the ChatGPT plan Codex is signed in to; an API key or a provider of the person's own has none. */
export async function readCodexQuota(launch: CliLaunch, env: NodeJS.ProcessEnv = process.env, timeoutMs = 15_000): Promise<QuotaReading> {
  const reading = await askCodex<QuotaReading>(launch, env, timeoutMs, async (request) => {
    try {
      const { account, requiresOpenaiAuth } = await request("account/read", { refreshToken: false });
      // `codex` also runs on a key from CODEX_API_KEY, which account/read does not count.
      if (!account && requiresOpenaiAuth && !env.CODEX_API_KEY) return quotaProblem("sign-in");
      if (account?.type !== "chatgpt") return quotaProblem("no-plan");
      // Null, not {}: Codex up to 0.153 takes no parameters here and refuses any object.
      return codexQuotaOf(await request("account/rateLimits/read", null));
    } catch (err) {
      const detail = errorMessage(err);
      // Codex answers a method it does not have as an unknown variant of the request, not with JSON-RPC's own code.
      if (err instanceof RpcError && (err.code === -32601 || (err.code === -32600 && /unknown variant/i.test(detail)))) return quotaProblem("unsupported", detail);
      // Codex counts a stored sign-in as signed in until the service turns it down, which happens here.
      return quotaProblem(/\b401\b|unauthorized/i.test(detail) ? "sign-in" : "failed", detail);
    }
  });
  return reading ?? quotaProblem("failed", "Codex did not answer");
}

export const codexQuota = async (ctx: Context): Promise<QuotaReading> => readCodexQuota(await localCli("codex").launch(chosenCommand(ctx, "codex")));
