import { attachmentsLine, ticketName, ticketText, waitsOnLine } from "@tomradex/agent";
import { languageName, type Item, type LanguageTag, type Repo } from "@tomradex/domain";
import type { Decision } from "./decisions.js";
import type { CodeLinkView, RepoStateView, SessionView } from "./store.js";

export const BOOTSTRAP_LABEL = "bootstrap";

export interface FirstPromptInput {
  item: Item;
  repo: Repo;
  state: RepoStateView | null;
  branch: string;
  blockers: Item[];
  bootstrap: boolean;
  mcpUrl: string | null;
  /** What the project has already settled, so the agent neither re-decides it nor decides around it. */
  decisions?: Decision[];
  /** The workstream's folder inside the repository, '' for the root. */
  subdir?: string;
  completionPolicy?: "merge" | "human";
  /** The checkout has no origin: nothing is pushed and there is no pull request. */
  local?: boolean;
  /** The repository lets agents merge their own pull requests. */
  merge?: boolean;
  /** Tomrade's own language, so the agent's output matches what the person reads in the app. */
  locale?: LanguageTag;
  /** The ticket of the same repository that was started first and so adds the CLAUDE.md; set when it is not this one. */
  claudeMdBy?: string | null;
  /** The description carries text sent in from outside the project. */
  outside?: boolean;
}

/**
 * One line, no extra turn: the person reads the app in this language, so the
 * agent writes its output in it. Worded as the cheapest nudge — the agent
 * still reads the English brief and the code, it only answers in this language.
 */
export const languageLine = (locale: LanguageTag = "en") => {
  const name = languageName(locale);
  return `Language: the person reads Tomrade in ${name} — write everything the person will read (your replies, note_progress, questions, reports) in ${name}; keep code, identifiers, commands, file paths and commit messages as they are.`;
};

/** A session started on the person's own words, with no ticket: their words first, then the language to answer in. */
export const loosePrompt = (words: string, locale: LanguageTag = "en"): string => `${words.trim()}\n\n${languageLine(locale)}`;

/** Who merges: the pull request, or, with no remote, the branch into the default branch here. */
export const mergeLine = (merge: boolean, local = false): string =>
  local
    ? merge
      ? "- merging is yours: after link_code, call merge_branch to merge your branch into the default branch here; a conflict is yours to settle — merge the default branch into your branch, resolve it, run the tests, commit, link_code again and merge_branch again; if it does not merge for any other reason (a dirty checkout), or you cannot resolve the conflict, call report_merge_blocked with its message and stop — the person merges it"
      : ""
    : merge
      ? "- merging is yours: after link_code, wait for the pull request's checks with gh pr checks <url> --watch and merge only once they pass, with gh pr merge <url> --squash or the method CLAUDE.md names; never pass --admin or work around branch protection. 'no checks reported' means there is nothing to wait for. If the checks cannot be read at all (an error such as 'Resource not accessible by integration'), do not merge without them: call report_merge_blocked saying the check status could not be read, and stop. If gh pr merge says the branch conflicts with or is behind the default branch, that is yours to settle: merge origin's default branch into your branch, resolve every conflict, run the tests, push, wait for the checks and merge again. If the checks fail, the merge is refused — a permission denied, a safety check, branch protection, a review still required — or you cannot resolve the conflict, do not try another way: call report_merge_blocked with the reason and stop; the human merges it"
      : "- do not merge the pull request; the human merges it";

/**
 * The GitHub issues a ticket's text links ("owner/repo#12"). The work for one may span several tickets, and Tomrade
 * closes it once all of them ship, so a pull request must not close it on merge.
 */
const issueRefs = (body: string | null | undefined): string[] => [...new Set([...(body ?? "").matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/g)].map((m) => `${m[1]}#${m[2]}`))];

