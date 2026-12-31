import fs from "node:fs";
import path from "node:path";
import type { Git } from "./index.js";

/**
 * What was ignored here until a commit from the remote changed what is: files, and folders with a slash at the end, from
 * the top of the repository. `asked` waits for the person's word; `kept` has it, and stays on this computer.
 */
export interface Held {
  asked: string[];
  kept: string[];
}

const NOTE = "tomrade-held.json";
const WHOLE = { maxBuffer: 512 * 1024 * 1024 };
/** What bytes that are not UTF-8 are read as. */
const UNREADABLE = "\uFFFD";

const list = (stdout: string): string[] => stdout.split("\0").filter(Boolean);
const noteAt = async (git: Git, dir: string): Promise<string> => path.join((await git(["rev-parse", "--absolute-git-dir"], { cwd: dir })).stdout.replace(/\r?\n$/, ""), NOTE);

/** A note that is there and cannot be read throws: without it, nothing says what must not be committed. */
function readNote(file: string): Held {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { asked: [], kept: [] };
    throw error;
  }
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");
  let note: Partial<Held> | null = null;
  try {
    note = JSON.parse(text) as Partial<Held> | null;
  } catch {
    // said below
  }
  if (!strings(note?.asked) || !strings(note.kept)) throw new Error(`${file} cannot be read`);
  return { asked: note.asked, kept: note.kept };
}

function writeNote(file: string, held: Held): void {
  if (!held.asked.length && !held.kept.length) return fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(held));
  fs.renameSync(`${file}.tmp`, file);
}

/** Notes everything ignored here, before a commit from the remote may change what is; `dropIgnored` then takes out what still is. */
export async function holdIgnored(git: Git, dir: string): Promise<void> {
  const file = await noteAt(git, dir);
  const held = readNote(file);
  const { stdout } = await git(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"], { cwd: dir, ...WHOLE });
  const known = new Set([...held.asked, ...held.kept]);
  const ignored = list(stdout).flatMap((line) => (line.startsWith("!! ") && !known.has(line.slice(3)) ? [line.slice(3)] : []));
  if (ignored.length) writeNote(file, { ...held, asked: [...held.asked, ...ignored] });
}

/** What is still held back: whatever is ignored now needs no note, and the person may change that as they like. */
export async function dropIgnored(git: Git, dir: string): Promise<Held> {
  const file = await noteAt(git, dir);
  const held = readNote(file);
  const all = [...held.asked, ...held.kept];
  if (!all.length) return held;
  // `./` keeps a name that starts with a colon from being read as more than a name.
  const said = await git(["check-ignore", "-z", "--stdin"], { cwd: dir, ok: true, stdin: all.map((p) => `./${p}\0`).join(""), ...WHOLE });
  if (said.code > 1) return held;
  const ignored = new Set(list(said.stdout).map((p) => p.slice(2)));
  if (!ignored.size) return held;
  const left = { asked: held.asked.filter((p) => !ignored.has(p)), kept: held.kept.filter((p) => !ignored.has(p)) };
  writeNote(file, left);
  return left;
}

/** The folder a path lies in, with its slash; empty at the top. */
const above = (rel: string): string => rel.slice(0, rel.lastIndexOf("/", rel.length - 2) + 1);

/** Of what is held back, that which a commit would take now if it were not. */
export async function heldBack(git: Git, dir: string): Promise<Held> {
  const held = readNote(await noteAt(git, dir));
  if (!held.asked.length && !held.kept.length) return held;
  // A repository in here, listed with a slash, is never committed.
  const loose = list((await git(["ls-files", "-o", "--exclude-standard", "--full-name", "-z"], { cwd: dir, ...WHOLE })).stdout).filter((p) => !p.endsWith("/"));
  const found = new Set<string>();
  for (const p of loose) for (let at = p; at; at = above(at)) found.add(at);
  const there = (entries: string[]) => entries.filter((entry) => found.has(entry));
  return { asked: there(held.asked), kept: there(held.kept) };
}

/** The person's word on some of what is held back: to be committed from now on, kept on this computer, or asked about again. */
export async function settleHeld(git: Git, dir: string, paths: string[], to: "commit" | "keep" | "ask"): Promise<void> {
  const file = await noteAt(git, dir);
  const held = readNote(file);
  const known = new Set([...held.asked, ...held.kept]);
  const named = new Set(paths.filter((p) => known.has(p)));
  const rest = { asked: held.asked.filter((p) => !named.has(p)), kept: held.kept.filter((p) => !named.has(p)) };
  if (to === "ask") rest.asked.push(...named);
  if (to === "keep") rest.kept.push(...named);
  writeNote(file, rest);
}

/** Leaves one of them out of what git is given to add. */
export const leavingOut = (rel: string): string =>
  rel.includes(UNREADABLE) ? `:(top,exclude,glob)${rel.replace(/[\\*?[\]]/g, "\\$&").replace(/\uFFFD+/g, "*")}${rel.endsWith("/") ? "**" : ""}` : `:(top,exclude,literal)${rel}`;
