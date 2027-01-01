import { hasSecret } from "@tomradex/domain";
import { PERSONAL_TEXT_MAX, personalWords } from "./personal.js";

/** What the person told one agent for all its work, outside Tomrade: a file of instructions, or a note that agent kept. */
export interface Elsewhere {
  /** Where it is, for the person to recognise it by. */
  from: string;
  text: string;
}
export type Elsewheres = () => Elsewhere[] | Promise<Elsewhere[]>;

export interface Found {
  text: string;
  from: string;
  /** What it stands under there, without which it may say the opposite: "push to main", under "Never". */
  under: string | null;
}

const FOUND_MAX = 300;
/** No point is this long, and none of the patterns below is to run over more. */
const LINE_MAX = 2_000;
const LEAD_MAX = 120;
const HEAD = /^\uFEFF?---\n[\s\S]*?\n---(?:\n|$)/;
const FENCE = /^\s*(`{3,}|~{3,})([^`]*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const TAGGED = /^\s*<h([1-6])\b[^>]*>(.*?)<\/h\1>\s*$/i;
const UNDERLINE = /^\s{0,3}(=+|-+)\s*$/;
const RULE = /^\s*(?:[-*_]\s*){3,}$/;
const ITEM = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
/** Quoted, a row of a table, or another file's name: nothing to keep, but what follows may stand under it. */
const ASIDE = /^\s*(?:\||>|@)/;
const LEADS = /[:：]$/;
const PEM_BEGIN = /^\s*-----BEGIN [A-Z0-9 ]+-----/;
const PEM_LINE = /^\s*(?:[A-Za-z0-9+/=]*|[A-Za-z-]+: .*)\s*$/;

interface Point {
  text: string;
  under: string | null;
}

/** Emphasis goes, in pairs, outside code and around it; the names in the text stay as they are. */
function plain(text: string): string {
  const code: string[] = [];
  const masked = text.replace(/`([^`]*)`/g, (_, inner: string) => `\uE000${code.push(inner) - 1}\uE000`);
  return masked.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1").replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, "$1")
    .replace(/\uE000(\d+)\uE000/g, (_, at: string) => code[Number(at)] ?? "").trim();
}

/** The lines of a text that say something to whoever reads it: no code blocks, keys or comments. */
function* linesOf(text: string): Generator<string> {
  const lines = text.replace(/\r\n?/g, "\n").replace(HEAD, "").split("\n").map((line) => line.slice(0, LINE_MAX));
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    const [, mark, info] = FENCE.exec(line) ?? [];
    if (fence) {
      if (mark && !info!.trim() && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    if (mark) {
      fence = mark;
      yield "";
      continue;
    }
    if (PEM_BEGIN.test(line)) {
      while (i + 1 < lines.length && PEM_LINE.test(lines[i + 1]!)) i++;
      if (/^\s*-----END /.test(lines[i + 1] ?? "")) i++;
      yield "";
      continue;
    }
    // A mark within code is spoken of, and one that nothing closes hides nothing.
    const code = line.replace(/`[^`]*`/g, (inner) => "x".repeat(inner.length));
    const open = code.indexOf("<!--");
    if (open >= 0) {
      const ends = lines.findIndex((one, at) => at >= i && one.indexOf("-->", at === i ? open : 0) >= 0);
      if (ends >= 0) {
        const after = lines[ends]!.indexOf("-->", ends === i ? open : 0) + 3;
        line = `${line.slice(0, open)} ${lines[ends]!.slice(after)}`;
        i = ends;
        lines[i] = line;
        i--;
        continue;
      }
    }
    yield line;
  }
}

