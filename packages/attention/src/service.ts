import { Context, Service } from "cordis";
import type {} from "@tomradex/agent";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/settings";
import type { AttentionEntry } from "./entry.js";
import { digestSource } from "./digest.js";
import { digestSlot, holds, isQuiet } from "./quiet.js";
import { NOTIFICATIONS_SECTION, type NotificationPrefs } from "./settings.js";
import { gather } from "./gather.js";

declare module "cordis" {
  interface Context {
    attention: Attention;
  }
  interface Events {
    /** The list was read again: what the Dock badge counts and the tray menu lists. */
    "attention/changed"(entries: AttentionEntry[]): void;
    /** The quiet hours just ended, or were switched off while they ran: what was held is told now, as one digest. */
    "attention/quiet-ended"(): void;
    /** A digest slot began outside the quiet hours: what changed since the person was last told goes out as one message. */
    "attention/digest-due"(): void;
  }
}

declare module "@tomradex/ipc" {
  interface Channels {
    /** Everything an agent waits on the person for, across open projects. */
    "attention.list": () => AttentionEntry[];
  }
  interface Broadcasts {
    "attention.changed": (entries: AttentionEntry[]) => void;
  }
}

/** How long a burst of changes settles before the list is read again. */
const SETTLE_MS = 250;
const SWEEP_MS = 30_000;

/**
 * Keeps the list for a context: read again shortly after anything that could change it, and on a slow sweep.
 * Apart from the service so it can be driven with a context that only has what it reads.
 */
export function keepList(ctx: Context, changed: (entries: AttentionEntry[]) => void): { list(): AttentionEntry[]; refresh(): void; dispose(): void } {
  let entries: AttentionEntry[] = [];
  let since = new Map<string, { kind: AttentionEntry["kind"]; at: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = () => {
    timer = undefined;
    const now = Date.now();
    entries = gather(ctx).map((e) => {
      const was = since.get(e.key);
      return { ...e, since: was?.kind === e.kind ? was.at : now };
    });
    since = new Map(entries.map((e) => [e.key, { kind: e.kind, at: e.since }]));
    changed(entries);
  };
  const refresh = () => {
    if (!timer) timer = setTimeout(read, SETTLE_MS);
  };
  ctx.on("agent/event", (_threadId, event) => {
    if (event.type === "pending" || event.type === "done") refresh();
  });
  // The troubleshooter's test turn: its thread is gone already, and nobody waits on it.
  ctx.on("agent/run-ended", (_run, thread) => {
    if (thread.surface !== "probe") refresh();
  });
  ctx.on("codeLink/changed", refresh);
  ctx.on("prFeedback/changed", refresh);
  ctx.on("changeReview/changed", refresh);
  ctx.on("dispatch/changed", refresh);
  ctx.on("watchdog/changed", refresh);
  ctx.on("agent/interrupted-changed", refresh);
  ctx.on("db/opened", refresh);
  const sweep = setInterval(refresh, SWEEP_MS);
  refresh();
  return {
    list: () => entries,
    refresh,
    dispose: () => {
      clearTimeout(timer);
      clearInterval(sweep);
    }
  };
}

/** Everything an agent waits on the person for, across open projects. Whoever tells the person reads it from here. */
const QUIET_TICK_MS = 30_000;

export class Attention extends Service {
  static provide = "attention";
  static inject = ["agent", "settings"];

  private readonly home: Context;
  private kept: ReturnType<typeof keepList> | undefined;
  private wasQuiet = false;
  private slot: number | null = null;
  private every = 0;

  constructor(ctx: Context) {
    super(ctx, "attention");
    this.home = ctx;
  }

  [Service.init]() {
    this.home.settings.register(NOTIFICATIONS_SECTION);
    this.wasQuiet = isQuiet(this.prefs(), new Date());
    this.slot = digestSlot(this.prefs().digestEvery, new Date());
    this.every = this.prefs().digestEvery;
    const clock = setInterval(() => this.tick(), QUIET_TICK_MS);
    clock.unref?.();
    this.home.effect(() => () => clearInterval(clock), "attention quiet hours");
    this.home.on("settings/changed", () => this.tick());
    this.kept = keepList(this.home, (entries) => {
      this.home.get("ipc")?.send("attention.changed", entries);
      this.home.emit("attention/changed", entries);
    });
    this.home.effect(() => () => this.kept?.dispose(), "attention list");
    this.home.inject(["ipc"], (ctx) => ctx.ipc.handle("attention.list", () => this.list()));
    // Only with the digest loaded; without it nothing here changes.
    this.home.inject(["digest", "items"], (ctx) => void ctx.digest.source(digestSource(ctx, () => this.list())));
  }

  /** The notification settings as they stand. */
  prefs(): NotificationPrefs {
    return { ...NOTIFICATIONS_SECTION.defaults, ...(this.home.settings.get().notifications as Partial<NotificationPrefs> | undefined) };
  }

  /** Whether a notice to the person's chat or phone waits now; `urgent` is what needs them now. Desktop notifications are not asked: the system has its own focus mode. */
  holds(urgent: boolean, now = Date.now()): boolean {
    return holds(this.prefs(), urgent, new Date(now));
  }

  /**
   * Whether news that does not need the person now is told in a digest, and so not one by one in their own chat.
   * What needs them now is never batched.
   */
  batches(): boolean {
    const prefs = this.prefs();
    // With nowhere to send a digest, batching would only lose the news.
    return prefs.digestEvery > 0 && prefs.away !== "none";
  }

  /** When the digest slot `now` falls in began; null when digests are off. */
  digestSlot(now = Date.now()): number | null {
    return digestSlot(this.prefs().digestEvery, new Date(now));
  }

  /**
   * Looks at the clock: says so once when the quiet hours end, and once when a digest slot begins. A slot that
   * begins in quiet hours is passed over: the digest at their end covers it.
   */
  tick(now = Date.now()): void {
    const prefs = this.prefs();
    const quiet = isQuiet(prefs, new Date(now));
    const ended = this.wasQuiet && !quiet;
    this.wasQuiet = quiet;
    const slot = digestSlot(prefs.digestEvery, new Date(now));
    // A cadence the person just changed starts counting from here.
    const due = slot !== null && this.slot !== null && slot > this.slot && prefs.digestEvery === this.every && !quiet;
    this.slot = slot;
    this.every = prefs.digestEvery;
    if (ended) this.home.emit("attention/quiet-ended");
    // The end of the quiet hours on the hour is one digest, not two.
    else if (due) this.home.emit("attention/digest-due");
  }

  /** The list as it was last read. */
  list(): AttentionEntry[] {
    return this.kept?.list() ?? [];
  }

  /** Read again soon: `attention/changed` follows, also for someone who started listening only now. */
  refresh(): void {
    this.kept?.refresh();
  }
}
