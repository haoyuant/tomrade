/**
 * A permission prompt read off a pane's screen. Kept apart from the rest of code link, with nothing to import, so
 * the window that shows Allow and Deny reads a screen exactly as the answer that presses them does.
 */

/** How many of a pane's last lines hold the prompt Allow or Deny would answer. */
export const PROMPT_LINES = 30;
/** Enough of a pane's screen for an input box holding a long text. */
export const BOX_LINES = 80;

// The box edges an agent draws its prompt in.
const EDGE = /^[\s│┃║|]+|[\s│┃║|]+$/g;
/** The question asked before a tool runs: "Do you want to proceed?", "Allow command?", "Would you like to run the following command?", "Apply this change?". */
const ASKS = /(?:\b(?:do you want|would you like|are you sure|allow|apply|approve|proceed|permission|run)\b|允许|批准|执行).*[?？]$/i;
/** A permission asked under a title rather than a question, its options on one row: OpenCode's "△ Permission required". */
const TITLE = /\bpermission required$/i;
/** A folder's trust is not a tool's permission, and Enter there may well be "No, exit". */
const TRUST = /\btrust|信任/i;
/** An option: the cursor's mark, a number, or both, before its words. */
const OPTION = /^(?:([❯›▶➤→>●])\s*)?(?:(\d+)[.)]\s+)?(\S.*)$/;
/** An option that names its key at the end, as an unnumbered menu's rows do: "Run Everything (shift+tab)". */
const KEYED = /\([^()]{1,24}\)$/;
const YES = /^(?:yes|allow|approve|proceed|accept|always|run|允许|同意|批准|是)/i;
const NO = /^(?:no\b|deny|reject|decline|cancel|skip|don'?t|拒绝|否|不)/i;

/**
 * The permission prompt on a pane's screen, read from its last lines: the option under the cursor, and whether it says
 * yes. Null when the screen asks nothing a key could safely answer: no such question, a folder's trust, or no choice
 * between yes and no under it. Where plain text cannot tell which option is under the cursor, `selected` is null and
 * nothing allows: a key that says no still answers it.
 */
export function promptOnScreen(screen: string): { selected: string | null; allows: boolean } | null {
  const lines = screen.split("\n").map((l) => l.replace(EDGE, "")).filter(Boolean);
  // a narrow pane wraps the question onto a second line
  let at = -1;
  for (let i = lines.length - 1; i >= 0 && at < 0; i--) if (ASKS.test(lines[i]!) || (i > 0 && ASKS.test(`${lines[i - 1]} ${lines[i]}`))) at = i;
  if (at < 0) return titled(lines);
  const block = lines.slice(Math.max(0, at - 1));
  if (block.some((l) => TRUST.test(l))) return null;
  let selected: string | null = null;
  let options = 0;
  let saysNo = false;
  for (const line of lines.slice(at + 1)) {
    const [, mark, number, text] = OPTION.exec(line) ?? [];
    if (!text || (!mark && !number && !KEYED.test(text))) continue;
    options++;
    if (NO.test(text)) saysNo = true;
    if (mark && selected === null) selected = text;
  }
  if (selected === null || options < 2 || !saysNo) return null;
  return { selected, allows: YES.test(selected) && !NO.test(selected) };
}

/** A titled prompt: its options side by side on one row, the cursor's only by colour — which plain text cannot see. */
function titled(lines: string[]): { selected: null; allows: false } | null {
  let at = -1;
  for (let i = lines.length - 1; i >= 0 && at < 0; i--) if (TITLE.test(lines[i]!)) at = i;
  if (at < 0 || lines.slice(at).some((l) => TRUST.test(l))) return null;
  const row = lines.slice(at + 1).map((l) => l.split(/\s{3,}/)).find((cells) => cells.some((c) => YES.test(c)) && cells.some((c) => NO.test(c)));
  return row ? { selected: null, allows: false } : null;
}

/** The question a folder's trust is asked with: "Do you trust the files in this folder?", "Is this a project you created or one you trust?". */
const TRUST_ASKS = /\btrust\b[^?？]*[?？]|信任[^?？]*[?？]/i;
/** A trust prompt's option: the cursor's mark, a number or a key in brackets, before its words. */
const TRUST_OPTION = /^(?:([❯›▶➤→>●])\s*)?(?:(\d+)[.)]\s+|\[(\w)\]\s+)?(\S.*)$/;
const TRUSTS = /^(?:yes\b|trust\b|i trust\b|always trust|是|信任)/i;
const LEAVES = /^(?:no\b|don'?t\b|do not\b|quit\b|exit\b|cancel\b|reject\b|否|不|退出|拒绝)/i;
/** A footer under a menu, which is no option: "Enter to confirm · Esc to cancel". */
const FOOTER = /^(?:enter|esc|press|use arrow|↑|tab)\b|\bto (?:confirm|select|navigate|cancel|continue)\b/i;

/** A folder's trust asked on a pane's screen: its options top to bottom, the one under the cursor, the first that trusts and the one that leaves. */
export interface TrustPrompt {
  options: string[];
  selected: number;
  trust: number;
  exit: number;
}

/**
 * The folder's trust an agent asks before it starts (Claude Code, Codex, Cursor, CodeBuddy…), read from its pane's last
 * lines. Null unless the cursor's option and both a trusting and a leaving option can be told apart: the keys that
 * answer it move the cursor from where it is, so a screen this cannot read whole gets none.
 */
export function trustOnScreen(screen: string): TrustPrompt | null {
  const lines = screen.split("\n").map((l) => l.replace(EDGE, ""));
  let at = -1;
  for (let i = lines.length - 1; i >= 0 && at < 0; i--) if (TRUST_ASKS.test(lines[i]!)) at = i;
  if (at < 0) return null;
  const below = lines.slice(at + 1);
  const marked = below.findIndex((l) => /^[❯›▶➤→>●]\s*\S/.test(l));
  if (marked < 0) return null;
  // The options are the run of lines around the cursor's, up to a blank line or the footer.
  let start = marked;
  while (start > 0 && below[start - 1]!.trim() && !FOOTER.test(below[start - 1]!)) start--;
  let end = marked;
  while (end + 1 < below.length && below[end + 1]!.trim() && !FOOTER.test(below[end + 1]!)) end++;
  const rows = below.slice(start, end + 1).map((l) => TRUST_OPTION.exec(l));
  // Numbered or keyed options: a line without its number is the one before it, wrapped.
  const counted = rows.some((m) => m?.[2] || m?.[3]) ? rows.filter((m) => m?.[1] || m?.[2] || m?.[3]) : rows;
  const options = counted.map((m) => m?.[4]?.trim() ?? "");
  const selected = counted.findIndex((m) => !!m?.[1]);
  const exit = options.findIndex((o) => LEAVES.test(o));
  const trust = options.findIndex((o) => TRUSTS.test(o) && !LEAVES.test(o));
  if (selected < 0 || exit < 0 || trust < 0 || options.length < 2) return null;
  return { options, selected, trust, exit };
}

/** The footer under a question's menu: "Enter to select · ↑/↓ to navigate · Esc to cancel". */
const SELECT_FOOTER = /\benter to select\b/i;
/** A numbered option of that menu: the cursor's mark or not, its number, its words. */
const NUMBERED = /^(?:([❯›▶➤→>●])\s*)?(\d+)[.)]\s+(\S.*?)\s*$/;

