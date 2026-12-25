import { AHEAD, type DigestReading, type Fact } from "./facts.js";
import { DIGEST_WORDS, type DigestWords } from "./words.js";

/** A digest as a person reads it on a phone: plain text, no markup. */
export interface DigestMessage {
  /** Says when the facts were read, and how many things it tells. */
  title: string;
  body: string;
  /** Lines the message holds of what happened or needs the person. */
  count: number;
  /** Lines and facts that did not fit. */
  leftOut: number;
}

export interface RenderProject {
  name: string;
  reading: DigestReading;
  /** A ticket's place among others: lines of a section follow priority, then rank. */
  order?(itemId: string): { priority: number; rank: number } | null;
}

export interface RenderOptions {
  locale?: string;
  /** The person's time zone; the machine's when left out. */
  timeZone?: string;
  /** Whole lines are dropped past this, least urgent first. */
  maxChars?: number;
  /** Tickets ready to start, named last: where the message is sent they may come with a way to start them. */
  ready?: { key: string; title: string }[];
}

/** Most urgent first: the order they are read in, and the reverse of the order lines are dropped in. */
const SECTIONS = ["needsYou", "failed", "done", "unblocked", "stale", "other", "ahead"] as const;
type Section = (typeof SECTIONS)[number];
const TITLE: Record<Section, "sectionNeedsYou" | "sectionFailed" | "sectionDone" | "sectionUnblocked" | "sectionStale" | "sectionOther" | "sectionAhead"> = {
  needsYou: "sectionNeedsYou", failed: "sectionFailed", done: "sectionDone", unblocked: "sectionUnblocked", stale: "sectionStale", other: "sectionOther", ahead: "sectionAhead"
};
const STATUSES = ["backlog", "todo", "doing", "verifying", "done", "cancelled"] as const;
/** What fits one chat message everywhere Tomrade sends to. */
const MAX_CHARS = 3500;

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const keysOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

/**
 * Facts as fixed sentences, with no model. News only, plus whatever still needs the person, so that list is whole
 * every time, and what is ahead; null when nothing is news. What it reads of each section's `data`:
 *
 *   needs-you  kind (question | permission | waiting | stuck | suspect | review), who, text; `at` is since when
 *   failed     state (error | lost), summary
 *   moved      from, to
 *   checks     state (passed)
 *   merged     nothing: the ticket is enough
 *   unblocked  blockers: the keys that landed
 *   stale      status, idleDays
 *   created    nothing
 *   inbox      count
 *   ahead      kind (wakeup | queued); a wake-up: conversation, text, and `at` or key and status; queued: blockers
 *
 * A fact of any other section is named by its ticket and its `text`.
 */
export function renderDigest(projects: RenderProject[], opts: RenderOptions = {}): DigestMessage | null {
  if (!projects.some((p) => p.reading.facts.some((f) => f.new))) return null;
  const w = DIGEST_WORDS(opts.locale);
  const asOf = Math.max(...projects.map((p) => p.reading.asOf));
  const when = whenIn(w, opts, asOf);
  const groups = projects
    .map((p) => ({ name: p.name, sections: sectionsOf(p, w, when, asOf) }))
    .filter((g) => SECTIONS.some((s) => g.sections[s].length));
  if (!groups.some((g) => SECTIONS.some((s) => s !== "ahead" && g.sections[s].length))) return null;
  let leftOut = projects.reduce((n, p) => n + p.reading.more, 0);
  // Never dropped for length: other lines give way to it.
  const ready = opts.ready?.length ? [[w("sectionReady"), ...opts.ready.map((t) => `- ${w("ticket", { key: t.key, title: t.title })}`)].join("\n")] : [];
  const body = () => {
    const blocks = groups.flatMap((g) => {
      const parts = SECTIONS.filter((s) => g.sections[s].length).map((s) => [w(TITLE[s]), ...g.sections[s].map((line) => `- ${line}`)].join("\n"));
      return parts.length ? [groups.length > 1 ? [g.name, ...parts].join("\n\n") : parts.join("\n\n")] : [];
    });
    return [...blocks, ...(leftOut ? [w("leftOut", { n: leftOut })] : []), ...ready].join("\n\n");
  };
  const max = opts.maxChars ?? MAX_CHARS;
  for (const section of [...SECTIONS].reverse()) {
    // Within a section, the project with the most to say gives way first.
    for (;;) {
      if (body().length <= max) break;
      const fullest = groups.reduce((a, b) => (b.sections[section].length > a.sections[section].length ? b : a));
      if (!fullest.sections[section].pop()) break;
      leftOut += 1;
    }
  }
  // what is ahead has not happened: it is not one of the things told
  const count = groups.reduce((n, g) => n + SECTIONS.reduce((m, s) => m + (s === "ahead" ? 0 : g.sections[s].length), 0), 0);
  return { title: `${w("title", { time: when.time(asOf) })} · ${count === 1 ? w("countOne") : w("count", { n: count })}`, body: body(), count, leftOut };
}

