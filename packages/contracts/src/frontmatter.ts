import { parse as parseYaml } from "yaml";

/** What a Markdown file says of itself between its first two `---` lines, and the rest of it. */
export const frontmatter = (raw: string): { meta: Record<string, unknown>; body: string } => {
  // A file saved on Windows ends its lines in CRLF, a SKILL.md or decision note as much as any.
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta = parseYaml(match[1]) as Record<string, unknown> | null;
  return { meta: meta ?? {}, body: raw.slice(match[0].length).trim() };
};
