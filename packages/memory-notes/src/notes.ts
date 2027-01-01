import { randomBytes } from "node:crypto";
import { constants, watch } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { inOrder, stored, type Change, type CommitResult, type Entry, type Loaded, type MemoryStore, type Problem, type Scope, type Stored } from "@tomradex/memory";
import { leaves } from "./leaves.js";
import { BYTES_MAX, entryIn, isOurs, noteOf, type Read } from "./note.js";
import { NOTES_WORDS } from "./words.js";

const NOTES_MAX = 5000;
const QUIET_MS = 150;
const HALF = /^\.tomrade-[0-9a-f]{12}\.part$/;
/** A half this old was left by a commit that was cut off. */
const HALF_STALE_MS = 3_600_000;

interface Note extends Read {
  file: string;
  /** Its text, to put back when a commit cannot be finished. */
  text: string;
}
interface Found {
  /** By the entry's id: the note that counts first, then those that say they are the same. */
  notes: Map<string, Note[]>;
  unreadable: Problem[];
}

const slug = (title: string): string => title.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 60).trim() || "Memory";
const tail = (id: string): string => ` ${id.replace(/[^\w-]/g, "_")}.md`;
const nameFor = ({ id, title }: Entry, n = 1): string => `${slug(title)}${n > 1 ? ` (${n})` : ""}${tail(id)}`;
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

/** One note an entry, in one folder. The folder is the person's: it is never made, and one that is not there is not an empty one. */
export class NotesStore implements MemoryStore {
  private turn: Promise<unknown> = Promise.resolve();

  /** `dir`: where the folder really is, which may become another. */
  private constructor(private readonly folder: string, private dir: string, private remote: boolean, private readonly w: ReturnType<typeof NOTES_WORDS>) {}

  get info(): MemoryStore["info"] {
    return { id: "notes", title: this.w("title"), layers: ["personal"], remote: this.remote };
  }

  static async open(folder: string, w = NOTES_WORDS("en")): Promise<NotesStore> {
    if (!path.isAbsolute(folder)) throw new Error(w("noFolder"));
    const dir = await fs.realpath(folder).catch((error: unknown) => {
      throw codeOf(error) === "ENOENT" ? new Error(w("gone", { folder })) : error;
    });
    if (!(await fs.stat(dir)).isDirectory()) throw new Error(w("notFolder", { folder }));
    return new NotesStore(folder, dir, await leaves(dir), w);
  }

  async load(scope: Scope, signal?: AbortSignal): Promise<Loaded> {
    const { notes, unreadable } = await this.read(scope, signal);
    return { entries: inOrder([...notes.values()].map(([note]) => note!.entry)), unreadable };
  }

  commit(scope: Scope, changes: readonly Change[], signal?: AbortSignal): Promise<CommitResult> {
    const turn = this.turn.then(() => this.write(scope, changes, signal));
    this.turn = turn.catch(() => {});
    return turn;
  }

  private async write(scope: Scope, changes: readonly Change[], signal?: AbortSignal): Promise<CommitResult> {
    const { notes } = await this.read(scope, signal);
    const stale = changes.flatMap((change) => {
      const id = change.op === "put" ? change.entry.id : change.id;
      const now = notes.get(id)?.[0]?.entry ?? null;
      return (now?.rev ?? null) === change.expected ? [] : [{ id, now }];
    });
    if (stale.length) return { ok: false, stale };
    const entries: Stored[] = [];
    const halves: string[] = [];
    const undo: (() => Promise<void>)[] = [];
    try {
      // All is written beside first, so what may fail has failed before anything is changed.
      const steps: (() => Promise<void>)[] = [];
      for (const change of changes) {
        if (change.op === "remove") {
          // Those that say the same go too: gone is gone. One that says something else is somebody's own words.
          const [first, ...more] = notes.get(change.id)!;
          for (const note of [first!, ...more.filter(({ entry }) => saysSame(entry, first!.entry))]) steps.push(() => this.remove(note, undo));
          continue;
        }
        const old = notes.get(change.entry.id)?.[0];
        const half = await this.half(noteOf(change.entry, old?.head));
        halves.push(half);
        steps.push(() => (old ? this.replace(old, change.entry, half, undo) : this.create(change.entry, half, undo)));
        entries.push(stored(change.entry));
      }
      // Whoever asked has given up on it, and may have gone on otherwise.
      signal?.throwIfAborted();
      for (const step of steps) await step();
      return { ok: true, entries };
    } catch (error) {
      for (const back of undo.reverse()) await back().catch(() => {});
      throw error;
    } finally {
      // One that stays is cleared later.
      for (const half of halves) await fs.rm(half, { force: true }).catch(() => {});
    }
  }

  private async half(text: string): Promise<string> {
    const half = path.join(this.dir, `.tomrade-${randomBytes(6).toString("hex")}.part`);
    await fs.writeFile(half, text, { mode: 0o600, flag: "wx" });
    return half;
  }

  /** Under a name nothing has: another note is never written over. */
  private async create(entry: Entry, half: string, undo: (() => Promise<void>)[]): Promise<void> {
    for (let n = 1; ; n++) {
      const file = path.join(this.dir, nameFor(entry, n));
      if (!(await place(half, file))) {
        if (n < 100) continue;
        throw new Error(this.w("noName"));
      }
      undo.push(() => fs.rm(file, { force: true }));
      return;
    }
  }

