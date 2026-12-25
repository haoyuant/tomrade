/** A reading as fixed sentences: the sections and their order, the sample message of #870, several projects, the cap. */
import { expect, it } from "vitest";
import { renderDigest, type DigestReading, type Fact, type RenderProject } from "@tomradex/digest";

// 14:00 in UTC on a Wednesday.
const NOW = Date.UTC(2026, 11, 9, 14, 0);
const HOUR = 3_600_000;
const UTC = { timeZone: "UTC" };

let n = 0;
const fact = (section: string, key: string | null, title: string | null, data: Record<string, unknown> = {}, extra: Partial<Fact> = {}): Fact => ({
  id: `${section}:${key ?? "-"}:${++n}`,
  section,
  ...(key ? { itemId: `id-${key}`, key, title: title ?? "" } : {}),
  data,
  new: true,
  ...extra
});
const reading = (facts: Fact[], more = 0): DigestReading => ({ projectId: "p", asOf: NOW, since: { seq: 0, at: NOW - HOUR }, facts, more, position: { seq: 1, seen: facts.map((f) => f.id) } });
const project = (facts: Fact[], extra: Partial<RenderProject> = {}): RenderProject => ({ name: "Tomrade", reading: reading(facts), ...extra });

it("says nothing when nothing is news", () => {
  expect(renderDigest([project([])])).toBeNull();
  expect(renderDigest([project([fact("needs-you", "TOM-1", "A", { kind: "waiting" }, { new: false })])])).toBeNull();
});

it("writes the sample message of #870, but for its judgement", () => {
  const message = renderDigest(
    [
      project([
        fact("moved", "TOM-412", "Retry on 429 in the sync client", { from: "doing", to: "verifying" }),
        fact("checks", "TOM-412", "Retry on 429 in the sync client", { state: "passed" }),
        fact("moved", "TOM-398", "Sign the audit export", { from: "verifying", to: "done" }),
        fact("merged", "TOM-398", "Sign the audit export"),
        fact("unblocked", "TOM-401", "Paginate the audit export", { blockers: ["TOM-398"] }),
        fact("unblocked", "TOM-405", "Audit export in CSV", { blockers: ["TOM-398"] }),
        fact("needs-you", "TOM-377", "Config loader", { kind: "question", who: "Claude Code", text: "which of the two config formats to keep" }, { at: NOW - 20 * HOUR, new: false })
      ])
    ],
    UTC
  )!;
  expect(message.title).toBe("Tomrade digest, 2:00 PM · 3 things");
  expect(message.body).toBe(
    [
      "Needs you",
      "- TOM-377 “Config loader”: Claude Code asks: which of the two config formats to keep (open since yesterday)",
      "",
      "Done",
      "- TOM-412 “Retry on 429 in the sync client” was delivered. Its pull request is green and waits for your review.",
      "- TOM-398 “Sign the audit export” was merged, which unblocks TOM-401 and TOM-405."
    ].join("\n")
  );
  expect(message).toMatchObject({ count: 3, leftOut: 0 });
});

it("puts the sections in one order and leaves out the empty ones", () => {
  const message = renderDigest(
    [
      project([
        fact("created", "TOM-9", "Found on the way"),
        fact("inbox", null, null, { count: 3 }),
        fact("stale", "TOM-8", "Old", { status: "doing", idleDays: 4 }),
        fact("unblocked", "TOM-7", "Next", { blockers: ["TOM-2", "TOM-3"] }),
        fact("moved", "TOM-6", "Shipped", { from: "verifying", to: "done" }),
        fact("moved", "TOM-5", "Picked up", { from: "todo", to: "doing" }),
        fact("failed", "TOM-4", "Broken", { state: "error", summary: "tests would not start" }),
        fact("failed", "TOM-3", "Gone", { state: "lost" }),
        fact("needs-you", "TOM-2", "Waiting", { kind: "review" }),
        fact("needs-you", null, null, { kind: "permission", text: "Run pnpm install?" }, { at: NOW - HOUR })
      ])
    ],
    UTC
  )!;
  expect(message.body.split("\n\n").map((block) => block.split("\n")[0])).toEqual(["Needs you", "Failed", "Done", "Unblocked", "Stale", "Also"]);
  expect(message.body).toContain("- TOM-2 “Waiting” delivered, and waits for you to accept it.");
  expect(message.body).toContain("- The assistant asks to be allowed: Run pnpm install? (open since 1:00 PM)");
  expect(message.body).toContain("- TOM-4 “Broken” stopped with an error: tests would not start.");
  expect(message.body).toContain("- TOM-3 “Gone” lost its session.");
  expect(message.body).toContain("- TOM-6 “Shipped” is done.");
  expect(message.body).toContain("- TOM-7 “Next” can start: TOM-2 and TOM-3 landed.");
  expect(message.body).toContain("- TOM-8 “Old” has been in Doing for 4 days with nothing happening.");
  expect(message.body).toContain("- TOM-5 “Picked up” moved from To Do to Doing.");
  expect(message.body).toContain("- TOM-9 “Found on the way” was filed by an agent.");
  expect(message.body).toContain("- 3 waiting in the inbox");
});

