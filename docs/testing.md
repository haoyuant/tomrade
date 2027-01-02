# Testing

`pnpm test` runs vitest over every package. After vitest's own output it prints one more block, **Failures by kind**: the count of each kind, then one line per failing test (or suite, file, or unhandled error) with the line of the error that decided it.

```
Failures by kind: real 1 · network 2 · timeout-under-load 0  (merge rule: docs/testing.md)
  real                packages/items/tests/items.test.ts > ranks a new card — expected 2 to be 1
  network             packages/x/tests/y.test.ts > reads the catalog — getaddrinfo ENOTFOUND tomrade.com
  network             packages/x/tests/z.test.ts > pushes — fatal: unable to access 'https://github.com/a/b/': Could not resolve host: github.com
```

The reporter is `packages/testkit/src/failure-kinds.ts`, listed after `default` in `vitest.config.ts`.

## The three kinds

- **`timeout-under-load`**: vitest's own limit ran out, `Test timed out in …ms` or `Hook timed out in …ms`, and nothing else about the test failed. So did a test's own wait, when its error carries no cause: `Timed out in waitFor!`, `Timed out in waitUntil!`, or a polling helper's bare `timed out`.
- **`network`**: the error, or one of its causes, is the network not being there: DNS (`ENOTFOUND`, `EAI_AGAIN`, `getaddrinfo`, `Could not resolve host`, `no such host`), a refused, reset or timed-out connection (`ECONNREFUSED`, `ECONNRESET`, `connect ETIMEDOUT`, `Failed to connect to … port …`), an unreachable network, a proxy that refused or could not tunnel, and TLS or certificate failures. git, curl and `gh` output wrapped in an ordinary error counts.
- **`real`**: everything else. An assertion is always `real`, whatever its message mentions. So is a refusal from a socket file, or from a loopback port that no `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` names: that is a server the test started, not the network. So are a poll that never matched (`Matcher did not succeed in time.`, which carries the assertion), a wait whose error has a cause, a child process that outlived its own limit (`spawnSync … ETIMEDOUT`), and a bare `fetch failed` with no cause.

When the reporter is unsure, it says `real`. A test with several errors is `real` if any of them is, then `network` (a network wait often ends in a timeout), then `timeout-under-load`.

vitest's own limit is 5 s a test and 10 s a hook on a developer's machine, so a slow test shows there, and 60 s for both on Windows and wherever `CI` is set, whose machines are now and then several times slower. A test that names a limit of its own keeps it, unless it is written with testkit's `spawnBudget`, which triples it on Windows and on CI.

## Before calling a failure "load"

