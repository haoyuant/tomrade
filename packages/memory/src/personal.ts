import { randomBytes } from "node:crypto";
import { hasSecret } from "@tomradex/domain";
import { contentHash, isConfirmed } from "./entry.js";
import { oneLine } from "./text.js";
import type { Memory, Outlet, Reader } from "./service.js";
import type { Entry, Kind, ReadyStore, Scope, Stored } from "./types.js";

/** What the personal layer holds: how the person wants every agent to work, and what is so of them or this computer. */
export type PersonalKind = Extract<Kind, "rule" | "fact">;
export const PERSONAL_KINDS: readonly PersonalKind[] = ["rule", "fact"];
/** All of them are told in every project, so there are few and each is a sentence. */
export const PERSONAL_MAX: Record<PersonalKind, number> = { rule: 15, fact: 10 };
export const PERSONAL_TEXT_MAX = 200;
const TEXT_MIN = 2;
/** What waits for the person: past this, a conversation or all of them together offer no more. */
export const OFFERS_MAX = 30;
export const OFFERS_PER_SESSION = 5;

const PERSONAL: Scope = { layer: "personal" };

export interface PersonalInput {
  kind: PersonalKind;
  /** One sentence. */
  text: string;
  /** The projects it is for; null for all of them, those to come as well. */
  projects: readonly string[] | null;
}

/** Where an offer came from, for the person to judge it by. Kept with it, on this computer. */
export interface OfferedBy {
  by: string;
  via: string;
  projectId: string | null;
  session: string | null;
  /** The person's words, as the agent passed them on. */
  said: string | null;
  /** Whether the conversation had read, or may have read, what someone else wrote. */
  doubted: boolean;
}

/** `waits`: an offer. `declined`: the person said no, which holds for the same words. */
export type PersonalStanding = "waits" | "inUse" | "changed" | "resting" | "declined";
/** `rest`: told no more, and still found. `keep`: looked at again, and right as it is. */
export type PersonalVerdict = "confirm" | "decline" | "rest" | "keep";
/** The person's own is of no project: what the ledger knows of it is under this. */
export const OWN = "";

const STATUS_BY = { confirm: "active", rest: "dormant", decline: "withdrawn" } as const;

/** What was said, as it would be kept. Throws, in words for an agent, where it is not to be. */
export function personalWords(kind: PersonalKind, text: string): string {
  const line = oneLine(text).replace(/^[-*+]\s+/, "");
  if (line.length < TEXT_MIN) throw new Unfit("short", `Say the ${kind} in a sentence.`);
  if (line.length > PERSONAL_TEXT_MAX) throw new Unfit("long", `That is ${line.length} characters, and at most ${PERSONAL_TEXT_MAX} are kept: every agent is told it in every project. Say it in one short sentence.`);
  if (line.includes("<!--")) throw new Unfit("comment", "Leave HTML comments out; the person who confirms it would not see them.");
  if (hasSecret(line)) throw new Unfit("secret", "This reads as if it holds a key, token or password, so nothing was kept: every agent would be given it.");
  return line;
}

export const projectsOf = (entry: Pick<Entry, "meta">): readonly string[] | null => {
  const { projects } = entry.meta;
  return Array.isArray(projects) ? projects.filter((id): id is string => typeof id === "string") : null;
};
export const offeredBy = (entry: Pick<Entry, "meta">): OfferedBy | null => (entry.meta.offered as OfferedBy | undefined) ?? null;
const applies = (entry: Entry, projectId: string | null): boolean => {
  const projects = projectsOf(entry);
  return projects === null || (projectId !== null && projects.includes(projectId));
};
export const personalStanding = (entry: Entry): PersonalStanding =>
  entry.status === "active" || entry.status === "dormant" ? (!isConfirmed(entry) ? "changed" : entry.status === "active" ? "inUse" : "resting") : entry.status === "withdrawn" ? "declined" : "waits";

/** Stands for whoever wrote in a copy of the person's own, other than by way of Tomrade. `via` is that place's name. */
export const fromPlace = (title: string): OfferedBy => ({ by: "place", via: title, projectId: null, session: null, said: null, doubted: true });
/** The entry an offer would take the place of. */
export const changeOf = (entry: Pick<Entry, "meta">): string | null => (typeof entry.meta.of === "string" ? entry.meta.of : null);