it("tells a session that failed once, under Failed, and under Needs you from then on", () => {
  const stuck = fact("needs-you", "TOM-4", "Broken", { kind: "stuck", who: "Claude Code", text: "tests would not start" }, { new: false });
  const first = renderDigest([project([stuck, fact("failed", "TOM-4", "Broken", { state: "error", summary: "tests would not start" })])], UTC)!;
  expect(first.body).toBe("Failed\n- TOM-4 “Broken” stopped with an error: tests would not start.");
  const later = renderDigest([project([stuck, fact("failed", "TOM-4", "Broken", { state: "error" }, { new: false }), fact("merged", "TOM-5", "Other")])], UTC)!;
  expect(later.body).toBe("Needs you\n- TOM-4 “Broken”: Claude Code stopped: tests would not start\n\nDone\n- TOM-5 “Other” was merged.");
});

it("orders a section's lines by the ticket's priority, then its rank", () => {
  const place: Record<string, { priority: number; rank: number }> = { "id-TOM-1": { priority: 1, rank: 1 }, "id-TOM-2": { priority: 3, rank: 9 }, "id-TOM-3": { priority: 3, rank: 2 } };
  const message = renderDigest([project(["TOM-1", "TOM-2", "TOM-3", "TOM-4"].map((key) => fact("failed", key, key.toLowerCase(), { state: "lost" })), { order: (id) => place[id] ?? null })])!;
  expect(message.body.split("\n").slice(1).map((line) => line.slice(2, 7))).toEqual(["TOM-3", "TOM-2", "TOM-1", "TOM-4"]);
});

it("groups several projects under their names, and gives one project no heading", () => {
  const one = renderDigest([project([fact("merged", "TOM-1", "A")])], UTC)!;
  expect(one.body).toBe("Done\n- TOM-1 “A” was merged.");
  expect(one.title).toBe("Tomrade digest, 2:00 PM · 1 thing");
  const two = renderDigest([project([fact("merged", "TOM-1", "A")]), { name: "Site", reading: reading([fact("failed", "SITE-2", "B", { state: "lost" })]) }, { name: "Quiet", reading: reading([]) }], UTC)!;
  expect(two.body).toBe(["Tomrade", "", "Done", "- TOM-1 “A” was merged.", "", "Site", "", "Failed", "- SITE-2 “B” lost its session."].join("\n"));
  expect(two.title).toBe("Tomrade digest, 2:00 PM · 2 things");
});

it("drops whole lines from the end of the least urgent section and says how many", () => {
  const facts = [
    fact("needs-you", "TOM-1", "Asks", { kind: "question", text: "Which one?" }, { at: NOW - HOUR }),
    ...[2, 3, 4, 5, 6].map((i) => fact("created", `TOM-${i}`, `Found ${i}`)),
    fact("failed", "TOM-7", "Broken", { state: "lost" })
  ];
  const full = renderDigest([project(facts)], UTC)!;
  const short = renderDigest([project(facts)], { ...UTC, maxChars: full.body.length - 40 })!;
  expect(short.body.length).toBeLessThanOrEqual(full.body.length - 40);
  expect(short.body).toContain("TOM-1 “Asks”");
  expect(short.body).toContain("TOM-7 “Broken”");
  expect(short.body).toContain("TOM-2 “Found 2”");
  expect(short.body).not.toContain("TOM-6 “Found 6”");
  expect(short.leftOut).toBeGreaterThan(0);
  expect(short.body.endsWith(`${short.leftOut} more not shown`)).toBe(true);
  expect(short.count).toBe(7 - short.leftOut);
  // What the reading itself left out counts too.
  expect(renderDigest([{ name: "Tomrade", reading: reading(facts, 5) }], UTC)!.body.endsWith("5 more not shown")).toBe(true);
});