/** The points of a text: its list items and paragraphs, each whole, with the headings and the lines that lead them in. */
function pointsOf(text: string): Point[] {
  const points: Point[] = [];
  const headings: { level: number; text: string }[] = [];
  const outer: { indent: number; text: string }[] = [];
  /** What leads in what follows: a line that ends in a colon, until another does; the one before a list, for the list; and an item with nothing below it, for what comes after. */
  let lead: string | null = null;
  let near: string | null = null;
  let last: string | null = null;
  let open: { lines: string[]; indent: number; item: boolean } | null = null;
  const enter = (level: number, title: string) => {
    while (headings.length && headings.at(-1)!.level >= level) headings.pop();
    if (title) headings.push({ level, text: title });
    lead = near = last = null;
    outer.length = 0;
  };
  const close = () => {
    if (!open) return;
    const { lines, indent, item } = open;
    open = null;
    const said = plain(lines.join(" "));
    if (!said) return;
    const above = outer.filter((one) => one.indent < indent).map((one) => one.text);
    const at = (one: string) => ({ text: one, under: [...headings.map((heading) => heading.text), ...[lead, item ? near : above.includes(last!) ? null : last].filter((one) => one !== null), ...above].join(" › ") || null });
    if (LEADS.test(said)) {
      if (item) last = said;
      else [lead, near, last] = [said, null, null];
      return;
    }
    if (item || said.length <= PERSONAL_TEXT_MAX || hasSecret(said)) points.push(at(said));
    else {
      // Too long to be kept whole: its lines, each with the first and the last beside it, one of which may turn what it says around.
      const parts = lines.map(plain).filter(Boolean);
      const ends = [...new Set([parts[0]!, parts.at(-1)!])];
      for (const part of parts) {
        const { text, under } = at(part);
        points.push({ text, under: [under, ...ends.filter((end) => end !== part).map((end) => end.slice(0, LEAD_MAX))].filter(Boolean).join(" › ") || null });
      }
    }
    if (item) last = null;
    else near = withName(said, near ?? lead).slice(0, LEAD_MAX);
  };
  for (const line of linesOf(text)) {
    const [, marks, title] = HEADING.exec(line) ?? [];
    const [, level, tagged] = TAGGED.exec(line) ?? [];
    if (marks || level) {
      close();
      enter(marks?.length ?? Number(level), plain((title ?? tagged)!.trim().replace(/#+$/, "")));
      continue;
    }
    if (open && !open.item && open.lines.length === 1 && UNDERLINE.test(line)) {
      const said: string = plain(open.lines[0]!);
      open = null;
      enter(line.trim().startsWith("=") ? 1 : 2, said);
      continue;
    }
    if (!line.trim()) {
      close();
      continue;
    }
    if (RULE.test(line)) {
      close();
      near = last = null;
      continue;
    }
    if (ASIDE.test(line)) {
      close();
      if (line.trimStart().startsWith("|")) {
        const cells = line.split("|").map((cell) => cell.trim()).filter(Boolean);
        // The line under a table's head, and a row of several cells, lead nothing in.
        if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
        if (cells.length > 1) {
          near = null;
          continue;
        }
      }
      const said = plain(line.replace(/^[\s>|@]+/, "").replace(/\s*\|\s*$/, "")).slice(0, LEAD_MAX);
      if (LEADS.test(said)) [lead, near] = [said, null];
      else near = withName(said, near ?? lead) || null;
      continue;
    }
    const [, before, words] = ITEM.exec(line) ?? [];
    const indent = before?.length ?? line.length - line.trimStart().length;
    if (words === undefined) {
      // Going on where the item left off, unless it plainly begins something of its own.
      if (open && !(open.item && indent <= open.indent && LEADS.test(line.trim()))) {
        open.lines.push(line.trim());
        continue;
      }
      close();
      while (outer.length && outer.at(-1)!.indent >= indent) outer.pop();
      open = { lines: [line.trim()], indent, item: false };
      continue;
    }
    close();
    while (outer.length && outer.at(-1)!.indent >= indent) outer.pop();
    open = { lines: [words], indent, item: true };
    outer.push({ indent, text: plain(words) });
  }
  close();
  return points;
}

/** A word alone may be the value of what stands before it, or above: both in one, where together they are a secret. */
const secretOf = (point: string, before: string | null): string | null => {
  const value = /^(?:.{1,60}[:：=]\s*)?([!-~]+)$/.exec(point)?.[1];
  if (!before || !value || hasSecret(before)) return null;
  const both = `${before.replace(/\s*[:：]?$/, "")}: ${value}`;
  return hasSecret(both) ? both : null;
};

/** A value goes on with its name, so that what comes under it is seen to stand under a secret. */
const withName = (said: string, before: string | null): string => secretOf(said, before) ?? said;

/** What of it could be kept, each once; `skipped` are those too long to be, or with a secret in or about them. */
export function pointsIn(texts: readonly Elsewhere[], known: readonly string[]): { found: Found[]; skipped: number } {
  const kept = new Set(known.map((text) => text.toLowerCase()));
  const seen = new Set<string>();
  const found: Found[] = [];
  let skipped = 0;
  for (const { from, text } of texts) {
    let before: string | null = null;
    for (const { text: point, under } of pointsOf(text)) {
      // With one in what it stands under, it cannot be shown with that, nor without.
      const above = under?.split(" › ") ?? [];
      const secret = hasSecret(point) || (!!under && hasSecret(under)) || !!secretOf(point, before) || !!secretOf(point, under) || above.some((one, i) => !!secretOf(one, above[i - 1] ?? null));
      before = point;
      if (secret || point.length > PERSONAL_TEXT_MAX) {
        skipped += 1;
        continue;
      }
      let words: string;
      try {
        words = personalWords("rule", point);
      } catch {
        continue;
      }
      // The same words under something else may say the opposite.
      const as = `${words.toLowerCase()}\0${under ?? ""}`;
      if (kept.has(words.toLowerCase()) || seen.has(as) || found.length >= FOUND_MAX) continue;
      seen.add(as);
      found.push({ text: words, from, under });
    }
  }
  return { found, skipped };
}
