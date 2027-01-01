import { flawOf, stored, type Entry, type Stored } from "@tomradex/memory";
import { parse, stringify } from "yaml";

/** The key a note of ours has, and what layout its value names. The person's other notes have none, and are left alone. */
const MARK = "tomrade-memory";
const LAYOUT = 1;
const HEAD = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[^\S\n]*(?:\r?\n|$)/;
export const BYTES_MAX = 64_000;

export interface Read {
  entry: Stored;
  /** Properties the person, or their editor, gave the note. */
  own: Record<string, unknown>;
}

/** The sentence is the note's text, so it reads and is changed like any other note; the rest is in its properties. */
export function noteOf({ id, title, body, ...rest }: Entry, own: Record<string, unknown> = {}): string {
  if (!title.trim() || /[\r\n]/.test(title)) throw new Error("only a title of one line can be kept in a note");
  const text = `---\n${stringify({ [MARK]: LAYOUT, id, ...rest, ...own }, { lineWidth: 0 })}---\n${title}\n${body ? `\n${body}\n` : ""}`;
  if (Buffer.byteLength(text) > BYTES_MAX) throw new Error("too long for a note");
  return text;
}

/** Whether a note says it is ours, as far as its beginning tells. */
export const isOurs = (text: string): boolean => /^\uFEFF?---\r?\n/.test(text) && new RegExp(`^["']?${MARK}["']?\\s*:`, "m").test(text.split(/\r?\n---/)[0]!);

/** Null for a note that is none of ours. */
export function entryIn(text: string): Read | null {
  if (!isOurs(text)) return null;
  const head = HEAD.exec(text);
  if (!head) throw new Error("its properties do not end");
  const said = parse(head[1]!) as Record<string, unknown> | null;
  if (!said || typeof said !== "object" || said[MARK] === undefined) throw new Error("its properties do not read");
  if (said[MARK] !== LAYOUT) throw new Error("written by a newer Tomrade");
  // Editors like a blank line below the properties.
  const words = text.slice(head[0].length).replace(/^(?:[^\S\n]*\n)+/, "");
  const end = words.indexOf("\n");
  const title = (end < 0 ? words : words.slice(0, end)).replace(/\r$/, "");
  const body = end < 0 ? "" : words.slice(end + 1).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  const { [MARK]: _mark, id, kind, order, status, areas, confirmed, meta, updatedAt, ...own } = said;
  const entry = { id, kind, order, title, body, status, areas, confirmed, meta, updatedAt } as Entry;
  const flaw = flawOf(entry);
  if (flaw) throw new Error(flaw);
  return { entry: stored(entry), own };
}
