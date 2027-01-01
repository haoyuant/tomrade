import { randomUUID } from "node:crypto";
import { hasMarkers, hasSecret, languageTag, type UndoRunResult } from "@tomradex/domain";
import { errorMessage, localeOf } from "@tomradex/contracts";
import type { Context } from "cordis";
import { DECISIONS_DIR, decisionOf, fileOf, newNote, nextNumber, noteEntry, supersededBy, withStatus, type DecisionInput, type DecisionStatus } from "./decisions.js";
import { contentHash, inOrder, isConfirmed, revOf, stored } from "./entry.js";
import { noteName, type Folder } from "./folder.js";
import type { Ledger, Origin, Waiting, Whose, Written } from "./ledger.js";
import { RULES_FILE, rulesEdited, rulesMerged, rulesText, tidy, titleOf } from "./rules.js";
import { hashOf } from "./split.js";
import type { Taken } from "./tables.js";
import { oneLine, visible } from "./text.js";
import type { Change, Entry, Loaded, Problem, ReadyStore, Stored } from "./types.js";
import { MEMORY_WORDS } from "./words.js";

/** Past this a project's rules are refused, and a longer file made by hand is cut: every run reads them. */
export const RULES_MAX_CHARS = 8000;
/** Past this many of one conversation's, no more wait: a person reads them one by one. */
const WAITING_MAX = 10;
/** And of all of them together: whoever opens one conversation after another gets no further. */
const PROPOSALS_MAX = 50;
const HISTORY = 500;

/** The person themselves, on a screen of Tomrade's. */
export const PERSON: Origin = { by: "human", via: "settings", runId: null, session: null, said: null };

/** What is known of a project's memory now. */
export interface Known extends Loaded {
  /** Files from before there were entries that are there and cannot be read: what they say is not known, and not nothing. */
  unread: string[];
}

/** The rules as they are told: each in the words the person last agreed to. */
export interface RulesNow {
  text: string;
  /** Left out, as nothing the person agreed to is known of it here. */
  omitted: number;
  /** Some of them, or all, cannot be read: what is told may not be all there is. */
  unread: boolean;
}

/**
 * All that is done with entries, whoever asks: read, written, agreed to, taken back. What only the person may do is here
 * and not on `ctx.memory`, which any plugin can reach.
 */
export class Keeper {
  constructor(
    private readonly ctx: Context,
    private readonly store: ReadyStore,
    private readonly folder: Folder,
    readonly ledger: Ledger,
    private readonly changed: (projectId: string) => void
  ) {}

  words() {
    return MEMORY_WORDS(languageTag(localeOf(this.ctx)));
  }

  // ── reading ────────────────────────────────────────────────────────────────

  /** The store's entries and, until they are taken in, what the files from before hold. */
  now(projectId: string): Known {
    const { entries, unreadable } = this.store.peek({ layer: "project", projectId });
    const untaken = this.folder.untaken(projectId);
    if (!untaken.length) return { entries, unreadable, unread: [] };
    const have = new Set(entries.map((entry) => entry.id));
    return {
      entries: inOrder([...entries, ...untaken.flatMap((part) => part.entries).filter((entry) => !have.has(entry.id)).map(stored)]),
      unreadable,
      unread: untaken.flatMap((part) => part.blocked ?? [])
    };
  }

  private kind(projectId: string, kind: Entry["kind"]): Stored[] {
    return this.now(projectId).entries.filter((entry) => entry.kind === kind);
  }

  private inForce(projectId: string): Stored[] {
    return this.kind(projectId, "rule").filter((entry) => entry.status === "active");
  }

  rules(projectId: string): RulesNow {
    const { entries, unreadable, unread } = this.now(projectId);
    let known: Map<string, Entry> | null = null;
    const agreed = (id: string) => (known ??= this.ledger.agreed(projectId)).get(id);
    let omitted = 0;
    let unclear = unread.includes(RULES_FILE);
    const told = entries.filter((entry) => entry.kind === "rule" && entry.status === "active").flatMap((entry): Entry[] => {
      if (isConfirmed(entry)) return [entry];
      const last = agreed(entry.id);
      if (!last) omitted++;
      return last ? [last] : [];
    });
    for (const row of unreadable.filter(({ kind }) => kind === "rule")) {
      const last = agreed(row.at);
      if (last) told.push(last);
      else unclear = true;
    }
    return { text: rulesText(inOrder(told)), omitted, unread: unclear };
  }

