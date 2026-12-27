# Mastra as the screen for Claude Code: plan

**Goal:** Claude Code works in the real project folders with its own tools. Mastra shows what it does and asks the owner before risky actions.

**Status:** plan only. The two full-access models (`opus-my-mac`, `sonnet-my-mac`) are built and tested in a copy, not installed. They are installed together with step 1, never before it.

## How it works

1. The connector (`src/mastra/claude-code.ts`) starts `claude` with extra hooks passed through `--settings`, for that run only. No settings file is changed. The owner's own hooks still run.
2. Before each tool call, a small script (`hooks/gate.mjs`) sends the tool name and input to the connector on 127.0.0.1.
3. The connector decides: run it, or ask.
4. To ask, it sends Mastra an `ask_user` question with **Allow once** and **Deny**. Mastra already shows these on the Mac and the iPhone. Claude Code waits.
5. The answer goes back to the script, which lets the action run or blocks it.

## Tested on 2026-12-26 with the real `claude`, in made-up projects

| Hook result | Action |
|---|---|
| Waits 20 seconds, then allows | Runs after the wait |
| Denies | Blocked |
| Exits with code 2 | Blocked |
| Crashes with code 1 | **Runs** |
| Times out | **Runs** |
| Project hook allows, ours denies | Blocked |

The owner's project hook ran in every case.

So the script must block on every failure itself: exit 2 on any error, and give up after 55 minutes when the hook's own limit is 60.

From the Claude Code documentation (not tested yet):
- `"onFailure": "block"` makes a failed hook block the action, from version 2.1.295. Use it as a second safeguard.
- `disableAllHooks` in a settings file turns hooks off. The connector passes `false` through `--settings`, which takes precedence. It also stops the run if Claude Code uses a tool that the script never reported.
- Hooks also run for tool calls by subagents and connectors. Background commands are not documented.

## Step 1: Allow or Deny

**Asks first**
- Git and GitHub: push, merge, release, deleting branches or tags, discarding changes (`reset --hard`, `clean`, `checkout --`), and any `gh` command that changes something.
- Deleting: `rm`, `find -delete`, dropping databases or tables.
- Deploying and cloud changes: `vercel`, `doctl`, `kubectl`, `docker push`, `terraform`, `ssh`, `scp`, `npm publish`.
- Sending or changing anything through connected accounts: every connector tool that is not clearly read-only.
- Secrets: `.env*`, keys, credential files, the keychain, printing the environment.
- Writing outside the chat's own project folders.
- Changing its own rules: `.claude`, `.git/hooks`, shell start-up files, scheduled jobs, the factory's own folder.
- Commands whose effect cannot be read: `eval`, `bash -c`, inline Python or Node, downloads piped into a shell, `sudo`.

**Runs without asking:** reading and editing project files, searching, tests, builds, `git status`, `diff`, `add` and `commit`, reading web pages, and the factory's own board tools.

**Rules**
- Deny, no answer, a closed chat, a stopped factory or any error all block the action.
- Each Allow covers one action. There is no "always allow".
- The question shows the exact command or file. Claude's own description is marked as Claude's words. A very long command says that it was shortened.
- An Allow never overrides the owner's own deny rules. The script stays silent on Allow, so Claude Code's own rules and automatic check still apply.
- Only an answer to a question that the connector itself asked counts.

**Files:** new `src/mastra/risk.ts` (decides ask or run), new `hooks/gate.mjs`, changes in `src/mastra/claude-code.ts`.

**Done when**
- A table of at least 80 commands and tool calls gives the expected result, including combined commands (`cd x && git push`), quotes and line breaks.
- With the real `claude`: Allow runs once, Deny blocks, and no answer, a crash, a stopped connector and a new message while waiting all block.
- A project that sets `disableAllHooks` cannot turn the check off.
- Tool calls by subagents, connectors and background commands are also checked.
- The question can be answered from an iPhone-size browser through the phone link, on the test copy.

## Step 2: show each action

- After each action, one line in the chat: file changed with lines added and removed, or command with success or failure. A failure adds the first lines of the error.
- At the end of an answer, a short summary: files changed, commands run, failures, actions denied.
- Values that look like secrets are hidden. File contents are not copied into the chat.

**Done when** a run with one edit, one passing command and one failing command shows exactly those three, and a made-up secret does not appear.

## Step 3: finished or needs you

- The chat shows **Waiting for you**, **Finished** or **Stopped**, with the reason.
- iPhone alerts while the page is closed are not part of this step. Mastra was not found to have them. They need a separate choice of service.

**Done when** each of the three states appears in the test copy after the event that causes it.

## Install, once

1. The owner answers or gives up the waiting chats.
2. Back up the database and source, copy the files, restart the factory.
3. First real run: a small change in `swe-factory-app`, including one Deny and one Allow.
4. To undo: restore the backup and restart.

## Limits

- This is a safety check, not a lock. A script in the project can do something risky that its command line does not show.
- Someone signed in to the factory can press Allow. Face ID before each Allow is a later step.
- Two chats on one project share the same folder.
- Terminal sessions do not appear in Mastra.
