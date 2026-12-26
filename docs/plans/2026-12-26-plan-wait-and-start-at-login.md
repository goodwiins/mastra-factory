# Plans that wait, and a factory that starts by itself: implementation plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** A plan or question can wait an hour for the owner without being cut off, and the factory and its iPhone link start when the owner logs in to this Mac.

**Architecture:** One setting in the connector raises Claude Code's five-minute limit for the factory's own tools. Two macOS login items run the existing `start.sh` and `phone.mjs`, and start them again after a crash. Nothing in Mastra itself changes.

**Tech stack:** TypeScript connector (`src/mastra/claude-code.ts`), bash, launchd, the real `claude` command.

**Status:** built, tested and installed on 2026-12-26, together with Always allow. Not tested yet: a real restart of the Mac.

## What was found on 2026-12-26

| Finding | How it was checked |
|---|---|
| Claude Code stops a factory tool after 300 seconds without a response. It happened twice to one plan. | Session records of that card |
| The `: waiting` line the connector sends every 15 seconds does not count as a response. | Made-up server with the same line, limit lowered: cut off |
| `"timeout": 3600000` on the server entry in `mcp.json` stops the cut-off. | Same made-up server: the answer arrived |
| `MCP_TOOL_TIMEOUT`, already set to one hour, does not cover this limit. | It was set in both runs |
| The server and the iPhone link are children of a Claude session. They stop with it. | Process list |
| On macOS, Mastra's `.mastra/dev.lock` holds only a process number. If another program has that number after a restart, Mastra refuses to start. | Mastra's `dev-lock` code |
| FileVault is on and there is no automatic login. | `fdesetup status`, login settings |

## Limits that stay

- After one hour the waiting agent stops, as today. The plan can still be approved, and a new agent run then continues.
- After a restart or power cut, someone must log in at the Mac before the factory starts. Changing that would mean turning FileVault off. This plan does not.
- iPhone alerts, the chat that opens at an old message, and the engine dashboard are not part of this plan.

---

### Task 1: Let a plan wait for one hour

**Files (in the scratch copy):**
- Modify: `src/mastra/claude-code.ts`, the `mcpServers.mastra` entry (near line 505)
- Test: `src/gate-check.ts`, in `checks`

**Step 1: Write the failing check**

The lowered limit is given through the test's own `settings`, so the check takes about 45 seconds. Claude Code never goes below 30 seconds, so the made-up owner answers after 40.

```ts
  async slowPlan() {
    // Claude Code stops a tool that is silent for five minutes. Here that limit is its lowest, 30 seconds.
    const p = project();
    await connector(4193, { slow: p.path }, { settings: { env: { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '10000' } } });
    const messages = first('slow', 'chat-slow', 'Call the tool mcp__mastra__board_list exactly once. Then say its answer.');
    const asked = await post(4193, messages);
    ok('slowPlan: called', asked.calls[0]?.function.name === 'board_list', asked);
    await new Promise(done => setTimeout(done, 40_000));
    messages.push({ role: 'assistant', content: asked.words, tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'One card: KIWI' });
    const next = await post(4193, messages);
    ok('slowPlan: the late answer arrived', /KIWI/.test(next.words) && !next.error, next);
  },
```

**Step 2: Run it and see it fail**

Run: `node gate-check.mjs slowPlan` after building it the way the other checks are built.
Expected: `slowPlan: the late answer arrived` fails. If it passes, the `env` setting did not reach Claude Code: fix the check before going on.

**Step 3: Make the change**

```ts
        mastra: {
          type: 'http',
          url: `http://127.0.0.1:${this.#port}/mcp/${run.id}`,
          headers: { Authorization: `Bearer ${this.#key}` },
          // Without this, Claude Code gives up on a plan or question after five minutes. The busy signal does not count.
          timeout: WAIT,
        },