  /** As the person edits them: what is there, agreed to or not. */
  rulesAsWritten(projectId: string): string {
    return rulesText(this.inForce(projectId));
  }

  decisions(projectId: string): Stored[] {
    return this.kind(projectId, "decision");
  }

  /** Told as not agreed on yet, or, a rule, changed without the person and told as it was. */
  unconfirmed(projectId: string): Stored[] {
    return this.now(projectId).entries.filter((entry) => (entry.kind === "rule" ? entry.status === "active" && !isConfirmed(entry) : entry.status === "proposed"));
  }

  /** Keeps the words of every rule that is agreed to, to have them should somebody change them. */
  keepAgreed(projectId: string): void {
    this.ledger.transaction(() => {
      for (const rule of this.inForce(projectId)) {
        const { rev: _rev, ...entry } = rule;
        if (isConfirmed(entry)) this.ledger.agree(projectId, entry);
      }
    });
  }

  // ── writing ────────────────────────────────────────────────────────────────

  /** What was there before there were entries comes first, and before that what the folder brings: another machine may have taken it in. */
  private async ready(projectId: string, what: Taken): Promise<void> {
    if (!this.folder.untaken(projectId).length) return;
    // Offline, or the folder does not read just now: what is here is taken in all the same.
    await this.ctx.get("storage")?.refresh?.(projectId).catch(() => {});
    this.folder.take(projectId);
    const file = what === "rules" ? RULES_FILE : DECISIONS_DIR;
    if (this.now(projectId).unread.includes(file)) throw new Error(this.words()("unread", { file }));
  }

  /** Written before it returns, whatever is still to follow: an undo of a run cannot wait. Without an `origin` the history is not told. */
  private async commit(projectId: string, changes: Change[], label: string, origin: Origin | null, agreedBefore: readonly Entry[] = []): Promise<void> {
    if (!changes.length) return;
    const agreed = this.ledger.agreed(projectId);
    const before = new Map(this.now(projectId).entries.map(({ rev: _rev, ...entry }) => [entry.id, entry]));
    const done = changes.map((change) => {
      const id = change.op === "put" ? change.entry.id : change.id;
      const [was, words] = [before.get(id) ?? null, agreed.get(id)];
      return { before: was, after: change.op === "put" ? change.entry : null, ...(was && !isConfirmed(was) && words ? { agreed: words } : {}) };
    });
    // What is there already, or comes back, may have one; only new words are refused.
    if (origin && done.some(({ before: was, after }) => after && newSecret(after.body, was?.body))) throw new Error(this.words()("secret"));
    const result = await this.store.commit({ layer: "project", projectId }, changes);
    if (!result.ok) throw new Error(`Changed by somebody else meanwhile; read it again: ${result.stale.map(({ id, now }) => now?.title ?? id).join("; ")}`);
    this.ledger.transaction(() => {
      for (const { before: was, after } of done) {
        if (after?.kind === "rule" && isConfirmed(after)) this.ledger.agree(projectId, after);
        else if (was && !after) this.ledger.forgetAgreed(projectId, was.id);
      }
      for (const entry of agreedBefore) this.ledger.agree(projectId, entry);
      if (origin) this.ledger.write({ projectId, at: Date.now(), label, origin, changes: done });
    });
    this.changed(projectId);
    this.goOut(projectId);
  }

  /** To the project's files, in storage's own time: it may be busy with the network, and what was written holds already. */
  private goOut(projectId: string): void {
    const storage = this.ctx.get("storage");
    void (async () => storage?.wrote?.(projectId))().catch((error: unknown) => this.ctx.logger.warn(`memory: the files of ${projectId} were not written: ${errorMessage(error)}`));
  }

