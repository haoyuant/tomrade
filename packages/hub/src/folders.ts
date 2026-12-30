import fs from "node:fs";
import path from "node:path";
import { readJsonOr } from "@tomradex/contracts";

/** Far past any manifest storage writes; a cloned repository may hold anything under that name. */
const MANIFEST_MAX_BYTES = 1024 * 1024;

/** Names Windows gives to devices; no folder may have one. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/** A project's name as a folder name every system takes: letters and digits of any script, the rest dashes. */
export function folderName(name: string): string {
  // An emoji goes, and with it the invisible characters and marks that dressed it.
  const seen = name.normalize("NFKC").toLowerCase().replace(/[\p{Default_Ignorable_Code_Point}\u20E3]/gu, "").replace(/(^|[^\p{L}\p{M}\p{N}])\p{M}+/gu, "$1");
  const words = seen.replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-/, "");
  const slug = [...words].slice(0, 48).join("").replace(/-$/, "") || "project";
  return RESERVED.test(slug) ? `project-${slug}` : slug;
}

/** One spelling for a folder, links resolved as far down as it exists. */
const real = (dir: string): string => {
  const abs = path.resolve(dir);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(real(parent), path.basename(abs));
  }
};

export const isSameFolder = (a: string, b: string): boolean => real(a) === real(b);

export const isWithin = (dir: string, parent: string): boolean => {
  const rel = path.relative(real(parent), real(dir));
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/** A name from a folder anyone may have written, fit to say in one line. */
export const shown = (name: string): string => [...name.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()].slice(0, 80).join("");

/** The project written in a folder, by the manifest storage keeps there: null for none, empty where it does not read. */
export function projectIn(dir: string): { id?: string; name?: string } | null {
  const file = path.join(dir, ".tomrade", "project.json");
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.size > MANIFEST_MAX_BYTES) return {};
  } catch {
    return {}; // no permission, a link to itself: there, and not to be read
  }
  const { id, name } = readJsonOr<{ project?: { id?: unknown; name?: unknown } } | null>(file, null)?.project ?? {};
  return { ...(typeof id === "string" ? { id } : {}), ...(typeof name === "string" ? { name: shown(name) } : {}) };
}

/** The folder is another project's already, in one, or around one; `owner` is that project's name where it is known. */
export class FolderTakenError extends Error {
  constructor(
    message: string,
    readonly owner?: string
  ) {
    super(message);
    this.name = "FolderTakenError";
  }
}