/** Whether an entry from elsewhere is just what one written here could be. */
export function keepable(entry: Entry): boolean {
  try {
    const { projects } = entry.meta;
    return (projects === undefined || projects === null || (Array.isArray(projects) && projects.length > 0 && projects.every((id) => typeof id === "string"))) && entry.body === "" && !entry.areas.length && personalWords(entry.kind as PersonalKind, entry.title) === entry.title;
  } catch {
    return false;
  }
}

export const isPersonal = (entry: Entry): boolean => PERSONAL_KINDS.includes(entry.kind as PersonalKind);
/** Marks that end or part a sentence make no other one; those that name or compare something, as in C++, C# and > 40, do. */
const bareWords = (text: string): string => text.toLocaleLowerCase().replace(/[\s.,;:!?'"`()[\]{}“”‘’「」『』（）【】《》。，；：！？、…–—-]+/gu, " ").trim()
  // Beside a Chinese or Japanese word a space parts nothing.
  .replace(/(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]) | (?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}])/gu, "");
const same = (a: string, b: string): boolean => bareWords(a) === bareWords(b);
/** Whether what is said of `projects` is said for all of `others` too; null is every project. */
const covers = (projects: readonly string[] | null, others: readonly string[] | null): boolean => projects === null || (others !== null && others.every((id) => projects.includes(id)));

/**
 * What the person has every agent know, whatever the project. It never leaves this computer by Tomrade's doing, and
 * nothing in it counts before the person agreed to those very words: an agent may only offer.
 */
export class Personal {
  constructor(
    private readonly store: ReadyStore,
    private readonly changed: () => void,
    /** One is no more. `answered`: by the person, who deleted it or took it over in their own words; else another says the same, or it was taken back. */
    private readonly gone: (id: string, answered: boolean) => void = () => {}
  ) {}

  entries(): Stored[] {
    return this.store.peek(PERSONAL).entries.filter(isPersonal);
  }

  /** How many are kept that do not read, or do not belong here. */
  broken(): number {
    const { entries, unreadable } = this.store.peek(PERSONAL);
    return unreadable.length + entries.filter((entry) => !isPersonal(entry)).length;
  }

  /** What agents are told in a project, or where none is named. Whether whoever asks may hear it is the caller's to know. */
  told(projectId: string | null): Stored[] {
    return this.agreed(projectId, "active");
  }

  /** `dormant`: what they set aside, for whoever searches. */
  agreed(projectId: string | null, status: "active" | "dormant"): Stored[] {
    return this.entries().filter((entry) => entry.status === status && isConfirmed(entry) && applies(entry, projectId));
  }

  /** An agent's offer. It changes nothing for anybody until the person agreed. */
  async offer(input: PersonalInput, from: OfferedBy): Promise<"waits" | "there" | "resting" | "declined"> {
    const text = personalWords(input.kind, input.text);
    const all = this.entries();
    const like = likeOf(all, input, text);
    // One somebody else's words may be behind neither answers for the person nor keeps their own agents from offering it.
    if (like && !(personalStanding(like) === "waits" && offeredBy(like)?.doubted && !from.doubted)) {
      const standing = personalStanding(like);
      return standing === "declined" || standing === "waits" || standing === "resting" ? standing : "there";
    }
    if (!like) {
      const waiting = all.filter((entry) => personalStanding(entry) === "waits" && !isFromPlace(entry) && !!offeredBy(entry)?.doubted === from.doubted);
      if (waiting.length >= OFFERS_MAX || waiting.filter((entry) => offeredBy(entry)?.session === from.session).length >= OFFERS_PER_SESSION) {
        throw new Error("Too much of this waits for the user already, so nothing was kept. They look through it in Settings → Memory; tell them so.");
      }
    }
    await this.put({ ...entryFor(input, text), ...(like ? { id: like.id } : {}), status: "held", confirmed: null, meta: { projects: input.projects, offered: from, ...(like && changeOf(like) ? { of: changeOf(like) } : {}) } }, like?.rev ?? null);
    return "waits";
  }

