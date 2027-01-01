import fs from "node:fs";
import path from "node:path";

export interface AtomicWriteOptions {
  /** Make the parent folder first; on unless false. */
  mkdir?: boolean;
  /** Name the temporary file after this process too, for a file more than one process writes. */
  perProcess?: boolean;
  /** The file's permissions, the temporary file's from the start. */
  mode?: number;
}

export interface JsonWriteOptions extends AtomicWriteOptions {
  /** Two-space indentation; on unless false. */
  pretty?: boolean;
  /** End with a newline; follows `pretty` unless given. */
  newline?: boolean;
}

/** A link where Tomrade reads or writes for a project: a repository somebody else wrote can bring one, and it may lead to any file here. */
export class LinkedPathError extends Error {
  constructor(public readonly at: string) {
    super(`${at} is a link, and Tomrade does not follow it: it could lead out of the project's folder. Replace it with a real file or folder, or remove it`);
    this.name = "LinkedPathError";
  }
}

/** Junctions count; a file a cloud drive has not downloaded yet does not. */
export function isLink(at: string): boolean {
  try {
    return !!fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink();
  } catch (error) {
    // Below a file there is nothing, so no link either.
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

/** The names from `root` down to `target`; a target that is not below it was put together from something nobody checked. */
function below(root: string, target: string): string[] {
  const rel = path.relative(root, target);
  const parts = rel.split(path.sep);
  if (parts[0] === ".." || path.isAbsolute(rel)) throw new Error(`${target} is not inside ${root}`);
  return parts.filter(Boolean);
}

/** Throws when anything on the way from `root` down to `target` is a link. `root` itself, and where it lies, is the person's choice. */
export function refuseLinks(root: string, target: string): void {
  let at = root;
  for (const part of below(root, target)) {
    at = path.join(at, part);
    if (isLink(at)) throw new LinkedPathError(at);
  }
}

/** Throws when a link on the way from `root` down to `target` leads out of `root`, into its `.git`, or nowhere; one that stays inside is the person's own. */
export function refuseLinksOut(root: string, target: string): void {
  let real: string | null = null;
  let at = root;
  for (const part of below(root, target)) {
    at = path.join(at, part);
    if (!isLink(at)) continue;
    let to: string;
    try {
      real ??= fs.realpathSync.native(root);
      to = fs.realpathSync.native(at);
    } catch {
      throw new LinkedPathError(at);
    }
    const parts = path.relative(real, to).split(path.sep);
    if (parts[0] === ".." || path.isAbsolute(path.relative(real, to)) || parts.some((p) => p.toLowerCase() === ".git")) throw new LinkedPathError(at);
    at = to;
  }
}

/** What lies at a path of a repository is not its own to read or write there: `elsewhere` is behind a link or in another repository, `odd` no file one would write. */
export class NotInsideError extends Error {
  constructor(
    public readonly at: string,
    public readonly why: "elsewhere" | "odd"
  ) {
    super(why === "elsewhere" ? `${at} is a link, or another repository` : `${at} is in the way, or no ordinary text file`);
    this.name = "NotInsideError";
  }
}

/** Far more than anybody writes in a file of settings or instructions. */
export const LARGEST_TEXT = 1024 * 1024;

/** Text whose bytes come back the same when it is written again; anything else would be spoilt by that. */
function textOf(at: string): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(at));
    if (!text.includes("\0")) return text;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  throw new NotInsideError(at, "odd");
}

/** The file's place, once nothing on the way there leads away from the repository or is anything but a folder. */
function placeInside(root: string, rel: string): string {
  let at = root;
  const parts = below(root, path.join(root, rel));
  for (const [i, part] of parts.entries()) {
    at = path.join(at, part);
    const stat = part.toLowerCase() === ".git" ? null : fs.lstatSync(at, { throwIfNoEntry: false });
    if (stat === undefined) break;
    if (!stat || stat.isSymbolicLink()) throw new NotInsideError(at, "elsewhere");
    if (i === parts.length - 1 ? !stat.isFile() || stat.size > LARGEST_TEXT : !stat.isDirectory()) throw new NotInsideError(at, "odd");
    if (stat.isDirectory() && fs.existsSync(path.join(at, ".git"))) throw new NotInsideError(at, "elsewhere");
  }
  return path.join(root, rel);
}

/**
 * The files of a repository somebody else can write to: read and written here, no link is followed, wherever it leads,
 * so a file is just where its name says. `rel` is a path from the root, a name of ours and never one the repository
 * gave. What is sent on to others is read from a commit instead: the folder also has what git ignores.
 */
export const inside = {
  /** Null when there is no such file. */
  read(root: string, rel: string): string | null {
    const file = placeInside(root, rel);
    return fs.existsSync(file) ? textOf(file) : null;
  },
  write(root: string, rel: string, text: string, opts: { mode?: number } = {}): void {
    const file = placeInside(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, opts);
  },
  /** The path as the disk has it spelled, as far as it is there, which need not be how it was asked for; null where a link is on the way. */
  spelled(root: string, rel: string): string | null {
    const parts = rel.split("/");
    try {
      for (const [i, part] of parts.entries()) {
        const at = path.join(root, ...parts.slice(0, i), part);
        const stat = fs.lstatSync(at, { throwIfNoEntry: false });
        if (!stat) break;
        if (stat.isSymbolicLink()) return null;
        parts[i] = path.basename(fs.realpathSync.native(at));
        if (!stat.isDirectory()) break;
      }
    } catch {
      // A folder that cannot be entered: the rest stays as asked for, and reading or writing there says why.
    }
    return parts.join("/");
  },
  /** What a link at the root says it leads to, as written; null for anything else. */
  link(root: string, name: string): string | null {
    const at = path.join(root, name);
    return isLink(at) ? fs.readlinkSync(at) : null;
  }
};

/** Made anew: one already there may be a link, and writing to it would write where that leads. */
function writeNew(file: string, data: string | Uint8Array, mode?: number): void {
  for (let left = 3; ; left--) {
    try {
      return fs.writeFileSync(file, data, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !left) throw error;
      // A folder of that name too, which only somebody else can have made.
      fs.rmSync(file, { recursive: true, force: true });
    }
  }
}

/** Writes through a temporary file and a rename: a crash leaves the old file or the new one, never half of one. */
export function writeFileAtomic(file: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): void {
  if (opts.mkdir !== false) fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = opts.perProcess ? `${file}.${process.pid}.tmp` : `${file}.tmp`;
  writeNew(tmp, data, opts.mode);
  if (opts.mode !== undefined) fs.chmodSync(tmp, opts.mode);
  fs.renameSync(tmp, file);
}

export function writeJsonAtomic(file: string, value: unknown, opts: JsonWriteOptions = {}): void {
  const pretty = opts.pretty !== false;
  const body = (pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)) + ((opts.newline ?? pretty) ? "\n" : "");
  writeFileAtomic(file, body, opts);
}

/**
 * The file's JSON, unchecked, or `fallback` when it is missing or does not
 * parse. With `missingOnly`, only a missing file falls back.
 */
export function readJsonOr<T>(file: string, fallback: T, opts: { missingOnly?: boolean } = {}): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if (opts.missingOnly && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return fallback;
  }
}
