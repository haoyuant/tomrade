import type { ProjectManifest } from "./state.js";

/** Whether a plugin's data travels, as a person last said, and when. */
export interface Tick {
  on: boolean;
  at: number;
}

export type Ticks = Record<string, Tick>;

const LAST_DATE = 8.64e15;

const sorted = (ticks: Ticks): Ticks => Object.fromEntries(Object.entries(ticks).sort(([a], [b]) => (a < b ? -1 : 1)));

/** Listed with nobody's word on record: by an older Tomrade, or by itself in a new folder. Any word is later. */
export const listedOnly = (namespaces: string[]): Ticks => Object.fromEntries(namespaces.map((ns) => [ns, { on: true, at: 0 }]));

/** The later word on each; at the same moment, the one that keeps data back. */
export function laterTicks(a: Ticks, b: Ticks): Ticks {
  const out = new Map(Object.entries(a));
  for (const [ns, tick] of Object.entries(b)) {
    const known = out.get(ns);
    if (!known || tick.at > known.at || (tick.at === known.at && !tick.on)) out.set(ns, tick);
  }
  return sorted(Object.fromEntries(out));
}

/** A person's word given now stands over every one known here, whatever clock that one was given by. */
export function decided(ticks: Ticks, namespaces: string[], on: boolean, now = Date.now()): Ticks {
  const said = namespaces.map((ns) => [ns, { on, at: Math.min(LAST_DATE, Math.max(now, (new Map(Object.entries(ticks)).get(ns)?.at ?? 0) + 1)) }] as const);
  return sorted({ ...ticks, ...Object.fromEntries(said) });
}

/** The folder is anyone's to write: what is no namespace's or table's name is none, and `__proto__` is every object's. */
export const isName = (name: unknown): name is string => typeof name === "string" && /^\w{1,128}$/.test(name) && !(name in {});

export const listOf = (manifest: ProjectManifest): string[] => (Array.isArray(manifest.exports) ? [...new Set(manifest.exports.filter(isName))] : []);

/** What a manifest records; null where an older Tomrade wrote it, which records nothing. */
export function recordedIn(manifest: ProjectManifest): Ticks | null {
  const { ticks } = manifest;
  if (!ticks || typeof ticks !== "object") return null;
  const listed = listOf(manifest);
  const valid = ([ns, tick]: [string, Tick | null]) => isName(ns) && typeof tick?.on === "boolean" && Number.isSafeInteger(tick.at) && tick.at > 0 && tick.at <= LAST_DATE && (!tick.on || listed.includes(ns));
  return sorted(Object.fromEntries(Object.entries(ticks).filter(valid).map(([ns, { on, at }]) => [ns, { on, at }])));
}

/** What a manifest says of ticks, for a folder that carries `listed`: one that is on, but held back from this folder, is not told there. */
export function ticksFor(listed: string[], ticks: Ticks): Ticks | undefined {
  const told = Object.entries(ticks).filter(([ns, tick]) => !tick.on || listed.includes(ns));
  return told.length ? sorted(Object.fromEntries(told)) : undefined;
}

/**
 * What stands once a folder's manifest is read, and what of it the folder lists. An older Tomrade records no unticking,
 * but what it no longer lists and the last common state (`base`) did was unticked there, unless somebody spoke since.
 */
export function agreed(ours: Ticks, theirs: ProjectManifest, base: () => ProjectManifest | null): { ticks: Ticks; lists: string[] } {
  const listed = listOf(theirs);
  const recorded = recordedIn(theirs);
  let told = laterTicks(listedOnly(listed), recorded ?? {});
  if (!recorded) {
    const last = base();
    const known = last && recordedIn(last);
    // An older Tomrade wrote that too: it knew of every word given until then.
    const before = !last ? {} : known ? laterTicks(listedOnly(listOf(last)), known) : Object.fromEntries(listOf(last).map((ns) => [ns, { on: true, at: last.snapshot?.at ?? 0 }]));
    const gone = Object.entries(ours).filter(([ns, tick]) => tick.on && !listed.includes(ns) && Object.hasOwn(before, ns) && before[ns]!.on && tick.at <= before[ns]!.at);
    told = laterTicks(told, Object.fromEntries(gone.map(([ns, tick]) => [ns, { on: false, at: tick.at + 1 }])));
  }
  const ticks = laterTicks(ours, told);
  return { ticks, lists: listed.filter((ns) => ticks[ns]!.on) };
}
