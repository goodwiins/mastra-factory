# Claude Code's own tools in a trace: implementation plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** `node traces.mjs <trace>` shows the tool calls that Claude Code made by itself in a `-my-mac` run.

**Architecture:** A new file `claude-log.mjs` reads Claude Code's session logs under `~/.claude/projects/` and returns the tool calls of one chat in one span of time. `traces.mjs` asks it for a trace of a `-my-mac` model and puts the calls among the steps. Nothing in the server changes, so there is no install and no restart.

**Tech stack:** Node 24, plain `.mjs` scripts in the repository's root, checks in `src/*-check.ts` run by `checks.mjs`.

**Design:** `docs/plans/2026-12-29-claude-code-tools-in-traces-design.md`

**Status:** built on 2026-12-29, tasks 0 to 4 and the checks of task 5. Not pushed. The code blocks below show the first version. Reviews changed these points, and the files themselves are what counts:

- A record with a time that is not text, and a part with an odd id, are skipped. A repeated call keeps its earliest start and end.
- Only the last `-my-mac` model step of a chat can still be open. A run that has not ended is read until now, but never past the start of the chat's next trace.
- Calls go only under the chat's own steps. The agent that keeps the chat's memory uses the same model at the same time, under a thread id of its own.
- The folder of a log names a worktree, not a chat. Two chats on one card share it, and their calls are then not told apart. The line for a missing log says "under this chat's name" for that reason.
- `traces.mjs` itself still has no check. It was tried by hand on trace `39d437ac` (9 calls shown) and on `5e655abc`, which is not `-my-mac` (unchanged).

---

## What was found out before this plan

The design left two points open. Both were looked up on 2026-12-29.

| Point | Answer | How it was checked |
|---|---|---|
| Which field of a trace holds the chat id | The column `threadId` of `span_events`. For trace `39d437ac` it is `the chat id`, the chat of one card. | Query on a copy of `observability.duckdb` |
| How the calls of a subagent appear | In files of their own: `<log folder>/<session id>/subagents/agent-<id>.jsonl`. | `find` under `~/.claude/projects` |

More facts that the code below relies on:

- The log folder of a `-my-mac` chat ends in `-factory-<chat id>`.
- A record of type `assistant` has `timestamp` (ISO text) and `message.content`, a list. A part `{ "type": "tool_use", "id", "name" }` is one tool call.
- A record of type `user` holds the answer: a part `{ "type": "tool_result", "tool_use_id", "is_error" }`.
- The model step of a `-my-mac` run has the type `model_generation` and the name `llm: 'opus-my-mac'`.
- Trace `39d437ac` ran from 23:18:48 to 23:32:38 UTC. The log of that chat has records from 23:18:49 on, with calls of `Bash` and `ToolSearch`. Use this trace for the test by hand in task 4.
- No check covers `traces.mjs` today. It needs DuckDB and a trace file. So the logic goes into `claude-log.mjs`, which needs neither, and `traces.mjs` only gets a few lines.

## Rules for this work

- Work in this worktree, on the branch `claude/claude-code-tools-in-traces`. Never edit `<the live folder>` itself: the factory runs there in watch mode, and an edit restarts it.
- Never open `.data/factory.db`. `traces.mjs` reads a copy of the trace file by itself; that is fine.
- Never write under `~/.claude/projects/`. In a shell command, name that folder only in a plain read (`ls`, `jq`, `wc`), with no pipe into a file and no `*`. A guard blocks anything else.
- Print no chat text and no command text, in the code and in what you show from the logs. Names, times and sizes only.
- A check makes up its own logs in the temporary folder and never reads the real ones.

---

### Task 0: Packages

This worktree has no `node_modules`.

**Step 1: Install**

Run: `pnpm install --frozen-lockfile`
Expected: ends without an error. `pnpm-lock.yaml` and `package.json` are unchanged (`git status --short` prints nothing).

**Step 2: Build the checks once**

Run: `node checks.mjs build`
Expected: `Built 27 checks in checks/.`

---

### Task 1: The reader, check first

**Files:**
- Create: `src/claude-log-check.ts`
- Create: `claude-log.mjs` (in task 2)

**Step 1: Write the check**

Create `src/claude-log-check.ts`:

