/** What code-link says in a digest: merges with the move they made, green pull requests of delivered tickets, failed sessions. */
import { expect, it } from "vitest";
import { Digest, renderDigest } from "@tomradex/digest";
import { fresh, settle } from "@tomradex/testkit";
import type { CodeLinkView, PrChecks, SessionView } from "@tomradex/code-link";
import { digestSource } from "../src/digest.js";

async function boot() {
  const f = await fresh({ plugins: [Digest] });
  await settle();
  const p = f.project.id;
  const links: Partial<CodeLinkView>[] = [];
  const sessions: Partial<SessionView>[] = [];
  const checks = new Map<string, PrChecks>();
  const asked: string[] = [];
  f.ctx.digest.source(
    digestSource(f.ctx, {
      links: () => links as CodeLinkView[],
      sessionsOf: (_p, _item, filter) => sessions.filter((s) => !filter?.live || s.state !== "ended") as SessionView[],
      prChecks: async (_p, itemId) => {
        asked.push(itemId);
        if (checks.get(itemId) === undefined) throw new Error("gh is not there");
        return checks.get(itemId)!;
      }
    })
  );
  const make = (title: string, status: "todo" | "doing" | "verifying" = "doing") => f.items.create({ projectId: p, boardId: f.board.id, title, status, workType: "coding", by: "human" });
  const read = async (now?: number) => (await f.ctx.digest.read(p, now)).facts.filter((fact) => fact.section !== "moved");
  const told = async () => {
    const reading = await f.ctx.digest.read(p);
    f.ctx.digest.settle(p, reading.position, reading.asOf);
  };
  return { ...f, p, links, sessions, checks, asked, make, read, told };
}

const pr = (itemId: string, n: number, patch: Partial<CodeLinkView> = {}): Partial<CodeLinkView> => ({ id: `link-${n}`, itemId, prNumber: n, prUrl: `https://github.com/a/b/pull/${n}`, prState: "open", headSha: `sha${n}`, headAt: null, mergedSha: null, updatedAt: n, ...patch });

it("tells a merge with the move it made, and never again", async () => {
  const t = await boot();
  const [a, b] = [t.make("Merged"), t.make("Closed by hand")];
  await t.told();
  t.links.push(pr(a.id, 7, { prState: "merged", mergedSha: "abc" }));
  expect(await t.read()).toEqual([]);
  t.items.update(t.p, a.id, { status: "done" }, "sync:git");
  t.items.update(t.p, b.id, { status: "done" }, "human");
  const facts = await t.read();
  expect(facts).toMatchObject([{ id: `merged:${a.id}:abc`, section: "merged", itemId: a.id, key: a.key, title: "Merged", new: true, data: { prNumber: 7 } }]);
  expect(facts).toHaveLength(1);
  await t.told();
  // The link changing later is no second merge.
  t.links[0]!.updatedAt = Date.now();
  expect(await t.read()).toEqual([]);
});

it("says a delivered ticket's pull request is green, once, and asks GitHub no more about that head", async () => {
  const t = await boot();
  const [a, b, c] = [t.make("Green", "verifying"), t.make("Still running", "verifying"), t.make("Not delivered")];
  t.links.push(pr(a.id, 1), pr(b.id, 2), pr(c.id, 3));
  t.checks.set(a.id, "passed").set(b.id, "pending");
  await t.told();
  expect(t.asked.sort()).toEqual([a.id, b.id].sort());
  expect(await t.read()).toMatchObject([{ id: `checks:${a.id}:sha1`, section: "checks", key: a.key, new: false, data: { state: "passed", prNumber: 1 } }]);
  expect(t.asked.filter((id) => id === a.id)).toHaveLength(1);
  // Checks that pass later are news then; a new head is asked about again.
  t.checks.set(b.id, "passed");
  expect((await t.read()).map((f) => [f.itemId, f.new])).toEqual(expect.arrayContaining([[a.id, false], [b.id, true]]));
  t.links[0]!.headSha = "sha1b";
  t.checks.set(a.id, "failed");
  expect((await t.read()).map((f) => f.itemId)).toEqual([b.id]);
  // A pull request GitHub cannot be asked about is no fact, and no error.
  t.checks.delete(b.id);
  t.links[1]!.headSha = "sha2b";
  expect(await t.read()).toEqual([]);
});

it("gives the sessions that failed or were lost while they stay so", async () => {
  const t = await boot();
  const a = t.make("Broken");
  await t.told();
  t.sessions.push(
    { id: "s1", itemIds: [a.id], state: "error", summary: "tests would  not start", agent: "claude-code", lastEventAt: 5 },
    { id: "s2", itemIds: [], state: "lost", summary: null, agent: "codex", lastEventAt: null },
    { id: "s3", itemIds: [a.id], state: "running", summary: null, agent: "codex", lastEventAt: 9 }
  );
  expect(await t.read()).toMatchObject([
    { id: "failed:s1:error", section: "failed", key: a.key, at: 5, new: true, data: { state: "error", summary: "tests would not start" } },
    { id: "failed:s2:lost", section: "failed", new: true, data: { state: "lost", summary: null } }
  ]);
  await t.told();
  expect((await t.read()).map((f) => f.new)).toEqual([false, false]);
  t.sessions[0]!.state = "running";
  expect((await t.read()).map((f) => f.id)).toEqual(["failed:s2:lost"]);
});

it("counts a session's events and a branch's commits as something happening on a ticket", async () => {
  const t = await boot();
  const DAY = 86_400_000;
  const [a, b, c] = [t.make("Agent at work"), t.make("Commits arrive"), t.make("Nothing")];
  await t.told();
  const now = Date.now();
  t.sessions.push({ id: "s1", itemIds: [a.id], state: "running", lastEventAt: now + 4 * DAY, lastCommitAt: null });
  t.links.push(pr(b.id, 2, { prState: null, prUrl: null, headAt: now + 4 * DAY }));
  expect((await t.read(now + 5 * DAY)).filter((f) => f.section === "stale").map((f) => f.itemId)).toEqual([c.id]);
});

it("reads as the sample message does", async () => {
  const t = await boot();
  const [a, b] = [t.make("Retry on 429", "doing"), t.make("Sign the export", "verifying")];
  await t.told();
  t.items.update(t.p, a.id, { status: "verifying" }, "ai:claude");
  t.items.update(t.p, b.id, { status: "done" }, "sync:git");
  t.links.push(pr(a.id, 1), pr(b.id, 2, { prState: "merged", mergedSha: "abc" }));
  t.checks.set(a.id, "passed");
  const message = renderDigest([{ name: "P", reading: await t.ctx.digest.read(t.p) }])!;
  expect(message.body).toContain(`${a.key} “Retry on 429” was delivered. Its pull request is green and waits for your review.`);
  expect(message.body).toContain(`${b.key} “Sign the export” was merged.`);
  expect(message.count).toBe(2);
});
