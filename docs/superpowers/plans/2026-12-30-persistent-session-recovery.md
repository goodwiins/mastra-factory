# Persistent Claude session recovery implementation plan

> **For agentic workers** Use superpowers:executing-plans or superpowers:subagent-driven-development to implement each task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal** Resume a completed Claude Code conversation after a Factory restart without replaying earlier work or inheriting a pending approval.

**Architecture** Factory owns the chat and resolves the worktrees on every launch. A private checkpoint binds the CLI conversation ID to the exact chat, completed history and working context. The existing CLI bridge consumes that checkpoint before handing the next user input to a new process.

**Tech stack** TypeScript, Node.js >=22.19.0, the installed Claude Code CLI and the existing loopback bridge.

**Spec** [Recovery contract](#recovery-contract)

## Global Constraints

- Keep the existing CLI sign-in, launch environment, gate hooks, MCP routing, worktree reservations and locked model settings.
- Store only a version, a Claude conversation UUID and a keyed digest. Keep prompts, directories, credentials, tool results and approval decisions out of the file.
- Use the local test worker. No paid model calls, project settings changes or live Factory restart.

## Recovery contract

Resume only when fresh user messages follow the same completed conversation in the same thread and project scope. Supply current instructions and tools on every launch. A missing or unusable checkpoint starts from Factory history. A rejected CLI resume can retry once with that history only on a definite missing conversation before work starts. A crash, Stop, unfinished tool exchange or model error cannot save a continuation or cause an automatic replay. An orphaned approval must never reach a new worker as an instruction.

## Review Focus

- Edits far before a common ending such as “Done.” must invalidate the match.
- A secondary repository, branch, owner or recreated worktree can change under an unchanged chat ID.
- A final answer may follow a tool result in a different HTTP request, with streaming enabled.
- A stale ID must not lead to a retry after partial output, approval or tool activity.
- Restarting mid-turn must leave the previous checkpoint spent and the next gate active.

### Task 1 — Recover a completed turn

**Files** Create `src/mastra/claude-recovery.ts` and `src/bridge-recovery-check.ts`. Modify `src/mastra/claude-code.ts` and `src/mastra/swe-factory.ts`. Extend `src/places-check.ts` for production scope.

**Interfaces** Expose `ClaudeRecovery(data: string, secret: string)`. Its `begin(chat: string, scope: Scope, messages: Message[]): Checkpoint` yields optional `resume: { id: string, input: string }` and `save(id: string, history: Message[], answer: string): void`. Scope carries the model, offered tools and ordered folders, including Factory ownership, repository and branch metadata.

- [x] Run a real bridge process with a stand-in CLI. Complete a streaming turn, restart the bridge and inspect the next worker's arguments and input. Cover edited history, side threads, changed scope and corrupt records.

```ts
assert.equal(next.resume, first.id)
assert.equal(next.input, 'continue')
assert.equal(edited.resume, undefined)
assert.equal(moved.resume, undefined)
```

- [x] Run `node checks.mjs bridge-recovery`. Expect the baseline to omit the resume ID after restart.
- [x] Replace the in-memory suffix match with an authenticated, atomically published per-thread file in `claude-resume/`. Consume it before launch. Match the completed messages including tool calls and results, pass current system instructions separately and send only the new user input on a match. Save the last delivered answer against its actual request. Treat storage failures as cache misses.
- [x] Run `node checks.mjs bridge-recovery,bridge-session,bridge-batch,places`. Expect all four checks to pass.
- [x] Commit the checkpoint implementation and its tests locally.

### Task 2 — Recover once when the CLI lost a transcript

**Files** Extend `src/mastra/claude-code.ts` and `src/bridge-recovery-check.ts`. Document the resulting behavior and limits in `README.md`.

**Interfaces** Use the checkpoint from Task 1. Extend `Run.start(child: ChildProcess, input: string, open: boolean, retry?: { id: string, fresh: () => void }): void`. A fresh launch shares the original run, reservation, hook setup and HTTP reply. It receives no retry callback.

- [x] Simulate a missing transcript, generic error, interrupted worker, unfinished approval, partial output and a tool exchange. Confirm that only a definite pre-work miss can start a second process, and an allowed or denied action does not transfer to a later run.

```ts
assert.deepEqual(attempts.map(a => a.resume), [first.id, undefined])
assert.equal(afterActivity.length, 1)
assert.equal(afterCrash.resume, undefined)
assert.equal(orphan.status, 502)
```

- [x] Run `node checks.mjs bridge-recovery`. Expect the missing transcript to return an error before fallback exists.
- [x] Recognize a missing conversation for the requested UUID at exit. Reject a retry on other activity, cancellation or failure. Clear first-attempt input tracking before the fresh launch. Keep live tool replies on their existing run and reject orphaned approvals.
- [x] Run `node checks.mjs bridge-recovery,bridge-session,bridge-batch,gate,late`. Expect five passing checks with the offline gate defaults.
- [x] Explain the restart behavior and commit the fallback and tests locally.

## Final verification

- [x] Run `npm run check`, `npm run checks` and `git diff --check 97c8db2`. Expect type checking, all default checks and whitespace checks to pass.
- [x] Review the complete branch against the contract. Verify any fixes with a reproducer and rerun the affected checks.

## Review results

- [x] A queued message survives an interrupted tool exchange. The fresh worker receives no stale approval.
- [x] A successful result followed by an abnormal exit produces no checkpoint. A worker that lingers for over a second can still deliver the answer.
- [x] New background output invalidates the previous result. A quiet exit can complete the earlier answer.
- [x] An edited history or incomplete batch keeps its live routing and cannot become a checkpoint. Reordering fields within a JSON argument object preserves the match.

Verified with all 27 default checks. An isolated Mastra controller also continued after a denied approval. The installed Claude CLI, using a temporary profile and a loopback model, recovered across restarts and replaced a missing transcript in one attempt.
