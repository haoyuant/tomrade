import fs from "node:fs";
import path from "node:path";
import { isLink, refuseLinksOut, writeFileAtomic } from "@tomradex/contracts";
import { hasMarkers } from "@tomradex/domain";
import { ARTIFACT_DIR, MANIFEST, pluginFile, rowsOf } from "./state.js";

/** Files of a project by their path below `.tomrade`, with `/`, and their text. */
export type CopyFiles = ReadonlyMap<string, string>;

/** Rows of a plugin's tables as a snapshot has them, by table; one it does not have was written before there was such a table. */
export type SnapshotRows = ReadonlyMap<string, readonly Record<string, unknown>[]>;

/** What is in one place: the project's folder, or a commit. */
export interface FoundCopies {
  files: CopyFiles;
  /** There, but no text to go by just now, which is not the same as gone. */
  unread: readonly string[];
  /** The rows that place's own snapshot has, which say what the files there should be; null where it has none. */
  rows: SnapshotRows | null;
  /** This machine knows the project from a snapshot, and there is none here: another branch, or a disk that is not in. */
  away: boolean;
}

/** Each side of a merge by its own commit, and the last commit both had: not what git makes of the two. */
export interface CopySides {
  base: FoundCopies;
  ours: FoundCopies;
  theirs: FoundCopies;
}

/**
 * A plugin whose rows are also written out as files a person reads. The rows are what counts and merge as rows; the
 * files are written by storage in the same step, so that no commit has the one without the other.
 */
export interface CopyWriter {
  id: string;
  /** Files, and folders the files of which are meant, below `.tomrade`. */
  under: readonly string[];
  /** The tables the files are written from. */
  rows: { namespace: string; tables: readonly string[] };
  owns(rel: string): boolean;
  /** The folder reads, and its rows are taken in: what lies there may have been changed by somebody else. */
  look(projectId: string, there: FoundCopies): void;
  /** Just before the project is written out. Gives only what is to change, null for a file to take away; rows written now go out with it. */
  write(projectId: string, there: FoundCopies): ReadonlyMap<string, string | null>;
  /** What of it is there by now; one the disk refused is as it was. */
  wrote(projectId: string, landed: ReadonlyMap<string, string | null>): void;
  /** Before a merge lands, which leaves our files as they are; null when nothing came of it. */
  merging(projectId: string, sides: CopySides | null): void;
}

export const belowArtifact = (rel: string): string => `${ARTIFACT_DIR}/${rel}`;

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** What a writer is told of where nothing is, or nothing can be read. */
export const noCopies = (unread: readonly string[] = [], away = false): FoundCopies => ({ files: new Map(), unread, rows: null, away });

/** Texts by path below `.tomrade`, as one place has them: which are the writer's files and which its rows. */
export function placeOf(writer: Pick<CopyWriter, "under" | "owns" | "rows">, texts: ReadonlyMap<string, string>): FoundCopies {
  if (!texts.has(MANIFEST)) return { ...noCopies(), files: new Map([...texts].filter(([rel]) => writer.owns(rel))) };
  const rows = new Map<string, readonly Record<string, unknown>[]>();
  for (const table of writer.rows.tables) {
    const text = texts.get(pluginFile(writer.rows.namespace, table));
    if (text !== undefined) rows.set(table, rowsOf(text));
  }
  const files = [...texts].filter(([rel]) => writer.owns(rel));
  return { files: new Map(files.filter(([, text]) => !hasMarkers(text))), unread: files.filter(([, text]) => hasMarkers(text)).map(([rel]) => rel), rows, away: false };
}

/** The files a writer's `placeOf` goes by beside its own. */
export const snapshotFiles = (writer: Pick<CopyWriter, "rows">): string[] => [MANIFEST, ...writer.rows.tables.map((table) => pluginFile(writer.rows.namespace, table))];

/** `artifactDir` is the project's `.tomrade`; a link that leads out of the project is not followed. */
export function findCopies(artifactDir: string, writer: Pick<CopyWriter, "under" | "owns" | "rows">): FoundCopies {
  const dir = path.dirname(artifactDir);
  const files = new Map<string, string>();
  const unread: string[] = [];
  const read = (rel: string) => {
    const at = path.join(artifactDir, rel);
    try {
      refuseLinksOut(dir, at);
      const text = strict.decode(fs.readFileSync(at));
      if (hasMarkers(text)) unread.push(rel);
      else files.set(rel, text);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unread.push(rel);
    }
  };
  for (const rel of writer.under) {
    const at = path.join(artifactDir, rel);
    try {
      if (!fs.statSync(at).isDirectory()) {
        if (writer.owns(rel)) read(rel);
        continue;
      }
      refuseLinksOut(dir, at);
      for (const name of fs.readdirSync(at).sort()) if (writer.owns(`${rel}/${name}`)) read(`${rel}/${name}`);
    } catch (error) {
      // A link to nowhere is there all the same.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || isLink(at)) unread.push(rel);
    }
  }
  const texts = new Map(files);
  for (const rel of snapshotFiles(writer)) {
    try {
      texts.set(rel, fs.readFileSync(path.join(artifactDir, rel), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return noCopies(writer.under);
    }
  }
  try {
    const place = placeOf(writer, texts);
    return { ...place, unread: [...unread, ...place.unread] };
  } catch {
    // Its own rows do not read, so nothing tells what the files should be.
    return noCopies(writer.under);
  }
}

/** One spelling for one file, below `.tomrade`: a name out of a row may be anything. */
const plain = (rel: string): boolean => rel !== "" && !rel.includes("\\") && !path.posix.isAbsolute(rel) && path.posix.normalize(rel) === rel && !rel.startsWith("../") && rel !== "..";

/** Puts them in the folder; a link inside the project is followed, as the person made it. Gives those that could not be. */
export function putCopies(artifactDir: string, changes: ReadonlyMap<string, string | null>): { rel: string; error: unknown }[] {
  const dir = path.dirname(artifactDir);
  const failed: { rel: string; error: unknown }[] = [];
  for (const [rel, text] of changes) {
    const at = path.join(artifactDir, rel);
    try {
      if (!plain(rel)) throw new Error("not a plain path");
      refuseLinksOut(dir, at);
      if (text === null) fs.rmSync(at, { force: true });
      else writeFileAtomic(isLink(at) ? fs.realpathSync(at) : at, text);
    } catch (error) {
      failed.push({ rel, error });
    }
  }
  return failed;
}
