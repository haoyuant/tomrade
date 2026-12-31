import fs from "node:fs";
import path from "node:path";
import type { Git } from "./index.js";

/** A file no commit takes, or a folder (with a slash at the end) of which no commit takes anything new. */
export interface HeldEntry {
  path: string;
  /** How many files there are of it now, and the names of a few, the hidden ones first. */
  count: number;
  some: string[];
}

/** What was left out of every commit until a commit from the remote changed that: `asked` waits for the person's word; `kept` has it, and stays on this computer. */
export interface Held {
  asked: HeldEntry[];
  kept: HeldEntry[];
}

interface Note {
  asked: string[];
  kept: string[];
  /** As it was before a commit from the remote began to land: what git left out, and what a commit would have taken. There until what came of it is worked out. */
  landing?: { left: string[]; loose: string[] };
}

const NOTE = "tomrade-held.json";
const WHOLE = { maxBuffer: 512 * 1024 * 1024 };
const SOME = 5;

const list = (stdout: string): string[] => stdout.split("\0").filter(Boolean);
/** One name for a file or folder, whichever it is by now and however a disk that ignores case has it. */
const plain = (rel: string): string => rel.replace(/\/$/, "").normalize("NFC").toLowerCase();

/** The entry a path is, or lies nearest under. */
function under(entries: ReadonlyMap<string, string>, rel: string): string | undefined {
  if (!entries.size) return undefined;
  for (let at = plain(rel); at; at = at.slice(0, Math.max(at.lastIndexOf("/"), 0))) {
    const entry = entries.get(at);
    if (entry !== undefined) return entry;
  }
  return undefined;
}
const named = (entries: string[]): Map<string, string> => new Map(entries.map((entry) => [plain(entry), entry]));

async function whereabouts(git: Git, dir: string): Promise<{ note: string; top: string }> {
  const [at, up] = (await git(["rev-parse", "--absolute-git-dir", "--show-cdup"], { cwd: dir })).stdout.split(/\r?\n/);
  return { note: path.join(at!, NOTE), top: path.join(dir, up ?? "") };
}

/** Files a commit would take that none has yet, from the top. A repository in here ends with a slash. */
const looseIn = async (git: Git, cwd: string, within: string[] = []): Promise<string[]> =>
  list((await git(["ls-files", "-o", "--exclude-standard", "--full-name", "-z", "--", ...within], { cwd, ...WHOLE })).stdout);

/** A note that is there and cannot be read throws: without it, nothing says what must not be committed. */
function readNote(file: string): Note {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { asked: [], kept: [] };
    throw error;
  }
  const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((v) => typeof v === "string");
  let note: Partial<Note> | null = null;
  try {
    note = JSON.parse(text) as Partial<Note> | null;
  } catch {
    // said below
  }
  const { asked, kept, landing } = note ?? {};
  if (!strings(asked) || !strings(kept) || (landing && !(strings(landing.left) && strings(landing.loose)))) throw new Error(`${file} cannot be read`);
  return { asked, kept, ...(landing ? { landing } : {}) };
}