  /** The rule that says the same already, agreed to or not. */
  private likeRule(projectId: string, line: string): Stored[] {
    const said = wordsOf(line);
    return this.inForce(projectId).filter((entry) => wordsOf(entry.body) === said);
  }

  /** The rule in force that says the same. */
  sameRule(projectId: string, line: string): Stored | null {
    return this.likeRule(projectId, line).find(isConfirmed) ?? null;
  }

  /** The rule a line would be; throws where it cannot be one, so that nobody is asked for nothing. */
  ruleFrom(projectId: string, line: string): Entry {
    const body = `- ${line}`;
    if (hasSecret(body)) throw new Error(this.words()("secret"));
    const order = Math.floor(Math.max(0, ...this.kind(projectId, "rule").map((rule) => rule.order))) + 1;
    const entry: Entry = { id: randomUUID(), kind: "rule", order, title: titleOf(body), body, status: "active", areas: [], confirmed: null, meta: { lead: "\n" }, updatedAt: Date.now() };
    if (rulesText([...this.inForce(projectId), entry]).length > RULES_MAX_CHARS) throw new Error(this.words()("rulesTooLong", { max: RULES_MAX_CHARS }));
    return { ...entry, confirmed: contentHash(entry) };
  }

  async addRule(projectId: string, line: string, origin: Origin): Promise<Stored> {
    await this.ready(projectId, "rules");
    const [there] = this.likeRule(projectId, line);
    const change = there ? this.agreedTo(there) : { op: "put" as const, entry: this.ruleFrom(projectId, line), expected: null };
    await this.commit(projectId, [change], change.entry.title, origin);
    return stored(change.entry);
  }

  /** The rules as the person left them in the editor, which began from `seen`. */
  editRules(projectId: string, written: string, origin: Origin, seen?: string): Promise<void> {
    return this.saveRules(projectId, written, origin, { seen, whole: true });
  }

  /** `whole`: the person had all of it before them, and not only what is changed. */
  private async saveRules(projectId: string, written: string, origin: Origin, { seen, whole }: { seen?: string | undefined; whole: boolean }): Promise<void> {
    await this.ready(projectId, "rules");
    const there = this.inForce(projectId);
    if (seen !== undefined && tidy(seen) !== tidy(rulesText(there))) throw new Error(this.words()("rulesMoved"));
    const text = visible(written);
    if (hasMarkers(text)) throw new Error(this.words()("markers"));
    if (tidy(text).length > RULES_MAX_CHARS) throw new Error(this.words()("rulesTooLong", { max: RULES_MAX_CHARS }));
    const changes = rulesEdited(there, text, randomUUID, Date.now());
    const touched = new Set(changes.map((change) => (change.op === "put" ? change.entry.id : change.id)));
    // Saved as it stands, it is agreed to as it stands.
    const agreed = !whole ? [] : there.filter((rule) => !touched.has(rule.id) && !isConfirmed(rule)).map((rule) => this.agreedTo(rule));
    const saved = !whole ? changes : changes.map((change) => (change.op === "put" ? { ...change, entry: { ...change.entry, confirmed: contentHash(change.entry) } } : change));
    await this.commit(projectId, [...saved, ...agreed], this.words()("rules"), origin);
  }

  private agreedTo({ rev, ...entry }: Stored): Extract<Change, { op: "put" }> {
    return { op: "put", entry: { ...entry, confirmed: contentHash(entry), updatedAt: Date.now() }, expected: rev };
  }

  /** `agreed`: with the person's word, which it is not told in force without. */
  async addDecision(projectId: string, input: DecisionInput, agreed: boolean, origin: Origin): Promise<Stored> {
    await this.ready(projectId, "decisions");
    if (!agreed) this.roomForProposal(projectId, origin.session);
    const { name, text } = newNote({ ...input, status: agreed ? input.status : "proposed" }, this.noteNames(projectId), new Date());
    const entry = this.decision(name, text, agreed);
    await this.commit(projectId, [{ op: "put", entry, expected: null }, ...(agreed && input.supersedes ? this.superseding(projectId, input.supersedes) : [])], entry.title, origin);
    return stored(entry);
  }

