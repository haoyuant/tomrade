import { randomUUID } from "node:crypto";
import { hasSecret, languageTag, type UndoRunResult } from "@tomradex/domain";
import { errorMessage, localeOf } from "@tomradex/contracts";
import type { Context } from "cordis";
import { DECISIONS_DIR, fileOf, newNote, nextNumber, noteEntry, withStatus, type DecisionInput, type DecisionStatus } from "./decisions.js";
import { contentHash, inOrder, isConfirmed, revOf, stored } from "./entry.js";
import { noteName, type Folder } from "./folder.js";
import type { Ledger, Origin, Waiting, Whose, Written } from "./ledger.js";
import { RULES_FILE, rulesEdited, rulesText, tidy, titleOf } from "./rules.js";
import { hashOf } from "./split.js";
import type { TableStore, Taken } from "./tables.js";
import type { Change, Entry, Loaded, Stored } from "./types.js";
import { MEMORY_WORDS } from "./words.js";

/** Past this a project's rules are refused, and a longer file made by hand is cut: every run reads them. */
export const RULES_MAX_CHARS = 8000;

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
  /** Left out: it does not read, or nothing the person agreed to is known of it here. */
  omitted: number;
  unread: boolean;
}

/**
 * All that is done with entries, whoever asks: read, written, agreed to, taken back. What only the person may do is here
 * and not on `ctx.memory`, which any plugin can reach.
 */
