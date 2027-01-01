# Packages

Every package in this workspace, what it is for, the key it claims on the cordis context (if any), and what it builds on. `apps/desktop/tomrade.yml` decides which of them the app loads; [`docs/architecture.md`](../docs/architecture.md) explains how they fit together.

## Two scopes

Packages are `@tomradex/*`; the app alone is `@tomrade/desktop`. That is deliberate, not a half-done rename:

- `@tomradex` is the scope on npm. The plugin SDK and its companions are published there, and so are the declarations full-mode plugins compile against, so renaming any of them breaks every plugin that installs them.
- `@tomrade/desktop` is the app and is never published. Electron names a checkout's data folder after it (`~/Library/Application Support/@tomrade/desktop` on macOS; the installed app uses its product name, `Tomrade`), so renaming it would move a checkout's data folder and its keychain key. `apps/desktop/electron-builder.yml` says the same.

## What npm gets

Every package keeps `"private": true`, so `npm publish` from a source folder fails. `scripts/npm-release.mjs` publishes instead: it stages a separate manifest for each package under `build/npm/`, with `workspace:*` dependencies pinned, versions set and, for the CLI and its host, the code bundled. `.github/workflows/release.yml` runs it on each `v*` tag and `.github/workflows/npm-packages.yml` daily on `main`.

- **SDK line**: `domain`, `plugin-sdk`, `plugin-cli` and `plugin-host`, at the SDK's version. Each says so in its own `package.json` with `"tomrade": { "publish": "sdk" }`, and the release script reads that mark, stopping if it disagrees with what the script stages. What `domain` and `plugin-sdk` export is public API: plugins compile against it, and full-mode plugins run against the app's own copy, so a release that removes a name says so in its notes. Code only the app uses goes behind a subpath the published manifest leaves out, as `@tomradex/domain/model-errors` does.
- **Declarations only**: every other `@tomradex` package with `exports`, which is all of the ones below except `ui`, at the app's version. Full-mode plugins compile against these types; the running Tomrade supplies the code.
- **Not published**: `ui` and `apps/*`.

**ctx** is the service a package provides, read as `ctx.<key>` by everyone else. `ipc`, `alerts` and `desktop-surface` only declare a contract; the desktop shell supplies the implementation. **Builds on** lists the package's workspace dependencies from its `package.json`, leaving out `domain`, `contracts`, `ipc`, `db` and `settings`, which most packages use.

## Foundations

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `domain` | Shared types, zod schemas, typed errors and the backend's `defineWords`. No I/O, no context. SDK line on npm. | — | — |
| `contracts` | What packages read of each other's services through `ctx.get`, named once (`contract`, `localeOf`, the troubleshooter's `Check`), and the helpers they share: `errorMessage`, `bestEffort`, atomic JSON files. Backend only. | — | — |
| `ipc` | The typed channel contract between the main process and the renderer. | `ipc` | — |
| `db` | A pool of SQLite caches (`hub.db` plus one file per project), the core schema, plugin migrations. | `db` | — |
| `hub` | This machine: its id, its Hub folder, the projects and checkouts it knows. | `hub` | — |
| `hub-cloud` | The optional account: Hub metadata in Supabase, encrypted sessions, an offline outbox, and the account's machines — what each can do, which are online, and which tickets each is working on. | `cloudHub` | hub, projects, storage |
| `machine-setup` | What this machine still lacks: finds git, and installs it with the system's own mechanism on a click where there is one (macOS Command Line Tools, winget). | `machineSetup` | — |
| `settings` | File-backed settings; plugins register sections by zod schema. | `settings` | hub, oplog, tools |
| `write` | The write protocol: the `write/pre-commit` waterfall and the default policies. | — | — |
| `oplog` | The append-only mutation log: append, read, undo. | `oplog` | hub, write |
| `tools` | The one tool registry, with guarded execution, for the assistant and MCP alike. | `tools` | write |
| `contributions` | Declarative UI contributions: commands, badges, status items, detail sections. | `contributions` | items |
| `testkit` | Boots a fresh in-memory context for tests. | — | boards, extensions, fields, hub, items, memory, oplog, plugin-sdk, projects, storage, write |

