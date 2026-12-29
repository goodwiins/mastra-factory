# How to repeat the Factory comparison

Run these commands in the Mastra Factory project root on macOS with the installed dependencies. The measurements here used an Apple M5 Pro, macOS 27.2.1, Node 24.22.3, pnpm 10.33.0, Apple Git 2.54.0, Mastra Factory 0.35.1 and Core 1.91.0. The setup and Git wrappers depend on this installed version of Factory.

## Quick verification

```sh
node docs/performance/verify-results.mjs
node docs/performance/check.mjs
```

The [results verifier](verify-results.mjs) recomputes the median and p95 for both versions of every timed workload. It checks the 2× classification, matching repository revisions and repeated bundle hashes, operation counts, handoff deliveries, tool batches and unchanged card counts. It checks every exported row in [the summary CSV](measurements/summary.csv) and uses no services. Pass `--csv` to write the full table to stdout, including intermediate steps such as workspace readiness and event-loop delay.

The [test runner](check.mjs) makes private scratch copies and applies or reverses [the patch](changes.patch) there. It verifies both sides against [the file hashes](files.json), then runs `pnpm run check` and the offline tests against the updated code. It works before or after installation. The stored samples predate the first Git commit. The current patch applies to the source in `37516a9` and keeps the automatic PR merge feature on both sides. The original patch and hashes are available in that commit’s `docs/performance` folder. Treat a fresh run on the integrated source as a new comparison.

- The sandbox tests exercise Factory’s own materialization, setup and checkout functions. They cover simultaneous starts, two repositories, packed refs, deleted and rewound branches, interrupted template creation, the wrong origin, an unpublished commit, tracked edits and an untracked draft.
- The [upgrade regression](resume-check.mjs) creates both sessions with the original provider. A disposable control reproduces replacement of both checkouts. The updated provider must preserve the two branch names, unpublished commits, staged and unstaged diffs, and untracked drafts. It also runs Git connectivity checks.
- The offline merge checks exercise trial mode, checks, held files and approval of the exact commit. Review tests cover missing, delayed and changed PRs, previous bindings, same-millisecond visits, late run-end events, owner moves, the review cap, the published-object fallback and real local Git commits.
- Publishing tests use a local bare remote and a simulated GitHub CLI. They include denial, a changed branch, missing imported objects, one-use approvals and concurrent requests. The bridge, risk, outgoing and standing-permission fixtures exercise answer routing and permission checks.
- The mixed bridge check sends two concurrent tool calls and two permission requests in 25 rounds. It verifies the separate simulated Allow and Deny answers for each pair without executing a command. The runner also selects nine gate fixtures with a local stand-in. It redirects historical hard-coded scratch paths only in temporary emitted JavaScript. Running the original gate suite without a selection can start a real model.
- [Installer tests](install-check.mjs) use a new database, a disposable source tree, temporary service names and an ephemeral loopback port. They test deferral, rollback, snapshots, unrelated answers, source drift and an injected write failure after three replacements.

The [build and startup transcript](measurements/checks.txt) records a separate check with private storage, offline dependencies and no provider credentials. The first boot of an empty database reported pending storage migrations and a missing membership table. A second check applied migrations only in disposable databases, initialized the account tables with a signed-out request and verified a clean restart. Better Auth logged a rate-limit fallback for the loopback client. No signed-in production session was opened.

## Timing runs

Each command writes a separate JSON object to stdout. Factory timing logs go to stderr. To retain another run, redirect stdout to a new file outside the watched source tree. Running one suite at a time avoids competition between the large checkout tests.

```sh
node docs/performance/measure.mjs --suite upgrade --samples 25
node docs/performance/measure.mjs --suite chat,cold-chat --samples 25
node docs/performance/measure.mjs --suite session,cold --samples 25
node docs/performance/measure.mjs --suite full --samples 100
node docs/performance/measure.mjs --suite handoff,review,publish --samples 25
node docs/performance/measure.mjs --suite visible --samples 100
node docs/performance/measure.mjs --suite tools --samples 100
node docs/performance/measure.mjs --suite quiet-tools --samples 100
node docs/performance/measure.mjs --suite jobs --samples 100
node docs/performance/stress.mjs
```

The [benchmark runner](measure.mjs) reconstructs the baseline and candidate automatically. Keep the sibling repositories `RAG_system`, `swe-factory` and `swe-factory-app` available at the same relative paths. The session tests read their local Git data. Results include hashes of all remote-tracking branch names and object IDs. A change during a group aborts the comparison. The harness uses private working directories and fresh SQLite databases. Networked services are represented by loopback or in-process fixtures. These commands send no PRs, answer no real owner questions and run no paid inference.

