import fs from "node:fs";

const BYTES_MAX = 64_000;

/** A small text file the person has, or null: a pipe or a device would never end. */
export function readSmall(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= BYTES_MAX ? fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n") : null;
  } catch {
    return null;
  }
}