```ts
/**
 * Checks what `claude-log.mjs` reads from Claude Code's session logs. All logs here are made up, in the
 * temporary folder. The owner's real logs are never read.
 *
 * Usage: node claude-log-check.js   (from the folder with `claude-log.mjs`)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { claudeTools, place } = await import(pathToFileURL(join(process.cwd(), 'claude-log.mjs')).href);

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 800));
};

const CHAT = '11111111-2222-4333-8444-555555555555', OTHER = '99999999-2222-4333-8444-555555555555';
const projects = mkdtempSync(join(tmpdir(), 'claude-log-check-'));
const folder = join(projects, `-Users-made-up-project--claude-worktrees-factory-${CHAT}`);
mkdirSync(join(folder, 'aaaa', 'subagents'), { recursive: true });
mkdirSync(join(projects, `-Users-made-up-project--claude-worktrees-factory-${OTHER}`));

const T = Date.parse('2026-01-01T10:00:00.000Z');
const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();
const use = (seconds: number, id: string, name: string) => JSON.stringify({ type: 'assistant', timestamp: at(seconds), message: { content: [{ type: 'text', text: 'made up' }, { type: 'tool_use', id, name, input: { command: 'made up' } }] } });
const done = (seconds: number, id: string, failed = false) => JSON.stringify({ type: 'user', timestamp: at(seconds), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content: 'made up' }] } });

writeFileSync(join(folder, 'aaaa.jsonl'), [
  use(-5, 'early', 'Bash'), done(-4, 'early'),
  use(1, 'one', 'Bash'), done(3, 'one'),
  'this line is not JSON',
  JSON.stringify({ type: 'curious-sprout', timestamp: at(4), message: { content: [{ type: 'tool_use', id: 'odd', name: 'Bash' }] } }),
  JSON.stringify({ type: 'assistant', timestamp: at(4), message: { content: 'only text' } }),
  use(5, 'two', 'Read'), done(6, 'two', true),
  use(7, 'ours', 'mcp__mastra__ask_user'), done(8, 'ours'),
  use(9, 'open', 'Edit'),
  use(10, 'strange', 'Ba\u001b[31msh'), done(11, 'strange'),
  use(60, 'late', 'Bash'), done(61, 'late'),
  '',
].join('\n'));
// A second log of the same chat. It repeats a call of the first, as a resumed session does.
writeFileSync(join(folder, 'bbbb.jsonl'), [use(1, 'one', 'Bash'), done(3, 'one'), use(12, 'three', 'Grep'), done(13, 'three')].join('\n'));
writeFileSync(join(folder, 'aaaa', 'subagents', 'agent-1.jsonl'), [use(14, 'sub', 'Glob'), done(15, 'sub')].join('\n'));
writeFileSync(join(folder, 'aaaa', 'subagents', 'agent-1.meta.json'), '{}');

const got = claudeTools({ chat: CHAT, from: T, to: T + 30_000, projects });
const names = got.calls.map((call: { name: string }) => call.name);
ok('a log in the span of time is found', got.found === true, got);
ok('the calls in the span of time, in the order of their start', names.join() === 'Bash,Read,Edit,Ba??31msh,Grep,Glob', names);
ok('a call before or after the span is left out', !got.calls.some((call: { id: string }) => ['early', 'late'].includes(call.id)));
ok('a call that Mastra ran is left out', !names.some((name: string) => name.startsWith('mcp__mastra__')));
ok('a record of an unknown type is left out', !got.calls.some((call: { id: string }) => call.id === 'odd'));
ok('a repeated call counts once', got.calls.filter((call: { id: string }) => call.id === 'one').length === 1);
const by = Object.fromEntries(got.calls.map((call: { id: string }) => [call.id, call]));
ok('start and end are times in milliseconds', by.one.started === T + 1000 && by.one.ended === T + 3000, by.one);
ok('a failed call is marked', by.two.failed === true && by.one.failed === false, by.two);
ok('a call without an answer has no end', by.open.ended === null && by.open.failed === false, by.open);
ok('a call of a subagent is marked', by.sub.agent === true && by.one.agent === false, by.sub);
ok('a name cannot carry control characters', !/[\u0000-\u001f]/.test(names.join()), names);

const none = claudeTools({ chat: CHAT, from: T + 3_600_000, to: T + 3_700_000, projects });
ok('no record in the span of time: not found', none.found === false && none.calls.length === 0, none);
const empty = claudeTools({ chat: OTHER, from: T, to: T + 30_000, projects });
ok('a folder without logs: not found', empty.found === false && empty.calls.length === 0, empty);
const absent = claudeTools({ chat: '00000000-2222-4333-8444-555555555555', from: T, to: T + 30_000, projects });
ok('no folder for the chat: not found', absent.found === false && absent.calls.length === 0, absent);
for (const chat of [undefined, '', '../..', `${CHAT}/..`, 'x'.repeat(36)]) {
  const odd = claudeTools({ chat, from: T, to: T + 30_000, projects });
  ok(`a chat id that is none (${String(chat).slice(0, 12)}): not found`, odd.found === false && odd.calls.length === 0, odd);
}
ok('a projects folder that does not exist: not found', claudeTools({ chat: CHAT, from: T, to: T + 30_000, projects: join(projects, 'gone') }).found === false);

// Where the calls go among the steps of a trace.
const steps = [
  { id: 'run', parent: null, type: 'agent_run', name: "agent run: 'code-agent'", model: null, started: T, seen: T + 30_000 },
  { id: 'first', parent: 'run', type: 'model_generation', name: "llm: 'opus-my-mac'", model: 'opus-my-mac', started: T, seen: T + 8_000 },
  { id: 'watcher', parent: 'run', type: 'model_generation', name: "llm: 'opus'", model: 'opus', started: T, seen: T + 30_000 },
  { id: 'second', parent: 'run', type: 'model_generation', name: "llm: 'opus-my-mac'", model: 'opus-my-mac', started: T + 11_500, seen: T + 13_500 },
];
const placed = place(got.calls, steps);
const where = Object.fromEntries(placed.map((step: { id: string; parent: string | null }) => [step.id, step.parent]));
ok('a call goes under the -my-mac model step that was running', where['claude:one'] === 'first' && where['claude:three'] === 'second', where);
ok('a call outside every such step stands at the top', where['claude:open'] === null && where['claude:sub'] === null, where);
const shown = Object.fromEntries(placed.map((step: { id: string }) => [step.id, step]));
ok('the name says where the call comes from', shown['claude:one'].name === "claude code: 'Bash'" && shown['claude:sub'].name === "claude code agent: 'Glob'", [shown['claude:one'].name, shown['claude:sub'].name]);
ok('a call without an answer is not ended', shown['claude:open'].ended === false && shown['claude:open'].seen === shown['claude:open'].started, shown['claude:open']);
ok('a failed call stays failed', shown['claude:two'].failed === true && shown['claude:two'].ended === true, shown['claude:two']);
ok('no calls, no steps', place([], steps).length === 0);

console.log(bad ? `${bad} failed` : 'All passed');
process.exit(bad ? 1 : 0);
```

