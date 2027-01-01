import { z } from "zod";
import { overlap, type Item } from "@tomradex/domain";
import type { LlmService } from "@tomradex/llm";

interface SimilarMatch {
  id: string;
  key: string;
  title: string;
  kind: string;
  status: string;
  score: number;
  reason: string;
}

export interface SimilarResult {
  verdict: "duplicate" | "related" | "none";
  matches: SimilarMatch[];
}

const judgeSchema = z.object({
  results: z.array(
    z.object({
      index: z.number().int(),
      duplicates: z.array(z.object({ id: z.string(), reason: z.string() })),
      related: z.array(z.object({ id: z.string(), reason: z.string() }))
    })
  )
});

const JUDGE_SYSTEM = [
  "You judge backlog duplication. For EACH proposed item (by index), sort its candidate existing items:",
  "- duplicates: genuinely the SAME requirement (semantic match, not surface similarity).",
  "- related: same area or parent theme, but a different requirement.",
  "Leave out candidates that are neither. Cover every proposed index.",
  'Return JSON: {"results": [{"index", "duplicates": [{"id","reason"}], "related": [{"id","reason"}]}]}'
].join("\n");

interface Scored {
  item: Item;
  score: number;
}

const toMatch = (s: Scored, reason: string): SimilarMatch => ({
  id: s.item.id,
  key: s.item.key,
  title: s.item.title,
  kind: s.item.kind,
  status: s.item.status,
  score: Number(s.score.toFixed(2)),
  reason
});

const candidatesFor = (title: string, existing: Item[], limit: number): Scored[] =>
  existing
    .map((item) => ({ item, score: Math.max(overlap(title, item.title), overlap(title, item.body ?? "") * 0.7) }))
    .filter((s) => s.score > 0.12)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(limit * 3, 9));

const lexicalVerdict = (scored: Scored[], limit: number): SimilarResult =>
  scored.length
    ? { verdict: scored[0].score > 0.72 ? "duplicate" : scored[0].score > 0.35 ? "related" : "none", matches: scored.slice(0, limit).map((s) => toMatch(s, "similar title")) }
    : { verdict: "none", matches: [] };

/** How long the worker model may take to judge the candidates; past it, the scores alone answer. An agent waits on this. */
export const SIMILAR_WITHIN_MS = 10_000;

/**
 * Lexical candidates per proposal, then ONE worker-model judgement covering all
 * of them — the concurrency lives inside the tool, so checking ten titles costs
 * one model call, not ten. Falls back to scores alone when no model answers in time.
 */
export async function findSimilarBatch(llm: LlmService | null, proposals: { title: string; body?: string | null }[], existing: Item[], limit = 5, opts: { withinMs?: number; signal?: AbortSignal } = {}): Promise<SimilarResult[]> {
  const scored = proposals.map((p) => candidatesFor(p.title, existing, limit));
  if (llm && scored.some((s) => s.length)) {
    try {
      const sections = proposals.map((p, i) =>
        [
          `PROPOSED #${i}: ${p.title}`,
          p.body ? `  ${p.body}` : "",
          "  CANDIDATES:",
          ...scored[i].map((s) => `  - [${s.item.id}] (${s.item.kind}) ${s.item.title}${s.item.body ? " — " + s.item.body.slice(0, 120) : ""}`),
          scored[i].length ? "" : "  - (none)"
        ]
          .filter(Boolean)
          .join("\n")
      );
      const budget = AbortSignal.timeout(opts.withinMs ?? SIMILAR_WITHIN_MS);
      const signal = opts.signal ? AbortSignal.any([budget, opts.signal]) : budget;
      const out = await llm.completeJson(judgeSchema, { system: JUDGE_SYSTEM, user: sections.join("\n\n"), purpose: "similar", signal, repair: false });
      return proposals.map((_p, i) => {
        const judged = out.results.find((r) => r.index === i);
        if (!judged) return lexicalVerdict(scored[i], limit);
        const byId = new Map(scored[i].map((s) => [s.item.id, s]));
        const dup = judged.duplicates.flatMap((d) => (byId.has(d.id) ? [toMatch(byId.get(d.id)!, d.reason)] : []));
        const rel = judged.related.flatMap((r) => (byId.has(r.id) ? [toMatch(byId.get(r.id)!, r.reason)] : []));
        return { verdict: dup.length ? "duplicate" : rel.length ? "related" : "none", matches: [...dup, ...rel].slice(0, limit) } as SimilarResult;
      });
    } catch {
      // fall through to lexical
    }
  }
  return scored.map((s) => lexicalVerdict(s, limit));
}

export async function findSimilar(llm: LlmService | null, proposed: { title: string; body?: string | null }, existing: Item[], limit = 5, opts: { withinMs?: number; signal?: AbortSignal } = {}): Promise<SimilarResult> {
  return (await findSimilarBatch(llm, [proposed], existing, limit, opts))[0];
}
