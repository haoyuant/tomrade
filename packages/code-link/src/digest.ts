import type { Context } from "cordis";
import type { DigestFact, DigestSource } from "@tomradex/digest";
import type {} from "@tomradex/items";
import type {} from "@tomradex/oplog";
import type { PrChecks } from "./landing.js";
import type { CodeLinkView, SessionView } from "./store.js";

/** What the source reads of code-link. */
export interface DigestReads {
  links(projectId: string): CodeLinkView[];
  sessionsOf(projectId: string, itemId?: string, filter?: { live?: boolean }): SessionView[];
  prChecks(projectId: string, itemId: string): Promise<PrChecks>;
}

/** How many pull requests one reading asks about: each is a call to GitHub. */
const MAX_ASKED = 8;

const clip = (text: string | null | undefined, n: number): string | null => {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? (line.length > n ? `${line.slice(0, n - 1)}…` : line) : null;
};

/**
 * What code-link has to say in a digest: the pull request of a ticket that just merged, the delivered tickets whose
 * pull request is green, and the sessions that failed or were lost. It reads the ticket's move from the oplog, so a
 * merge is told with the move it made and never again.
 */
export function digestSource(ctx: Context, codeLink: DigestReads): DigestSource {
  // A green head stays green as far as a digest goes: asked once while the app runs.
  const green = new Set<string>();
  const about = (projectId: string, itemId: string | undefined) => {
    const item = itemId ? ctx.items.get(projectId, itemId) : null;
    return item ? { itemId: item.id, key: item.key, title: clip(item.title, 120) ?? "" } : {};
  };
  return {
    id: "code-link",
    async facts(projectId, since) {
      const facts: DigestFact[] = [];
      const links = codeLink.links(projectId);

      const landed = new Set<string>();
      for (const e of ctx.oplog.since(projectId, since.seq)) {
        if (e.entity !== "item" || e.op !== "update" || typeof e.patch?.status !== "string") continue;
        if (e.patch.status === "done") landed.add(e.entityId);
        else landed.delete(e.entityId);
      }
      for (const itemId of landed) {
        const merge = links.find((l) => l.itemId === itemId && (l.prState === "merged" || l.mergedSha));
        if (merge && ctx.items.get(projectId, itemId)?.status === "done") {
          facts.push({ id: `merged:${itemId}:${merge.mergedSha ?? merge.prNumber ?? merge.id}`, section: "merged", ...about(projectId, itemId), data: { prNumber: merge.prNumber, prUrl: merge.prUrl } });
        }
      }

      const open = new Map<string, CodeLinkView>();
      for (const link of [...links].sort((a, b) => b.updatedAt - a.updatedAt)) {
        if (link.prState !== "open" || !link.prUrl || open.has(link.itemId)) continue;
        if (ctx.items.get(projectId, link.itemId)?.status === "verifying") open.set(link.itemId, link);
      }
      const head = (link: CodeLinkView) => `${link.id}:${link.headSha ?? ""}`;
      const asked = [...open.values()].filter((l) => !green.has(head(l))).slice(0, MAX_ASKED);
      await Promise.all(
        asked.map(async (link) => {
          if ((await codeLink.prChecks(projectId, link.itemId).catch(() => "unknown")) === "passed") green.add(head(link));
        })
      );
      for (const link of open.values()) {
        if (green.has(head(link))) facts.push({ id: `checks:${link.itemId}:${link.headSha ?? link.prNumber}`, section: "checks", ...about(projectId, link.itemId), data: { state: "passed", prNumber: link.prNumber, prUrl: link.prUrl } });
      }

      for (const s of codeLink.sessionsOf(projectId, undefined, { live: true })) {
        if (s.state !== "error" && s.state !== "lost") continue;
        facts.push({ id: `failed:${s.id}:${s.state}`, section: "failed", ...about(projectId, s.itemIds[0]), ...(s.lastEventAt ? { at: s.lastEventAt } : {}), data: { state: s.state, summary: clip(s.summary, 200), agent: s.agent } });
      }
      return facts;
    },
    activity(projectId) {
      const last = new Map<string, number>();
      const saw = (itemId: string, at: number | null) => {
        if (at) last.set(itemId, Math.max(last.get(itemId) ?? 0, at));
      };
      for (const s of codeLink.sessionsOf(projectId)) for (const itemId of s.itemIds) saw(itemId, Math.max(s.lastEventAt ?? 0, s.lastCommitAt ?? 0));
      for (const link of codeLink.links(projectId)) saw(link.itemId, link.headAt);
      return last;
    }
  };
}
