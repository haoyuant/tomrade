import { createHash } from "node:crypto";

/** One piece of a text kept as entries: what it says, and the white space between it and the piece before. */
export interface Piece {
  lead: string;
  body: string;
}

const ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
export const isItem = (body: string): boolean => ITEM.test(body);
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/**
 * A text by its list items, and by paragraph outside a list. An item keeps what is indented under it, a fence is never
 * cut. `join(split(text))` is `text`, character for character.
 */
export function split(text: string): Piece[] {
  const pieces: Piece[] = [];
  let open: Piece | null = null;
  let lead = "";
  let fence: string | null = null;
  const start = (line: string) => {
    open = { lead, body: line };
    lead = "";
    pieces.push(open);
  };
  const goOn = (line: string) => {
    open!.body += lead + line;
    lead = "";
  };
  // Each line with the break that ends it, so what separates two pieces is kept as it was.
  for (const [, line = "", end = ""] of text.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    if (!line && !end) continue;
    if (fence) {
      goOn(line);
      if (closes(line, fence)) fence = null;
    } else if (!line.trim()) {
      lead += line;
    } else {
      const blank = /[\r\n].*[\r\n]/s.test(lead);
      const inItem = open !== null && ITEM.test((open as Piece).body);
      const under = inItem && /^(?: {2,}|\t)/.test(line);
      if (open === null || ITEM.test(line) || (blank && !under)) start(line);
      else goOn(line);
      fence = FENCE.exec(line.replace(ITEM, ""))?.[1] ?? FENCE.exec(line.trimStart())?.[1] ?? null;
    }
    lead += end;
  }
  // White space at the very end belongs to nobody; the last piece carries it.
  if (lead && open) (open as Piece).body += lead;
  else if (lead) pieces.push({ lead: "", body: lead });
  return pieces;
}

const closes = (line: string, fence: string): boolean => new RegExp(`^\\s*\\${fence[0]}{${fence.length},}\\s*$`).test(line);

export const join = (pieces: Piece[]): string => pieces.map((piece) => piece.lead + piece.body).join("");

/** As `split`, or the whole text as one piece where it would not come back as it was. */
export function splitWhole(text: string): Piece[] {
  if (!text) return [];
  const pieces = split(text);
  return join(pieces) === text ? pieces : [{ lead: "", body: text }];
}

export const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * The ids a text's pieces get when it is first taken in: worked out from what they say, so two machines that take in the
 * same text at once have the same entries. The same words twice are told apart by which of them comes first.
 */
export function idsFor(projectId: string, kind: string, bodies: string[]): string[] {
  const seen = new Map<string, number>();
  return bodies.map((body) => {
    const nth = seen.get(body) ?? 0;
    seen.set(body, nth + 1);
    return hashOf(JSON.stringify([projectId, kind, body, nth])).slice(0, 32);
  });
}
