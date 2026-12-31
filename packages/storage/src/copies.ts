import fs from "node:fs";
import path from "node:path";
import { isLink, refuseLinksOut, writeFileAtomic } from "@tomradex/contracts";
import { ARTIFACT_DIR, hasMarkers } from "./state.js";

/** Files of a project by their path below `.tomrade`, with `/`, and their text. */
export type CopyFiles = ReadonlyMap<string, string>;

/** What is in the folder. `unread`: there, but no text to go by just now, which is not the same as gone. */
export interface FoundCopies {
  files: CopyFiles;
  unread: readonly string[];
}

/** Each side's own files of a merge by commit, and those of the last commit both had: not what git makes of the two. */
export interface CopySides {
  base: CopyFiles;
  ours: CopyFiles;
  theirs: CopyFiles;
}

/**
 * A plugin whose rows are also written out as files a person reads. The rows are what counts and merge as rows; the
 * files are written by storage in the same step, so that no commit has the one without the other.
 */
export interface CopyWriter {
  id: string;
  /** Files, and folders the files of which are meant, below `.tomrade`. */
  under: readonly string[];
  owns(rel: string): boolean;
  /** The folder reads, and its rows are taken in: what lies there may have been changed by somebody else. */
  look(projectId: string, there: FoundCopies): void;
  /** Just before the project is written out. Gives only what is to change, null for a file to take away; rows written now go out with it. */
  write(projectId: string, there: FoundCopies): ReadonlyMap<string, string | null>;
  /** Before a merge lands, which leaves our files as they are; null when nothing came of it. */
  merging(projectId: string, sides: CopySides | null): void;
}

export const belowArtifact = (rel: string): string => `${ARTIFACT_DIR}/${rel}`;

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `artifactDir` is the project's `.tomrade`; a link that leads out of the project is not followed. */
export function findCopies(artifactDir: string, writer: Pick<CopyWriter, "under" | "owns">): FoundCopies {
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
  return { files, unread };
}

/** Puts them in the folder; a link inside the project is followed, as the person made it. Gives those that could not be. */
export function putCopies(artifactDir: string, changes: ReadonlyMap<string, string | null>): { rel: string; error: unknown }[] {
  const dir = path.dirname(artifactDir);
  const failed: { rel: string; error: unknown }[] = [];
  for (const [rel, text] of changes) {
    const at = path.join(artifactDir, rel);
    try {
      refuseLinksOut(dir, at);
      if (text === null) fs.rmSync(at, { force: true });
      else writeFileAtomic(isLink(at) ? fs.realpathSync(at) : at, text);
    } catch (error) {
      failed.push({ rel, error });
    }
  }
  return failed;
}
