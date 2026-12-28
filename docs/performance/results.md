# Mastra Factory performance results · December 27, 2026

**The update met the 2× target in all 12 locked-session tests for the Git question, both full-access chats that read the board, and the delayed PR handoff.** A plain full-access reply took about the same time. There is no measured speedup for delivery of completed work.

**Staged only.** The original server stayed online. Two open runs had two unanswered owner calls when checked. Editing the watched source can drop those questions. The [read-only installation check](install.mjs) correctly deferred the update. The offline tests and build passed. Server checks were signed out and used disposable storage. Follow the [idle-window rollout and rollback](rollout.md) before using the [tested patch](changes.patch).

[Reproduction and controls](method.md) · [Offline checks](measurements/checks.txt) · [All timed metrics](measurements/summary.csv) · [Raw observations](measurements/) · [Original audit](audit.md)

The performance tables show p50 / p95 in **milliseconds**. Historical delivery times use the units shown. A workload meets 2× when the new median is at most half the old median and p95 does not increase. Each side ran the same workload, with every measured sample retained after the stated warm-ups. The tests ran locally on one Mac. They include real Git or Factory operations and deterministic stand-ins for Claude, GitHub and the owner. They exclude model thinking, browser rendering, remote network latency and human wait time.

## Full-access chats

Both projects currently default to full access. The [local snapshot](measurements/history.txt) also shows that 11 of 14 source sessions have materialized a checkout at some point. A direct reply can skip the checkout entirely. This test starts at the local chat request and ends at the first expected streamed text. The synthetic board tool reads 32 cards from Factory storage. It tests the bridge and storage together. It does not time the board UI.

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× |
| --- | ---: | ---: | ---: | :---: |
| New · one board read | 202.9 / 205.4 | 72.22 / 76.22 | 2.81× | Yes |
| Resume · one board read | 203.5 / 207.9 | 72.70 / 75.19 | 2.80× | Yes |
| New · text only | 32.06 / 34.95 | 32.14 / 34.55 | 0.998× | No |
| Resume · text only | 32.43 / 34.76 | 32.62 / 34.57 | 0.994× | No |

[100 pairs per row](measurements/full.json). Each side verified 202 resumed conversations including warm-up. Every process received both project folders and the expected conversation ID on resume. Reusing the active process’s folder scope eliminated 202 repeat project lookups. Plain replies still pay the process launch cost.

## Locked sessions with existing Git mirrors

We asked for the current commit. Timing starts at sandbox construction and ends when the local client receives the correct 40-character Git revision in the response stream. The first start pays for creating a clone template. The next start uses a separate workspace. Resume reopens that second workspace. The SWE Factory project includes both repositories.

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× | Pairs ≥2× |
| --- | ---: | ---: | ---: | :---: | ---: |
| NOUS · first start | 2,164.0 / 2,272.9 | 964.4 / 1,184.2 | 2.24× | Yes | 22/25 |
| NOUS · next start | 2,074.2 / 2,270.4 | 777.4 / 893.7 | 2.67× | Yes | 25/25 |
| NOUS · resume | 2,477.5 / 2,605.4 | 207.4 / 226.5 | 11.94× | Yes | 25/25 |
| SWE Factory · first start | 1,303.9 / 1,411.1 | 633.9 / 761.4 | 2.06× | Yes | 18/25 |
| SWE Factory · next start | 1,299.0 / 1,422.2 | 598.4 / 727.2 | 2.17× | Yes | 19/25 |
| SWE Factory · resume | 1,308.4 / 1,420.1 | 254.7 / 290.2 | 5.14× | Yes | 25/25 |

[25 pairs per row](measurements/upgrade.json). The last column counts individual pairs that halved latency. The first SWE Factory start was close to the threshold. 18 of 25 pairs halved latency. Its 2.06× median leaves little margin for variation in local load.

**The biggest resume gain came from fixing lost work.** The original origin check saw a rewritten local URL. Factory treated that as a different repository and replaced the checkout. A disposable reproduction lost unpublished work. The update compares the stored origin, preserves matching workspaces and refuses a populated mismatched checkout. Across these 50 measured resumes, clone calls fell from 75 to zero. The [upgrade regression](resume-check.mjs) preserved the branch, unpublished commit, staged and unstaged edits and untracked draft in each of two repositories created by the original app.

The [sandbox](../../.data/performance-20261227/new/src/mastra/locked-sandbox.ts) now prepares only linked mirrors, compares branch names and object IDs, and shares simultaneous preparation. Changed refs still fetch and prune. A [validated shallow template](../../.data/performance-20261227/new/src/mastra/clone-template.ts) supplies independent object stores. The two SWE Factory clones can overlap. Git skips a rescan only for a fresh clone with the exact fetched commit already checked out.

### What the checkout contributes