A workload meets the target if the original p50 divided by the candidate p50 is at least 2 and p95 does not increase. The percentiles use nearest rank, with no outliers removed. With 25 samples p95 is the second largest time. Times use a monotonic clock except for the persisted review timestamps and the independent HTTP client. The results describe one machine under local load. The Mac, disk cache and background activity can affect individual runs.

## What each timer includes

| Workload | Start and finish | Controls |
| --- | --- | --- |
| [Upgrade](measurements/upgrade.json) | Construct a sandbox through the first streamed answer containing the correct commit | Both versions begin with mirrors built by the old code. Each pair includes first use, a second new session and a resume. The new template is removed before each first-use sample. |
| [Streamed answer](measurements/chat.json) | Set up the workspace, open a chat, dispatch a tool, read the commit and receive the first matching response bytes | A deterministic executable replaces the model in a disposable home. The client accepts only the fixed `git rev-parse HEAD` request and checks the complete stream. |
| [Workspace](measurements/sessions.json) | Construct a sandbox through a successful Git read, with separate times for the first setup command, readiness and a zero-delay timer | The [session fixture](sessions.mjs) uses the installed environment hook, primary checkout and secondary sync. It verifies both branches, commit IDs, clean files, independent object stores and sampled Git connectivity. |
| [Full-access chat](measurements/full.json) | First HTTP chat request through the expected streamed text from the local executable | The [fixture](full-chat.mjs) starts with two linked folders and a saved LibSQL session. Each conversation gets two requests. It verifies the same conversation ID on resume, both folders and the result of either a plain response or a synthetic MCP tool that counts 32 cards using Factory storage. No sandbox is opened. |
| [Review](measurements/operations.json) | The builder reports the PR through queue persistence and delivery of the first review instruction | The [fixture](reviews.mjs) uses real LibSQL, local Git and [Factory’s dispatcher](dispatch.mjs). The automated test reviewer completes a synthetic review. The lookup takes 40 ms and the new PR becomes visible after 1 s. Reports are evenly spaced over one real 120 s sweep. Both versions receive the same schedule. |
| [Visible PR control](measurements/visible.json) | Same path with a PR available on lookup one | 100 alternating pairs, grouped on fresh boards of 25. All signals and final PR heads are verified. |
| [Publishing](measurements/operations.json) | Show a question, process an answer, publish to a local draft fixture and time a separate HTTP request during the push | Both sides push the same commit to separate local remotes. A 250 ms pre-receive delay begins before the separate HTTP client starts. The [fixture](publish.mjs) checks the pushed revision and refuses reuse. |
| [Bridge](measurements/tools.json) | Local HTTP tool invocation through returning the matching tool result, or launching a process through first streamed text | One continuous synthetic conversation per side. A group sends at 0, 5 and 12 ms or at 0, 10 and 25 ms. Each isolated permission question receives Deny. The [stress test](measurements/stress.json) runs only the candidate. |
| [Bridge after a pause](measurements/quiet.json) | Same bridge, tool groups, mock Deny answers and counts | Wait 180 ms outside each timed tool group so a leftover 150 ms timer cannot affect the next group. The separate launch control still runs without pauses. |
| [Old jobs](measurements/jobs.json) | Read both warm boards and reconstruct the set of issues already represented | The [fixture](jobs.mjs) exposes the private poll in test bundles only. It checks all matching IDs and hashes both lists before and after. |

The session, full-access chat, publishing, six-card recovery, old-job and bridge cases exclude an initial warm-up. The session, full-access chat, publishing, six-card and old-job pairs alternate which side runs first. The three session suites ran in sequence. Some smaller checks ran concurrently with the session suites. A cold test discards all app-side checkout data between trials. It does not flush the operating system’s file cache. The approval sweep runs repeatedly on the same approved card. Bridge batches and the immediate control inside the handoff suite run in blocks. The separate visible-PR control alternates sides. No test includes browser rendering, a real model thinking, a remote GitHub round trip or human response time.

## Historical delivery

The optional query below reads the local ledger in a single transaction. It returns counts and durations without card identifiers or messages. Its results change as work progresses.

```sh
sqlite3 -readonly -header .data/factory.db < docs/performance/history.sql
```

The [query](history.sql) counts the current full-access defaults and materialized sessions. Those counts cannot identify which model or setup path a past run used. It also pairs each completed review with its exact kickoff and the most recent completed work run on that card before review. Card creation, acceptance, work completion, queueing and review completion are different events. Missing acceptance timestamps stay empty.
