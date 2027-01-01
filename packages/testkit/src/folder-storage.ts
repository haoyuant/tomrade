import type { Context, Plugin } from "cordis";
import { PERSON, briefTold, deskOf } from "@tomradex/memory";
import { findCopies, noCopies, putCopies, type CopyWriter } from "@tomradex/storage";

/**
 * A stand-in for the storage plugin over one folder: what plugins write out as files is put there at once, and what is
 * there is looked at when they ask to. `artifactDir` is the project's `.tomrade`; null for a project without a folder.
 */
export function folderStorage(artifactDir: () => string | null): Plugin {
  const writers: CopyWriter[] = [];
  const copies = (_projectId: string, writer: CopyWriter) => {
    const dir = artifactDir();
    return dir ? findCopies(dir, writer) : noCopies();
  };
  const wrote = async (projectId: string) => {
    const dir = artifactDir();
    if (dir) for (const writer of writers) putCopies(dir, writer.write(projectId, copies(projectId, writer)));
  };
  return {
    name: "folder-storage",
    apply: (ctx: Context) => void ctx.provide("storage", { artifactDirFor: () => artifactDir(), writesCopies: (writer: CopyWriter) => void writers.push(writer), copies, wrote })
  } as Plugin;
}

/** Saves a project's rules as the person does in its settings; its files are there when this settles. */
export async function setRules(ctx: Context, projectId: string, text: string): Promise<void> {
  await deskOf(ctx).editRules(projectId, text, PERSON);
  await ctx.get("storage")?.wrote?.(projectId);
}

/** The rules agents are told now. */
export const rulesNow = (ctx: Context, projectId: string): string => ctx.memory.deliver({ projectId }, "turn").find((section) => section.kind === "rule")!.text;

/** The project's brief as the person leaves it, without storage having to write it out. */
export const setBrief = (ctx: Context, projectId: string, text: string): Promise<void> => deskOf(ctx).editFacts(projectId, { text, was: briefNow(ctx, projectId) }, PERSON);

/** The brief runs are given now; empty where there is none. */
export const briefNow = (ctx: Context, projectId: string): string => briefTold(ctx.memory, projectId) ?? "";
