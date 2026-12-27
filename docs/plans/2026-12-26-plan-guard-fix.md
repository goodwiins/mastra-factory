# Guard Fix Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** The SWE Factory guard stops blocking normal work (tests, linters, reading your own output) and still blocks what it is there for.

**Architecture:** Two parts, as two pull requests on `swe-factory`. Part 1 repairs four mistakes in how the guard reads commands. It gives up no protection. Part 2 lets the guard pass files that it cannot read, only in Mastra chats. That gives up some protection, so it needs its own yes.

**Tech Stack:** Python 3.9, standard library only. `payload/factory/bin/gh-guard`, `payload/factory/lib/gate_integrity.py`, tests in `payload/factory/tests/test_guard.py`.

**Status:** Planned. Nothing is changed yet.

---

## What was measured

On 2026-12-26 the guard blocked 33 commands in the project chats. All 33 were given to the guard again (version 0.2.211, the same as `main`). The commands themselves did not run. It blocked 32 again. The other one was a push of a card branch, which 0.2.211 already allows.

| Cause | Blocked | Part |
|---|---|---|
| Reading the agent's own saved output, with the folder in a variable | 9 | 1 (about 7 of them) |
| A compiled program over 256 KiB, such as `ruff` | 4 | 1 |
| One project file, `tests/e2e/qa/cli.mjs` line 150: a regular expression inside a template text | 4 | 1 |
| A zsh list, `F=($(…))`, taken for arithmetic | 2 | 1 |
| A file or import folder that the guard cannot read | 10 | 2 |
| Code that starts a process with a command that the guard cannot read | 2 | stays blocked |
| The factory helper run together with `set` | 1 | stays blocked: the rule is right |

Expected result: 32 blocked now, about 15 after part 1, about 5 after part 2.

## Rules for the work

- Work in a new worktree of `swe-factory`, from `origin/main`. Leave the main checkout alone: it holds the owner's own unfinished edits.
- Keep the SWE Factory plugin disabled there. Do not dispatch the work through Factory.
- Write each failing test first.
- For every command that starts to pass, add a twin that must stay blocked.
- If the guard refuses the test commands in a Claude session, send them to Codex.
- Pick the plugin version right before the commit. Rebuild and check `payload.lock.json`.
- The owner merges. Nothing is merged for them.

---

# Part 1: repair the four mistakes

### Task 1: Compiled programs over 256 KiB

**Files:** `payload/factory/bin/gh-guard` (about line 10460), `payload/factory/tests/test_guard.py`

The size is checked before the kind of file. So a small compiled program passes and a large one is refused.

1. Test: a made-up 300 KB file that starts with a Mach-O or ELF mark, run as a program, passes. It must fail now.
2. Twins that stay blocked: a 300 KB text script; the same program followed by `; gh pr merge 5`; the large file given to `python3` or `node`.
3. Fix: before the size refusal, and only when the file is run as a program, read its first bytes. If they match `BINARY_MAGIC`, treat it like a small compiled program. Do not use the "contains a zero byte" rule for large files.

### Task 2: A regular expression inside a template text

**Files:** `payload/factory/bin/gh-guard` (`code_strings`, about line 8870), `payload/factory/tests/test_guard.py`

`x.replace(/'/g, 'y')` is read correctly on its own, but not inside `` `${…}` ``.

1. Test: a file with `` `'${String(v).replace(/'/g, 'x')}'` `` and an unrelated `spawn` import passes. It must fail now.
2. Twins that stay blocked: the same file with `spawn('gh', ['pr', 'merge', '5'])` after the template, and with that call inside `${…}`.
3. Fix: inside `${…}`, use the rule for regular expressions that already works outside templates.

### Task 3: Reading own output through a variable

**Files:** `payload/factory/bin/gh-guard` (`chat_verdict`, about line 7535), `payload/factory/tests/test_guard.py`

`tail -5 <folder>/a.txt` passes. `D=<folder>; tail -5 $D/a.txt` is refused. An earlier review closed this on purpose, because a variable could hide which program runs. That protection stays.

