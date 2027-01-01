import fs from "node:fs";
import path from "node:path";
import type { OplogEntry } from "@tomradex/domain";
import { ARTIFACT_DIR, LOG_DIR } from "./state.js";
import { refuseLinks, writeFileAtomic } from "@tomradex/contracts";

export { LOG_DIR };

/** One op as the folder's log carries it: the identity, the moment, the author, the change. Never a snapshot. */
export interface LogLine {
  id: string;
  at: number;
  by: string;
  runId?: string | null;
  entity: string;
  entityId: string;
  op: string;
  base: number | null;
  patch: Record<string, unknown> | null;
}

export interface DeviceLog {
  device: string;
  ops: LogLine[];
}

const header = (device: string): string => JSON.stringify({ log: 1, device }) + "\n";

export const logFile = (dir: string, device: string): string => path.join(dir, ARTIFACT_DIR, LOG_DIR, `${device}.jsonl`);

export function toLine(entry: OplogEntry): LogLine | null {
  if (entry.deviceSeq === null) return null;
  return {
    id: `${entry.device}:${entry.deviceSeq}`,
    at: entry.at,
    by: entry.by,
    ...(entry.runId ? { runId: entry.runId } : {}),
    entity: entry.entity,
    entityId: entry.entityId,
    op: entry.op,
    base: entry.baseVersion,
    patch: entry.patch
  };
}

/** This machine's log, to write to. */
function ownLog(dir: string, device: string): string {
  const file = logFile(dir, device);
  refuseLinks(dir, file);
  return file;
}

/** Write-through: one line per op, appended as soon as the row exists. The header is written with the first line. */
export function appendLog(dir: string, device: string, lines: LogLine[]): void {
  if (!lines.length) return;
  const file = ownLog(dir, device);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = !fs.existsSync(file);
  fs.appendFileSync(file, (fresh ? header(device) : "") + lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

/** Every machine's log in the folder. A torn last line (a crash mid-append) is dropped, not an error. */
export function readLogs(dir: string): DeviceLog[] {
  const logs = path.join(dir, ARTIFACT_DIR, LOG_DIR);
  refuseLinks(dir, logs);
  if (!fs.existsSync(logs)) return [];
  return fs
    .readdirSync(logs)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => {
      const file = path.join(logs, f);
      refuseLinks(logs, file);
      return { device: f.slice(0, -".jsonl".length), ops: parseLog(fs.readFileSync(file, "utf8")) };
    });
}

const MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?: |\r?$)/m;

/**
 * After somebody settled a merge by hand the logs in the folder may lack lines, or hold git's marks: `others` are the
 * logs as commits, or the cache, have them, whose lines are put back.
 */
export function mendLogs(dir: string, others: DeviceLog[]): void {
  const here = new Map(readLogs(dir).map((log) => [log.device, log.ops]));
  for (const device of new Set([...here.keys(), ...others.map((log) => log.device)])) {
    const file = ownLog(dir, device);
    const known = new Map((here.get(device) ?? []).map((op) => [op.id, op]));
    const before = known.size;
    for (const log of others) if (log.device === device) for (const op of log.ops) if (!known.has(op.id)) known.set(op.id, op);
    if (known.size === before && !(here.has(device) && MARKER.test(fs.readFileSync(file, "utf8")))) continue;
    const seq = (op: LogLine) => parseOpId(op.id)?.seq ?? 0;
    writeFileAtomic(file, header(device) + [...known.values()].sort((a, b) => seq(a) - seq(b)).map((op) => `${JSON.stringify(op)}\n`).join(""));
  }
}

/** The folder is anyone's to write: a line this build cannot take in is no line. */
const isLine = (line: unknown): line is LogLine => {
  if (!line || typeof line !== "object") return false;
  const { at, patch, base, runId, ...rest } = line as Record<string, unknown>;
  const optional = (value: unknown, type: string) => value === null || value === undefined || typeof value === type;
  return typeof at === "number" && ["id", "by", "entity", "entityId", "op"].every((k) => typeof rest[k] === "string") && optional(patch, "object") && optional(base, "number") && optional(runId, "string");
};

export function parseLog(text: string): LogLine[] {
  const ops: LogLine[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isLine(parsed)) ops.push(parsed);
  }
  return ops;
}

/**
 * Only this machine's own file is ever rewritten: drop what is older than the
 * window. Another machine that has not synced within it falls back to a
 * snapshot-only merge — still correct, just without a referee for a tie.
 */
export function compactLog(dir: string, device: string, windowMs: number, now = Date.now()): void {
  const file = ownLog(dir, device);
  if (!fs.existsSync(file)) return;
  const ops = parseLog(fs.readFileSync(file, "utf8"));
  const kept = ops.filter((op) => now - op.at <= windowMs);
  if (kept.length === ops.length) return;
  writeFileAtomic(file, header(device) + kept.map((l) => JSON.stringify(l)).join("\n") + (kept.length ? "\n" : ""), { mkdir: false });
}

export const parseOpId = (id: string): { device: string; seq: number } | null => {
  const at = id.lastIndexOf(":");
  if (at < 0) return null;
  const seq = Number(id.slice(at + 1));
  return Number.isFinite(seq) ? { device: id.slice(0, at), seq } : null;
};