This isolates readiness before starting the chat in the same existing-mirror trials. 5 of 6 readiness cases met the target. The first SWE Factory workspace alone fell just short.

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× |
| --- | ---: | ---: | ---: | :---: |
| NOUS · first start | 1,948.3 / 2,058.2 | 878.6 / 1,094.8 | 2.22× | Yes |
| NOUS · next start | 1,858.8 / 2,051.4 | 692.8 / 793.7 | 2.68× | Yes |
| NOUS · resume | 2,261.8 / 2,388.8 | 123.6 / 139.2 | 18.30× | Yes |
| SWE Factory · first start | 1,091.4 / 1,192.8 | 551.4 / 669.3 | 1.979× | No |
| SWE Factory · next start | 1,085.4 / 1,205.0 | 514.2 / 629.6 | 2.11× | Yes |
| SWE Factory · resume | 1,092.6 / 1,198.2 | 170.1 / 200.5 | 6.42× | Yes |

A separate zero-delay timer scheduled at setup took 225.7–277.0 ms at the median across these cases. It ran in 2.61–2.96 ms after Git preparation moved off the event loop. The timer measures the initial stall. Later pauses need a separate measurement.

### New mirrors and empty application storage

[The second streamed comparison](measurements/chat.json) exercises mirrors created by each version. Warm rows use a prepared cache. Empty-storage rows rebuild it each time. The operating system’s file cache was left alone. 6 of 6 streamed cases met the target.

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× | Pairs ≥2× |
| --- | ---: | ---: | ---: | :---: | ---: |
| NOUS · warm start | 2,176.2 / 2,258.4 | 705.8 / 778.6 | 3.08× | Yes | 25/25 |
| NOUS · resume | 2,391.8 / 2,491.9 | 177.7 / 192.4 | 13.46× | Yes | 25/25 |
| NOUS · empty storage | 2,369.8 / 2,456.0 | 949.4 / 1,064.7 | 2.50× | Yes | 25/25 |
| SWE Factory · warm start | 1,349.2 / 1,373.1 | 620.1 / 672.7 | 2.18× | Yes | 22/25 |
| SWE Factory · resume | 1,335.8 / 1,370.9 | 259.9 / 277.8 | 5.14× | Yes | 25/25 |
| SWE Factory · empty storage | 1,495.8 / 1,562.3 | 664.2 / 721.2 | 2.25× | Yes | 25/25 |

[The separate Git comparison](measurements/sessions.json) ends at a successful Git read and has no chat or MCP work. 6 of 6 cases met the target.

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× | Pairs ≥2× |
| --- | ---: | ---: | ---: | :---: | ---: |
| NOUS · warm start | 1,929.2 / 2,249.6 | 629.5 / 679.8 | 3.06× | Yes | 25/25 |
| NOUS · resume | 2,201.2 / 2,469.7 | 108.0 / 119.4 | 20.37× | Yes | 25/25 |
| NOUS · empty storage | 2,148.4 / 2,704.9 | 866.5 / 1,085.5 | 2.48× | Yes | 25/25 |
| SWE Factory · warm start | 1,090.9 / 1,232.2 | 511.0 / 610.6 | 2.13× | Yes | 23/25 |
| SWE Factory · resume | 1,079.8 / 1,250.8 | 174.2 / 238.2 | 6.20× | Yes | 25/25 |
| SWE Factory · empty storage | 1,298.5 / 1,361.4 | 595.9 / 619.2 | 2.18× | Yes | 25/25 |

## Builder to reviewer

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× |
| --- | ---: | ---: | ---: | :---: |
| PR visible after 1 s · report to queue | 61,384 / 113,014 | 2,106.0 / 2,110.0 | 29.15× | Yes |
| PR visible after 1 s · report to reviewer | 61,393 / 113,025 | 2,116.0 / 2,136.0 | 29.01× | Yes |
| PR already visible · report to reviewer | 72.00 / 81.00 | 66.00 / 71.00 | 1.09× | No |
| Recover six cards | 626.5 / 639.6 | 125.3 / 146.0 | 5.00× | Yes |
| Check an approved card | 42.85 / 43.12 | 0.423 / 0.449 | — | Yes |

The [delayed test](measurements/operations.json) spread 25 builder reports over a real 120-second sweep, with a 40 ms simulated lookup and PR visibility after one second. Both versions delivered one kickoff per card, all 25 in each arm. The updated code used 50 lookups instead of 75. Its short retry avoided the wait for the next sweep. The [immediate control](measurements/visible.json) delivered all 100 kickoffs per arm and saved 6 ms at the median. Halving the original 72 ms would require 36 ms, less than the 40 ms lookup itself.

Factory wrote the queue entry and dispatched the review. Timing ends when a test reviewer receives the first instruction. The [recovery sweep](../../.data/performance-20261227/new/src/mastra/review.ts) uses three workers, checks current ownership and revisions, reads six PRs once each instead of twice, and did zero PR lookups on 25 approved-card sweeps. Tests cover delayed visibility, changed heads, owner moves, same-millisecond visits, restarts and the review limit.

