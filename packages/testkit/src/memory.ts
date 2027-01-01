import fs from "node:fs";
import path from "node:path";

/** What a project remembers, as the tests that pin its delivery write it: a list of rules, rules in prose, a brief with sections, and decisions of every standing. */
export const REMEMBERED = {
  rules: "- Write tickets in Chinese\n- Never touch billing\n* Keep a ticket to one outcome",
  prose: "This team works in small steps.\n\nAsk before adding a dependency; say what it costs.",
  brief: "Shop: a storefront for small bakeries.\n\n## Stack\nVue and Vite; run it with `pnpm dev`.\n\n## Data\nProducts come from the supplier feed, never edited here.",
  decisions: [
    { title: "State: signals", context: "Three screens share the cart.", decision: "Signals.", areas: ["state management"] },
    { title: "Routing by file", context: "Deep links.", decision: "File routes.", alternatives: "A route table", consequences: "Folders name the URLs", areas: ["routing", "links"] },
    { title: "Deploy to the edge", context: "Slow first paint.", decision: "Edge functions.", status: "proposed" },
    { title: "State: stores", context: "Signals leak.", decision: "Stores.", areas: ["state management"], supersedes: "0001" }
  ]
} as const;

/** How the lines that carry or announce something remembered begin. */
const ANNOUNCES =
  /^(Project rules\b|They can change while you work|This project has (?:rules|a brief)\b|Project brief:|No project brief\b|PROJECT\b|Decisions on record\b|No decisions are on record\b|Proposed, and not agreed on\b)/;

/**
 * What an outlet hands an agent, cut down to what a golden test of the memory pins: every line of `REMEMBERED`, and
 * every line that announces it, word for word; of anything else its opening words, to show where the memory sits. A
 * remembered line that lost a letter is no longer one, so it is cut too, and the comparison fails.
 */
export function memoryOutline(text: string): string {
  const kept = new Set([REMEMBERED.rules, REMEMBERED.prose, REMEMBERED.brief].join("\n").split("\n").filter((line) => line.trim()));
  return text
    .split("\n")
    .map((line) => (!line.trim() || kept.has(line) || ANNOUNCES.test(line) ? line : `· ${opening(line)}…`))
    .join("\n");
}

/** The first words of a line, stopped before anything that differs between machines: a path, a number, a quoted name. */
const opening = (line: string): string => line.replace(/([/\\"“`'(<\d]|\b[A-Z]:).*$/, "").trim().split(/\s+/).slice(0, 5).join(" ");

const phrases = (text: string) => text.split("\n").map((line) => line.replace(/^[-*#]+ /, "").trim()).filter((line) => line.length > 5);
const TOLD = {
  rules: [...phrases(REMEMBERED.rules), ...phrases(REMEMBERED.prose)],
  brief: phrases(REMEMBERED.brief),
  decisions: REMEMBERED.decisions.map((decision) => decision.title)
};

/**
 * Which kinds of `REMEMBERED` a text says anything of, wherever and in whatever words around it. An outline cuts a line
 * it does not know, so what is left out is told by this, on the whole text.
 */
export const mentions = (text: string): (keyof typeof TOLD)[] => (Object.keys(TOLD) as (keyof typeof TOLD)[]).filter((kind) => TOLD[kind].some((phrase) => text.includes(phrase)));

/** Decisions on record, for a test that goes without the plugin that records them: `artifactDir` is the project's `.tomrade`. */
export function writeDecisions(artifactDir: string): void {
  const dir = path.join(artifactDir, "docs", "decisions");
  fs.mkdirSync(dir, { recursive: true });
  REMEMBERED.decisions.forEach((decision, i) => {
    const status = "status" in decision ? decision.status : i === 0 ? "superseded" : "accepted";
    fs.writeFileSync(path.join(dir, `000${i + 1}-note.md`), `---\ntitle: ${JSON.stringify(decision.title)}\nstatus: ${status}\ndate: 2026-01-0${i + 1}\nareas: []\n---\n\n${decision.decision}\n`);
  });
}