  /** Proposals are told, marked as that: one conversation does not crowd out the others'. */
  private roomForProposal(projectId: string, session: string | null): void {
    const open = new Set(this.unconfirmed(projectId).filter((entry) => entry.kind === "decision").map((entry) => entry.id));
    if (open.size >= PROPOSALS_MAX) throw new Error("Too many proposed decisions are still open. Have the user look at those in Project settings → Rules before you record another.");
    const theirs = this.ledger.history(projectId, HISTORY).filter((row) => row.undoneAt === null && row.origin.session === session && row.changes.some(({ before, after }) => !before && after && open.has(after.id)));
    if (theirs.length >= WAITING_MAX) throw new Error(`${WAITING_MAX} decisions this conversation proposed are still open. Have the user look at those in Project settings → Rules before you record another.`);
  }

  /** Files that are no entries have their number all the same. */
  private noteNames(projectId: string): string[] {
    const { files, unread } = this.folder.found(projectId);
    return [...[...files.keys(), ...unread].map(noteName), ...[...this.folder.files(projectId).keys()].filter((rel) => rel !== RULES_FILE).map(noteName)];
  }

  private decision(name: string, written: string, agreed: boolean, old?: Entry | null): Entry {
    const text = visible(written);
    if (hasMarkers(text)) throw new Error(this.words()("markers"));
    if (newSecret(text, old?.body)) throw new Error(this.words()("secret"));
    let entry: Entry;
    try {
      entry = noteEntry(old?.id ?? randomUUID(), name, text, Date.now());
    } catch (error) {
      throw new Error(this.words()("noteUnreadable", { file: name, why: errorMessage(error) }));
    }
    return agreed ? { ...entry, confirmed: contentHash(entry) } : entry;
  }

  private standing({ rev, ...entry }: Stored, status: DecisionStatus): Change {
    const next = withStatus(entry, status, Date.now());
    return { op: "put", entry: { ...next, confirmed: contentHash(next) }, expected: rev };
  }

  private superseding(projectId: string, number: string): Change[] {
    const old = this.decisions(projectId).find((entry) => entry.meta.number === number);
    return old && old.status !== "superseded" ? [this.standing(old, "superseded")] : [];
  }

  // ── what waits for the person ──────────────────────────────────────────────

  /** `said`: all of what it says, so that the same words again are the same question. */
  private wait(projectId: string, why: "ask" | "held", entry: Entry, said: unknown, supersedes: string | null, origin: Origin): void {
    const id = hashOf(JSON.stringify([projectId, entry.kind, said]));
    if (!this.ledger.oneWaiting(projectId, id) && this.ledger.waitingOf(projectId, origin.session) >= WAITING_MAX) {
      throw new Error(`${WAITING_MAX} proposals from this conversation already wait for the user in Project settings → Rules. Tell them so, and propose no more until they have looked at those.`);
    }
    if (!this.ledger.oneWaiting(projectId, id) && this.ledger.proposals(projectId) >= PROPOSALS_MAX) {
      throw new Error("Too many proposals wait for the user in Project settings → Rules. Tell them so, and propose no more until they have looked at those.");
    }
    if (this.ledger.wait({ id, projectId, why, about: entry.kind, text: entry.body, was: null, of: null, entry, supersedes, origin, at: Date.now() })) this.changed(projectId);
  }

  waitWithRule(projectId: string, why: "ask" | "held", line: string, origin: Origin): void {
    const entry = this.ruleFrom(projectId, line);
    this.wait(projectId, why, entry, entry.body, null, origin);
  }

  waitWithDecision(projectId: string, input: DecisionInput, origin: Origin): void {
    const { name, text } = newNote({ ...input, status: "proposed" }, this.noteNames(projectId), new Date());
    this.wait(projectId, "held", this.decision(name, text, false), input, input.supersedes ?? null, origin);
  }

