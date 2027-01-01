import { lessonsText, type Memory, type Section } from "@tomradex/memory";
import type { SessionView } from "./store.js";

const SESSIONS_KEPT = 1_000;
/** Past this the decisions are named by their tool: an opening is for what a session needs at once. */
const DECISIONS_MAX = 2_000;

/** A conversation that goes on to another ticket is another session, and has heard what it has heard. Its agent's id is not known before its first hook. */
const namesOf = (session: Pick<SessionView, "id" | "externalId">): string[] => [session.id, ...(session.externalId ? [session.externalId] : [])];

/** What a session the person drives is told of the project's memory: all of it as it opens, and only what is new since when it takes a ticket. */
export class Remembered {
  private readonly told = new Map<string, Set<string>>();

  constructor(private readonly memory: Pick<Memory, "deliver">) {}

  /** `hears`: its agent takes what it is told as it opens; one that does not is told all of it with its ticket. */
  opening(session: SessionView, hears: boolean): string[] {
    // Its context begins anew: what it was told before is not in it.
    for (const name of namesOf(session)) this.told.delete(name);
    return hears ? this.tell(session.projectId, session) : [];
  }

  onClaim(projectId: string, session: SessionView | null, about: string): string[] {
    return this.tell(projectId, session, about);
  }

  private tell(projectId: string, session: SessionView | null, about?: string): string[] {
    const names = session ? namesOf(session) : [];
    const heard = new Set(names.flatMap((name) => [...(this.told.get(name) ?? [])]));
    const isNew = (text: string) => !heard.has(text) && !!heard.add(text);
    const paragraphs = this.memory.deliver({ projectId, ...(about ? { about } : {}) }, "session").flatMap((section): string[] => {
      if (section.kind !== "lesson") return [decisionsLine(section)].filter((line) => line && isNew(line));
      const lines = section.text.split("\n").filter((line) => line && isNew(line));
      return lines.length ? [lessonsText(lines, section.omitted)] : [];
    });
    for (const name of names) this.keep(name, heard);
    return paragraphs;
  }

  private keep(name: string, heard: Set<string>): void {
    this.told.delete(name);
    this.told.set(name, heard);
    if (this.told.size > SESSIONS_KEPT) this.told.delete(this.told.keys().next().value!);
  }
}

function decisionsLine({ text, unread }: Section): string {
  const listed = text.length > DECISIONS_MAX ? "Decisions are on record for this project: read them with list_decisions before a cross-cutting choice." : text && `Decisions on record (list_decisions has the details): ${text}.`;
  return [listed, unread && "Some decision notes of this project cannot be read just now: tell the user so before you make a cross-cutting choice."].filter(Boolean).join(" ");
}