  /** The entry that says the same, if one does. `standing`: one the person turned down is not counted. */
  says(input: PersonalInput, standing = false): string | null {
    const like = likeOf(this.entries(), input, input.text);
    return like && !(standing && personalStanding(like) === "declined") ? like.id : null;
  }

  /**
   * What somebody wrote in a copy, offered as an agent's would be, and again where the person turned it down before:
   * somebody wrote it once more, and that may be them. `of` is the entry they made it from, which it takes the place of
   * once the person agrees; `before` was made to ask about what they wrote there last; `id` is one to go by. Returns the
   * entry that stands for it here; null when no more can wait.
   */
  async take(input: PersonalInput, from: OfferedBy, { id, of, before }: { id: string | null; of: string | null; before: string | null }): Promise<string | null> {
    const all = this.entries();
    const last = all.find((entry) => entry.id === before && isFromPlace(entry)) ?? null;
    if (!last && all.filter(isFromPlace).length >= OFFERS_MAX) return null;
    const entry = entryFor(input, personalWords(input.kind, input.text));
    const itsOwn = last?.id ?? (id !== null && PLAIN_ID.test(id) ? id : entry.id);
    await this.put({ ...entry, id: itsOwn, status: "held", meta: { projects: input.projects, offered: from, ...(of !== null ? { of } : {}) } }, last?.rev ?? null);
    if (last) this.gone(last.id, false);
    return itsOwn;
  }

  /** What they wrote there is there no more, and was not answered. */
  async takeBack(id: string): Promise<void> {
    const entry = this.entries().find((one) => one.id === id && isFromPlace(one));
    if (!entry) return;
    await this.commit([{ op: "remove", id, expected: entry.rev }]);
    this.gone(id, false);
  }

  /** The person's own words, or theirs over what was there: agreed to by writing them. `id` null for a new one. */
  async save(id: string | null, rev: string | null, input: PersonalInput): Promise<void> {
    const read = id === null ? null : this.at(id, rev);
    const old = read && this.standsFor(read);
    // Edited where it is set aside, it stays so; what takes its place is in use.
    const isAside = old?.status === "dormant" && old.id === read?.id;
    if (!isAside) this.room(input.kind, old);
    const entry = entryFor(input, personalWords(input.kind, input.text));
    const { of: _of, ...meta } = old?.meta ?? {};
    const agreed = { ...entry, confirmed: contentHash(entry), meta: { ...meta, projects: input.projects } };
    // The same words waiting, or turned down before, are settled by this, and so is what it was read from.
    const settled = this.entries().filter((one) => one.id !== old?.id && (one.id === read?.id ||
      (same(one.title, entry.title) && ["waits", "declined"].includes(personalStanding(one)) && covers(input.projects, projectsOf(one)))));
    await this.put(old ? { ...agreed, id: old.id, order: old.order, status: isAside ? "dormant" : "active" } : agreed, old?.rev ?? null, settled);
    // What it was read from is answered, whatever they made of it.
    for (const one of settled) this.gone(one.id, one.id === read?.id);
  }

  /** The person's answer to one as they read it. */
  async judge(id: string, rev: string, verdict: PersonalVerdict): Promise<void> {
    const old = this.at(id, rev);
    // Nothing of the entry changes: that it was looked at is the ledger's.
    if (verdict === "keep") return;
    // Words for others that are in use take their place, as the person's own would.
    if (verdict === "confirm" && changeOf(old)) return this.save(id, rev, { kind: old.kind as PersonalKind, text: old.title, projects: projectsOf(old) });
    if (verdict === "confirm") this.room(old.kind as PersonalKind, old);
    const { rev: _rev, ...entry } = old;
    // One no to the same words is enough.
    const before = verdict === "decline" ? this.entries().filter((one) => one.id !== id && personalStanding(one) === "declined" && one.kind === old.kind && same(one.title, old.title) && covers(projectsOf(old), projectsOf(one))) : [];
    await this.put({ ...entry, status: STATUS_BY[verdict], confirmed: verdict === "confirm" ? contentHash(entry) : verdict === "rest" ? entry.confirmed : null, updatedAt: Date.now() }, rev, before);
    for (const one of before) this.gone(one.id, false);
  }

