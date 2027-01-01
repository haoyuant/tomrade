import { frontmatter } from "@tomradex/contracts";
import { slugify } from "@tomradex/domain";
import { idsFor } from "./split.js";
import { oneLine, visible } from "./text.js";
import type { Entry, Status } from "./types.js";

/** Where a project's decision notes have always been, in its `.tomrade`: a folder that may be a link to the repository's own. */
export const DECISIONS_DIR = "docs/decisions";
// No separator: the name of a file, and never a way to another folder.
const NOTE = /^(\d{4})-([^/\\\p{Cc}]+)\.md$/u;

const NUMBER_MAX = 9999;

export type DecisionStatus = "proposed" | "accepted" | "superseded";
const STATUS: Record<DecisionStatus, Status> = { proposed: "proposed", accepted: "active", superseded: "superseded" };

/** One cross-cutting choice, as everyone but the store reads it. */
export interface Decision {
  /** The number it is known by, which a note's `supersedes` names. */
  id: string;
  title: string;
  status: DecisionStatus;
  /** What it settles: "state management", "routing", "deployment"… free words, matched loosely. */
  areas: string[];
  date: string;
}

export interface DecisionInput {
  title: string;
  context: string;
  decision: string;
  alternatives?: string;
  consequences?: string;
  areas?: string[];
  status?: DecisionStatus;
  /** The number of the one this replaces, which is then marked superseded. */
  supersedes?: string;
}

/** Whether a file of the folder is a note: anything else there is somebody else's. */
export const isNote = (name: string): boolean => NOTE.test(name);

/** What a note says of itself. Throws where its header does not read. */
function readNote(name: string, text: string): Pick<Entry, "title" | "status" | "areas"> & { number: string; date: string } {
  const [, number, slug] = NOTE.exec(name)!;
  const { meta } = frontmatter(text);
  return {
    number: number!,
    title: typeof meta.title === "string" ? meta.title : slug!.replace(/-/g, " "),
    status: STATUS[meta.status as DecisionStatus] ?? "active",
    areas: Array.isArray(meta.areas) ? meta.areas.filter((area): area is string => typeof area === "string") : [],
    date: typeof meta.date === "string" ? meta.date : ""
  };
}

/** The whole note is what is kept, so it is written back as it was, whoever wrote it. */
export function noteEntry(id: string, name: string, text: string, now: number): Entry {
  const { number, date, title, status, areas } = readNote(name, text);
  return { id, kind: "decision", order: Number(number), title, body: text, status, areas, confirmed: null, meta: { file: name, number, date }, updatedAt: now };
}

/** The project's notes as entries, and those that do not read, which are left where they are. An entry is known by its file's name: the number and the words of a title. */
export function takeDecisions(projectId: string, notes: ReadonlyMap<string, string>, now: number): { entries: Entry[]; unreadable: string[] } {
  const entries: Entry[] = [];
  const unreadable: string[] = [];
  for (const [name, text] of [...notes].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!isNote(name)) continue;
    try {
      entries.push(noteEntry(idsFor(projectId, "decision", [name])[0]!, name, text, now));
    } catch {
      unreadable.push(name);
    }
  }
  return { entries, unreadable };
}

export const fileOf = (entry: Entry): string => String(entry.meta.file);

export const decisionOf = (entry: Entry): Decision => ({
  id: String(entry.meta.number),
  title: entry.title,
  status: entry.status === "active" ? "accepted" : entry.status === "superseded" ? "superseded" : "proposed",
  areas: entry.areas,
  date: String(entry.meta.date ?? "")
});

/** Past every note there is: `names` are the folder's files, those that do not read as well. */
export function nextNumber(names: Iterable<string>): string {
  const taken = new Set([...names].map((name) => Number(NOTE.exec(name)?.[1] ?? 0)));
  // One numbered 9999 by hand is not the end of them.
  const last = [0, ...taken].sort((a, b) => b - a).find((number) => number < NUMBER_MAX && !taken.has(number + 1));
  if (last === undefined) throw new Error("There is no number left for a decision note");
  return String(last + 1).padStart(4, "0");
}

export function newNote(input: DecisionInput, names: Iterable<string>, now: Date): { name: string; text: string } {
  const number = nextNumber(names);
  const areas = (input.areas ?? []).map(oneLine).filter(Boolean);
  const title = oneLine(input.title);
  const text = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `status: ${input.status ?? "accepted"}`,
    `date: ${now.toISOString().slice(0, 10)}`,
    `areas: ${JSON.stringify(areas)}`,
    ...(input.supersedes ? [`supersedes: ${JSON.stringify(input.supersedes)}`] : []),
    "---",
    "",
    `# ${title}`,
    "",
    "## Context",
    "",
    visible(input.context).trim(),
    "",
    "## Decision",
    "",
    visible(input.decision).trim(),
    "",
    "## Alternatives considered",
    "",
    visible(input.alternatives ?? "").trim() || "—",
    "",
    "## Consequences",
    "",
    visible(input.consequences ?? "").trim() || "—",
    ""
  ].join("\n");
  return { name: `${number}-${slugify(title, 60)}.md`, text };
}

/** A note with another standing, and not a letter changed beside: the header's line, or one added where it has none. */
export function withStatus(entry: Entry, status: DecisionStatus, now: number): Entry {
  const header = /^---\r?\n[\s\S]*?\r?\n---/.exec(entry.body)?.[0] ?? null;
  const line = `status: ${status}`;
  const body =
    header === null ? `---\n${line}\n---\n\n${entry.body}`
    : /^status:.*$/m.test(header) ? entry.body.replace(/^status:[^\r\n]*/m, line)
    : entry.body.replace(/^---(\r?\n)/, `---$1${line}$1`);
  return { ...entry, body, status: STATUS[status], updatedAt: now };
}

/** The number of the one a note says it replaces: its header does, not its text. */
export function supersededBy(text: string): string | null {
  try {
    const { supersedes } = frontmatter(text).meta;
    // Written without quotes, 0001 reads as a number.
    const number = typeof supersedes === "number" ? String(supersedes).padStart(4, "0") : supersedes;
    return typeof number === "string" && /^\d{4}$/.test(number) ? number : null;
  } catch {
    return null;
  }
}

/** Whether any decision in force speaks to an area: words are matched loosely, either within the other. */
export function covered(decisions: readonly Decision[], area: string): boolean {
  const needle = area.trim().toLowerCase();
  return decisions.some((d) => d.status === "accepted" && d.areas.some((a) => a.toLowerCase() === needle || needle.includes(a.toLowerCase()) || a.toLowerCase().includes(needle)));
}
