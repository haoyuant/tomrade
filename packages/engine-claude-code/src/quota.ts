import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Context } from "cordis";
import { z } from "zod";
import { errorMessage, quotaProblem, type QuotaReading, type QuotaWindow } from "@tomradex/contracts";
import { chosenCommand, localCli, MessageQueue } from "@tomradex/engine-kit";
import { bare } from "./lend.js";

const HOURS_5 = 300;
const WEEK = 7 * 24 * 60;

const Window = z.object({ utilization: z.number().nullish(), resets_at: z.string().nullish() }).nullish().catch(null);
const Usage = z.object({
  rate_limits_available: z.boolean(),
  rate_limits: z.object({
    five_hour: Window,
    seven_day: Window,
    seven_day_opus: Window,
    seven_day_sonnet: Window,
    model_scoped: z.array(z.object({ display_name: z.string(), utilization: z.number().nullish(), resets_at: z.string().nullish() })).nullish().catch(null)
  }).nullish()
});

/** The plan's windows from the CLI's own `/usage` answer. The SDK calls its shape experimental, so an unknown one is a failed reading. */
export function claudeQuotaOf(usage: unknown): QuotaReading {
  const parsed = Usage.safeParse(usage);
  if (!parsed.success) return quotaProblem("failed", "Claude Code answered in a form Tomrade does not know");
  // An API key, Bedrock, Vertex, or a token that may not read the plan.
  if (!parsed.data.rate_limits_available) return quotaProblem("no-plan");
  const limits = parsed.data.rate_limits;
  // What the CLI says whenever its own request failed, a refused sign-in included.
  if (!limits) return quotaProblem("withheld");
  const windows: QuotaWindow[] = [];
  const add = (window: z.infer<typeof Window>, minutes: number, scope?: string) => {
    if (typeof window?.utilization !== "number") return;
    const resetsAt = window.resets_at ? Date.parse(window.resets_at) : NaN;
    windows.push({ minutes, ...(scope ? { scope } : {}), usedPercent: window.utilization, resetsAt: Number.isFinite(resetsAt) ? resetsAt : null });
  };
  add(limits.five_hour, HOURS_5);
  add(limits.seven_day, WEEK);
  add(limits.seven_day_opus, WEEK, "Opus");
  add(limits.seven_day_sonnet, WEEK, "Sonnet");
  for (const model of limits.model_scoped ?? []) if (!windows.some((w) => w.scope === model.display_name)) add(model, WEEK, model.display_name);
  return windows.length ? { ok: true, windows, balances: [] } : quotaProblem("failed", "Claude Code named no limits");
}

/** Asks a Claude Code of its own, which is sent no message and so starts no model turn. */
export async function claudeQuota(ctx: Context, timeoutMs = 15_000): Promise<QuotaReading> {
  const launch = await localCli("claude").launch(chosenCommand(ctx, "claude-code"));
  const silence = new MessageQueue<SDKUserMessage>();
  const session = query({ prompt: silence, options: bare(launch, undefined) });
  // Closing the session on time is what ends the CLI, whoever stopped waiting.
  const timer = setTimeout(() => session.close(), timeoutMs);
  try {
    return claudeQuotaOf(await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
  } catch (err) {
    const detail = errorMessage(err);
    // A CLI from before the request existed.
    return quotaProblem(/unsupported|unknown|unrecognized/i.test(detail) ? "unsupported" : "failed", detail);
  } finally {
    clearTimeout(timer);
    silence.close();
    session.close();
  }
}