## The backlog

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `projects` | Projects, the scope every board and issue lives in. | `projects` | hub, tools |
| `boards` | Boards (workstreams) and the views that slice them. | `boards`, `views` | oplog, tools, write |
| `fields` | The field registry: built-in fields plus user-defined ones. | `fields` | tools |
| `items` | Issues, labels and relations, written through the write protocol. | `items` | boards, fields, oplog, settings, tools, write |
| `deps-graph` | The Dependencies graph and the "blocked" badge over `Item.blocks`. | — | plugin-sdk |
| `inbox` | A project's inbox: feedback waits here until triaged into tickets. In a digest: how many wait. | `inbox` | boards, contributions, digest, fields, items, storage |
| `inbox-github` | GitHub issues as an inbox source. | — | github, inbox, items, repos |
| `inbox-tomrade` | Feedback sent from the app as an inbox source, for Tomrade's maintainers. | — | contributions, inbox |
| `inbox-triage` | The worker model proposes a kind, duplicate and reply for each new inbox entry. | — | agent-backlog, inbox, items, llm |
| `schedules` | Routines: a ticket from a template, or a prompt to the assistant, on a cadence. Also wake-ups: an agent's one-shot return to its own conversation, at a time or when a ticket reaches a status. In a digest: the wake-ups still to come. | `schedules` | agent, boards, code-link, digest, items, tools |
| `night-shift` | Auto run: the agent plans a batch of tickets on the dependency graph, then works through it by dependency, in terminal panes or background sessions, within limits on concurrency, time, spend and failures. A night shift is its time-limited kind. While a run goes, a session changes its plan with `edit_night_shift` in one call, all or nothing: new tickets, existing ones, what waits on what. It is made at once on the person's own words, and put to them first where an outsider's text would reach an agent, an agent at work would stop, or nothing tells who asks. A ticket in its queue that a session rewrote after reading an outsider's ticket starts only once the person has read it as it stands. A run may be given a goal: with nothing left to do, its model checks the goal against what was delivered, files what is missing and goes on, within a number of rounds and the run's other limits, or ends saying what needs the person. In a digest: the tickets it will start once what they wait on lands. | `nightShift` | agent, change-review, code-link, contributions, digest, dispatch, items, memory, tools |
| `takeover` | Reads a repository's unmerged branches, idle worktrees, GitHub issues and, with leave, local agent sessions into a draft backlog; only what a person ticks is written. | `takeover` | agent, agent-backlog, boards, code-link, git, github, inbox, inbox-github, items, llm, repos, settings |
| `build-page` | The public build page: the roadmap and changelog a person ticked and a feedback link, previewed, then published as one static page to their own repository's GitHub Pages. | `buildPage` | github, inbox-github, items, projects, repos |
| `pr-feedback` | Failed CI, reviews and people's comments on a ticket's pull request reach the agent working that ticket. | `prFeedback` | agent, code-link, github, hub, items, repos |
| `change-review` | A person's comments on the lines of a ticket's diff, and a reviewing agent's findings beside them (`read_review_changes`, `submit_review_findings`), kept on this machine and handed in one batch to the session working the ticket: its terminal pane, its background conversation, or as text to copy. And an agent's review of a ticket's changes: started on a click, or by itself when the ticket is delivered (as the ticket, an auto run going, the project, or this machine says, in that order), in a read-only conversation of its own that is told the ticket and none of its author's words; its findings wait on the person unless they turned on handing them to the agent, three rounds at most. | `changeReview` | agent, code-link, dispatch, hub, items, settings, tools |
| `watchdog` | Tells the person when a run seems stuck, repeats itself or goes nowhere; it never touches the run. | `watchdog` | agent, items, llm |
| `pickup` | Checks new inbox entries and failing CI on the default branch against rules the person wrote, and records what it would have taken on; a rule can be tried on the last 90 days. It starts nothing. | `pickup` | inbox, inbox-github, github, repos, boards, items, llm |
| `digest` | What changed in a project since the person was last told, as facts with no model: each ticket that moved, the tickets agents filed, the tickets whose last blocker closed and the ones gone stale, plus what other packages register as sources (code-link, attention, inbox, schedules and night-shift do); one position a project on this machine, moved only when a reading is told; `read_digest` for agents; `renderDigest` writes a reading as fixed sentences by section, in English and Chinese; `startOffers` picks the tickets that just became ready to start. It sends nothing. | `digest` | items, oplog, tools |
| `attention` | Everything an agent waits on the person for, across open projects, as one list: questions and permissions, terminal sessions that ask, pull request feedback and review findings that could not go to an agent, merges Tomrade could not make, a shared machine's requests, runs that stopped or seem stuck. Read again shortly after anything that could change it; the desktop shell tells the person about it. In a digest: that list, and deliveries that wait for review. It also keeps the notification settings and the person's quiet hours: `holds` says whether a notice to their chat or phone waits, and `attention/quiet-ended` says when what was held may be told. With a digest cadence set, `batches` says news that does not need the person now is no longer sent one by one, and `attention/digest-due` says when a slot begins. | `attention` | agent, change-review, code-link, digest, dispatch, items, pr-feedback, settings, watchdog |
| `roles` | A project's roles: named ways of working a ticket (which coding agents to try in which order, how far a session may go, what more its agent is told, what it asks of a machine), two built in and the rest a person's own, kept with the project so every machine of it reads the same; and the scale permission modes are measured on. | `roles` | agent, db, ipc, storage |
| `dispatch` | Work from the account's other machines: whether this machine takes it and within which limits, decided here whatever the request says, with a record of every request taken or turned away; and the account's queue of tickets sent between its machines — sending one, taking one meant for this machine, starting it as Start does, and stopping it when it is taken back; and the rules for where a ticket should run; and the agent's tools for it: listing the account's machines, sending a ticket with the person's yes, taking it back, by its labels and by the role it is worked as; and this machine shared with one other person at a time, whose tickets wait for its owner's yes here. | `dispatch` | code-link, hub, hub-cloud, roles |
| `onboarding` | The first run's tour project, seen-hints, and the playbook that explains Tomrade. | `onboarding` | agent, boards, hub, inbox, items, keybindings, projects |
| `announcements` | Announcements published to every install, each shown once per machine. | — | contributions, plugin-sdk |

