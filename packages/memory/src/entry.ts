import { hashOf } from "./split.js";
import { isNote } from "./decisions.js";
import { STATUSES, type Entry, type Kind, type Stored } from "./types.js";

const KINDS_KNOWN: readonly Kind[] = ["rule", "decision", "fact", "lesson"];

/** Told by JSON with its keys in order, so two machines have the same for the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** What a person agrees to: the words, and what they are taken for. Where an entry stands, or since when, is no part of it. */
export const contentHash = (entry: Pick<Entry, "kind" | "title" | "body" | "areas">): string => hashOf(canonical([entry.kind, entry.title, entry.body, entry.areas]));

export const revOf = (entry: Entry): string =>
  hashOf(canonical([entry.id, entry.kind, entry.order, entry.title, entry.body, entry.status, entry.areas, entry.confirmed, entry.meta, entry.updatedAt]));

export const stored = (entry: Entry): Stored => ({ ...entry, rev: revOf(entry) });

/** An entry that is handed to several, none of whom may change it for the others. */
export function fixed(entry: Stored): Stored {
  Object.freeze(entry.areas);
  Object.freeze(entry.meta);
  return Object.freeze(entry);
}

/** Whether what it says now is what a person agreed to. */
export const isConfirmed = (entry: Entry): boolean => entry.confirmed !== null && entry.confirmed === contentHash(entry);

export const LESSON_MAX = { title: 120, when: 160, body: 800 } as const;
/** With more, what matters is scrolled past. */
export const LESSON_LINES_MAX = 24;
export const hasManyLines = (body: string): boolean => body.split("\n").length > LESSON_LINES_MAX;
/** No entry has its own facts deeper; what is nested without end stops whoever walks it. */
const META_DEPTH = 8;
const isDeep = (value: unknown, left: number): boolean => !!value && typeof value === "object" && (left === 0 || Object.values(value).some((v) => isDeep(v, left - 1)));
/** So many blank lines, and what comes after them is out of sight. */
const BLANKS = /(?:\n[^\S\n]*){5}/;

/** A ticket's key as any project may have it, and too short to say more. */
const TICKET = /^[\p{L}\p{N}_-]{1,32}-\d{1,9}$/u;
export const isTicket = (key: unknown): key is string => typeof key === "string" && TICKET.test(key);

/** A lesson's id, ticket and words are told among Tomrade's own, so they may be no more than what they are. */
function lessonFlaw({ id, title, body, areas, meta }: Entry): string | null {
  if (!/^[0-9a-f]{10}$/.test(id)) return "no lesson's id";
  if (areas.length > 1 || [title, ...areas].some((line) => /[\r\n]/.test(line))) return "more lines than a lesson has";
  if (title.length > LESSON_MAX.title || body.length > LESSON_MAX.body || areas.some((when) => when.length > LESSON_MAX.when)) return "longer than a lesson is";
  if (BLANKS.test(body) || hasManyLines(body)) return "words out of sight";
  if (meta.from !== "person" && meta.from !== "found") return "nobody it is from";
  if ((meta.ticket !== null && !isTicket(meta.ticket)) || (meta.until !== undefined && !isTicket(meta.until)) || (meta.untilId !== undefined && !(typeof meta.untilId === "string" && /^[\w-]{1,64}$/.test(meta.untilId)))) return "a ticket that is none";
  return null;
}

/** Why something a store handed over is no entry, or null when it is one: a store is anyone's to write. */
export function flawOf(value: unknown): string | null {
  if (!value || typeof value !== "object") return "not an entry";
  const e = value as Partial<Entry>;
  if (typeof e.id !== "string" || !e.id || e.id.length > 128) return "no id";
  if (!KINDS_KNOWN.includes(e.kind as Kind)) return `unknown kind ${JSON.stringify(e.kind)}`;
  if (!STATUSES.includes(e.status!)) return `unknown status ${JSON.stringify(e.status)}`;
  if (e.status === "dormant" && e.kind === "decision") return "a decision is replaced, not set aside";
  if (typeof e.title !== "string" || typeof e.body !== "string") return "no text";
  if (typeof e.order !== "number" || !Number.isFinite(e.order)) return "no place";
  if (!Array.isArray(e.areas) || e.areas.some((area) => typeof area !== "string")) return "areas are not words";
  if (e.confirmed !== null && typeof e.confirmed !== "string") return "a confirmation that is none";
  if (!e.meta || typeof e.meta !== "object" || Array.isArray(e.meta)) return "no fields";
  if (isDeep(e.meta, META_DEPTH)) return "fields without end";
  // A decision's name becomes a file's: one out of a row is anybody's to write.
  if (e.kind === "decision" && !(typeof e.meta.file === "string" && isNote(e.meta.file) && /^\d{4}$/.test(String(e.meta.number)) && e.meta.file.startsWith(`${String(e.meta.number)}-`))) return "no name for its file";
  // Told between two rules, so it may say nothing.
  if (typeof e.meta.lead === "string" && e.meta.lead.trim()) return "words outside its text";
  if (typeof e.updatedAt !== "number" || !Number.isFinite(e.updatedAt)) return "no time";
  return e.kind === "lesson" ? lessonFlaw(e as Entry) : null;
}

/** In the order they are told. The id settles a tie, the same way on every machine. */
export const inOrder = <T extends Entry>(entries: readonly T[]): T[] => [...entries].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