**Step 2: Run it and see it fail**

Run: `node checks.mjs claude-log`
Expected: it builds, then fails with `Cannot find module` … `claude-log.mjs`.

Do not commit yet.

---

### Task 2: `claude-log.mjs`

**Files:**
- Create: `claude-log.mjs`

**Step 1: Write the file**

```js
/**
 * Reads the tool calls that Claude Code made by itself in a `-my-mac` run. Mastra does not run those
 * tools, so they are in no trace. Claude Code writes them into its own session logs:
 *
 *   ~/.claude/projects/<folder that ends in -factory-<chat id>>/<session id>.jsonl
 *   ~/.claude/projects/<the same folder>/<session id>/subagents/agent-<id>.jsonl
 *
 * It only reads, and it returns names and times, never what a call said. The format of the logs
 * belongs to Claude Code and can change, so only the fields named here are used, and a line or a
 * record that does not fit is skipped. What the gate decided about a call is in no log.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CHAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OURS = 'mcp__mastra__';

const list = folder => {
  try {
    return readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
};
const logs = folder => list(folder).filter(entry => entry.isFile() && entry.name.endsWith('.jsonl')).map(entry => join(folder, entry.name));

function records(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const found = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') found.push(record);
    } catch {
      // A line that is cut off, or one that a later Claude Code writes in another form.
    }
  }
  return found;
}

/**
 * The tool calls of one chat that began between `from` and `to` (milliseconds), in the order of their start.
 * `found` is false when no log of the chat has a record in that time. A call that Mastra ran is left out,
 * because the trace has it.
 */
export function claudeTools({ chat, from, to, projects = join(homedir(), '.claude', 'projects') }) {
  if (typeof chat !== 'string' || !CHAT.test(chat)) return { found: false, calls: [] };
  const files = [];
  for (const entry of list(projects)) {
    if (!entry.isDirectory() || !entry.name.endsWith(`-factory-${chat}`)) continue;
    const folder = join(projects, entry.name);
    for (const path of logs(folder)) files.push({ path, agent: false });
    for (const session of list(folder)) if (session.isDirectory()) for (const path of logs(join(folder, session.name, 'subagents'))) files.push({ path, agent: true });
  }
  const begun = new Map(), ended = new Map();
  let found = false;
  for (const { path, agent } of files) {
    for (const record of records(path)) {
      const at = Date.parse(record.timestamp);
      const parts = record.message?.content;
      if (!Number.isFinite(at) || !Array.isArray(parts) || !['assistant', 'user'].includes(record.type)) continue;
      if (at >= from && at <= to) found = true;
      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        if (record.type === 'assistant' && part.type === 'tool_use' && typeof part.id === 'string' && typeof part.name === 'string' && !begun.has(part.id)) {
          begun.set(part.id, { id: part.id, name: part.name.replace(/[^\w.:-]/g, '?').slice(0, 80), started: at, agent: agent || record.isSidechain === true });
        }
        if (record.type === 'user' && part.type === 'tool_result' && typeof part.tool_use_id === 'string' && !ended.has(part.tool_use_id)) {
          ended.set(part.tool_use_id, { ended: at, failed: part.is_error === true });
        }
      }
    }
  }
  const calls = [...begun.values()]
    .filter(call => call.started >= from && call.started <= to && !call.name.startsWith(OURS))
    .map(call => ({ ...call, ended: ended.get(call.id)?.ended ?? null, failed: ended.get(call.id)?.failed ?? false }))
    .sort((one, other) => one.started - other.started);
  return { found, calls };
}

/**
 * The calls as steps of a trace, in the form that `traces.mjs` prints. A call goes under the `-my-mac`
 * model step that was running when it began, and to the top when there was none.
 */
export function place(calls, steps) {
  const runs = steps.filter(step => step.type === 'model_generation' && (/-my-mac$/.test(step.model ?? '') || /-my-mac'$/.test(step.name ?? '')));
  return calls.map(call => ({
    id: `claude:${call.id}`,
    parent: runs.filter(step => step.started <= call.started && call.started <= step.seen).at(-1)?.id ?? null,
    name: `${call.agent ? 'claude code agent' : 'claude code'}: '${call.name}'`,
    type: 'claude_tool',
    started: call.started,
    seen: call.ended ?? call.started,
    ended: call.ended !== null,
    failed: call.failed,
    outcome: null,
  }));
}
```