```

**Step 4: Run it and see it pass**

Run: `node gate-check.mjs slowPlan`
Expected: `all passed`

**Step 5: One run at the real limit**

Repeat once without the `settings` line and with a wait of 330 seconds, in the background beside task 2.
Expected: the late answer arrives.

**Step 6: Run the other checks at the same time**

Run together: the rest of `gate-check`, `risk-check`, `outgoing-check`, `publish-check`, `tsc --noEmit`.
Expected: the same results as before the change. Two checks already fail on the old code: "blocked: the reply says so" and "project CLAUDE.md followed".

---

### Task 2: Make a start safe after a crash

**Files (in the scratch copy):**
- Modify: `start.sh`, before the last `exec`

**Step 1: See the problem**

In the copy, stop the test server, then write a lock that names a live program that is not Mastra:

```bash
sleep 300 & echo "{\"pid\":$!,\"host\":\"127.0.0.1\",\"port\":4121}" > .mastra/dev.lock
./start.sh "$TEST_DATA" 4121
```

Expected: "Another development server instance is already running in this directory".

**Step 2: Make the change**

```bash
# A crash or restart leaves this file behind. Its process number can by then belong to another program,
# and Mastra would refuse to start. A factory that really runs keeps its lock.
lock=.mastra/dev.lock
if [ -f "$lock" ]; then
    owner=$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$lock")
    case "$(ps -o command= -p "${owner:-0}" 2>/dev/null || true)" in
        *mastra*) ;;
        *) rm -f "$lock" ;;
    esac
fi
```

**Step 3: Check three cases**

| Lock names | Expected |
|---|---|
| Another program | Starts |
| No program | Starts |
| A running test factory | Refuses, and the running one is untouched |

---

### Task 3: Start at login

**Files:**
- Create: `login/install.sh`, `login/uninstall.sh` in the factory folder
- They write: `~/Library/LaunchAgents/local.mastra-factory.server.plist` and `~/Library/LaunchAgents/local.mastra-factory.phone.plist`

**Step 1: The two login items**

| Setting | Server | iPhone link |
|---|---|---|
| Runs | `/bin/bash start.sh` | `/opt/homebrew/opt/node@24/bin/node phone.mjs` |
| `WorkingDirectory` | the factory folder | the factory folder |
| `RunAtLoad`, `KeepAlive` | true | true |
| `ThrottleInterval` | 20 | 20 |
| `Umask` | 63 (octal 077) | 63 |
| Log | `.data/logs/server.log` | `.data/logs/phone.log` |
| `PATH` | `/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin` | the same |

- No key, password or token goes in these files. `start.sh` still reads them from `.data`.
- Leave `ProcessType` out. `Background` would make macOS slow the agents down.
- `install.sh` refuses to run while ports 4111, 4113 or 4115 are in use, so it never starts a second factory.
- `uninstall.sh` stops both items and removes only these two files.

**Step 2: Test with a second, made-up factory**

Load a test item from the scratch folder with `launchctl bootstrap gui/$(id -u) <file>`, on port 4121, with made-up data. It is not in `~/Library/LaunchAgents`, so it is gone at the next login.

| Check | Expected |
|---|---|
| Load it | The page answers |
| Ask a `-my-mac` model for one word | It answers, so the Claude login works from a login item |
| Kill the server process | It is back within 40 seconds |
| `kill -9` it, so the lock stays behind | It is back within 40 seconds |
| Unload it | Nothing is left on ports 4121 and 4123, and no `claude` process remains |
| Read the log | No keys, tokens or message text |

---

### Task 4: Install on the live factory (needs the owner's yes)

One restart, about a minute. Chats, cards and logins stay.

1. Check that no agent is working and no plan or question is waiting. If one is, wait. Do not stop it.
2. Stop the live server and iPhone link that this Claude session started.
3. Back up the database, `src` and `start.sh` to `.data/backups/before-start-at-login/`, and check that the copy opens.
4. Copy `claude-code.ts`, `gate-check.ts`, `start.sh` and `login/` from the scratch copy.
5. Run `login/install.sh`.
6. Check:
   - the page and the iPhone link answer
   - the number of messages and cards is the same as before
   - the owner is still logged in
   - an outside address without the owner's Tailscale login is still refused
   - the server's parent is launchd, not a Claude session
7. Watch the next real plan. After five minutes the agent must still be waiting.

**The final test is the owner's:** restart the Mac when it suits them, log in, and open the factory on the iPhone.

**Undo:** run `login/uninstall.sh`, copy the files back from the backup, and start `start.sh` as before.

---

### Task 5: Write it down

- `README.md`: how the factory starts, where the logs are, and how to stop, start and remove the login items.
- Later live updates must first unload the server item. Otherwise macOS starts the old server again in the middle of an update.