  /** What another machine's change to the same entry was taken over; the person may take it back up. */
  lost(projectId: string, entry: Entry): void {
    if (this.ledger.wait({ id: hashOf(JSON.stringify([projectId, "contested", revOf(entry)])), projectId, why: "contested", about: entry.kind, text: entry.body, was: null, of: null, entry, supersedes: null, origin: null, at: Date.now() })) this.changed(projectId);
  }

  /** The person's answer to something that waits; `yes` takes it as it was shown. */
  async settle(projectId: string, id: string, yes: boolean): Promise<void> {
    const item = this.ledger.oneWaiting(projectId, id);
    if (!item) return this.confirm(projectId, id, yes);
    if (yes) await (item.why === "outside" ? this.takeFile(projectId, item) : this.takeUp(projectId, item));
    if (item.why === "outside") this.folder.settled(projectId, { path: item.about, text: item.text, was: item.was }, yes);
    this.ledger.settle(projectId, id);
    this.changed(projectId);
    this.goOut(projectId);
  }

  private async takeUp(projectId: string, { why, entry, supersedes, origin: from }: Waiting): Promise<void> {
    const origin: Origin = { ...PERSON, via: from?.via ?? PERSON.via };
    if (!entry) return;
    if (why === "contested") {
      const now = this.now(projectId).entries.find((other) => other.id === entry.id);
      return this.commit(projectId, [{ op: "put", entry: { ...entry, updatedAt: Date.now() }, expected: now?.rev ?? null }], entry.title, origin);
    }
    if (entry.kind === "rule") {
      if (!this.sameRule(projectId, entry.body)) await this.addRule(projectId, entry.body.replace(/^- /, ""), origin);
      return;
    }
    await this.ready(projectId, "decisions");
    // Numbered now: others may have come since.
    const name = fileOf(entry).replace(/^\d{4}/, nextNumber(this.noteNames(projectId)));
    const agreed = this.decision(name, withStatus(entry, "accepted", 0).body, true);
    return this.commit(projectId, [{ op: "put", entry: agreed, expected: null }, ...(supersedes ? this.superseding(projectId, supersedes) : [])], agreed.title, origin);
  }

  /** The rules as they will be once a changed file is taken over: its own difference, on what holds by now. */
  rulesWith(projectId: string, { text, was }: Pick<Waiting, "text" | "was">): string {
    // Too long to be taken over at all, it is shown as it is.
    return tidy(text ?? "").length > RULES_MAX_CHARS ? text! : rulesMerged(was ?? "", text ?? "", this.rulesAsWritten(projectId));
  }

  /** The decision a changed file was, if there is one. */
  changedBy(projectId: string, { of }: Pick<Waiting, "of">): Stored | null {
    return (of && this.decisions(projectId).find((entry) => entry.id === of)) || null;
  }

  private async takeFile(projectId: string, item: Waiting): Promise<void> {
    const { about, text, was } = item;
    const origin: Origin = { ...PERSON, via: "file" };
    if (text !== null && hasMarkers(text)) throw new Error(this.words()("markers"));
    if (about === RULES_FILE) return this.saveRules(projectId, this.rulesWith(projectId, { text, was }), origin, { whole: false });
    await this.ready(projectId, "decisions");
    const old = this.changedBy(projectId, item);
    if (text === null) return old ? this.commit(projectId, [{ op: "remove", id: old.id, expected: old.rev }], old.title, origin) : undefined;
    const entry = this.withStanding(this.decision(noteName(about), text, true, old), old, was);
    return this.commit(projectId, [{ op: "put", entry, expected: old?.rev ?? null }], entry.title, origin);
  }

  /** An edit that left the standing of a note alone does not undo what became of it since. */
  private withStanding(entry: Entry, old: Entry | null, was: string | null): Entry {
    if (!old || was === null) return entry;
    let before: Entry["status"];
    try {
      before = noteEntry(old.id, fileOf(old), was, 0).status;
    } catch {
      return entry;
    }
    if (entry.status !== before || old.status === before) return entry;
    const next = withStatus(entry, decisionOf(old).status, entry.updatedAt);
    return { ...next, confirmed: contentHash(next) };
  }

