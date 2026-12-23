import type { Context } from "cordis";
import type { NotificationPrefs } from "@tomradex/attention";
import type {} from "@tomradex/db";
import { renderDigest, startOffers, type OfferLook, type RenderProject, type StartOffer } from "@tomradex/digest";
import type {} from "@tomradex/items";
import { ruleFor, type WorkRule } from "@tomradex/night-shift";
import type {} from "@tomradex/projects";
import type {} from "@tomradex/settings";
import type { PushFailure, PushRequest, PushTarget } from "./push.js";

export interface DigestAway {
  prefs: NotificationPrefs;
  targets: PushTarget[];
  im: { announce(n: { key: string; title: string; body: string; starts?: { projectId: string; itemId: string; status: string }[] }): boolean } | undefined;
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
  const offers = readyToStart(ctx, projects);
  const message = renderDigest(projects, { locale: ctx.get("settings")?.locale(), ready: offers, ...(to.prefs.away === "push" ? { maxChars: PUSH_CHARS } : {}) });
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
      ? to.im?.announce({ key: `digest:${now}`, title: message.title, body: message.body, ...(offers.length ? { starts: offers.map(({ projectId, itemId, status }) => ({ projectId, itemId, status })) } : {}) }) === true
      : to.targets.length > 0 && (await to.phone.send(to.targets, { title: message.title, body: message.body })) === null;
  if (!reached) return "unreached";
  settle();
  return "sent";
}

/**
 * The tickets this digest offers to start: what became ready, left out where a session already holds the ticket or a
 * work rule keeps it out of what is started for the person. Without code link nothing can be started, so nothing is offered.
 */
function readyToStart(ctx: Context, projects: RenderProject[]): StartOffer[] {
  const code = ctx.get("codeLink");
  const items = ctx.get("items");
  if (!code || !items) return [];
  const look = (projectId: string): OfferLook => {
    let rules: WorkRule[] = [];
    try {
      rules = ctx.get("nightShift")?.rules(projectId) ?? [];
    } catch {
      // Rules that cannot be read keep nothing out.
    }
    return {
      item: (itemId) => items.get(projectId, itemId),
      working: (itemId) => {
        try {
          return !!code.summary(projectId, itemId).session;
        } catch {
          return true;
        }
      },
      held: (item) => ruleFor(rules, item)?.then.skip === true
    };
  };
  return startOffers(projects.map((p) => ({ reading: p.reading, look: look(p.reading.projectId) })));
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
