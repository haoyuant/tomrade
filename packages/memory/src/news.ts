import type { DigestFact } from "@tomradex/digest";
import { LESSON_MAX, isConfirmed } from "./entry.js";
import type { Keeper } from "./keeper.js";
import { LESSONS_TOLD_MAX } from "./lessons.js";
import { hashOf } from "./split.js";
import { quoted, shown } from "./text.js";

/** A digest names the newest of these days: older ones wait in Project settings and are no news. */
const NEWS_MS = 7 * 86_400_000;
const NEWS_MAX = 5;

/** New ones, those held for the person, and a word when there are more than agents are given. */
export function lessonFacts(keeper: Keeper, projectId: string): DigestFact[] {
  const w = keeper.words();
  const fact = (id: string, kind: string, text: string, more: Record<string, unknown> = {}): DigestFact => ({ id: `lessons:${id}`, section: "lessons", data: { kind, text, ...more } });
  const many = (kind: "held" | "more", ids: string[]) => (ids.length ? [fact(`${kind}:${hashOf(ids.sort().join(","))}`, kind, ids.length === 1 ? w(`${kind}One`) : w(kind, { n: ids.length }), { count: ids.length })] : []);
  const held = keeper.ledger.waiting(projectId).filter((item) => item.entry?.kind === "lesson");
  const used = keeper.lessons(projectId).filter((entry) => entry.status === "active");
  const news = used.filter((entry) => !isConfirmed(entry) && Date.now() - entry.updatedAt < NEWS_MS).sort((a, b) => b.updatedAt - a.updatedAt);
  return [
    ...many("held", held.map((item) => item.id)),
    ...(used.length > LESSONS_TOLD_MAX ? [fact(`full:${used.length}`, "full", w("full", { n: used.length, max: LESSONS_TOLD_MAX }), { count: used.length })] : []),
    ...many("more", news.slice(NEWS_MAX).map((entry) => entry.rev)),
    ...news.slice(0, NEWS_MAX).map((entry) => fact(`${entry.id}:${entry.rev}`, "recorded", w("recorded", { title: quoted(shown(entry.title), LESSON_MAX.title) }), { lesson: entry.id }))
  ];
}
