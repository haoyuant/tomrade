import type { LlmService } from "@tomradex/llm";
import type { Context } from "cordis";
import { z } from "zod";
import type { BriefStore } from "./brief-store.js";
import { BRIEF_MAX_CHARS, briefText, briefTooLong, briefWith, hasHeading, tidyBrief, type FactInput } from "./facts.js";
import { isConfirmed } from "./entry.js";
import { PERSON, type Keeper } from "./keeper.js";
import type { Origin } from "./ledger.js";
import { shown, withoutGaps } from "./text.js";

const COMPACT_SYSTEM = [
  "You compact a project brief: the durable memory every agent working on this software product reads before it plans or writes anything.",
  "Rewrite it shorter, keeping every fact — what the product is, the stack and commands, the layout, where data comes from (managed here versus fetched from elsewhere), domain vocabulary, conventions — and dropping prose, repetition and hedging.",
  "Keep the `## Heading` sections where they exist (merge duplicates); keep the language the brief is written in; keep code identifiers, paths and commands as they are.",
  'Return JSON: {"brief": "..."}'
].join("\n");

/** `scan`: Tomrade read it from the repository's files, and not all of them. */
export type FactStanding = "confirmed" | "unconfirmed" | "scan";

export interface FactView {
  id: string;
  /** Another whenever it says something else: the person's answer names what they read. */
  rev: string;
  title: string;
  /** False for what stands before the first heading. */
  heading: boolean;
  text: string;
  standing: FactStanding;
}

/** The project brief, for the settings screen. */
export interface BriefView {
  body: string;
  updatedAt: number | null;
  /** Characters the brief is kept under. */
  max: number;
  /** The one before the last change, which one press brings back. */
  previous: string | null;
  facts: FactView[];
}

/** The project's brief as a whole: read, written and shortened. Each part of it is an entry like any other. */
export class Brief {
  constructor(
    private readonly ctx: Context,
    private readonly keeper: Keeper,
    private readonly store: BriefStore
  ) {}

  /** As whoever changes it has it before them: what comes in by the project's folder is not cleaned there. */
  body(projectId: string): string {
    return tidyBrief(briefText(this.keeper.facts(projectId)));
  }

  view(projectId: string): BriefView {
    const text = this.store.text(projectId);
    return {
      body: this.body(projectId), updatedAt: text?.updatedAt ?? null, max: BRIEF_MAX_CHARS, previous: text?.previous ?? null,
      facts: this.keeper.facts(projectId).map((fact) => ({ id: fact.id, rev: fact.rev, title: shown(fact.title), heading: hasHeading(fact), text: withoutGaps(shown(fact.body)), standing: isConfirmed(fact) ? "confirmed" : fact.meta.from === "scan" ? "scan" : "unconfirmed" }))
    };
  }

  /** The brief as a write would leave it; refused over the cap with the size and what to do, never cut. */
  with(projectId: string, input: FactInput): string {
    const text = briefWith(this.body(projectId), input);
    if (text.length > BRIEF_MAX_CHARS) throw new Error(briefTooLong(text.length));
    return text;
  }

  /** The person's own words, over the brief as they had it before them: what others changed since stands. */
  save(projectId: string, body: string, seen?: string): Promise<void> {
    return this.keeper.editFacts(projectId, { text: body, was: seen ?? this.body(projectId) }, PERSON);
  }

  /** One step back. Pressed without having read it all, so nobody agreed to it by that. */
  async back(projectId: string): Promise<void> {
    const previous = this.store.text(projectId)?.previous ?? null;
    if (previous === null) throw new Error("There is no earlier brief to go back to");
    await this.keeper.editFacts(projectId, { text: previous, was: this.body(projectId) }, { ...PERSON, via: "back" }, { agreed: false });
  }

  /** Has the worker model rewrite it shorter, for the person to look at beside the one there is: nothing is replaced before they agree. */
  async shorten(projectId: string, origin: Origin): Promise<boolean> {
    const llm = (this.ctx.get("llm") as LlmService | undefined) ?? null;
    if (!llm) throw new Error("Compacting the brief needs a worker model — configure one in Settings → Assistant, or shorten it by hand");
    const current = this.body(projectId);
    if (!current) return false;
    const target = Math.floor(BRIEF_MAX_CHARS * 0.7);
    let compacted = "";
    for (const limit of [target, Math.floor(target * 0.7)]) {
      const out = await llm.completeJson(z.object({ brief: z.string() }), {
        system: COMPACT_SYSTEM,
        user: `Keep it under ${limit} characters.\n\nBRIEF (${current.length} characters):\n${current}`,
        purpose: "brief"
      });
      compacted = tidyBrief(out.brief);
      if (compacted.length <= BRIEF_MAX_CHARS) break;
    }
    if (!compacted || compacted.length > BRIEF_MAX_CHARS) throw new Error(`The worker could not bring the brief under ${BRIEF_MAX_CHARS} characters (${compacted.length || current.length}); shorten it by hand`);
    return this.keeper.waitWithFacts(projectId, "shorter", compacted, current, origin);
  }
}