**Step 2: Run the check**

Run: `node checks.mjs claude-log`
Expected: every line starts with `PASS`, then `All passed`.

If the order check fails: the expected order is by start time, `Bash` (1 s), `Read` (5 s), `Edit` (9 s), the strange name (10 s), `Grep` (12 s), `Glob` (14 s).

**Step 3: See that the check can fail**

Change `!call.name.startsWith(OURS)` to `true` for a moment. Run the check again.
Expected: `FAIL a call that Mastra ran is left out` and `FAIL the calls in the span of time…`. Put the line back and run it once more: `All passed`.

**Step 4: Commit**

```bash
git add claude-log.mjs src/claude-log-check.ts
git commit -m "Read Claude Code's own tool calls from its session logs"
```

---

### Task 3: Show them in `traces.mjs`

**Files:**
- Modify: `traces.mjs` (the import lines, the `steps` query, and the `if (wanted)` block near the end)

**Step 1: Import the reader**

After the line `import { setTimeout as wait } from 'node:timers/promises';` add:

```js

import { claudeTools, place } from './claude-log.mjs';
```

**Step 2: Read the chat id with the steps**

In the `steps` query, change

```js
    max(resumedFromSpanId) as resumed, max(model) as model,
```

to

```js
    max(resumedFromSpanId) as resumed, max(model) as model, max(threadId) as thread,
```

**Step 3: Put the calls among the steps**

In the `if (wanted) {` block, change

```js
  const small = step => ['processor_run', 'model_chunk'].includes(step.type) && !step.failed;
  const byId = new Map(steps.map(step => [step.id, step]));
```

to

```js
  const small = step => ['processor_run', 'model_chunk'].includes(step.type) && !step.failed;
  // With a `-my-mac` model, Claude Code runs its own tools. They are in its own log, not in the trace.
  let own;
  if (steps.some(step => /-my-mac$/.test(step.model ?? ''))) {
    own = claudeTools({ chat: steps.find(step => step.thread)?.thread, from: traces[0].started, to: Math.max(...steps.map(step => step.seen)) });
    steps.push(...place(own.calls, steps));
    steps.sort((one, other) => one.started - other.started);
  }
  const byId = new Map(steps.map(step => [step.id, step]));
```

