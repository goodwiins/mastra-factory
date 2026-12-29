# Mastra Factory performance audit · December 27, 2026

> [Measured update](results.md) · [Offline checks](check.mjs) · [Safe rollout and rollback](rollout.md)
>
> This audit describes the original installation. The experiments in `verify.mjs` target that original source. For the staged implementation, use `measure.mjs`.

**Start with sandbox creation for responsiveness and Review handoffs for delivery time.** In an isolated comparison, checking unchanged branch refs cut the median synchronous portion of a sandbox resume from 221.4 ms to 74.4 ms. A second experiment reduced one tool dispatch from 152.1 ms to 17.0 ms. Neither result establishes 2× faster completed jobs.

The audit used the local app, Node 24.22.3 on Apple Silicon, Mastra Factory 0.35.1 and Core 1.91.0. The checkout had no Git commit. The service and its source were left unchanged. Experiments ran against temporary files. The live database and logs were read only.

## Where the time goes

[The entry point](../../src/mastra/index.ts#L87) uses file-backed LibSQL and Better Auth. The template's PostgreSQL and WorkOS setup does not describe this installation. The board, Claude bridge, permission questions and Git orchestration share a Node process. A synchronous child process holds up unrelated requests and timers. Claude inference, external services and owner responses also contribute to elapsed time.

- The local ledger recorded 26 runs, including 20 completions, four aborts and two without end records. Missing end records do not establish current activity.
- Three completed reviews took 655, 856 and 1,939 seconds. The last two started after the retry update. They recorded 14 Mastra tool invocations combined. Even charging each one an independent 150 ms wait gives only 2.1 seconds against 1,511 seconds combined. Claude's own tools follow a different path. There was insufficient timing data to attribute the remaining time to inference, commands, owner waits or other work.
- Four historical moves into Review were rejected for a missing attached PR. Three cards later entered Review. Their last rejection-to-entry gaps were 20.85 hours for GOO-1218, 16.69 hours for GOO-615 and 9.72 hours for GOO-472. All four rejections predated the current retry installation. The server log records two later automatic recoveries. These gaps include time when the server or PR may have been unavailable. They show why handoff reliability matters, without measuring the current retry loop's delay.

## Ranked findings

### 1. High · Every sandbox refreshes all repositories synchronously

[Registration](../../src/mastra/index.ts#L100) supplies every folder. [Creation](../../src/mastra/locked-sandbox.ts#L181) ignores factory scope and runs [mirror refresh](../../src/mastra/locked-sandbox.ts#L34) and outbox setup serially. Even a resume with no changes launches nine Git processes. A new session adds six more. A slow or missing unrelated project can hold up every session.

| Median of nine calls, warm mirrors | New session | Resume |
| --- | ---: | ---: |
| Current, all three repositories | 262.0 ms | 221.4 ms |
| All three, compare branch names and object IDs first | 114.7 ms | 74.4 ms |
| NOUS only, original refresh | 137.0 ms | 120.1 ms |
| NOUS only, compare first | 53.7 ms | 39.0 ms |
| Both SWE repositories, original refresh | 126.1 ms | 97.9 ms |
| Both SWE repositories, compare first | 61.6 ms | 34.0 ms |

The all-three comparison measured **2.28× for new sessions and 2.98× for resumes** with the same repository scope. Scoped rows are separate experiments with fewer inputs. They retain both SWE repositories. This measures the synchronous `LockedSandbox.create()` call only, excluding checkout, `start()`, model launch and first output.

Use the session's factory ID and resolved repository membership. Keep the provider's synchronous creation contract. Prepare mirrors asynchronously before use, serialize refreshes per mirror and share concurrent work. On uncertain or changed refs, use the existing fetch and prune behavior. Before shipping, test new, moved and deleted branches, packed refs, no origin, altered alternates, concurrent sessions, legacy sessions and preservation of review refs. The benchmark shortcut only demonstrates the unchanged case.

### 2. High · A successful empty PR lookup skips short retries

[Review attachment](../../src/mastra/review.ts#L152) retries exceptions three times with two-second waits. A valid empty response returns immediately. If a newly opened PR appears a second later, the next automatic chance is the [120-second sweep](../../src/mastra/swe-factory.ts#L157). That interval is not a deadline. The sweep awaits every binding serially, skips overlapping ticks and can spend [20 seconds per GitHub call](../../src/mastra/github.ts#L31).

Retry an empty response briefly after a builder reports an opened PR. Recheck the binding, phase, revision and current head before attachment. Keep the slower sweep for recovery after restarts. Test an empty response followed by a match, a genuinely absent PR, a moved card and a changed head. Require exactly one review start.

### 3. Medium · Approved reviews keep polling, and recovery reads the same PR twice

[The eligibility check](../../src/mastra/review.ts#L137) tests the destination but allows Review → Review. Mastra [leaves same-phase outcomes in place](../../node_modules/@mastra/factory/dist/boards/phase-outcomes.js#L229) after the lookup has already happened. Three approved cards had matching active review bindings at inspection. If idle and still matching an open PR on the first branch, that is three unnecessary calls per sweep, or 90 per hour at nominal cadence. This is a projection.

The local fixture reproduced one lookup on each of two sweeps after approval. Skipping same-phase outcomes reduced both to zero. Separately, a successful recovery performed two lookups of the same branch, once in `#waits` and once in `#withPullRequest`. Keep the first check local and perform a single authoritative lookup when attaching. Preserve owner moves, the review limit and fresh-head validation. The duplicate lookup remains in the experimental variant.

### 4. High impact, rare trigger · Equal timestamps can strand a card

[The retry filter](../../src/mastra/review.ts#L143) rejects a report recorded in the same millisecond as stage entry. [Mastra accepts equality](../../node_modules/@mastra/factory/dist/boards/phase-outcomes.js#L173). In an injected same-millisecond case, the sweep left the card in Execute while a direct run-end call moved it. Aligning the comparison restored recovery. None of the seven current outcome records showed equality. Preserve the binding check and test an owner re-entry in the same millisecond before adopting this change.

### 5. High impact during publishing · Network Git blocks the server

[Publisher](../../src/mastra/publish.ts#L138) uses synchronous Git with a 120-second timeout per command, including [remote discovery and push](../../src/mastra/publish.ts#L300). These are timeout settings, not observed delays. The app also repacks objects when [resuming an owner question](../../src/mastra/publish.ts#L258), even for a denial. This applies to the managed publisher. Full-access Claude runs use a separate path.

Move Git work off the event loop. Consume a denied request before doing pack work. Preserve one-use approval, commit checks before publishing, ordering per branch and strict object validation. Verify with a delayed fake remote while timing an unrelated local request.

### 6. Medium · Fixed tool batching adds latency even for isolated questions

[Run.call](../../src/mastra/claude-code.ts#L354) schedules a 150 ms timer per call, including questions marked to be sent alone. A single mock call with an attached reply took 152.1 ms versus 17.0 ms with a 15 ms timer. The test excludes model work and network time. Dispatch isolated questions immediately. Test bursts and count extra model round trips before shortening ordinary batching. Keep approval answers separate.

### 7. Low · The old-job filter copies every card

[Every 15 seconds](../../src/mastra/swe-factory.ts#L374), the filter calls `list()` for each factory. On cache hits this [clones each card](../../node_modules/@mastra/factory/dist/storage/domains/work-items/base.js#L1443). With two synthetic boards of 208 and 32 cards, 101 warm reads returned the same 26 issue IDs using `listShared()`. The median fell from 1.20 to 0.052 ms. At this cadence, the saving is about 5 ms per minute. Defer this change.

## Reproduction and acceptance

Run `pnpm run check` and `node docs/performance/verify.mjs` from the project root. The [runner](verify.mjs) uses the installed compiler, a temporary output directory, the existing local review fixture and the three sibling repositories as local Git sources. It never starts the app, contacts GitHub or starts Claude. It instruments emitted JavaScript for the installed version. The two review variants each passed all 40 existing checks. The runner prints the additional review probes and the bridge and sandbox medians. The separate synthetic board experiment and historical data analysis are excluded.

Measure two outcomes independently after a change. For responsiveness, compare p50 and p95 session request to first visible output, sandbox readiness and event-loop delay under the same concurrency and repository states. For delivery, time builder report to review start and issue acceptance to completed review. Track owner waits separately and include them in total elapsed time. Use [Factory's existing metrics](../../node_modules/@mastra/factory/README.md#health-metrics) with a local exporter plus phase timestamps. Require comparable tasks, model settings, review quality and error rates. Claim 2× for a given outcome only when its median elapsed time halves at the same load without worsening tail latency or dropping work.
