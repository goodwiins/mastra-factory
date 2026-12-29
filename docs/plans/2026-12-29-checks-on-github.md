# Checks on GitHub: design and plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Every push runs all checks on a fresh Mac at GitHub, and the parts that had no check get one.

**Architecture:** GitHub runs the same commands that work on any Mac: `npm run checks`, and `lock` and `start` by name. A new check is a file `src/<name>-check.ts`, and it is picked up by itself. The workflow holds no logic of its own and no key.

**Tech stack:** GitHub Actions on `macos-26`, Node 24 from Homebrew, pnpm 10.33.0, the check runner `checks.mjs`.

**Status:** built on 2026-12-29. The first run at GitHub passed. It took 100 seconds for the checks, 18 for the lock and 73 for the start with a build, plus about 40 in each job to install the packages. Of 39 faults put into copies of the new parts on purpose, the checks noticed all 39.

## What was found on 2026-12-29

| Finding | How it was checked |
|---|---|
| All checks that need nothing else pass in a fresh clone, with an empty home folder and a short `PATH`. | Run there |
| `main` and the running branch had grown apart, by eight commits on the side of `main`. Only import lines were in conflict. | Merged in a copy, all checks passed |
| No check ran `phone.mjs`, the scripts or `index.ts`. `codex.ts` ran for 19% and `github-merge.ts` for 13%. | Coverage of Node |
| The clean-up of session copies removes the clean copies of a second factory on the same Mac. | New case in `worktree-check.ts`, which fails without the fix |
| `github-app-check` and `gate-check` used the same port, so they could not run together. | They hung |
| The lock lets agents read `/opt/homebrew` and not the home folder. GitHub's Mac has Node 24 from Homebrew. | `locked-sandbox.ts`, GitHub's list of installed software |

## Decisions

- **Real macOS, not Linux.** The lock uses `sandbox-exec`, which only macOS has.
- **Three jobs next to each other:** the checks, the lock, and the start with a build. One that fails does not hide the others.
- **Copies for everything that deletes.** `scripts-check` runs copies of the scripts in a temporary folder, so that a mistake in the check cannot reach a real `.data`.
- **Stand-ins for everything that costs money.** No check starts the real `claude` or `codex`, except `claude`, `full` and `gate all`, which run only by name and never at GitHub.
- **An account only on a test machine.** A factory with an account goes on to the owner's project folders. `start-check` makes one only when `CI` is set.
- **A session copy says which factory made it.** The note is in Git's own folder for the copy: it is in no commit, does not count as a change, and goes with the copy. The clean-up removes only copies with its own note.

## Tasks

1. Merge `main`. In `src/mastra/swe-factory.ts`, keep the import from `./worktree.js` and take `ReviewOff` from `./second.js`.
2. `checks.mjs`: run the checks side by side, take several names, stop one that hangs. `src/github-app-check.ts`: ask for free ports.
3. `src/phone-check.ts`: who gets in, what the factory sees, answers that come bit by bit, live lines, the log, a factory that does not run.
4. `src/scripts-check.ts`: `backup.sh`, `cleanup.sh`, `idle.sh`, `merge.sh` and `always.sh`, on tables that Mastra makes.
5. `src/codex-check.ts`: how the second reviewer is started, what it may do, and that nothing of it stays.
6. `src/gh-check.ts`: what `gh` is asked for. Reading only reads, and a merge takes exactly the reviewed commit.
7. `src/mastra/worktree.ts`: the note on each copy, first as a failing case in `src/worktree-check.ts`.
8. `src/start-check.ts`: start, sign-up, strangers, stop, build, and start of the build.
9. `.github/workflows/checks.yml`, checked with `actionlint`. README.
10. Break a copy of each new part on purpose, one fault at a time, and see that its check fails.
11. Push a branch, read the first runs, and fix what only GitHub's Mac shows.

## Limits that stay

- Nothing here tests the real `claude`, `codex`, Linear, GitHub or Tailscale.
- The login items (`login/install.sh`, `login/run.sh`) have no check.
- A green run says nothing about the factory that runs now. It gets a change only when you install it.
