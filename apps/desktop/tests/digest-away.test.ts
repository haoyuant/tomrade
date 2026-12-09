/** One digest to where the person is reached while away: every open project, told only once it reached them. */
import { describe, expect, it } from "vitest";
import { NOTIFICATIONS_SECTION, type NotificationPrefs } from "@tomradex/attention";
import { Digest, type DigestReading, type Fact } from "@tomradex/digest";
import { fresh, settle as ready } from "@tomradex/testkit";
import { Tools } from "@tomradex/tools";
import { missedSlot, tellDigest } from "../src/digest-away.js";
import type { PushFailure, PushRequest } from "../src/push.js";

const NOW = Date.UTC(2026, 11, 9, 7, 0);
const fact = (section: string, key: string, title: string, data: Record<string, unknown> = {}, isNew = true): Fact => ({ id: `${section}:${key}`, section, itemId: `id-${key}`, key, title, data, new: isNew });

function world(facts: Record<string, Fact[]>, prefs: Partial<NotificationPrefs> = {}) {
  const settled: string[] = [];
  const said: { key: string; title: string; body: string }[] = [];
  const pushed: PushRequest[] = [];
  const state = { reaches: true, failure: null as PushFailure | null, locale: "en" };
  const services: Record<string, unknown> = {
    digest: {
      read: async (projectId: string, now: number): Promise<DigestReading> => {
        if (!facts[projectId]) throw new Error("not open");
        return { projectId, asOf: now, since: { seq: 0, at: now - 1 }, facts: facts[projectId]!, more: 0, position: { seq: 1, seen: facts[projectId]!.map((f) => f.id) } };
      },
      settle: (projectId: string) => void settled.push(projectId)
    },
    db: { openIds: () => ["p1", "p2", "gone"] },
    projects: { get: (id: string) => ({ name: id === "p1" ? "Tomrade" : "Site" }) },
    items: { get: (_p: string, id: string) => ({ priority: id === "id-TOM-2" ? 4 : 2, rank: 1 }) }
  };
  services.settings = { locale: () => state.locale };
  const ctx = { get: (name: string) => services[name], logger: { warn: () => {} } };
  const tell = () =>
    tellDigest(ctx as never, {
      prefs: { ...NOTIFICATIONS_SECTION.defaults, ...prefs },
      targets: prefs.away === "push" ? [{ channel: "ntfy", url: "https://ntfy.sh/x" }] : [],
      im: { announce: (n) => (said.push(n), state.reaches) },
      phone: { send: async (_targets, request) => (pushed.push(request), state.failure) },
      now: NOW
    });
  return { tell, settled, said, pushed, state, services };
}

it("tells every open project in one message in the chat, and counts it as told", async () => {
  const w = world({ p1: [fact("merged", "TOM-1", "A"), fact("failed", "TOM-2", "B", { state: "lost" })], p2: [fact("merged", "SITE-3", "C")] });
  expect(await w.tell()).toBe("sent");
  expect(w.said).toHaveLength(1);
  expect(w.said[0]).toMatchObject({ key: `digest:${NOW}` });
  expect(w.said[0]!.title).toMatch(/^Tomrade digest, .* · 3 things$/);
  expect(w.said[0]!.body).toBe(["Tomrade", "", "Failed", "- TOM-2 “B” lost its session.", "", "Done", "- TOM-1 “A” was merged.", "", "Site", "", "Done", "- SITE-3 “C” was merged."].join("\n"));
  expect(w.settled).toEqual(["p1", "p2"]);
  expect(w.pushed).toEqual([]);
});

it("sends nothing when nothing is new, and records that it looked", async () => {
  const w = world({ p1: [fact("needs-you", "TOM-1", "A", { kind: "waiting" }, false)], p2: [] });
  expect(await w.tell()).toBe("nothing");
  expect([w.said, w.pushed]).toEqual([[], []]);
  expect(w.settled).toEqual(["p1", "p2"]);
});

it("goes to the phone for someone who chose that, in their language", async () => {
  const w = world({ p1: [fact("merged", "TOM-1", "A")] }, { away: "push" });
  w.state.locale = "zh";
  expect(await w.tell()).toBe("sent");
  expect(w.said).toEqual([]);
  expect(w.pushed).toHaveLength(1);
  expect(w.pushed[0]!.title).toMatch(/^Tomrade 汇总/);
  expect(w.pushed[0]!.body).toBe("完成\n- TOM-1「A」已合并。");
  expect(w.settled).toEqual(["p1"]);
});

