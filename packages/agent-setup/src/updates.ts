import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { EngineInstaller, LocalCliStatus } from "@tomradex/agent";

/**
 * Whether an agent's CLI has a newer version, and how the copy on this machine
 * is updated: the way it was installed, read from where its file really lies.
 * A copy whose origin is not one Tomrade can update safely gets a command to
 * run by hand, or none.
 */

export type UpdateSource =
  /** Tomrade's own copy: a newer version goes on trial beside it. */
  | { kind: "managed" }
  /** `npm install -g`, into the prefix this copy lies under — not necessarily the one npm would pick now. */
  | { kind: "npm"; prefix: string }
  | { kind: "brew"; name: string; cask: boolean }
  /** The agent's official installer, whose CLI updates itself. */
  | { kind: "self"; args: string[] }
  | { kind: "manual"; command: string | null };

export interface CliUpdate {
  current: string;
  latest: string;
  source: UpdateSource["kind"];
  /** What the person runs themselves, when Tomrade does not. */
  command?: string;
  /** The CLI is running now, in Tomrade or in a terminal of the person's: those go on with the old version. */
  inUse: boolean;
}

/** Agents whose official installer keeps a copy of its own, which `args` updates: where that copy lies. */
const SELF_UPDATE: Record<string, { args: string[]; within: RegExp }> = {
  "@anthropic-ai/claude-code": { args: ["update"], within: /\/\.local\/(?:share\/claude\/versions\/|bin\/claude\.exe$)/ }
};

/** Package managers that keep global commands their own way, each with the command that updates one. */
const BY_HAND: { within: RegExp; command(pkg: string): string }[] = [
  { within: /\/\.volta\/|\/Volta\//, command: (pkg) => `volta install ${pkg}@latest` },
  { within: /\/\.bun\//, command: (pkg) => `bun add -g ${pkg}@latest` },
  { within: /\/mise\/(?:installs|shims)\//, command: (pkg) => `mise upgrade npm:${pkg}` },
  { within: /\/pnpm\//, command: (pkg) => `pnpm add -g ${pkg}@latest` },
  { within: /\/(?:\.yarn|yarn\/global|Yarn)\//, command: (pkg) => `yarn global add ${pkg}@latest` }
];

const slashed = (file: string) => file.replace(/\\/g, "/");

export interface FileLook {
  real(file: string): string;
  exists(file: string): boolean;
}

const DISK: FileLook = {
  real: (file) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return file;
    }
  },
  exists: (file) => fs.existsSync(file)
};

/** How the copy at `cli.path` got there. */
export function updateSource(cli: Pick<LocalCliStatus, "path" | "source" | "platform">, pkg: string, disk: FileLook = DISK): UpdateSource {
  if (cli.source === "managed") return { kind: "managed" };
  if (!cli.path) return { kind: "manual", command: null };
  const real = disk.real(cli.path);
  const places = [slashed(cli.path), slashed(real)];
  const brew = cli.platform === "darwin" ? /\/(Cellar|Caskroom)\/([^/]+)\//.exec(places[1]) : null;
  if (brew) return { kind: "brew", name: brew[2], cask: brew[1] === "Caskroom" };
  const hand = BY_HAND.find(({ within }) => places.some((place) => within.test(place)));
  if (hand) return { kind: "manual", command: hand.command(pkg) };
  if (cli.platform === "win32") {
    // npm's command on Windows is a shim beside the node_modules it runs from.
    const prefix = path.win32.dirname(cli.path);
    if (disk.exists(path.win32.join(prefix, "node_modules", ...pkg.split("/"), "package.json"))) return { kind: "npm", prefix };
  } else {
    const at = places[1].indexOf(`/lib/node_modules/${pkg}/`);
    if (at > 0) return { kind: "npm", prefix: places[1].slice(0, at) };
  }
  const self = SELF_UPDATE[pkg];
  if (self && places.some((place) => self.within.test(place))) return { kind: "self", args: self.args };
  return { kind: "manual", command: null };
}

const VERSION = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;

/** The version in what a CLI printed: `2.1.357 (Claude Code)`, `codex-cli 0.177.3`. */
export const versionIn = (text: string | undefined): string | null => VERSION.exec(text ?? "")?.[0] ?? null;

/** Whether `latest` is a later release than `current`; false when either cannot be read. A pre-release comes before its release. */
export function isNewer(latest: string, current: string): boolean {
  const a = VERSION.exec(latest);
  const b = VERSION.exec(current);
  if (!a || !b) return false;
  for (const i of [1, 2, 3]) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return !a[4] && !!b[4];
}

/** How runInstall names each source Tomrade updates itself. */
export function updateInstaller(source: UpdateSource, pkg: string, latest: string, platform: NodeJS.Platform): EngineInstaller | null {
  if (source.kind === "npm") return { kind: "npm", package: `${pkg}@${latest}` };
  if (source.kind === "brew") return { kind: "brew", name: source.name, cask: source.cask };
  if (source.kind === "self") return { kind: "script", url: "", shell: platform === "win32" ? "powershell" : "sh" };
  return null;
}

const BREW_API = "https://formulae.brew.sh/api";
const BREW_MS = 15_000;

/** The version Homebrew would upgrade to, from its public index: `brew outdated` updates Homebrew itself first. Null when it is not there (another tap) or cannot be reached. */
export async function brewLatest(name: string, cask: boolean, get: typeof fetch = fetch): Promise<string | null> {
  try {
    const answer = await get(`${BREW_API}/${cask ? "cask" : "formula"}/${encodeURIComponent(name)}.json`, { signal: AbortSignal.timeout(BREW_MS) });
    if (!answer.ok) return null;
    const info = (await answer.json()) as { version?: string; versions?: { stable?: string } };
    return (cask ? info.version : info.versions?.stable) ?? null;
  } catch {
    return null;
  }
}

/** Whether one `ps` command line is this CLI: started by name or path, or as a script node runs. */
export function runsCli(line: string, name: string): boolean {
  const [program = "", script = ""] = line.trim().split(/\s+/);
  const base = (file: string) => file.split("/").at(-1);
  return base(program) === name || (base(program) === "node" && base(script) === name);
}

/** Whether the CLI runs anywhere on this machine; false when the system does not say. */
export function cliRunning(name: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [command, args] = platform === "win32" ? ["tasklist", ["/NH", "/FO", "CSV", "/FI", `IMAGENAME eq ${name}.exe`]] : ["ps", ["-axo", "command="]];
  return new Promise((resolve) => {
    execFile(command as string, args as string[], { timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(false);
      resolve(platform === "win32" ? stdout.toLowerCase().includes(`"${name.toLowerCase()}.exe"`) : stdout.split("\n").some((line) => runsCli(line, name)));
    });
  });
}
