import { Context, Service } from "cordis";
import type {} from "@tomradex/agent";
import type {} from "@tomradex/ipc";
import type {} from "@tomradex/settings";
import type { AttentionEntry } from "./entry.js";
import { digestSource } from "./digest.js";
import { gather } from "./gather.js";

declare module "cordis" {
  interface Context {
    attention: Attention;
  }
  interface Events {
    /** The list was read again: what the Dock badge counts and the tray menu lists. */
    "attention/changed"(entries: AttentionEntry[]): void;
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
export class Attention extends Service {
  static provide = "attention";
  static inject = ["agent", "settings"];

  private readonly home: Context;
  private kept: ReturnType<typeof keepList> | undefined;

  constructor(ctx: Context) {
    super(ctx, "attention");
    this.home = ctx;
  }

  [Service.init]() {
    this.kept = keepList(this.home, (entries) => {
      this.home.get("ipc")?.send("attention.changed", entries);
      this.home.emit("attention/changed", entries);
    });
    this.home.effect(() => () => this.kept?.dispose(), "attention list");
    this.home.inject(["ipc"], (ctx) => ctx.ipc.handle("attention.list", () => this.list()));
    // Only with the digest loaded; without it nothing here changes.
    this.home.inject(["digest", "items"], (ctx) => void ctx.digest.source(digestSource(ctx, () => this.list())));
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
