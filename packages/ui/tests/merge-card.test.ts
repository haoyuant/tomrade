import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { AgentReviewView } from "@tomradex/change-review";
import type { MergeCard, PrChecks } from "@tomradex/code-link";
import { ReviewStatus } from "../src/components/diff/AgentReviewBar";
import { MergeBlock } from "../src/components/workspace/agent-panel/blocks";

const asked = vi.hoisted(() => ({ checks: null as string | null, enabled: [] as boolean[] }));
vi.mock("~/components/icons", () => ({ Icon: () => null }));
vi.mock("~/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock("~/lib/codeLink", () => ({
  useMergeTicket: () => ({ isPending: false }),
  useResolveMerge: () => ({ isPending: false }),
  usePrChecks: (_projectId: string, _itemId: string, _card: string, enabled: boolean) => (asked.enabled.push(enabled), { data: enabled ? asked.checks : undefined })
}));
// What else the card's module draws with, none of it on a merge card.
vi.mock("~/lib/queries/items", () => ({ useItems: () => ({ data: [] }) }));
vi.mock("~/lib/api", () => ({}));
vi.mock("~/lib/changes", () => ({}));
vi.mock("~/lib/domain", () => ({ PRIORITY_LABEL: {}, WORK_TYPE_KEY: {} }));
vi.mock("~/lib/steps", () => ({}));
vi.mock("~/lib/agent", () => ({}));
vi.mock("~/lib/setup", () => ({}));
vi.mock("~/lib/im", () => ({}));
vi.mock("~/lib/keys", () => ({}));
vi.mock("~/lib/files", () => ({}));
vi.mock("~/lib/queries/keys", () => ({}));
vi.mock("~/lib/shell", () => ({}));
vi.mock("~/lib/markdownLater", () => ({}));
vi.mock("~/lib/toast", () => ({}));
vi.mock("~/components/ui/hint", () => ({}));
vi.mock("~/components/ui/menu", () => ({}));
vi.mock("~/components/chrome/ProjectShell", () => ({}));
vi.mock("~/components/issue/StartGateFix", () => ({}));
vi.mock("~/components/issue/StartProgress", () => ({}));

const card = (over: Partial<MergeCard> = {}): MergeCard => ({ itemId: "i", key: "TOM-1", title: "Cart", repo: "app", branch: "tom-1/cart", base: "main", prUrl: "https://github.com/acme/app/pull/7", state: "offered", ...over });
const draw = (over: Partial<MergeCard>, checks: PrChecks | null = null) => {
  asked.checks = checks;
  return renderToStaticMarkup(createElement(MergeBlock, { card: card(over), projectId: "p", threadId: "t", onOpenIssue() {} }));
};
beforeEach(() => void (asked.enabled = []));

it("shows how the checks stand on a merge still to be decided", () => {
  for (const checks of ["passed", "pending", "failed", "none", "unknown"] as const) expect(draw({}, checks)).toContain(`agentPanel.mergeChecks_${checks}`);
  expect(draw({ state: "refused", message: "no" }, "failed")).toContain("agentPanel.mergeChecks_failed");
});

it("asks for no checks once it is decided, or where there is no pull request", () => {
  expect(draw({ state: "merged" }, "passed")).not.toContain("mergeChecks");
  expect(draw({ state: "resolving" }, "passed")).not.toContain("mergeChecks");
  expect(draw({ prUrl: null }, "passed")).not.toContain("mergeChecks");
  expect(asked.enabled).toEqual([false, false, false]);
});

it("says a merge asked for beforehand waits on its checks, and lets the person make it now", () => {
  const html = draw({ state: "waiting" }, "pending");
  expect(html).toContain("agentPanel.mergeWaiting");
  expect(html).toContain("agentPanel.mergeChecks_pending");
  expect(html).toContain("agentPanel.mergeNow");
});

it("calls a review clean only when it said so, or is from before it was asked to", () => {
  const review = (reported: boolean | null) =>
    renderToStaticMarkup(createElement(ReviewStatus, { review: { state: "done", findings: 0, reported, engineTitle: "Checker", stale: false, askedBy: "person", handedAt: null, startedAt: 1, endedAt: 2 } as AgentReviewView, when: String }));
  expect(review(true)).toContain("diff.reviewClean");
  expect(review(null)).toContain("diff.reviewClean");
  expect(review(false)).toContain("diff.reviewSilent");
});