/** The issue in the line the inbox and a takeover quote on top. */
const QUOTED_ISSUE = /^> [^·[`]* · \[[^\]]*\]\([^)\s]*\)/;
/** How a takeover's tickets named their issue before they quoted it: under the outsider's text. */
const LISTED_ISSUE = /^## (?:Where this came from|来源)\n\n- Issue \[[^\]\n]*\]\([^)\s]*\)/gm;

/**
 * Where Tomrade itself names the issue an outsider's ticket came from. The first quoted line is Tomrade's, unless it
 * was made before that: a quote that names no issue leaves none, so an outsider can hide the issue but not swap it.
 */
const ownIssue = (body: string): string | undefined => {
  const quote = /^>.*/m.exec(body)?.[0];
  return quote ? QUOTED_ISSUE.exec(quote)?.[0] : body.match(LISTED_ISSUE)?.at(-1);
};

/**
 * The convention for a ticket that answers GitHub issues, without the leading "- "; empty when it answers none. Of an
 * outsider's description only what Tomrade wrote counts: the rest could name any repository.
 */
export const issueLine = (body: string | null | undefined, outside = false): string => {
  const refs = issueRefs(outside ? ownIssue(body ?? "") : body);
  return refs.length
    ? `this ticket answers ${refs.join(", ")}: in commits and the pull request write "Refs ${refs[0]}", never Closes, Fixes or Resolves — the issue may need more tickets than this one, and Tomrade closes it once all of them ship`
    : "";
};

const conventions = (key: string, defaultBranch: string, completionPolicy: "merge" | "human" = "human", local = false, merge = false, body: string | null = null, outside = false) =>
  [
    "Conventions:",
    `- this run owns exactly ${key}; implement only its stated outcome and acceptance criteria`,
    "- use neighboring tickets only for context and dependencies; do not implement their models, screens, flows, APIs, or cleanup while you are here",
    `- before the first edit, name the smallest expected change; before ${local ? "handing the branch over" : "pushing"}, inspect the full diff and remove work that is not required by this ticket`,
    "- if required work belongs to another ticket, report it with note_progress and leave it for a separate branch and session",
    `- every commit message names ${key}; never commit to ${defaultBranch}, stay on your branch`,
    issueLine(body, outside) && `- ${issueLine(body, outside)}`,
    local
      ? `- this repository has no remote: commit on your branch, do not push, do not add a remote, and open no pull request; after the full-diff scope review, call link_code with scopeChecked: true and no prUrl — that moves the ticket to Verifying${merge ? "" : `, and the human merges your branch into ${defaultBranch} here`}`
      : "- after the full-diff scope review, call link_code with the pull request URL and scopeChecked: true — that moves the ticket to Verifying",
    mergeLine(merge, local),
    "- call note_progress with one line at each milestone; it is what the ticket shows while you work",
    local ? "" : "- if git push, fetch, pull or gh fails with an authentication or repository-not-found error, do not switch accounts, edit credential helpers or change the remote; commit locally, call note_progress with 'blocked: push …', and stop — the human owns credentials",
    `- do not mark the ticket done; ${completionPolicy === "merge" ? "the platform completes delivery after all code links merge" : "human acceptance is required, even after code merges; submit required artifacts for review"}`
  ]
    .filter(Boolean)
    .join("\n");

/** The first message of a thread started from a ticket: the ticket, the place, the protocol. How to code is the repository's CLAUDE.md's business. */
export function firstPrompt(input: FirstPromptInput): string {
  const { item, repo, state, branch, blockers, bootstrap, mcpUrl } = input;
  const playbook = bootstrap ? "code.bootstrap" : "code.implement";
  const accepted = (input.decisions ?? []).filter((d) => d.status === "accepted");
  const parts = [
    `${bootstrap ? "Bootstrap" : "Implement"} ${ticketName({ ...item, outside: input.outside }, `${item.key} — "${item.title}"`)}.`,
    languageLine(input.locale),
    `Follow the playbook first: open_playbook("${playbook}").`,
    "",
    "Ticket:",
    ticketText({ title: item.title, body: item.body?.trim(), outside: input.outside }, "(no description yet — read the backlog around it, and ask before assuming)"),
    attachmentsLine(item.body),
    "",
    `Repository: ${repo.name} (${input.local ? "local, no remote" : repo.remote}) · default branch ${repo.defaultBranch} · your branch ${branch}.`,
    input.subdir ? `This workstream's code lives in ${input.subdir}/ inside the repository — you are started there; keep the work under it, and put shared files (CLAUDE.md, CI) at the repository root.` : "",
    state?.hasBrief
      ? "Read CLAUDE.md or AGENTS.md before writing anything."
      : state?.readiness === "scaffolded"
        ? `There is no CLAUDE.md yet: learn the stack from ${state.manifests.join(", ") || "the code"}, and ${
            input.claudeMdBy ? `leave CLAUDE.md alone — ${input.claudeMdBy} is adding it, and a second one would conflict.` : "add a short CLAUDE.md as part of this work."
          }`
        : "The repository has no project in it yet.",
    waitsOnLine(blockers.map((b) => ({ key: b.key, title: b.title, status: b.status }))),
    accepted.length
      ? `Decisions on record (list_decisions has the details): ${accepted.map((d) => `${d.id} ${d.title}${d.areas.length ? ` [${d.areas.join(", ")}]` : ""}`).join("; ")}. Anything cross-cutting outside these: ask, then record_decision.`
      : "No decisions are on record yet: a cross-cutting choice (state management, routing, persistence, deployment shape) is asked about, then recorded with record_decision, never made silently.",
    mcpUrl && bootstrap ? `Tomrade's MCP endpoint for this project, for the repository's .mcp.json and .codex/config.toml: ${mcpUrl}` : "",
    "",
    conventions(item.key, repo.defaultBranch, input.completionPolicy ?? (state?.autoDone ? "merge" : "human"), input.local, input.merge ?? state?.agentMerge ?? false, item.body, input.outside)
  ];
  return parts.filter((p) => p !== "").join("\n");
}

