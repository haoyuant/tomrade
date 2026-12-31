import { hashOf } from "./split.js";

/** The files a project's memory is also written to, for people, for other tools and for earlier versions: path to text. */
export type Copies = ReadonlyMap<string, string>;

/** A copy as somebody left it outside Tomrade; null where the file was taken away. */
export interface OutsideEdit {
  path: string;
  text: string | null;
}

/** A checkout may change every line's ending; that is nobody's edit. */
export const copyHash = (text: string): string => hashOf(text.replace(/\r\n/g, "\n"));

/** What some machine wrote out and nobody has touched, whichever version of it this is. */
const written = (text: string, known: ReadonlySet<string>): boolean => known.has(copyHash(text));

/**
 * What was changed outside Tomrade among the files found (`there`). `expected` is what this machine last wrote or took
 * in: a file that is gone counts only where there was one.
 */
export function outsideEdits(there: Copies, expected: Copies, known: ReadonlySet<string>): OutsideEdit[] {
  const edits: OutsideEdit[] = [];
  for (const path of [...new Set([...there.keys(), ...expected.keys()])].sort()) {
    const text = there.get(path);
    if (text === undefined) edits.push({ path, text: null });
    else if (!written(text, known)) edits.push({ path, text });
  }
  return edits;
}

/**
 * What was changed outside Tomrade on either side of a merge. Each side's own files are looked at, never what git makes
 * of the two: that is a text nobody wrote, and where git cannot merge it one side's words are gone from it. A file as the
 * last common commit had it is no news from that side. Both sides' edits are told where both made one.
 */
export function mergedEdits(base: Copies, ours: Copies, theirs: Copies, known: ReadonlySet<string>): OutsideEdit[] {
  const edits = new Map<string, OutsideEdit>();
  for (const side of [ours, theirs]) {
    for (const edit of outsideEdits(side, base, known)) {
      const before = base.get(edit.path);
      if (edit.text !== null && before !== undefined && copyHash(before) === copyHash(edit.text)) continue;
      edits.set(`${edit.path}\0${edit.text === null ? "" : copyHash(edit.text)}`, edit);
    }
  }
  return [...edits.values()];
}