interface When {
  time(at: number): string;
  /** A moment as "since …" reads: the time today, "yesterday", else the date. */
  since(at: number): string;
  /** A moment to come: the time today, else the date with it. */
  due(at: number): string;
}

function whenIn(w: DigestWords, opts: RenderOptions, asOf: number): When {
  const zone = opts.timeZone ? { timeZone: opts.timeZone } : {};
  const clock = new Intl.DateTimeFormat(w.locale, { hour: "numeric", minute: "2-digit", ...zone });
  const date = new Intl.DateTimeFormat(w.locale, { month: "short", day: "numeric", ...zone });
  const dated = new Intl.DateTimeFormat(w.locale, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...zone });
  const day = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", ...zone });
  return {
    time: (at) => clock.format(at),
    since: (at) => (day.format(at) === day.format(asOf) ? clock.format(at) : day.format(at) === day.format(asOf - 86_400_000) ? w("yesterday") : date.format(at)),
    due: (at) => (day.format(at) === day.format(asOf) ? clock.format(at) : dated.format(at))
  };
}

function sectionsOf(project: RenderProject, w: DigestWords, when: When, asOf: number): Record<Section, string[]> {
  const told = project.reading.facts.filter((f) => f.new || f.section === "needs-you" || f.section === AHEAD);
  const of = (section: string) => told.filter((f) => f.section === section);
  const list = new Intl.ListFormat(w.locale, { style: "long", type: "conjunction" });
  const ticket = (f: Fact) => (f.key ? w("ticket", { key: f.key, title: f.title ?? "" }) : null);
  /** A sentence whose subject is the ticket. */
  const says = (f: Fact, body: string) => w("line", { subject: ticket(f) ?? w("aSession"), body });
  const status = (value: unknown) => ((STATUSES as readonly string[]).includes(text(value)) ? w(`status_${text(value) as (typeof STATUSES)[number]}`) : text(value));
  const placed = (lines: { fact: Fact; line: string }[]): string[] => {
    const at = (f: Fact) => (f.itemId ? project.order?.(f.itemId) : null) ?? null;
    return lines
      .map((l, i) => ({ ...l, i, place: at(l.fact) }))
      .sort((a, b) => (a.place && b.place ? b.place.priority - a.place.priority || a.place.rank - b.place.rank : a.place ? -1 : b.place ? 1 : 0) || a.i - b.i)
      .map((l) => l.line);
  };

  // A session that failed is told under Failed; while that line stands, the same ticket's "stopped" is not said twice.
  const broken = new Set(of("failed").flatMap((f) => f.itemId ?? []));
  const needsYou = of("needs-you").filter((f) => !(f.data.kind === "stuck" && f.itemId && broken.has(f.itemId))).map((fact) => {
    const kind = text(fact.data.kind);
    const said = text(fact.data.text);
    const who = text(fact.data.who) || w("assistant");
    const since = fact.at ? when.since(fact.at) : "";
    const clause =
      kind === "review" ? null
      : kind === "question" || kind === "permission" ? (said ? w(kind, { who, text: said, since }) : w(`${kind}Bare`, { who, since }))
      : kind === "stuck" || kind === "suspect" ? (said ? w(kind, { who, text: said }) : w(`${kind}Bare`, { who }))
      : said ? w("waiting", { who, text: said }) : w("waitingBare", { who });
    const about = ticket(fact);
    return { fact, line: clause === null ? says(fact, w("review")) : about ? w("about", { ticket: about, text: clause }) : clause };
  });

  const failed = of("failed").map((fact) => {
    const said = text(fact.data.summary);
    return { fact, line: says(fact, fact.data.state === "lost" ? w("failedLost") : said ? w("failedError", { text: said }) : w("failedErrorBare")) };
  });

  const green = of("checks").filter((f) => f.data.state === "passed");
  const merges = of("merged");
  const opened = of("unblocked");
  const named = new Set<Fact>();
  const done: { fact: Fact; line: string }[] = [];
  const other: { fact: Fact; line: string }[] = [];
  for (const fact of of("moved")) {
    const to = text(fact.data.to);
    if (to === "verifying") {
      const checks = green.find((c) => c.itemId === fact.itemId);
      if (checks) named.add(checks);
      done.push({ fact, line: says(fact, w(checks ? "deliveredGreen" : "delivered")) });
    } else if (to === "done") {
      const merge = merges.find((m) => m.itemId === fact.itemId);
      if (merge) named.add(merge);
      const frees = opened.filter((u) => !!fact.key && keysOf(u.data.blockers).includes(fact.key));
      for (const u of frees) named.add(u);
      const keys = list.format(frees.flatMap((u) => u.key ?? []));
      done.push({ fact, line: says(fact, keys ? w(merge ? "mergedUnblocks" : "doneUnblocks", { keys }) : w(merge ? "merged" : "done")) });
    } else {
      const from = text(fact.data.from);
      other.push({ fact, line: says(fact, from ? w("moved", { from: status(from), to: status(to) }) : w("movedTo", { to: status(to) })) });
    }
  }
  // Told without the move that would carry them: a pull request that turned green or merged on its own.
  for (const fact of merges) if (!named.has(fact)) done.push({ fact, line: says(fact, w("merged")) });
  for (const fact of green) if (!named.has(fact)) done.push({ fact, line: says(fact, w("green")) });

  const unblocked = opened.filter((f) => !named.has(f)).map((fact) => ({ fact, line: says(fact, w("unblocked", { keys: list.format(keysOf(fact.data.blockers)) })) }));
  const stale = of("stale").map((fact) => ({ fact, line: says(fact, w("stale", { status: status(fact.data.status), days: Number(fact.data.idleDays) || 0 })) }));

  for (const fact of of("created")) other.push({ fact, line: says(fact, w("created")) });
  for (const fact of of("inbox")) other.push({ fact, line: w("inbox", { count: Number(fact.data.count) || 0 }) });
  const ahead = of(AHEAD).flatMap((fact) => {
    if (fact.data.kind === "queued") return [says(fact, w("queued", { keys: list.format(keysOf(fact.data.blockers)) }))];
    if (fact.data.kind !== "wakeup") return [];
    const title = text(fact.data.conversation);
    const conversation = title ? w("conversation", { title }) : w("aConversation");
    const said = text(fact.data.text);
    if (fact.at && fact.at <= asOf) return [w("wakeupDue", { conversation, text: said })];
    return [fact.at ? w("wakeupAt", { conversation, time: when.due(fact.at), text: said }) : w("wakeupOn", { conversation, key: text(fact.data.key), status: status(fact.data.status), text: said })];
  });

  const known = new Set(["needs-you", "failed", "moved", "checks", "merged", "unblocked", "stale", "created", "inbox", AHEAD]);
  for (const fact of told.filter((f) => !known.has(f.section))) {
    const about = ticket(fact);
    const said = text(fact.data.text);
    if (about || said) other.push({ fact, line: about && said ? w("about", { ticket: about, text: said }) : (about ?? said) });
  }

  return { needsYou: placed(needsYou), failed: placed(failed), done: placed(done), unblocked: placed(unblocked), stale: placed(stale), other: placed(other), ahead };
}