/** Picking a thread back up: where it stopped, what the branch looks like now. */
export function continuePrompt(item: Item, repo: Repo, session: SessionView | null, link: CodeLinkView | null, completionPolicy: "merge" | "human" = "human", local = false, locale: LanguageTag = "en", merge = false, outside = false): string {
  const parts = [
    `Continue ${ticketName({ ...item, outside }, `${item.key} — "${item.title}"`)} on branch ${link?.branch ?? session?.branch ?? "(see the thread)"}.`,
    languageLine(locale),
    "",
    "Ticket:",
    ticketText({ title: item.title, body: item.body?.trim(), outside }, "(no description)"),
    attachmentsLine(item.body),
    "",
    session?.summary ? `Last note: ${session.summary}` : "",
    link ? `Branch: +${link.ahead} −${link.behind} against ${repo.defaultBranch}${link.prUrl ? ` · pull request ${link.prUrl} (${link.prState ?? "open"})` : local ? "" : " · no pull request yet"}.` : "",
    "Check the working tree and the tests, then carry on where you stopped. get_item has the ticket's latest state if you need it.",
    "",
    conventions(item.key, repo.defaultBranch, completionPolicy, local, merge, item.body, outside)
  ];
  return parts.filter((p) => p !== "").join("\n");
}

export const bootstrapBody = (repo: Repo): string =>
  [
    `${repo.name} has no project in it yet. Before any feature ticket can start here, this one settles the stack with the user, scaffolds the project, and writes CLAUDE.md.`,
    "",
    "Done when:",
    "- the cross-cutting choices (language, framework, state, routing, package manager, tests, CI, deployment shape) are recorded as short decision notes under docs/decisions/",
    "- build, test and lint commands run, and CI runs them",
    "- CLAUDE.md at the root explains the stack, the commands, the layout, and the Tomrade conventions (branch `<key>/<slug>`, commits naming the key)",
    "- the pull request is merged"
  ].join("\n");
