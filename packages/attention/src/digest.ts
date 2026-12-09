import { createHash } from "node:crypto";
import type { Context } from "cordis";
import type { DigestFact, DigestSource } from "@tomradex/digest";
import type {} from "@tomradex/items";
import { clip, type AttentionEntry } from "./entry.js";

/** Changes with what is asked, and not with the app starting again: `since` does. */
const mark = (text: string | null) => createHash("sha1").update(text ?? "").digest("hex").slice(0, 8);

/**
 * What needs the person, for a digest: the list as it stands, and the deliveries that wait for their review. Each is a
 * fact while it waits, so one that was asked and answered between two readings is in neither.
 */
export function digestSource(ctx: Context, list: () => AttentionEntry[]): DigestSource {
  return {
    id: "attention",
    facts(projectId) {
      const facts: DigestFact[] = [];
      const about = (itemId: string | null) => {
        const item = itemId ? ctx.items.get(projectId, itemId) : null;
        return item ? { itemId: item.id, key: item.key, title: clip(item.title, 120) ?? "" } : {};
      };
      for (const entry of list()) {
        if (entry.projectId !== projectId) continue;
        facts.push({ id: `needs:${entry.key}:${entry.kind}:${mark(entry.text)}`, section: "needs-you", ...about(entry.itemId), at: entry.since, data: { kind: entry.kind, who: entry.who, text: entry.text } });
      }
      for (const item of ctx.items.listAll(projectId)) {
        const submitted = item.status === "verifying" ? item.evidence.submissions.at(-1) : undefined;
        if (!submitted || item.evidence.reviews.some((r) => r.submissionId === submitted.id)) continue;
        facts.push({ id: `review:${item.id}:${submitted.id}`, section: "needs-you", ...about(item.id), at: submitted.submittedAt, data: { kind: "review", text: clip(submitted.report, 200) } });
      }
      return facts;
    }
  };
}