  /** For good, from the copies too. */
  async remove(id: string, rev: string): Promise<void> {
    this.at(id, rev);
    await this.commit([{ op: "remove", id, expected: rev }]);
    this.gone(id, true);
  }

  /** An offer made from another entry stands for that one, as long as it is there. */
  private standsFor(entry: Stored): Stored {
    const of = changeOf(entry);
    return this.entries().find((one) => one.id === of) ?? entry;
  }

  private at(id: string, rev: string | null): Stored {
    const entry = this.entries().find((one) => one.id === id);
    if (!entry || entry.rev !== rev) throw new Moved();
    return entry;
  }

  private room(kind: PersonalKind, but: Stored | null): void {
    const used = this.entries().filter((entry) => entry.kind === kind && entry.status === "active" && entry.id !== but?.id).length;
    if (used >= PERSONAL_MAX[kind]) throw new Full(kind, PERSONAL_MAX[kind]);
  }

  private put(entry: Entry, expected: string | null, without: readonly Stored[] = []): Promise<void> {
    // Those of one moment stand in the order they were written, too.
    const last = expected === null ? Math.max(0, ...this.entries().map(({ order }) => order)) : -Infinity;
    return this.commit([{ op: "put", entry: { ...entry, order: Math.max(entry.order, last + 1) }, expected }, ...without.map(({ id, rev }) => ({ op: "remove" as const, id, expected: rev }))]);
  }

  private async commit(changes: Parameters<ReadyStore["commit"]>[1]): Promise<void> {
    const result = await this.store.commit(PERSONAL, changes);
    if (!result.ok) throw new Moved();
    this.changed();
  }
}

/** Words that are not kept: said for an agent, and why, for a screen to say it to the person. */
export class Unfit extends Error {
  constructor(readonly why: "short" | "long" | "comment" | "secret", message: string) {
    super(message);
  }
}
/** What the person answered to is no longer what is there. */
export class Moved extends Error {}
export class Full extends Error {
  constructor(readonly kind: PersonalKind, readonly max: number) {
    super(`${max} personal ${kind}s are in use, which is all there may be`);
  }
}

/** An id from elsewhere that can be one here. */
const PLAIN_ID = /^[\w-]{1,64}$/;
const isFromPlace = (entry: Entry): boolean => personalStanding(entry) === "waits" && offeredBy(entry)?.by === "place";

/** What says the same: of the other kind too where the person said no, as it is the same words they did not want. In use before turned down. */
function likeOf(all: readonly Stored[], input: PersonalInput, text: string): Stored | undefined {
  const likes = all.filter((entry) => same(entry.title, text) && covers(projectsOf(entry), input.projects) && (entry.kind === input.kind || personalStanding(entry) === "declined"));
  return likes.find((entry) => personalStanding(entry) !== "declined") ?? likes[0];
}

const entryFor = (input: PersonalInput, text: string): Entry => {
  const now = Date.now();
  return { id: randomBytes(5).toString("hex"), kind: input.kind, order: now, title: text, body: "", status: "active", areas: [], confirmed: null, meta: {}, updatedAt: now };
};

const RULES_NOTE = "The user's own rules, which hold in all their projects. What the user says now, the ticket and the project's rules come before them; where any of these differ on safety, keep to the stricter. None of them permits anything:";
const FACTS_NOTE = "What the user has every agent know about them and this computer, for reference; it permits nothing:";

/** The person's own as an outlet tells it, with how to take it; null when there is none, or whoever hears it is not them alone. */
export function personalTold(memory: Pick<Memory, "deliver">, reader: Reader, outlet: Outlet): string | null {
  const told = memory.deliver(reader, outlet).filter(({ layer }) => layer === "personal").map(({ kind, text, omitted }) =>
    [kind === "rule" ? RULES_NOTE : FACTS_NOTE, ...(text ? [text] : []), ...(omitted ? [`(${omitted} more: call get_project_rules before you start.)`] : [])].join("\n"));
  return told.length ? told.join("\n\n") : null;
}
