import type { DigestSource } from "@tomradex/digest";
import type { UpcomingWakeup } from "./wakeups.js";

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The wake-ups that will come by themselves, for a digest: one that rests waits for the person, so it is not told as coming. */
export function digestSource(upcoming: (projectId: string, now: number) => UpcomingWakeup[]): DigestSource {
  return {
    id: "schedules",
    facts: (projectId, _since, now) =>
      upcoming(projectId, now)
        .filter((w) => !w.rests)
        .map((w) => ({
          id: `wakeup:${w.id}`,
          section: "ahead",
          threadId: w.threadId,
          ...(w.on.kind === "time" ? { at: w.on.dueAt } : {}),
          data: { kind: "wakeup", conversation: oneLine(w.conversation), text: oneLine(w.note), ...(w.on.kind === "status" ? { key: w.on.key, status: w.on.status } : {}) }
        }))
  };
}