  private async replace(old: Note, entry: Entry, half: string, undo: (() => Promise<void>)[]): Promise<void> {
    await this.same(old);
    await fs.rename(half, old.file);
    undo.push(async () => fs.rename(await this.half(old.text), old.file));
    // A note Tomrade named goes on being named by what it says; one the person named keeps its name.
    const name = nameFor(entry);
    if (path.basename(old.file) !== nameFor(old.entry) || name === nameFor(old.entry)) return;
    const file = path.join(this.dir, name);
    if (!(await place(old.file, file).catch(() => false))) return;
    // Under the new name it is a second one until the old goes, and none where that will not.
    if (!(await fs.rm(old.file).then(() => true, () => false))) return fs.rm(file, { force: true });
    undo.push(async () => fs.rename(file, old.file));
  }

  private async remove(note: Note, undo: (() => Promise<void>)[]): Promise<void> {
    await this.same(note);
    await fs.rm(note.file);
    undo.push(() => fs.writeFile(note.file, note.text, { mode: 0o600, flag: "wx" }));
  }

  /** What was written to a note since it was read is not to be lost. */
  private async same({ file, text }: Note): Promise<void> {
    if ((await fs.readFile(file, "utf8")) !== text) throw new Error(this.w("changed", { name: path.basename(file) }));
  }

  watch(_scope: Scope, changed: () => void): () => void {
    let quiet: NodeJS.Timeout | undefined;
    const watcher = watch(this.dir, () => {
      clearTimeout(quiet);
      quiet = setTimeout(changed, QUIET_MS);
    });
    // A folder that goes away is found to be gone when it is read next.
    watcher.on("error", () => watcher.close());
    return () => {
      clearTimeout(quiet);
      watcher.close();
    };
  }

  private async read(scope: Scope, signal?: AbortSignal): Promise<Found> {
    if (scope.layer !== "personal") throw new Error("notes keep the personal layer only");
    // A folder may come to be synced, or be a link to another, after it was picked.
    this.dir = await fs.realpath(this.folder).catch((error: unknown) => {
      throw codeOf(error) === "ENOENT" ? new Error(this.w("gone", { folder: this.folder })) : error;
    });
    this.remote = await leaves(this.dir);
    const all = (await fs.readdir(this.dir, { withFileTypes: true }).catch((error: unknown) => {
      throw codeOf(error) === "ENOENT" ? new Error(this.w("gone", { folder: this.dir })) : error;
    })).filter((one) => one.isFile()).map((one) => one.name);
    await this.dropHalves(all.filter((name) => HALF.test(name)));
    const names = all.filter((name) => name.endsWith(".md") && !name.startsWith(".")).sort();
    if (names.length > NOTES_MAX) throw new Error(this.w("tooMany", { max: NOTES_MAX }));
    const notes = new Map<string, Note[]>();
    const unreadable: Problem[] = [];
    for (const name of names) {
      signal?.throwIfAborted();
      const file = path.join(this.dir, name);
      try {
        const text = await textOf(file);
        const read = text === null ? null : entryIn(text);
        if (read) notes.set(read.entry.id, [...(notes.get(read.entry.id) ?? []), { file, text: text!, ...read }]);
      } catch (error) {
        // Gone between the list and the reading: that is no note any more.
        if (codeOf(error) !== "ENOENT") unreadable.push({ at: name, why: error instanceof Error ? error.message : String(error) });
      }
    }
    for (const same of notes.values()) {
      if (same.length === 1) continue;
      // A sync program names its copy another way; the one with the name Tomrade gave is the one that goes on.
      const named = (note: Note) => Number(note.file.endsWith(tail(note.entry.id)));
      same.sort((a, b) => named(b) - named(a) || b.entry.updatedAt - a.entry.updatedAt || (a.file < b.file ? -1 : 1));
      unreadable.push(...same.slice(1).map(({ file }) => ({ at: path.basename(file), why: "another note is the same entry" })));
    }
    return { notes, unreadable };
  }

  private async dropHalves(names: readonly string[]): Promise<void> {
    for (const name of names) {
      const half = path.join(this.dir, name);
      const at = await fs.stat(half).catch(() => null);
      if (at && Date.now() - at.mtimeMs > HALF_STALE_MS) await fs.rm(half, { force: true });
    }
  }
}

const saysSame = (a: Entry, b: Entry): boolean => isDeepStrictEqual([a.kind, a.title, a.body, a.areas, a.meta], [b.kind, b.title, b.body, b.areas, b.meta]);

/** Gives a file a second name, whole or not at all. False where something has that name. */
async function place(from: string, to: string): Promise<boolean> {
  try {
    await fs.link(from, to);
    return true;
  } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
  }
  // Some disks know no second name.
  try {
    await fs.copyFile(from, to, constants.COPYFILE_EXCL);
    return true;
  } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
    throw error;
  }
}

/** Null for a note too large to be ours that does not say it is. */
async function textOf(file: string): Promise<string | null> {
  if ((await fs.stat(file)).size <= BYTES_MAX) return fs.readFile(file, "utf8");
  const open = await fs.open(file);
  try {
    const { buffer, bytesRead } = await open.read(Buffer.alloc(4096), 0, 4096, 0);
    if (isOurs(buffer.toString("utf8", 0, bytesRead))) throw new Error("too long for a note of Tomrade's");
    return null;
  } finally {
    await open.close();
  }
}