## Responsiveness during managed Git publishing

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× |
| --- | ---: | ---: | ---: | :---: |
| Unrelated HTTP request during push | 261.4 / 265.6 | 0.496 / 0.573 | — | Yes |
| Prepare the owner question | 102.2 / 118.4 | 79.30 / 92.21 | 1.29× | No |
| Process Deny | 41.11 / 50.53 | 0.0056 / 0.0110 | — | Yes |
| Process Allow | 40.26 / 49.91 | 2.04 / 4.21 | 19.75× | Yes |
| Allow through confirmed draft | 422.1 / 470.5 | 350.6 / 365.5 | 1.20× | No |

[25 pairs per row](measurements/operations.json). A local pre-receive hook waited 250 ms while a separate client made an unrelated request. The updated process could respond during the push. The draft itself still waits for Git. The 250 ms delay alone exceeds the 211 ms target for the entire publish step. No GitHub writes occurred. These timings cover the managed publisher. A full-access CLI push takes a separate route.

The [publisher](../../.data/performance-20261227/new/src/mastra/publish.ts) imports and strictly validates objects before asking. Deny consumes the question immediately. Allow rechecks the request and commit. Publishing consumes approval once, rechecks expiry and the tip, and serializes pushes to the same branch. Ratios above 100× are omitted to keep the focus on absolute latency.

## Tool dispatch

| Workload | Before p50 / p95 | Updated p50 / p95 | Median speedup | Meets 2× |
| --- | ---: | ---: | ---: | :---: |
| Single tool | 153.3 / 154.0 | 23.36 / 24.64 | 6.56× | Yes |
| Three tools at 0, 5, 12 ms | 154.0 / 155.3 | 38.01 / 39.75 | 4.05× | Yes |
| Three tools at 0, 10, 25 ms | 38.57 / 85.02 | 38.26 / 40.61 | 1.008× | No |
| Permission request with immediate Deny | 154.0 / 154.5 | 1.73 / 3.24 | 89.09× | Yes |
| Text-only process launch | 42.60 / 47.93 | 33.11 / 41.90 | 1.29× | No |
| After idle · single tool | 152.9 / 154.2 | 23.54 / 24.32 | 6.49× | Yes |
| After idle · 0, 5, 12 ms | 154.1 / 155.4 | 38.09 / 39.25 | 4.04× | Yes |
| After idle · 0, 10, 25 ms | 154.9 / 156.0 | 38.17 / 39.72 | 4.06× | Yes |
| After idle · immediate Deny | 153.6 / 154.6 | 1.84 / 2.44 | 83.51× | Yes |

There were 100 samples per row. In the [continuous conversation](measurements/tools.json), both versions returned all 707 tool results and handled 101 isolated permission requests including warm-up. The original bridge sometimes split later groups because old timers were still running. The update needed 404 turns, down from 763. The 25 ms spread gave essentially the same median in that run.

The [idle control](measurements/quiet.json) waited 180 ms outside the timer for each group. Both versions then needed 404 turns. The [updated bridge](../../.data/performance-20261227/new/src/mastra/claude-code.ts) used a single 20 ms timer, with one 12 ms extension for a group. Permission questions went separately. A [longer run](measurements/stress.json) returned 2,807 tool results and handled 401 questions in 1,604 turns. A separate mixed test matched 50 concurrent permission answers to the right actions alongside 50 ordinary tool results. The owner’s actual response time is excluded.

The [old-job poll](../../.data/performance-20261227/new/src/mastra/swe-factory.ts) took 1.17 / 1.31 ms before and 0.0538 / 0.0709 ms after. The [filter test](measurements/jobs.json) returned the same 26 issues out of 240 cards without changing the cache. This meets 2× but saves only about 1 ms every 15 seconds.

## End-to-end delivery

**No paired production measurement exists.** The [read-only snapshot](measurements/history.txt) had 26 runs, including 20 completed, four aborted and two without an end record. Only three completed reviews were available. None had an acceptance timestamp.

| Completed review | Created to finish | Last completed work to review start | Queue to review start | Review duration |
| --- | ---: | ---: | ---: | ---: |
| 1 | 33.96 h | 23.17 h | 609 ms | 1,939.0 s |
| 2 | 34.90 h | 20.85 h | 868 ms | 655.4 s |
| 3 | 34.95 h | 9.72 h | 564 ms | 855.8 s |

Those long gaps span older retry behavior and may include time with no PR, server activity or owner response. The local two-minute sweep test cannot explain them. To measure delivery after installation, pair comparable accepted work through completed review, record queue and owner waits separately, keep those waits in the total, and compare quality, aborts, missing reviews and duplicate starts alongside p50 and p95.