Check which `node` runs the tests. On macOS a notarized node outside Homebrew (nvm's, for one) can make every child process wait while the system checks it online: 30–50 s per spawn on the maintainer's Mac, against about 50 ms for Homebrew's. The whole suite took 808 s with 80 failures under nvm's node and 55 s with 1 failure under Homebrew's (2026-10-18). Mass timeouts are this, not the code under test.

`pnpm test` (`scripts/test.mjs`) picks the node for you and prints it first: `TOMRADE_TEST_NODE` when set, else on macOS the first adhoc-signed or unsigned node among the current one, those on `PATH`, `/opt/homebrew/bin/node` and `/usr/local/bin/node`, else the current one. Its directory goes first on `PATH`, so fakes started as plain `node` use it too, and vitest's workers inherit it as `process.execPath`. It also times one `node -e 0` while the run starts and warns when that takes over 1 s; the warning never holds the run. A full run (no path or file named) also waits its turn: one full `pnpm test` at a time on this machine, through a lock in the system temp folder; the next one prints `waiting for the test run in <worktree> (pid N)` and starts when it ends, and a lock whose run is gone is taken over. Runs of a file or package skip the lock. vitest uses at most 4 workers; `TOMRADE_TEST_WORKERS` changes that. `pnpm test:ui` runs under Electron, whose spawns go through Electron's own binary, so it is not affected.

## While working on a ticket

Iterate with `pnpm test:related`: it lists the files changed against `origin/main` (commits, staged and unstaged edits, and new untracked files) and runs `vitest related` on them, so only tests that import them run. When no test imports any of them (a script, a fixture), it runs the `tests/` of the packages they are in. A change to `package.json` or the vitest config makes every test related. It never takes the full-run lock. Where it picks far more than the change can affect, run the test files that cover what you changed instead, and say so.

That is enough before opening the pull request too, and again after merging `main` into the branch: CI runs the whole suite on every pull request, while a full run here can take a quarter of an hour and holds up every other full run on the machine. The description reports the last run made here and says which tests it ran.

Run the full `pnpm test` here only when it is needed:

- the change reaches nearly everything: the vitest config, `packages/testkit`, or a package most others build on (`db`, `domain`);
- the related tests cannot tell: files were deleted or renamed, what changed is found at run time rather than imported, or it matters on macOS or Windows alone, since CI is Linux;
- CI failed in a way that the related tests do not show.

## On CI

`.github/workflows/ci.yml` runs the suite in four parts at the same time, each on a machine of its own (`pnpm test --shard=1/4` to `4/4`; the same command runs a part here), beside a job for the types and lint. Each part prints its own **Failures by kind** block, so read all four. The check that `main` asks for, **Typecheck and test**, passes only when every one of these jobs did: one that failed, was cancelled, ran out of time or was skipped fails it. To run failed parts again, use "Re-run failed jobs", which takes all of them, not one part by itself.

A part may take 30 minutes. vitest puts files into parts by a hash of their path, not by how long they take, so a part can never be shorter than its longest file. When a part comes near the limit, split its longest file first.

## When a pull request may merge with failing tests

Merge only once CI has finished on the last commit: a green run of the related tests here does not stand in for it. Whether the failures are CI's or this machine's, a pull request may merge with failing tests only when **both** hold:

1. Every failure is `timeout-under-load` or `network`. Any `real` failure blocks the merge.
2. The same tests fail the same way on `origin/main`: run those test files there and compare the kinds.

The pull request's description carries the **Failures by kind** block from the run it was judged on, the `node` that ran it, and the result of the comparison with `origin/main`.

Reruns are capped: a `network` failure is rerun at most once, a `timeout-under-load` file at most twice. After that, record it and report it; never loop.

## Tests that need the network

A test never needs the network to pass. Either it answers itself (a local server on `127.0.0.1`, an injected `fetch`, a fake binary first on `PATH`), or it is opt-in and skipped unless its flag is set, like the `TOMRADE_LIVE_*` suites (`TOMRADE_LIVE_CC=1 pnpm test` runs the real Claude Code). A restricted network must show up as `skipped`, never as a timeout.

To check, restrict the network for one run, for example by pointing every proxy at a closed local port so git, curl and `gh` fail at once:

```sh
HTTPS_PROXY=http://127.0.0.1:19 HTTP_PROXY=http://127.0.0.1:19 ALL_PROXY=http://127.0.0.1:19 \
NO_PROXY=localhost,127.0.0.1,::1 NODE_USE_ENV_PROXY=1 pnpm test
```

Without `NODE_USE_ENV_PROXY=1`, Node's own `fetch` ignores the proxy variables and still reaches the network.

## Evaluating the agents

`pnpm eval:backlog` puts the same conversations to each engine (the loop, the built-in pi, Claude Code, Codex) through the app's real turn path and checks what they left in a sample project. It spends real quota, so a person starts it, never CI or an agent on its own; the options are at the top of `apps/desktop/scripts/backlog-eval.mjs`. Run it after changing a prompt, a playbook or an engine, and before a release:

```sh
TOMRADE_EVAL_PRESET=deepseek TOMRADE_EVAL_COMPARE=artifacts/backlog-eval/<earlier run> pnpm eval:release
```

- `eval:release` builds the backend, then runs the few cases marked `release`, three times each. Most stand for a failure seen in a real run, named in `seen`; when an agent fails in use, add a case with the words that led to it and a check of what it left, and never with a person's own project text.
- The report in `artifacts/backlog-eval/<time>/report.md` names the commit under test, each engine's model and the repetitions. Turns stopped by a limit, an empty balance, a lost sign-in or a service's own error are listed as not judged and lower no rate; an engine that crashes or runs past the time limit has failed.
- `pnpm eval:compare <before> <after>` compares two runs already made and spends nothing (it needs `pnpm build:backend` once). It takes only cases asked in the same words, and says when a model or an agent's version differs too.
- A run in the app keeps the version that drove it (`app_version` in `plugin_agent_runs`, `dev` for a checkout), shown when the pointer rests on the line under the reply. Runs from before that say the version is unknown.

## Checks and probes that start herdr

The Terminal window's sessions live on the person's own herdr server, and an agent working a ticket often runs inside one of its panes. Every pane exports `HERDR_SOCKET_PATH` (the person's socket), `HERDR_PANE_ID` and friends, and `HERDR_SOCKET_PATH` wins over `HERDR_SESSION`. So a check or a throwaway probe that sets only `HERDR_SESSION` still reaches the person's server from a pane, and its closing `herdr server stop` ends every session in the Terminal window. A check that starts herdr (`test:code-sessions` and `test:tomrade-command` do) drops `HERDR_SOCKET_PATH`, `HERDR_CLIENT_SOCKET_PATH`, `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID` and `HERDR_ENV` from its environment first, takes a session name of its own per run, and stops a server only after `herdr status` names that session's socket. Never run a bare `herdr server stop`.