it("does not count as told what reached nobody", async () => {
  const chat = world({ p1: [fact("merged", "TOM-1", "A")] });
  chat.state.reaches = false;
  expect(await chat.tell()).toBe("unreached");
  expect(chat.settled).toEqual([]);
  const phone = world({ p1: [fact("merged", "TOM-1", "A")] }, { away: "push" });
  phone.state.failure = { at: NOW, channel: "ntfy", error: "503" };
  expect(await phone.tell()).toBe("unreached");
  expect(phone.settled).toEqual([]);
});

it("says nothing for someone reached nowhere, or without the digest", async () => {
  const nowhere = world({ p1: [fact("merged", "TOM-1", "A")] }, { away: "none" });
  expect(await nowhere.tell()).toBe("nothing");
  const off = world({ p1: [fact("merged", "TOM-1", "A")] });
  delete off.services.digest;
  expect(await off.tell()).toBe("nothing");
  expect([nowhere.said, nowhere.settled, off.said, off.settled]).toEqual([[], [], [], []]);
});

describe("a slot that came while Tomrade was closed", () => {
  const SLOT = Date.UTC(2026, 11, 9, 8, 0);
  const ctxOf = (told: Record<string, number | null>, attention: Partial<{ batches: boolean; quiet: boolean; slot: number | null }> = {}) =>
    ({
      get: (name: string) =>
        ({
          digest: {
            told: (projectId: string) => {
              if (!(projectId in told)) throw new Error("not open");
              return told[projectId] === null ? null : { at: told[projectId] };
            }
          },
          attention: { batches: () => attention.batches ?? true, holds: () => attention.quiet ?? false, digestSlot: () => (attention.slot === undefined ? SLOT : attention.slot) },
          db: { openIds: () => Object.keys(told).concat("gone") }
        })[name]
    }) as never;

  it("is made up when a project was last looked at before it began, or never", () => {
    expect(missedSlot(ctxOf({ p1: SLOT - 1 }))).toBe(true);
    expect(missedSlot(ctxOf({ p1: SLOT + 60_000, p2: null }))).toBe(true);
    expect(missedSlot(ctxOf({ p1: SLOT, p2: SLOT + 60_000 }))).toBe(false);
    expect(missedSlot(ctxOf({}))).toBe(false);
  });

  it("is left alone in quiet hours, and for someone who gets no digests", () => {
    expect(missedSlot(ctxOf({ p1: 0 }, { quiet: true }))).toBe(false);
    expect(missedSlot(ctxOf({ p1: 0 }, { batches: false }))).toBe(false);
    expect(missedSlot(ctxOf({ p1: 0 }, { slot: null }))).toBe(false);
  });
});

it("shares one position with the assistant's tool, so nothing is said twice", async () => {
  const f = await fresh({ plugins: [Tools, Digest] });
  await ready();
  const p = f.project.id;
  const said: { title: string; body: string }[] = [];
  const tell = () => tellDigest(f.ctx, { prefs: { ...NOTIFICATIONS_SECTION.defaults }, targets: [], im: { announce: (n) => (said.push(n), true) }, phone: { send: async () => null } });
  const tool = () => f.ctx.tools.execute("read_digest", {}, { by: "ai:test", projectId: p }) as Promise<{ new: number }>;
  const a = f.items.create({ projectId: p, boardId: f.board.id, title: "A", status: "todo", workType: "coding", by: "human" });
  await tool();

  f.items.update(p, a.id, { status: "doing" }, "ai:test");
  expect(await tell()).toBe("sent");
  expect(said.at(-1)!.body).toContain(`${a.key} “A” moved from To Do to Doing.`);
  expect(await tool()).toMatchObject({ new: 0 });
  expect(await tell()).toBe("nothing");

  f.items.update(p, a.id, { status: "verifying" }, "ai:test");
  expect(await tool()).toMatchObject({ new: 1 });
  expect(await tell()).toBe("nothing");
  expect(said).toHaveLength(1);
  // Having looked is recorded even with nothing to say.
  expect(missedSlot({ get: (name: string) => (name === "attention" ? { batches: () => true, holds: () => false, digestSlot: () => Date.now() - 1 } : f.ctx.get(name)) } as never)).toBe(false);
});