export class Keeper {
  constructor(
    private readonly ctx: Context,
    private readonly store: TableStore,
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
    let agreed: Map<string, Entry> | null = null;
    let omitted = unreadable.length;
    const told = entries.filter((entry) => entry.kind === "rule" && entry.status === "active").flatMap((entry): Entry[] => {
      if (isConfirmed(entry)) return [entry];
      const last = (agreed ??= this.ledger.agreed(projectId)).get(entry.id);
      if (last) return [last];
      omitted++;
      return [];
    });
    return { text: rulesText(told), omitted, unread: unread.includes(RULES_FILE) };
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
  private commit(projectId: string, changes: Change[], label: string, origin: Origin | null): Promise<void> {
    if (!changes.length) return Promise.resolve();
    const before = new Map(this.now(projectId).entries.map(({ rev: _rev, ...entry }) => [entry.id, entry]));
    const done = changes.map((change) => ({ before: before.get(change.op === "put" ? change.entry.id : change.id) ?? null, after: change.op === "put" ? change.entry : null }));
    // What is there already, or comes back, may have one; only new words are refused.
    if (origin && done.some(({ before: was, after }) => after && hasSecret(after.body) && !(was && hasSecret(was.body)))) throw new Error(this.words()("secret"));
    const written = this.store.commit({ layer: "project", projectId }, changes);
    return written.then(async (result) => {
      if (!result.ok) throw new Error(`Changed by somebody else meanwhile; read it again: ${result.stale.map(({ id, now }) => now?.title ?? id).join("; ")}`);
      this.ledger.transaction(() => {
        for (const { before: was, after } of done) {
          if (after?.kind === "rule" && isConfirmed(after)) this.ledger.agree(projectId, after);
          else if (was && !after) this.ledger.forgetAgreed(projectId, was.id);
        }
        if (origin) this.ledger.write({ projectId, at: Date.now(), label, origin, changes: done });
      });
      this.changed(projectId);
      await this.ctx.get("storage")?.wrote?.(projectId);
    });
  }

  /** The rule that says the same already. */
  sameRule(projectId: string, line: string): Stored | null {
    const said = titleOf(line);
    return this.inForce(projectId).find((entry) => entry.title === said && !entry.body.includes("\n")) ?? null;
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
    const entry = this.ruleFrom(projectId, line);
    await this.commit(projectId, [{ op: "put", entry, expected: null }], entry.title, origin);
    return stored(entry);
  }

  /** The rules as the person left them in the editor, which began from `seen`. */
  async editRules(projectId: string, text: string, origin: Origin, seen?: string): Promise<void> {
    await this.ready(projectId, "rules");
    const there = this.inForce(projectId);
    if (seen !== undefined && tidy(seen) !== rulesText(there)) throw new Error(this.words()("rulesMoved"));
    if (tidy(text).length > RULES_MAX_CHARS) throw new Error(this.words()("rulesTooLong", { max: RULES_MAX_CHARS }));
    const changes = rulesEdited(there, text, randomUUID, Date.now());
    const touched = new Set(changes.map((change) => (change.op === "put" ? change.entry.id : change.id)));
    // Saved as it stands, it is agreed to as it stands.
    const agreed = there.filter((rule) => !touched.has(rule.id) && !isConfirmed(rule)).map((rule) => this.agreedTo(rule));
    await this.commit(projectId, [...changes, ...agreed], this.words()("rules"), origin);
  }

  private agreedTo({ rev, ...entry }: Stored): Change {
    return { op: "put", entry: { ...entry, confirmed: contentHash(entry), updatedAt: Date.now() }, expected: rev };
  }

  /** `agreed`: with the person's word, which it is not told in force without. */
  async addDecision(projectId: string, input: DecisionInput, agreed: boolean, origin: Origin): Promise<Stored> {
    await this.ready(projectId, "decisions");
    const { name, text } = newNote({ ...input, status: agreed ? input.status : "proposed" }, this.noteNames(projectId), new Date());
    const entry = this.decision(name, text, agreed);
    await this.commit(projectId, [{ op: "put", entry, expected: null }, ...(agreed && input.supersedes ? this.superseding(projectId, input.supersedes) : [])], entry.title, origin);
    return stored(entry);
  }

  /** Files that are no entries have their number all the same. */
  private noteNames(projectId: string): string[] {
    const { files, unread } = this.folder.found(projectId);
    return [...[...files.keys(), ...unread].map(noteName), ...this.decisions(projectId).map(fileOf)];
  }

  private decision(name: string, text: string, agreed: boolean, id: string = randomUUID()): Entry {
    if (hasSecret(text)) throw new Error(this.words()("secret"));
    let entry: Entry;
    try {
      entry = noteEntry(id, name, text, Date.now());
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

  private wait(projectId: string, why: "ask" | "held", entry: Entry, supersedes: string | null, origin: Origin): void {
    // The same words again are the same question.
    const id = hashOf(JSON.stringify([projectId, entry.kind, entry.kind === "rule" ? entry.body : entry.title]));
    if (this.ledger.wait({ id, projectId, why, about: entry.kind, text: entry.body, entry, supersedes, origin, at: Date.now() })) this.changed(projectId);
  }

  waitWithRule(projectId: string, why: "ask" | "held", line: string, origin: Origin): void {
    this.wait(projectId, why, this.ruleFrom(projectId, line), null, origin);
  }

  waitWithDecision(projectId: string, input: DecisionInput, origin: Origin): void {
    const { name, text } = newNote({ ...input, status: "proposed" }, this.noteNames(projectId), new Date());
    this.wait(projectId, "held", this.decision(name, text, false), input.supersedes ?? null, origin);
  }

  /** What another machine's change to the same entry was taken over; the person may take it back up. */
  lost(projectId: string, entry: Entry): void {
    if (this.ledger.wait({ id: hashOf(JSON.stringify([projectId, "contested", revOf(entry)])), projectId, why: "contested", about: entry.kind, text: entry.body, entry, supersedes: null, origin: null, at: Date.now() })) this.changed(projectId);
  }

  /** The person's answer to something that waits; `yes` takes it as it was shown. */
  async settle(projectId: string, id: string, yes: boolean): Promise<void> {
    const item = this.ledger.oneWaiting(projectId, id);
    if (!item) return this.confirm(projectId, id, yes);
    if (yes) await (item.why === "outside" ? this.takeFile(projectId, item) : this.takeUp(projectId, item));
    if (item.why === "outside") this.folder.settled(projectId, { path: item.about, text: item.text });
    this.ledger.settle(projectId, id);
    this.changed(projectId);
    await this.ctx.get("storage")?.wrote?.(projectId);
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

  private async takeFile(projectId: string, { about, text }: Waiting): Promise<void> {
    const origin: Origin = { ...PERSON, via: "file" };
    if (about === RULES_FILE) return this.editRules(projectId, text ?? "", origin);
    const old = this.decisions(projectId).find((entry) => fileOf(entry) === noteName(about)) ?? null;
    if (text === null) return old ? this.commit(projectId, [{ op: "remove", id: old.id, expected: old.rev }], old.title, origin) : undefined;
    const entry = this.decision(noteName(about), text, true, old?.id);
    return this.commit(projectId, [{ op: "put", entry, expected: old?.rev ?? null }], entry.title, origin);
  }

  private async confirm(projectId: string, id: string, yes: boolean): Promise<void> {
    const entry = this.unconfirmed(projectId).find((other) => other.id === id);
    if (!entry) throw new Error(this.words()("gone"));
    const drop: Change = { op: "remove", id, expected: entry.rev };
    if (entry.kind === "decision") {
      const supersedes = /^supersedes: *["']?(\d{4})\b/m.exec(entry.body)?.[1];
      return this.commit(projectId, yes ? [this.standing(entry, "accepted"), ...(supersedes ? this.superseding(projectId, supersedes) : [])] : [drop], entry.title, PERSON);
    }
    const last = this.ledger.agreed(projectId).get(id);
    const back: Change = last ? { op: "put", entry: { ...last, order: entry.order, updatedAt: Date.now() }, expected: entry.rev } : drop;
    return this.commit(projectId, [yes ? this.agreedTo(entry) : back], entry.title, PERSON);
  }

  // ── taking back ────────────────────────────────────────────────────────────

  /** One write reversed, or done `again`; throws where something in it is no longer as that left it. */
  revert(row: Written, again = false): Promise<void> {
    const now = new Map(this.now(row.projectId).entries.map((entry) => [entry.id, entry]));
    const changes = row.changes.map(({ before, after }): Change => {
      const [from, to] = again ? [before, after] : [after, before];
      const there = now.get((before ?? after)!.id) ?? null;
      if (!sameEntry(there, from)) throw new Error(this.words()("movedOn"));
      return to ? { op: "put", entry: { ...to, updatedAt: Date.now() }, expected: there?.rev ?? null } : { op: "remove", id: there!.id, expected: there!.rev };
    });
    const written = this.commit(row.projectId, changes, row.label, null);
    this.ledger.undone(row.seq, again ? null : Date.now());
    return written;
  }

  /** All that a run or a conversation recorded, newest first; what was changed since stays, and is named. */
  takeBack(projectId: string, whose: Whose): UndoRunResult {
    const result: UndoRunResult = { reverted: this.ledger.unwait(projectId, whose), kept: [] };
    for (const row of this.ledger.of(projectId, whose)) {
      try {
        this.revert(row).catch((error) => this.ctx.logger.warn(`memory: “${row.label}” not taken back everywhere: ${errorMessage(error)}`));
        result.reverted++;
      } catch (error) {
        result.kept.push({ entity: "memory", entityId: String(row.seq), label: row.label, reason: errorMessage(error) });
      }
    }
    if (result.reverted) this.changed(projectId);
    return result;
  }
}

const sameEntry = (a: Entry | null, b: Entry | null): boolean => (a && b ? revOf({ ...a, updatedAt: 0 }) === revOf({ ...b, updatedAt: 0 }) : a === b);
