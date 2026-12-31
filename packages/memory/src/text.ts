/** Written, and drawn as nothing: controls, tags, blanks, marks that turn the direction. Left is one that joins or shapes the letter before it. */
const UNSEEN = /(?<=^|[\s\u200c\u200d])[\u200c\u200d\ufe0e\ufe0f]|(?<=[\ufe0e\ufe0f])[\u200c\ufe0e\ufe0f]|[\u2800\ufff9-\ufffb]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Bidi_Control}]|(?![\u200c\u200d\ufe0e\ufe0f])\p{Default_Ignorable_Code_Point}/gu;

/** Without what a person would not see and so could not agree to. */
export const visible = (text: string): string => text.replace(/\r\n?/g, "\n").replace(UNSEEN, "");
export const oneLine = (text: string): string => visible(text).replace(/\s+/g, " ").trim();
export const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
/** For the person to look at: what does not show is named, not left out. */
export const shown = (text: string): string => text.replace(/\r\n?/g, "\n").replace(UNSEEN, (char) => `⟨U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
