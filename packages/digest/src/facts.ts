/** One thing worth telling the person about a project. */
export interface DigestFact {
  /** Changes only when what the fact describes changes: that is how a fact is known to have been told already. */
  id: string;
  /** The kind of news. A source gives each section's facts with what matters most first. */
  section: string;
  /** The ticket it is about, when there is one. */
  itemId?: string;
  key?: string;
  title?: string;
  /** When it happened; of what is ahead, when it is due. */
  at?: number;
  data: Record<string, unknown>;
  /** The conversation `data` quotes in `conversation` and `text`: `read_digest` leaves those out for any other, which may be a group's. */
  threadId?: string;
}

/** A fact as a reading returns it. */
export interface Fact extends DigestFact {
  /** Not told yet at the position the reading started from; what is ahead is never news. */
  new: boolean;
}

/** Where the person was last told. */
export interface DigestSince {
  /** The project's history up to here has been told. */
  seq: number;
  /** The moment of that telling; a day before the reading when the project was never told. */
  at: number;
}

/** One plugin's facts about a project. */
export interface DigestSource {
  id: string;
  /** What it has to say now. A fact that still stands is given again at every reading; its id says it is the same one. */
  facts(projectId: string, since: DigestSince, now: number): DigestFact[] | Promise<DigestFact[]>;
  /** When it last saw something happen on each ticket, by ticket id: a ticket something still happens on is not stale. */
  activity?(projectId: string): Map<string, number>;
}

/** What settling writes: the history told, and the facts told with it. */
export interface DigestPosition {
  seq: number;
  seen: string[];
}

export interface DigestReading {
  projectId: string;
  asOf: number;
  since: DigestSince;
  facts: Fact[];
  /** How many facts the cap left out. */
  more: number;
  /** The position these facts reach. */
  position: DigestPosition;
}

export const MAX_FACTS = 40;

/** The section of what will happen by itself: told with a digest, never the reason for one. */
export const AHEAD = "ahead";

export const hasNews = (reading: DigestReading): boolean => reading.facts.some((f) => f.new);

export const clip = (text: string | null | undefined, max: number): string => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/** What is ahead takes only the room the rest leaves. */
export function chosen(facts: DigestFact[], max = MAX_FACTS): DigestFact[] {
  const happened = capped(facts.filter((f) => f.section !== AHEAD), max);
  return [...happened, ...facts.filter((f) => f.section === AHEAD).slice(0, max - happened.length)];
}

/** Round-robin over the sections, so a busy one cannot push the others out of the cap; the facts keep their order. */
export function capped<T extends { section: string }>(facts: T[], max = MAX_FACTS): T[] {
  if (facts.length <= max) return facts;
  const sections = new Map<string, T[]>();
  for (const f of facts) sections.set(f.section, [...(sections.get(f.section) ?? []), f]);
  const rows = [...sections.values()];
  const keep = new Set<T>();
  for (let r = 0; keep.size < max && rows.some((s) => r < s.length); r++) {
    for (const s of rows) if (r < s.length && keep.size < max) keep.add(s[r]!);
  }
  return facts.filter((f) => keep.has(f));
}
