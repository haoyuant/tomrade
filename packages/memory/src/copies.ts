import type { FoundCopies } from "@tomradex/storage";
import { hashOf } from "./split.js";

/** The files a project's memory is also written to, for people, for other tools and for earlier versions: path to text. */
export type Copies = ReadonlyMap<string, string>;

/** A copy as somebody left it outside Tomrade; null where the file was taken away. `was`: what it was made from. */
export interface OutsideEdit {
  path: string;
  text: string | null;
  was: string | null;
  /** Put back to words some machine once wrote, so that they are known says nothing. */
  undone?: true;
  /** Gone from a side that may never have had it: its disk may have refused it. */
  missing?: true;
}

/** A checkout may change every line's ending; that is nobody's edit. */
export const textHash = (text: string): string => hashOf(text.replace(/\r\n/g, "\n"));
/** A text at its place: the same words under another name are not the same copy. */
export const copyId = (path: string, text: string): string => hashOf(JSON.stringify([path, textHash(text)]));

const same = (a: string | undefined, b: string | undefined): boolean => a !== undefined && b !== undefined && textHash(a) === textHash(b);
/** The person's no to an edit: known on every machine, the same is asked by none again. */
export const declinedId = ({ path, text, was }: OutsideEdit): string => hashOf(JSON.stringify(["declined", path, was === null ? null : textHash(was), text === null ? null : textHash(text)]));
/** The same whatever it was made from: two machines may ask about one text, each with other rules before it. */
export const declinedTextId = ({ path, text }: Pick<OutsideEdit, "path" | "text">): string => hashOf(JSON.stringify(["declined", path, text === null ? null : textHash(text)]));
/** A file some machine had, and found taken away. */
export const takenAwayId = (path: string): string => hashOf(JSON.stringify(["taken away", path]));

/** There, and not to be read just now: nothing is known of it. */
export const hidden = (place: FoundCopies, path: string): boolean => place.unread.some((at) => path === at || path.startsWith(`${at}/`));
const pathsOf = (...copies: Iterable<string>[]): string[] => [...new Set(copies.flatMap((paths) => [...paths]))].sort();

/**
 * What was changed outside Tomrade in the project's folder. The folder's own rows say what its files should be (`own`,
 * null where it has none): a branch switched to, or a commit pulled, brings both. `placed` is what this machine last
 * found in order in this very folder, by its `textHash`: only what was there can have been taken away. `now` is what they
 * say by the entries of today, written out before the rows are. A snapshot from before there were rows says nothing of
 * the files: words some machine wrote, and a file that is not there yet, are just that branch as it was.
 */
export function editsInFolder(there: FoundCopies, own: Copies | null, now: Copies, placed: ReadonlyMap<string, string>, known: ReadonlySet<string>): OutsideEdit[] {
  // On a branch without the project nothing was changed, nor taken away.
  if (there.away) return [];
  const before = there.rows !== null && own === null;
  return pathsOf(there.files.keys(), own?.keys() ?? [], now.keys()).flatMap((path): OutsideEdit[] => {
    if (hidden(there, path)) return [];
    const [text, should, last] = [there.files.get(path), own?.get(path), placed.get(path)];
    // What it was changed from is what lay there last, where that is still known.
    const was = [now.get(path), should].find((one) => one !== undefined && textHash(one) === last) ?? should ?? null;
    if (text === undefined) return !before && last !== undefined && was !== null ? [{ path, text: null, was }] : [];
    if (same(text, should) || textHash(text) === last) return [];
    // Words some machine once wrote are nobody's edit, but where the file lay there in order and now has them again.
    const undone = !before && was !== null && textHash(was) === last;
    return known.has(copyId(path, text)) && !undone ? [] : [{ path, text, was }];
  });
}

/**
 * What was changed outside Tomrade on either side of a merge, each told by its own rows, never by what git makes of the
 * two: that is a text nobody wrote, and where git cannot merge it one side's words are gone from it. A side from before
 * there were rows is told by the last common commit. What Tomrade `put` there itself may be ahead of the rows committed
 * with it.
 */
export function editsOfMerge(sides: readonly { place: FoundCopies; own: Copies | null; put?: ReadonlyMap<string, string> }[], base: FoundCopies, known: ReadonlySet<string>): OutsideEdit[] {
  const edits = new Map<string, OutsideEdit>();
  for (const { place, own, put } of sides) {
    for (const path of pathsOf(place.files.keys(), (own ?? base.files).keys())) {
      if (hidden(place, path)) continue;
      const [text, should, before] = [place.files.get(path), (own ?? base.files).get(path), base.files.get(path)];
      if (text === undefined ? should === undefined || (put && !put.has(path)) : same(text, should) || same(text, before) || textHash(text) === put?.get(path)) continue;
      const undone = text !== undefined && known.has(copyId(path, text));
      // Its own rows still say what both had: the file was changed there, and by no Tomrade.
      if (undone && !(own && same(should, before))) continue;
      edits.set(JSON.stringify([path, text === undefined ? null : textHash(text)]), { path, text: text ?? null, was: before ?? should ?? null, ...(undone ? { undone } : {}), ...(text === undefined && before === undefined ? { missing: true as const } : {}) });
    }
  }
  return [...edits.values()];
}