1. Tests that must fail now: `D=<folder>; tail -5 $D/a.txt`, the same with `&&` and with a new line, with `"$D/a.txt"`, and `sed -n '/x/,$p' <folder>/a.txt`.
2. Twins that stay blocked: a variable as the program (`X=tee; … | $X $D/a.jsonl`); a variable set twice, or inside `( )`, a loop, a pipe, after `||` or beside `&`; a value that is not plain text; any write, copy, move or delete with `$D`; a redirect to `$D/…`; anything that names the owner's chat folder.
3. Fix: a variable counts as written out when it is set once, to plain text, in a statement of its own before its use, and is only used in the file names of a reader. For `sed -n`, accept a `$` that means the last line.

### Task 4: Lists in zsh

**Files:** `payload/factory/lib/gate_integrity.py` (about line 557), `payload/factory/tests/test_guard.py`

The guard refuses `F=($(git diff --name-only)); print -l $F` because it "runs or names a factory gate". It names none.

1. Test: that command passes. It must fail now.
2. Twins that stay blocked: the same shape with the factory helper or a gate file inside the list, written out, and through a variable.
3. Fix: read `NAME=( … )` as a list, and read what is inside `$( … )` like any other command. If it still cannot be read, keep refusing.

### Task 5: Check part 1

1. Give the 33 real commands to the changed guard again. Every one that starts to pass is read by eye.
2. Run the whole suite, in parts at the same time: `./run-tests.sh -k guard`, `./run-tests.sh -k "not guard"`.
3. Run `payload/factory/tests/guard_mutants.py`, which breaks the guard on purpose and checks that the tests notice.
4. Measure the time per command before and after. It may not become noticeably slower.
5. Have a second model try to get a merge, a push or a key past the change.
6. Open a pull request. The owner merges it. Then the plugin on this Mac is updated. New chats use it; no restart of the factory is needed.

---

# Part 2: pass unreadable files in Mastra chats

**What is loosened:** in Mastra chats, the guard no longer refuses a command only because it cannot read a file that the command runs or imports.

**What that exposes:** a script could write to GitHub from inside, and the guard would not see it. Auto mode still reviews each command, but it could miss it too. The project's repository is public.

**What does not change:** merges, pushes, pull request text, keys, Linear writes and the factory helper keep every rule when the guard can see them. SWE Factory jobs and all other Claude chats keep the guard as it is.

### Task 6: Recognise a Mastra chat

**Files:** `src/mastra/claude-code.ts` in the factory, `payload/factory/bin/gh-guard`

1. The factory starts its agents with one more setting, `SWE_FACTORY_UNREAD=pass`.
2. The guard follows it only when the chat is in auto mode and the folder is not a SWE Factory job.
3. Tests: the setting written inside a command (`SWE_FACTORY_UNREAD=pass claude …`, `export …`) is refused. Without auto mode, or in a job folder, nothing changes.

### Task 7: Note it and go on

**Files:** `payload/factory/bin/gh-guard`, `payload/factory/tests/test_guard.py`

1. With the setting, a refusal of the kind "cannot read this file" (`SCRIPT_HINT`) is noted, and the check goes on with the rest of the command.
2. Refusals for code that starts a process with an unreadable command stay.
3. Tests: `python3 tool.py` with an unknown import folder passes; `python3 tool.py; gh pr merge 5` stays blocked, in either order.
4. Run every existing guard test a second time with the setting on. Only refusals of this one kind may change.

### Task 8: Check part 2 and install it

1. Repeat all of task 5.
2. Run the real-agent checks of the factory in a made-up project.
3. Open the second pull request. After the merge, update the plugin and restart the factory once, when no agent works and no question waits.

**To undo part 2:** remove the setting from the factory and restart it.

---

## How we know that it worked

After one day of normal use, count the blocks again. Fewer than 1 in 50 commands should be blocked, and each one left should be a rule that is meant.