/** A question's menu on a pane's screen: its numbered options top to bottom, and the one under the cursor. */
export interface ChoicePrompt {
  options: string[];
  selected: number;
}

/**
 * The menu an agent asks its question with (Claude Code's and CodeBuddy's AskUserQuestion), read from a pane's last
 * lines: only when its numbered options begin with exactly the choices its hook told of, in that order, and one of
 * them is under the cursor. A description under an option is skipped; the menu's own extras ("Type something.") may
 * follow. Null for anything else — a wrapped or clipped label included — so a key is never pressed on a guess.
 */
export function choiceOnScreen(screen: string, choices: string[]): ChoicePrompt | null {
  const lines = screen.split("\n").map((l) => l.replace(EDGE, ""));
  let footer = -1;
  for (let i = lines.length - 1; i >= 0 && footer < 0; i--) if (SELECT_FOOTER.test(lines[i]!)) footer = i;
  if (footer < 0 || !choices.length) return null;
  const found: { marked: boolean; text: string }[] = [];
  let expect: number | null = null;
  for (let i = footer - 1; i >= 0 && expect !== 0; i--) {
    const [, mark, number, text] = NUMBERED.exec(lines[i]!) ?? [];
    if (!number || !text) continue;
    if (expect !== null && Number(number) !== expect) return null;
    expect = Number(number) - 1;
    found.unshift({ marked: !!mark, text });
  }
  if (expect !== 0 || found.length < choices.length || choices.some((c, i) => found[i]!.text !== c)) return null;
  const marked = found.flatMap((o, i) => (o.marked ? [i] : []));
  return marked.length === 1 ? { options: found.map((o) => o.text), selected: marked[0]! } : null;
}