and change

```js
  if (hidden) console.log(`\n${hidden} small steps are not shown.`);
```

to

```js
  if (hidden) console.log(`\n${hidden} small steps are not shown.`);
  if (own) console.log(own.found ? `${hidden ? '' : '\n'}${own.calls.length} steps are from Claude Code's own log: its own tools, which are not in the trace file.` : `${hidden ? '' : '\n'}No Claude Code log found for this run. Its own tools are not shown.`);
```

The table at the top is printed before this block, so its `Steps` number stays the number of steps in the trace file.

**Step 4: Try it by hand on a real `-my-mac` trace**

Run: `node traces.mjs <the live folder>/.data 39d437ac`
Expected:
- Lines such as `claude code: 'Bash'` and `claude code: 'ToolSearch'`, indented under `llm: 'opus-my-mac'`.
- No line `claude code: 'mcp__mastra__…'`.
- At the end: `N steps are from Claude Code's own log…`, with N above 0.
- No text of a command or of a chat anywhere.

If trace `39d437ac` is gone (traces older than 14 days are removed), take any trace whose `Model` column ends in `-my-mac` from `node traces.mjs <the live folder>/.data 30`.

**Step 5: Try it on a trace that is not `-my-mac`**

Run: `node traces.mjs <the live folder>/.data 5e655abc`
Expected: the same output as before this change. No line about Claude Code's log.

**Step 6: The list still works**

Run: `node traces.mjs <the live folder>/.data`
Expected: the table of the newest 10, as before.

**Step 7: Commit**

```bash
git add traces.mjs
git commit -m "Show Claude Code's own tool calls in the steps of a trace"
```

---

### Task 4: Words

**Files:**
- Modify: `traces.mjs` (the comment at the top)
- Modify: `README.md` (section "Traces")

**Step 1: The comment at the top of `traces.mjs`**

Change

```js
 * With the `-my-mac` models the tools that Claude Code uses by itself are not in a trace.
```

to

```js
 * With the `-my-mac` models the tools that Claude Code uses by itself are not in the trace file. The steps
 * of one trace show them from Claude Code's own logs under ~/.claude/projects (see `claude-log.mjs`).
```

**Step 2: The README**

In the section "Traces", change the sentence

> With the `-my-mac` models the tools that Claude Code uses by itself are not in a trace.

to

> With the `-my-mac` models the tools that Claude Code uses by itself are not in the trace file. The steps of one trace show them all the same, as `claude code: '<tool>'`. They come from Claude Code's own logs in `~/.claude/projects`, which Claude Code removes by its own rules. A chat that works in a worktree that was there before, and not in `factory-<chat>`, has no such lines. Whether a call was allowed at once or asked about is not shown.

**Step 3: Commit**

```bash
git add traces.mjs README.md
git commit -m "Say where a trace gets Claude Code's own tool calls from"
```

---

### Task 5: All checks, then the pull request

**Step 1: Types**

Run: `npm run check`
Expected: no output from `tsc`, exit code 0.

**Step 2: Every check**

Run: `npm run checks`
Expected: every check passes, `claude-log` among them. It takes about two minutes.

**Step 3: Nothing else changed**

Run: `git status --short` and `git diff --stat 43b42e2`
Expected: a clean tree. Changed files: `claude-log.mjs`, `src/claude-log-check.ts`, `traces.mjs`, `README.md`, and the two files in `docs/plans/`.

**Step 4: Ask the owner before anything leaves this Mac**

Pushing the branch and opening a pull request against `main` of `goodwiins/mastra-factory` both need the owner's yes. Ask, then:

```bash
git push -u origin claude/claude-code-tools-in-traces
gh pr create --repo goodwiins/mastra-factory --base main --draft --title "Show Claude Code's own tool calls in a trace" --body-file <a file with the summary and the test by hand>
```

The live factory gets the change with the next install from `main`. `traces.mjs` and `claude-log.mjs` are not part of the server, so that install needs no restart for them.

---

## Later, not in this plan

- The gate's verdict for each call, written by the server (`src/mastra/claude-code.ts`).
- The upload of traces, with these calls, to LangSmith. `claudeTools` is the part it will use.
- Scores for cards, reviews and models.