function writeNote(file: string, note: Note): void {
  if (!note.asked.length && !note.kept.length && !note.landing) return fs.rmSync(file, { force: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(note));
  fs.renameSync(`${file}.tmp`, file);
}

/** The note once what landed is accounted for: whatever git left out before and a commit would take now is asked about, by the folder that was left out whole where there is one. */
async function settled(git: Git, top: string, note: Note): Promise<Note> {
  if (!note.landing) return note;
  const before = new Set(note.landing.loose);
  const left = named(note.landing.left);
  const held = named([...note.asked, ...note.kept]);
  const more = new Map<string, string>();
  for (const rel of await looseIn(git, top)) {
    if (before.has(rel) || under(held, rel) !== undefined) continue;
    const entry = under(left, rel);
    // Not left out before: made since.
    if (entry === undefined) continue;
    held.set(plain(entry), entry);
    more.set(plain(entry), entry);
  }
  // A folder asked about as a whole takes in what was asked about of it.
  return { asked: [...note.asked.filter((p) => under(more, p) === undefined), ...more.values()], kept: note.kept };
}

/** Before a commit from the remote lands: notes how things are, so that even cut short in between, the next commit knows. */
export async function beforeLanding(git: Git, dir: string): Promise<void> {
  const { note: file, top } = await whereabouts(git, dir);
  const note = await settled(git, top, readNote(file));
  const [status, index, loose] = await Promise.all([
    git(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"], { cwd: top, ...WHOLE }),
    git(["ls-files", "-s", "-z"], { cwd: top, ...WHOLE }),
    looseIn(git, top)
  ]);
  const ignored = list(status.stdout).flatMap((line) => (line.startsWith("!! ") ? [line.slice(3)] : []));
  // Git tells nothing of what lies in the folder of a repository's entry.
  const entries = list(index.stdout).flatMap((line) => (line.startsWith("160000 ") ? [`${line.slice(line.indexOf("\t") + 1)}/`] : []));
  // Nor of what lies in a repository, until the remote brings one file of that folder.
  const repositories = loose.filter((rel) => rel.endsWith("/"));
  writeNote(file, { ...note, landing: { left: [...entries, ...ignored, ...repositories], loose } });
}

/** The note as it stands, with what last landed worked out: also called once something has landed, or could not. */
export async function noted(git: Git, dir: string): Promise<{ file: string; note: Note }> {
  const { note: file, top } = await whereabouts(git, dir);
  const read = readNote(file);
  const note = await settled(git, top, read);
  if (note !== read) writeNote(file, note);
  return { file, note };
}

/** The note as it stands. Nothing is written: a landing may be under way, and needs what it noted. */
async function asOfNow(git: Git, dir: string): Promise<{ note: Note; held: Map<string, string>; top: string }> {
  const { note: file, top } = await whereabouts(git, dir);
  const note = await settled(git, top, readNote(file));
  return { note, held: named([...note.asked, ...note.kept]), top };
}

/** What a commit may take that none has yet, within these paths; null where nothing at all is held back. */
export async function looseButHeld(git: Git, dir: string, within: string[]): Promise<{ top: string; files: string[] } | null> {
  const { held, top } = await asOfNow(git, dir);
  if (!held.size) return null;
  return { top, files: (await looseIn(git, dir, within)).filter((rel) => under(held, rel) === undefined) };
}

/** The submodules `.gitmodules` declares. */
export async function declaredIn(git: Git, dir: string): Promise<Set<string>> {
  const { stdout } = await git(["config", "-z", "-f", ".gitmodules", "--get-regexp", "\\.path$"], { cwd: dir, ok: true });
  return new Set(list(stdout).map((entry) => entry.slice(entry.indexOf("\n") + 1)));
}

/** Of what is held back, that which a commit would take now if it were not. */
export async function heldBack(git: Git, dir: string): Promise<Held> {
  const { note, held, top } = await asOfNow(git, dir);
  if (!held.size) return { asked: [], kept: [] };
  const found = new Map<string, string[]>();
  const declared = await declaredIn(git, top);
  for (const rel of await looseIn(git, top)) {
    // A repository in here is only ever committed as a submodule.
    const entry = rel.endsWith("/") && !declared.has(rel.slice(0, -1)) ? undefined : under(held, rel);
    if (entry === undefined) continue;
    const files = found.get(entry);
    if (files) files.push(rel);
    else found.set(entry, [rel]);
  }
  const hidden = (rel: string) => /(^|\/)\./.test(rel);
  const there = (entries: string[]) =>
    entries.flatMap((entry): HeldEntry[] => {
      const files = found.get(entry);
      if (!files) return [];
      return [{ path: entry, count: files.length, some: [...files.filter(hidden), ...files.filter((rel) => !hidden(rel))].slice(0, SOME) }];
    });
  return { asked: there(note.asked), kept: there(note.kept) };
}

/** Holds these back as well, to be asked about once there is something of them. */
export async function hold(git: Git, dir: string, paths: string[]): Promise<void> {
  const { file, note } = await noted(git, dir);
  const held = named([...note.asked, ...note.kept]);
  const more = paths.filter((p) => under(held, p) === undefined);
  if (more.length) writeNote(file, { ...note, asked: [...note.asked, ...more] });
}

/** The person's word on some of what is held back: to be committed from now on, kept on this computer, or asked about again. */
export async function settleHeld(git: Git, dir: string, paths: string[], to: "commit" | "keep" | "ask"): Promise<void> {
  if (!["commit", "keep", "ask"].includes(to)) throw new Error(`"${String(to)}" is no word on a file`);
  const { file, note } = await noted(git, dir);
  const said = new Set(paths);
  const about = [...note.asked, ...note.kept].filter((p) => said.has(p));
  const rest = { asked: note.asked.filter((p) => !said.has(p)), kept: note.kept.filter((p) => !said.has(p)) };
  writeNote(file, { asked: to === "ask" ? [...rest.asked, ...about] : rest.asked, kept: to === "keep" ? [...rest.kept, ...about] : rest.kept });
}
