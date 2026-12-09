import type { Context } from "cordis";
import type { NotificationPrefs } from "@tomradex/attention";
import type {} from "@tomradex/db";
import { renderDigest, type RenderProject } from "@tomradex/digest";
import type {} from "@tomradex/items";
import type {} from "@tomradex/projects";
import type {} from "@tomradex/settings";
import type { PushFailure, PushRequest, PushTarget } from "./push.js";

export interface DigestAway {
  prefs: NotificationPrefs;
  targets: PushTarget[];
  im: { announce(n: { key: string; title: string; body: string }): boolean } | undefined;
  phone: { send(targets: PushTarget[], request: PushRequest): Promise<PushFailure | null> };
  now?: number;
}

/** A phone notice is read on a lock screen: shorter than a chat message. */
const PUSH_CHARS = 1_500;

/**
 * One digest of every open project, to where the person chose to be reached while away. What it told counts as told
 * only once it reached them; with nowhere to send, nothing moves.
 */
export async function tellDigest(ctx: Context, to: DigestAway): Promise<"sent" | "nothing" | "unreached"> {
  const digest = ctx.get("digest");
  if (!digest || to.prefs.away === "none") return "nothing";
  const now = to.now ?? Date.now();
  const projects: RenderProject[] = [];
  for (const projectId of ctx.get("db")?.openIds() ?? []) {
    try {
      projects.push({
        name: ctx.get("projects")?.get(projectId)?.name ?? projectId,
        reading: await digest.read(projectId, now),
        order: (itemId) => ctx.get("items")?.get(projectId, itemId) ?? null
      });
    } catch (e) {
      ctx.logger.warn(`couldn't read the digest of ${projectId}: ${(e as Error).message}`);
    }
  }
  const message = renderDigest(projects, { locale: ctx.get("settings")?.locale(), ...(to.prefs.away === "push" ? { maxChars: PUSH_CHARS } : {}) });
  const settle = () => {
    for (const { reading } of projects) digest.settle(reading.projectId, reading.position, reading.asOf);
  };
  if (!message) {
    // Nothing to say is settled too: the position then says this moment was looked at, which is how a missed slot is known.
    settle();
    return "nothing";
  }
  const reached =
    to.prefs.away === "im"
      ? to.im?.announce({ key: `digest:${now}`, title: message.title, body: message.body }) === true
      : to.targets.length > 0 && (await to.phone.send(to.targets, { title: message.title, body: message.body })) === null;
  if (!reached) return "unreached";
  settle();
  return "sent";
}

/**
 * Whether a digest slot began and nothing looked at an open project since: Tomrade was closed when it came. Never in
 * quiet hours, whose end brings a digest of its own.
 */
export function missedSlot(ctx: Context, now = Date.now()): boolean {
  const digest = ctx.get("digest");
  const attention = ctx.get("attention");
  if (!digest || !attention?.batches() || attention.holds(false, now)) return false;
  const slot = attention.digestSlot(now);
  if (slot === null) return false;
  return (ctx.get("db")?.openIds() ?? []).some((projectId) => {
    try {
      return (digest.told(projectId)?.at ?? 0) < slot;
    } catch {
      return false;
    }
  });
}
