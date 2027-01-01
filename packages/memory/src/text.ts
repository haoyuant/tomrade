/** Written, and drawn as nothing: controls, tags, blanks, marks that turn the direction. Left is one that joins or shapes the letter before it. */
const UNSEEN = /(?<=^|[\s\u200c\u200d])[\u200c\u200d\ufe0e\ufe0f]|(?<=[\ufe0e\ufe0f])[\u200c\ufe0e\ufe0f]|[\u2800\ufff9-\ufffb]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]|(?![\u200c\u200d\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}/gu;

/** Where in a text those are. What one of them stood behind may be one itself without it. */
function unseenIn(text: string): Set<number> {
  const found = new Set<number>();
  let rest = text;
  let at: number[] | null = null;
  for (;;) {
    const gone = new Set([...rest.matchAll(UNSEEN)].flatMap((match) => [...match[0]].length === match[0].length ? [match.index] : [match.index, match.index + 1]));
    if (!gone.size) return found;
    const kept: number[] = [];
    for (let i = 0; i < rest.length; i++) if (gone.has(i)) found.add(at ? at[i]! : i); else kept.push(i);
    at = kept.map((i) => (at ? at[i]! : i));
    rest = kept.map((i) => rest[i]).join("");
  }
}
const lines = (text: string): string => text.replace(/\r\n?/g, "\n");

/** Without what a person would not see and so could not agree to. */
export function visible(text: string): string {
  const said = lines(text);
  const unseen = unseenIn(said);
  return unseen.size ? said.split("").filter((_, i) => !unseen.has(i)).join("") : said;
}
export const oneLine = (text: string): string => visible(text).replace(/\s+/g, " ").trim();
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** Somebody's words among Tomrade's own, in marks they cannot close. */
export const quoted = (text: string, max: number): string => `“${clip(oneLine(text).replace(/[“”"]/g, "'"), max)}”`;
/** For the person to look at: what does not show is named, not left out. */
export function shown(text: string): string {
  const said = lines(text);
  const unseen = unseenIn(said);
  if (!unseen.size) return said;
  const name = (i: number) => `⟨U+${said.codePointAt(i)!.toString(16).toUpperCase().padStart(4, "0")}⟩`;
  // The second half of a pair goes with its first.
  return said.split("").map((char, i) => (!unseen.has(i) ? char : /[\udc00-\udfff]/.test(char) && unseen.has(i - 1) && said.codePointAt(i - 1)! > 0xffff ? "" : name(i))).join("");
}
/** Blanks that would put the words after them out of sight are told by their number. */
export const withoutGaps = (text: string): string =>
  text.replace(/[^\S\n]{40,}/g, (run) => `⟨␣ × ${run.length}⟩`).replace(/(?:\n[^\S\n]*){5,}/g, (run) => `\n⟨↵ × ${run.split("\n").length - 1}⟩\n`);