## Storage, files and code

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `git` | Running git: the promptless environment, the command runner, one folder's helpers, remote URLs. A plain library. | — | — |
| `storage` | The project folder as the truth: its text artifact, providers, flush and refresh. | `storage` | alerts, contributions, git, hub, oplog, projects, write |
| `storage-git` | Any git repository as a project's destination: the storage provider for a git URL, not the library that runs git (that is `git`). | — | storage |
| `storage-github` | GitHub as a destination: finds or creates the repository. | — | github, storage, storage-git |
| `github` | The one GitHub account this machine uses: token, REST client, git credential helper. | `github` | git, storage |
| `files` | A project's files: a versioned folder tree, backends, sync, conflicts, pinned versions. | `files` | agent, boards, contributions, git, hub, items, oplog, storage, tools, write |
| `files-github` | GitHub as where a project's files are shared. | — | files, github |
| `notes` | Files read as notes: wiki links, backlinks, tags, full-text search, the journal. | `notes` | files, tools |
| `repos` | The code repositories workstreams stand for, their checkouts, agent worktrees. | `repos` | boards, git, hub, storage, tools |
| `code-link` | A ticket's branches, pull requests and coding sessions; status from git; Start; a finished ticket's worktree removed once nothing in it would be lost; a ticket's changes as a diff, by branch, commit, working tree, review or one run of an agent. In a digest: merges, delivered tickets whose pull request is green, sessions that failed or were lost. | `codeLink` | agent, boards, contributions, digest, engine-kit, git, github, herdr, hub, items, llm, mcp, memory, oplog, plugin-sdk, repos, storage, tools, write |
| `herdr` | herdr on this machine: its socket, server and panes. Optional. Off Windows it is also `terminals`, the backend the Terminal window and code link run panes on; it reads the agents herdr has no manifest for (CodeBuddy Code) off their panes itself, with the pty host's screen reading. | `herdr` | engine-kit, pty-host |
| `pty-host` | `terminals` on native Windows: a detached pty host Tomrade starts itself (node-pty over ConPTY), speaking herdr's shapes. It names the agent in each pane by Windows' process table and reads its idle / working / blocked off the screen with herdr's detection manifests (a copy in `agent-detection/`) and Tomrade's own for agents herdr has none for (`src/manifests-tomrade.ts`). Loaded on Windows only; elsewhere the app carries only its screen reading (`@tomradex/pty-host/screens`), for herdr's service. | `terminals` | — |
| `code-sessions` | The Terminal window: terminals (herdr's, or the pty host's on Windows) and code sessions side by side, with the assistant panel's conversations in its session bar; what its panes show is recorded, for an ended session's or a closed terminal's raw-output replay; `tomrade term` answers from the person's own terminal. | — | agent, change-review, code-link, contributions, desktop-surface, herdr, items, mcp |