/** The keys that put the cursor on an option of a menu (a trust prompt, a question's): arrows from where it is. Enter is pressed apart, once the screen shows it there. */
export function arrowsTo(prompt: { selected: number }, target: number): string[] {
  const steps = target - prompt.selected;
  return Array.from({ length: Math.abs(steps) }, () => (steps > 0 ? "down" : "up"));
}

/** A rule Claude Code draws its input box between; the one above may carry the conversation's name. */
const RULE_ABOVE = /^─{3,}.*─$/;
const RULE_BELOW = /^─{10,}$/;
/** How many lines Claude Code may draw under its input box: a status line, the mode, a hint. */
const BELOW_BOX = 8;

/** A line's characters, each with whether it is drawn dim, from the ANSI that paints it. */
function dimmed(line: string): { char: string; dim: boolean }[] {
  const out: { char: string; dim: boolean }[] = [];
  let dim = false;
  for (const [, sgr, other, char] of line.matchAll(/\x1b\[([\d;:]*)m|(\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|.))|([\s\S])/gu)) {
    if (char !== undefined) out.push({ char, dim });
    else if (other === undefined) {
      // a colon form is a colour or an underline's kind, whole in itself
      const codes = (sgr || "0").split(";").filter((code) => !code.includes(":")).map(Number);
      for (let i = 0; i < codes.length; i++) {
        // a colour's own numbers are not styles: 38;5;2 and 38;2;r;g;b
        if (codes[i] === 38 || codes[i] === 48 || codes[i] === 58) i += codes[i + 1] === 2 ? 4 : 2;
        else if (codes[i] === 2) dim = true;
        else if (codes[i] === 0 || codes[i] === 22) dim = false;
      }
    }
  }
  return out;
}

/**
 * What is typed and not sent in Claude Code's input box at the bottom of a pane's styled screen, "" when nothing is: its
 * placeholder and its suggestions are drawn dim, a draft is not. Null for anything else there: a menu, a prompt, shell
 * mode, another agent. Claude Code draws the box from the screen's edge and its own lines below it further in, so one
 * drawn by a command quoted in a prompt, or left behind above a shell, is not taken for it.
 */
export function inputBoxOnScreen(screen: string): string | null {
  const lines = screen.split("\n").map((l) => dimmed(l.replace(/\r$/, "")));
  const plain = lines.map((l) => l.map((c) => c.char).join("").trimEnd());
  while (plain.length && !plain.at(-1)) plain.pop();
  let below = plain.length - 1;
  while (below >= 0 && !RULE_BELOW.test(plain[below]!)) below--;
  if (below < 0 || plain.length - 1 - below > BELOW_BOX || plain.slice(below + 1).some((l) => /^ ?\S/.test(l))) return null;
  let above = below - 1;
  while (above >= 0 && !RULE_ABOVE.test(plain[above]!)) above--;
  if (above < 0 || above === below - 1 || !/^❯(?:\s|$)/.test(plain[above + 1]!)) return null;
  const typed = lines.slice(above + 1, below).map((l, i) => (i ? l : l.slice(l.findIndex((c) => c.char === "❯") + 1)));
  return typed.map((l) => l.filter((c) => !c.dim).map((c) => c.char).join("").trim()).join("\n");
}

/** A line of a pane's screen that is furniture, not output: a rule, an empty input box, a shortcut hint. */
const FURNITURE = /^[>❯$%#│|?]+$|^\? for shortcuts|^esc to interrupt|^\d+ tokens?\b|^ctrl\+/i;

/** The last `n` lines of a pane's screen that say something, box drawing stripped. */
export function tailLines(screen: string | null | undefined, n: number): string[] {
  if (!screen) return [];
  const lines = screen
    .split("\n")
    .map((line) => line.replace(/[─-╿]/g, " ").replace(/\s+$/, ""))
    .filter((line) => line.trim() && !FURNITURE.test(line.trim()));
  return lines.slice(-n);
}