it("reads in Chinese", () => {
  const message = renderDigest(
    [
      project([
        fact("moved", "TOM-412", "同步客户端遇到 429 时重试", { from: "doing", to: "verifying" }),
        fact("checks", "TOM-412", "同步客户端遇到 429 时重试", { state: "passed" }),
        fact("moved", "TOM-398", "审计导出签名", { from: "verifying", to: "done" }),
        fact("merged", "TOM-398", "审计导出签名"),
        fact("unblocked", "TOM-401", "审计导出分页", { blockers: ["TOM-398"] }),
        fact("stale", "TOM-8", "旧工单", { status: "doing", idleDays: 4 }),
        fact("needs-you", "TOM-377", "配置加载", { kind: "question", who: "Claude Code", text: "两种配置格式保留哪一种" }, { at: NOW - 20 * HOUR })
      ])
    ],
    { ...UTC, locale: "zh" }
  )!;
  expect(message.title).toBe("Tomrade 汇总，14:00 · 4 件事");
  expect(message.body).toBe(
    [
      "需要你",
      "- TOM-377「配置加载」：Claude Code在问：两种配置格式保留哪一种（从昨天等到现在）",
      "",
      "完成",
      "- TOM-412「同步客户端遇到 429 时重试」已交付。它的 PR 检查全部通过，等你审查。",
      "- TOM-398「审计导出签名」已合并，TOM-401不再被阻塞。",
      "",
      "停滞",
      "- TOM-8「旧工单」在「进行中」已经 4 天没有动静。"
    ].join("\n")
  );
});

it("names the tickets ready to start last, in both languages, and never drops them for length", () => {
  const facts = [fact("unblocked", "TOM-5", "Sign the export", { blockers: ["TOM-3"] }), ...Array.from({ length: 30 }, (_, i) => fact("created", `TOM-${100 + i}`, `Filed ${i}`))];
  const ready = [{ key: "TOM-5", title: "Sign the export" }, { key: "SITE-2", title: "New footer" }];
  const en = renderDigest([project(facts.slice(0, 1))], { ...UTC, ready })!;
  expect(en.body).toBe(["Unblocked", "- TOM-5 “Sign the export” can start: TOM-3 landed.", "", "Ready to start", "- TOM-5 “Sign the export”", "- SITE-2 “New footer”"].join("\n"));
  expect(en.count).toBe(1);
  const zh = renderDigest([project(facts.slice(0, 1))], { ...UTC, locale: "zh", ready })!;
  expect(zh.body.endsWith(["可以开始", "- TOM-5「Sign the export」", "- SITE-2「New footer」"].join("\n"))).toBe(true);
  const short = renderDigest([project(facts)], { ...UTC, ready, maxChars: 300 })!;
  expect(short.body.length).toBeLessThanOrEqual(300);
  expect(short.leftOut).toBeGreaterThan(0);
  expect(short.body.endsWith(["Ready to start", "- TOM-5 “Sign the export”", "- SITE-2 “New footer”"].join("\n"))).toBe(true);
  expect(renderDigest([project(facts.slice(0, 1))], UTC)!.body).not.toContain("Ready to start");
});

it("ends with what goes on by itself, which is never the reason for a message", () => {
  const ahead = [
    fact("ahead", null, null, { kind: "wakeup", conversation: "Deploy", text: "check it went out" }, { at: NOW + HOUR, new: false }),
    fact("ahead", null, null, { kind: "wakeup", conversation: "", text: "look again" }, { at: NOW + 24 * HOUR, new: false }),
    fact("ahead", null, null, { kind: "wakeup", conversation: "Release", text: "write the notes", key: "TOM-3", status: "done" }, { new: false }),
    fact("ahead", "TOM-5", "Audit export", { kind: "queued", blockers: ["TOM-3", "TOM-4"] }, { new: false })
  ];
  expect(renderDigest([project(ahead)], UTC)).toBeNull();
  const news = fact("moved", "TOM-6", "Shipped", { from: "verifying", to: "done" });
  expect(renderDigest([project([...ahead, news])], UTC)!.body).toBe(
    [
      "Done",
      "- TOM-6 “Shipped” is done.",
      "",
      "Goes on by itself",
      "- “Deploy” goes on at 3:00 PM: check it went out",
      "- A conversation goes on at Dec 10, 2:00 PM: look again",
      "- “Release” goes on when TOM-3 reaches Done: write the notes",
      "- TOM-5 “Audit export” starts by itself after TOM-3 and TOM-4."
    ].join("\n")
  );
  const zh = renderDigest([project([...ahead, news])], { ...UTC, locale: "zh" })!.body;
  expect(zh).toContain("接下来会自动继续");
  expect(zh).toContain("「Release」会在 TOM-3 变为「已完成」时继续：write the notes");
  // it gives way before anything that happened
  const short = renderDigest([project([...ahead, news])], { ...UTC, maxChars: 60 })!;
  expect(short.body).toContain("TOM-6");
  expect(short.body).not.toContain("Goes on by itself");
  expect(short.leftOut).toBe(4);
  // one thing happened; the rest is only to come
  expect(renderDigest([project([...ahead, news])], UTC)).toMatchObject({ count: 1, title: "Tomrade digest, 2:00 PM · 1 thing" });
  const late = fact("ahead", null, null, { kind: "wakeup", conversation: "Deploy", text: "check it went out" }, { at: NOW - HOUR, new: false });
  expect(renderDigest([project([late, news])], UTC)!.body).toContain("- “Deploy” goes on as soon as it is free: check it went out");
});