## Agents

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `memory` | What a project remembers for every agent that works in it: its brief, its rules, its decisions, and the lessons one session leaves for the next. `deliver` tells an agent, `recall` searches, `remember` is the only way to write, and cannot confirm anything: that is the person's, asked by Tomrade or in Project settings. Entries are rows of the project, written out as `rules.md` and `docs/decisions/` for people to read; a file changed by another way is asked about. The brief is kept as one text in the `brief` namespace, whose tick says whether it travels, and read as one fact for each `## Heading` (`facts.ts`, `brief-store.ts`). Lessons stay in a file of this computer (`memory.db`), told as unconfirmed until the person confirms them. Entries go through a `MemoryStore`, for Tomrade always a table; plugins offer others with `ctx.memory.store` for a copy of the person's own (`docs/plugin-api.md`). Tools: `remember`, `recall`, `review_memory`, `update_project_brief`. | `memory` | db, digest, hub, llm, oplog, projects, settings, storage, tools |
| `memory-notes` | A copy of personal memory as Markdown notes in a folder the person picks, such as one in an Obsidian vault. | — | contracts, domain, memory |
| `agent` | The agent platform: threads, runs, ledger, workflows, run undo, the registries. | `agent` | fields, hub, llm, memory, oplog, tools, write |
| `agent-backlog` | The backlog method: playbooks, dossier, `find_similar`, `plan_and_apply`, dedup policy. | — | agent, boards, items, llm, tools |
| `llm` | Model profiles and roles behind one interface; OpenAI-compatible and Anthropic adapters. | `llm` | desktop-surface, web-search |
| `engine-loop` | The in-app conductor: a model reasoning over the tool registry, guided by playbooks. | — | agent, llm, tools |
| `engine-scripted` | The no-model conductor: runs registered workflows from a menu. | — | agent |
| `engine-kit` | What every local-agent engine shares: finding and starting its CLI, JSON lines, the JSON-RPC peer, the turn frame, the pooled runtimes, prompts, the MCP link, the lent CLI model. | — | agent, llm, mcp |
| `engine-claude-code` | Claude Code as conductor, with Tomrade's tools over MCP. | — | agent, engine-kit, llm, mcp |
| `engine-codex` | Codex (app-server) as conductor. | — | agent, engine-kit, llm, mcp |
| `engine-pi` | The Pi coding agent as conductor. | — | agent, code-link, engine-kit, llm, mcp |
| `engine-acp` | One conductor for agents that speak ACP; the agents official plugins describe. | `localAgents` | agent, engine-kit, llm, mcp, plugin-sdk |
| `agent-setup` | One-click agent setup: installs a chosen agent's CLI in the background, watches its sign-in until it works, and updates the CLI when the person asks. | `agentSetup` | agent, engine-kit |
| `acp-registry` | Agents added from the ACP registry (Zed + JetBrains's catalog): each becomes a local-agent declaration, installed with npm, run through npx and signed in the way the agent lists. | `acpRegistry` | agent, engine-acp, engine-kit, plugin-sdk |
| `shell` | A bash tool for in-process engines, asked before each command, never served over MCP. | — | tools |
| `web-search` | `web_search` and `web_fetch` for every engine, answered by a registered provider. | `webSearch` | tools |
| `web-search-tavily` | Tavily as that provider, with the person's own key. | — | web-search |
| `archify` | Archify diagrams as tools. | — | agent, files, tools |
| `doctor` | The troubleshooter: checks what failed, says what to do, sends a report. | `doctor` | agent, contributions, llm, projects, tools |
| `mcp` | Serves `ctx.tools` over MCP on 127.0.0.1. | `mcp` | contributions, tools |
| `mcp-client` | External MCP servers whose tools join `ctx.tools`. | `mcpClient` | engine-kit, tools |
| `im` | Chat-app transports over the agent: bindings, authorized inputs, replies. Adapters are plugins. | `im` | agent, contributions, oplog, plugin-sdk, projects |

## Desktop

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `ui` | The React renderer; draws plugin contributions with its own primitives. Not published. | — | agent, announcements, fields, hub, hub-cloud, notes, repos, storage |
| `desktop-surface` | Contract for plugin-owned auxiliary windows. | `desktopSurfaces` | — |
| `alerts` | Contract for system notifications and sounds. | `alerts` | — |
| `pet` | The task-state companion, in the panel or on the desktop. | `pet` | agent, contributions, desktop-surface |
| `theme-image` | The pictures behind custom themes, kept on this machine; an assistant conversation, or the picture's own palette, turns them into a theme. | — | agent, settings, tools |
| `keybindings` | The default shortcuts and the person's rebound ones. | — | — |

## Plugins

| Package | Role | ctx | Builds on |
|---|---|---|---|
| `plugin-sdk` | The extension contract: `definePlugin`, the async `PluginContext`, the manifest. SDK line on npm. | — | — |
| `extensions` | The host side of that contract: namespaces, attribution, time-limited callbacks. | — | agent, alerts, boards, contributions, desktop-surface, fields, herdr, im, inbox, items, llm, oplog, plugin-sdk, projects, tools, web-search, write |
| `plugins` | Loads and manages the composition: rows, modules, installed extensions. | `plugins` | extensions, plugin-kit, plugin-sdk |
| `plugin-kit` | Package format, digests, signatures, the lock file, the static analyzer. | — | plugin-sdk |
| `plugin-cli` | `tomrade-plugin`: init, build, dev, test, check, pack. SDK line on npm. | — | plugin-host, plugin-kit, plugin-sdk |
| `plugin-host` | The Tomrade a plugin is tested against. SDK line on npm. | — | agent, alerts, contributions, desktop-surface, engine-acp, extensions, im, llm, testkit, tools, web-search |
| `plugin-studio` | Tools for an agent to write a plugin, loaded only at a build a person confirmed. | — | agent, plugin-cli, plugin-kit, plugin-sdk, plugins, tools |
| `community` | The plugin store: browse, install (digest-checked), update, revoke, report, publish. | `community` | git, github, hub-cloud, plugin-cli, plugin-kit, plugin-sdk, plugins |

## Apps

| App | Role |
|---|---|
| `apps/desktop` | The Electron shell: boots the context from `tomrade.yml`, supplies the IPC transport, alerts and windows, packages the installers. |
| `apps/store-admin` | The store's admin tool (`tomrade-store`): reports, revocations, official signatures. |
