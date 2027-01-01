import fs from "node:fs";
import path from "node:path";
import type { StandingText } from "@tomradex/agent";
import { readSmall } from "@tomradex/engine-kit";
import { claudeConfigDirs } from "./mcp-link.js";

const NOTES_MAX = 500;
/** Notes of these kinds are of the person; the others are of one project. */
const OF_THE_PERSON = /^\s*type:\s*(user|feedback)\s*$/m;

const list = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/** What Claude Code was told for every project, in each account's folder here: its CLAUDE.md, and the notes it keeps of the person. */
export function claudeStanding(dirs = claudeConfigDirs()): StandingText[] {
  return dirs.flatMap((dir) => {
    const file = path.join(dir, "CLAUDE.md");
    const own = readSmall(file);
    const notes = list(path.join(dir, "projects")).flatMap((project) => {
      const memory = path.join(dir, "projects", project, "memory");
      return list(memory).filter((name) => name.endsWith(".md") && name !== "MEMORY.md").map((name) => path.join(memory, name));
    }).slice(0, NOTES_MAX).flatMap((note) => {
      const head = /^---\n([\s\S]*?)\n---/.exec(readSmall(note) ?? "")?.[1];
      const says = head && OF_THE_PERSON.test(head) ? /^description:\s*(.+)$/m.exec(head)?.[1]?.replace(/^(["'])(.*)\1$/, "$2") : undefined;
      return says ? [{ from: note, text: says }] : [];
    });
    return [...(own ? [{ from: file, text: own }] : []), ...notes];
  });
}