  private async confirm(projectId: string, id: string, yes: boolean): Promise<void> {
    const entry = this.unconfirmed(projectId).find((other) => other.id === id);
    if (!entry) throw new Error(this.words()("gone"));
    const drop: Change = { op: "remove", id, expected: entry.rev };
    if (entry.kind === "decision") {
      const supersedes = supersededBy(entry.body);
      return this.commit(projectId, yes ? [this.standing(entry, "accepted"), ...(supersedes ? this.superseding(projectId, supersedes) : [])] : [drop], entry.title, PERSON);
    }
    const last = this.ledger.agreed(projectId).get(id);
    const back: Change = last ? { op: "put", entry: { ...last, order: entry.order, updatedAt: Date.now() }, expected: entry.rev } : drop;
    return this.commit(projectId, [yes ? this.agreedTo(entry) : back], entry.title, PERSON);
  }

  // ── taking back ────────────────────────────────────────────────────────────

  /** One write reversed, or done `again`; throws where something in it is no longer as that left it. */
  async revert(row: Written, again = false): Promise<void> {
    const now = new Map(this.now(row.projectId).entries.map((entry) => [entry.id, entry]));
    const changes = row.changes.map(({ before, after }): Change => {
      const [from, to] = again ? [before, after] : [after, before];
      const there = now.get((before ?? after)!.id) ?? null;
      if (!sameEntry(there, from)) throw new Error(this.words()("movedOn"));
      return to ? { op: "put", entry: { ...to, updatedAt: Date.now() }, expected: there?.rev ?? null } : { op: "remove", id: there!.id, expected: there!.rev };
    });
    await this.commit(row.projectId, changes, row.label, null, again ? [] : row.changes.flatMap(({ agreed }) => agreed ?? []));
    this.ledger.undone(row.seq, again ? null : Date.now());
  }

  /** Rules and decisions that do not read are gone for good: there is nothing of them history could bring back. */
  async dropBroken(projectId: string, seen: string): Promise<void> {
    if (seen !== this.brokenSeen(projectId)) throw new Error(this.words()("reviewMoved"));
    const drop = this.broken(projectId).flatMap(({ at, rev }): Change[] => (rev ? [{ op: "remove", id: at, expected: rev }] : []));
    await this.commit(projectId, drop, "", null);
  }

  /** Names what does not read, as the person has it before them. */
  brokenSeen(projectId: string): string {
    return hashOf(JSON.stringify(this.broken(projectId).map(({ at, rev }) => [at, rev]).sort()));
  }

  broken(projectId: string): Problem[] {
    return this.now(projectId).unreadable.filter(({ kind }) => kind === "rule" || kind === "decision");
  }

  /** All that a run or a conversation recorded, newest first; what was changed since stays, and is named. */
  async takeBack(projectId: string, whose: Whose): Promise<UndoRunResult> {
    const result: UndoRunResult = { reverted: this.ledger.unwait(projectId, whose), kept: [] };
    for (const row of this.ledger.of(projectId, whose)) {
      try {
        await this.revert(row);
        result.reverted++;
      } catch (error) {
        result.kept.push({ entity: "memory", entityId: String(row.seq), label: row.label, reason: errorMessage(error) });
      }
    }
    if (result.reverted) this.changed(projectId);
    return result;
  }
}

/** What a rule says, however it is marked and spaced. */
const wordsOf = (body: string): string => oneLine(body).replace(/^(?:[-*+]|\d{1,9}[.)])\s+/, "");

/** Whether there is a key in it that was not there before. */
function newSecret(text: string, was = ""): boolean {
  if (!hasSecret(text)) return false;
  const had = new Set(was.split("\n"));
  return !hasSecret(was) || hasSecret(text.split("\n").filter((line) => !had.has(line)).join("\n"));
}

const sameEntry = (a: Entry | null, b: Entry | null): boolean => (a && b ? revOf({ ...a, updatedAt: 0 }) === revOf({ ...b, updatedAt: 0 }) : a === b);
