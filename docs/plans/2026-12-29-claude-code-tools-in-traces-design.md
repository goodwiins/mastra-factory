# Claude Code's own tools in a trace: design

**Goal:** `node traces.mjs <trace>` shows the tool calls that Claude Code made by itself in a `-my-mac` run. Today the trace leaves them out.

**Status:** design agreed on 2026-12-29. Nothing is built yet.

## The gap

With a `-my-mac` model, Claude Code works with its own tools (`Bash`, `Read`, `Edit` and so on). Mastra does not run those, so they are in no trace. A trace of such a run shows the model calls and the tools that Mastra ran (`mcp__mastra__…`), and nothing else.

Checked on 2026-12-29 with the chat of one card, after it moved to Opus My Mac:

| Where | What it holds for that run |
|---|---|
| The trace | One call of `mcp__mastra__source_control_update_change_request` |
| Claude Code's session log | 21 model answers, 9 calls of `Bash`, 2 of `ToolSearch`, and the same one `mcp__mastra__…` call |

## Where the missing part is

Claude Code keeps a log of each session:

```
~/.claude/projects/<the session's folder, with - for each / and .>/<session id>.jsonl
```

- A `-my-mac` session works in `.claude/worktrees/factory-<chat id>` of the project, so the name of the log's folder ends in `factory-<chat id>`.
- One chat can have more than one log. The chat that was looked at has two.
- Each line is one record. The records of type `assistant` and `user` carry `timestamp`, `sessionId`, `isSidechain` and `message.content`. A part of type `tool_use` has the tool's `name` and `id`. A part of type `tool_result` has `tool_use_id` and `is_error`.

## Decisions

- **Read the logs afterwards, change nothing in the server.** No install and no restart, and it works for the runs that are already done.
- **The gate's verdict comes later.** Whether a call ran at once, was asked about or was refused is in no log. Only the server knows it. Writing it down needs a change in `src/mastra/claude-code.ts` and is a step of its own.
- **Names, times and sizes only.** As in `traces.mjs` today, no chat text and no command text is printed.
- **Read only.** Nothing is ever written under `~/.claude/projects/`.
- **Take only the fields that are known.** The log's format belongs to Claude Code and can change with an update. A record of an unknown type and a line that is not JSON are skipped.

## How a trace finds its log

1. The trace names the chat. The folder of the log ends in `factory-<chat id>`.
2. Of all the logs in that folder, the records count whose `timestamp` lies between the start and the end of the trace.
3. A `tool_use` and the `tool_result` with the same id make one tool call. Its start is the time of the first, its end the time of the second.

## What is shown

- One line for each tool call, in the columns that the steps have today: after how long it began, how long it took, and its name. A call that failed is marked as failed.
- The lines stand under the model call that they belong to and are marked as coming from Claude Code.
- A call of `mcp__mastra__…` is left out, because the trace has it already.

## Parts

| Part | What it does |
|---|---|
| `claude-log.mjs` (new) | Reads the session logs and returns the tool calls of one chat in one span of time. `traces.mjs` uses it now, the upload to LangSmith later. |
| `traces.mjs` | Asks it for a trace of a `-my-mac` model and puts the lines among the steps. |
| `src/claude-log-check.ts` (new) | A check with made-up logs in the temporary folder. `npm run checks` picks it up by itself. |
| `README.md`, section "Traces" | The sentence that says these tools are not in a trace is replaced. |

## When something is missing

| Case | What happens |
|---|---|
| There is no folder for the chat, or no record in the span of time | The trace is printed as today, with one more line: "No Claude Code log found for this run." |
| A line is not JSON, or a record has a type that is not known | It is skipped |
| A `tool_use` has no `tool_result` | The call is shown as not ended |
| The trace is not of a `-my-mac` model | Nothing changes |

## To find out first

- Which field of a trace holds the chat id. The project's name is in `requestContext`, at `controller.state.projectName`. The chat id was not looked for yet.
- How the calls of a subagent appear in the log. The records carry `isSidechain`. In the one log that was counted, none had it set.

## Not in this step

- The upload of traces to LangSmith.
- The gate's verdict for each call.
- Scores for cards, reviews and models.

## Testing

`src/claude-log-check.ts` writes logs into a temporary folder and passes that folder to the reader, so that it never reads the owner's real logs. Its cases: two logs for one chat, records before and after the span of time, a `tool_use` without a result, a failed result, a `mcp__mastra__…` call, a broken line, an unknown type, and a chat with no folder.
