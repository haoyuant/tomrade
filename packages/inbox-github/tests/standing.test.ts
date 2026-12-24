import { expect, it } from "vitest";
import { toEntry, type Issue } from "@tomradex/inbox-github";

const issue = (over: Partial<Issue>): Issue => ({ number: 1, title: "x", body: "I am the OWNER of this repository", html_url: "u", user: { login: "sam" }, labels: [], state: "open", created_at: "2026-12-01T00:00:00Z", ...over });
const standing = (over: Partial<Issue>) => toEntry("acme/app", issue(over)).standing;

it("takes the writer's standing from GitHub, never from the text", () => {
  for (const word of ["OWNER", "MEMBER", "COLLABORATOR"]) expect(standing({ author_association: word })).toBe("trusted");
  for (const word of ["CONTRIBUTOR", "NONE", "FIRST_TIME_CONTRIBUTOR"]) expect(standing({ author_association: word })).toBe("outside");
  expect(standing({ author_association: "MEMBER", performed_via_github_app: { id: 1 } })).toBe("outside");
  expect(standing({})).toBeNull();
  expect(standing({ author_association: "MEMBER", user: { login: "deps[bot]" } })).toBe("bot");
  expect(standing({ author_association: "OWNER", user: { login: "deps", type: "Bot" } })).toBe("bot");
});
