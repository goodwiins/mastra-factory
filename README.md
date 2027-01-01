# Mastra Factory (self-hosted)

Mastra Factory is an open source environment for building software with coding agents. It turns issues into plans, implementations, and reviewed pull requests.

This folder runs it for one person, on one Mac, with one local account. It started as Mastra's self-hosted template. Keep it separate from the repositories you want agents to change.

Read Mastra's [documentation](https://factory.mastra.ai/) or [watch the overview](https://youtu.be/iMA-Xkhj7fU). They describe the general product. Where they differ from this file, this file is right for this folder.

## What it uses

`src/mastra/index.ts` puts the parts together:

| Part | What it is here | Where its settings are |
| --- | --- | --- |
| Storage | One database file (LibSQL) | `.data/factory.db` |
| Sign-in | Email and password (better-auth), one account | `.data/secrets` |
| Saved credentials | Encrypted with a key that `start.sh` makes once | `.data/secrets` |
| Models | This Mac's own `claude` command, offered on port 4113. See `src/mastra/claude-code.ts` | Its own login |
| Agent commands | A locked macOS sandbox, one folder for each session. See `src/mastra/locked-sandbox.ts` | `.data/sandboxes`, `.data/locks` |
| Projects | Folders on this Mac | `factories` and `folders` in `src/mastra/index.ts` |
| Pull requests | Your own `gh` command. New ones are drafts, and only after you allow each one | The login of `gh` |
| GitHub issues | Optional. Your own GitHub App, which can only read. See `src/mastra/github-app.ts` | `.data/github` |
| Linear issues | Optional. Your own Linear app, which can only read. See `src/mastra/linear.ts` | `.data/linear` |

The server listens on this Mac only (127.0.0.1).

### SWE Factory repositories

SWE Factory uses one source control provider, **This Mac**, for `swe-factory`, `swe-factory-app` and `mastra-factory`. Keep `swe-factory` first and enable **Pre-clone** for all three. The GitHub App handles issue intake. Linking the same factory to a second source control provider prevents cards from resolving their repositories.

Keep a separate clone of [goodwiins/mastra-factory](https://github.com/goodwiins/mastra-factory) at `~/development/mastra-factory-source` with `main` as its base. The server runs from its own folder. After a repository is added, the next worker started in an existing Mac session gets its additional worktree on the card's branch. The original primary repository stays the same.

### Sandboxes

Agent commands run on this Mac under `sandbox-exec`, not in a container or virtual machine. Each session works in its own clone in `.data/sandboxes/<session>`. The lock denies everything by default:

- **Write:** the session's folder and its own push outbox only.
- **Read:** those two, system tools, and the Git data of the session's projects. The contents of your real working folders, including `.env` files, stay closed. File names and sizes are visible across the Mac.
- **Network, keychain and other apps:** no access.

A `git push` in a session goes to `.data/outbox/<session>`. After you choose **Allow once**, Factory can publish that commit to a new draft or update the existing pull request on GitHub. A handoff at the already published commit just records a local summary. See `src/mastra/locked-sandbox.ts` and `src/mastra/publish.ts`.

> [!WARNING]
> The lock does not cover the models whose names end in `-my-mac`. With those, Claude Code works as your user, with network access and your own settings and tools. `hooks/gate.mjs` sends each of its tool calls to the server first, and the server asks you about risky ones. Pushes and draft pull requests that you set to **Always allow** go out without a question. See `./always.sh`. That is a safety check, not a lock.

In every factory, each `-my-mac` session works in its own Git worktree of the project, on the card's branch: `.claude/worktrees/factory-<session>`, or the worktree that already has that branch. This keeps agents out of each other's files, and the gate turns away the changes to your main folder that it can see. It is not a lock: a script that an agent runs can still reach that folder. `.env` files and installed packages are not in a worktree. A new worktree starts from what this Mac last fetched from GitHub, and the agent is told to fetch and move it forward before its first change.

Within an hour after you delete a session, Factory checks whether it can remove its worktree. It keeps a copy with uncommitted changes, another live session, or ignored files it cannot verify as unchanged files it supplied. This can include installed packages and build output. If the file list is too large to check, Factory keeps that copy and continues checking the others. It leaves other factories' worktrees and all branches alone. See `src/mastra/worktree.ts`.

### Continuing a Claude Code chat

After a `-my-mac` model finishes an answer, you can restart Factory and send your next message in the same chat. Factory checks the history, owner, branch, repositories, worktrees, model and available tools. If they match, it runs `claude --resume` with just your new messages.

Factory checks each worktree against the checkout where the previous turn finished. New commits on the same branch keep the chat resumable. If a review finished on a detached commit, the worktree must still be on that commit. Switching back to the branch starts from chat history.

For a turn without background work, Factory waits up to one second after the final result for Claude Code to exit cleanly. If it takes longer, Factory delivers the answer and skips the checkpoint. When a turn includes background work, Factory waits for the worker to exit before finalizing the answer. A clean exit can then save a checkpoint even after that first second. Other sessions must wait for the worker to exit before they can use its worktrees, including after you press Stop.

A changed context or missing checkpoint starts a fresh conversation from the Factory history. If Claude Code has removed its local transcript, Factory tries once with that history, provided the CLI reported the missing conversation before doing any work.

A restart still interrupts work in progress. Check `./idle.sh` first. If a run was interrupted, check what it changed before sending a new message. Factory keeps ordinary answers and tool results when it rebuilds the chat. An approval belongs to the worker that asked for it and cannot start work after that worker ends. Each new worker gets its own approval gate.

Older chats used the same ID format for questions and approvals. If the history has lost the question, Factory treats an isolated “Allow once”, “Always allow”, “Deny” or gate timeout from that older format as a closed approval.

## On this Mac

The factory and its iPhone link start when you log in, and again after a crash. The server is also restarted when it has answered before and then gives no answer nine times in a row, about 90 seconds. They are two login items:

- `local.mastra-factory.server`: the factory, on port 4111.
- `local.mastra-factory.phone`: the iPhone link, on port 4115.

| To do this | Use this |
| --- | --- |
| See the logs | `.data/logs/server.log` and `.data/logs/phone.log`. A log over 10 MB moves to a file that ends in `.1`, and the newest three of those stay |
| See what the agents did, step by step, and how long it took | `node traces.mjs`. See [Traces](#traces) |
| See whether a restart is safe | `./idle.sh` |
| Stop both, and stop starting them at login | `login/uninstall.sh` |
| Start both, now and at each login | `login/install.sh` |
| Connect GitHub issues, once and read-only | `node connect-github.mjs`, then restart the factory |
| See what is always allowed | `./always.sh` |
| Ask about everything again, at once | `./always.sh off` |
| See whether approved work is merged for you, and the last merges | `./merge.sh` |
| Turn that on, off, or only try it, at once | `./merge.sh on`, `./merge.sh off`, `./merge.sh try` |
| Back up the database and settings, while the factory is stopped | `./backup.sh` keeps the newest 5 in `.data/backups` |
| See what old chats left behind | `./cleanup.sh` |
| Remove it | `./cleanup.sh go`. Stop the factory first to include chats that were not used for 14 days |
| Build the server for built mode | `./build.sh`, then restart the factory |

When a card's builder has opened a pull request, the card goes to **Review**. A review that asks for changes sends it back to **Building** with the findings. A good review leaves it in Review as approved, for you to merge. Reviews are kept on the card and in `.data/reviews`, never on GitHub. After three reviews that ask for changes, the card waits in Review until you move it. When a card with an open pull request did not go to Review, the server tries again every two minutes. The board does not let you drag it there. See `src/mastra/review.ts`.

With `./merge.sh on`, the server marks an approved pull request ready and squash merges it into the main branch, at most one every two minutes. It does so only for the exact commit that was reviewed, when every check is green, there are no conflicts, nobody asked for changes on GitHub, and the main branch did not change the same files since. A second reviewer, Codex, has to agree on the same commit. These always wait for you: database migrations, anything about CI, deployment, containers, infrastructure or secrets, and the agents' own rules. The label `hold` stops a merge too. `.data/logs/merges.log` says what was merged and why something waits. See `src/mastra/merge.ts`.

The second review runs unless `./merge.sh` says off, also in a trial. When a reviewer here approves, Codex first reads the same commit in a throw-away copy that it cannot change. Problems it finds go to the reviewer, who checks them and sends the real ones back to **Building**. When the reviewer approves all the same, or Codex does not work, the merge waits for you. The changed code goes to OpenAI and counts toward your Codex limits. The answers are in `.data/second-reviews`. See `src/mastra/second.ts` and `src/mastra/codex.ts`.

Changing the setting with `./merge.sh` stops the current round before it starts another review or sends another GitHub action. A trial cannot turn into a real merge mid-round. Commands already sent can finish. Run `./idle.sh` to see any second reviews still working in the background before restarting.

**Questions have a time limit.** When you do not answer an Allow or Deny question within 55 minutes, the action is refused and the question closes. The agent stops and says in the chat what waits for you. Send a message there to go on: you are then asked again.

**A chat stays at work until the work in its background ends too.** With the `-my-mac` models an agent can start other agents or long commands and end its answer before they are done. The chat then goes on by itself, and can still ask you something. Press Stop to end it earlier.

**You can write while such work goes on.** The agent gets your message at once and answers, and the work goes on. When the agent is in the middle of an answer or a tool call, it gets the message at the end of that answer. After an hour of such work the agent takes no more messages until the work ends.

**New sessions start from the newest commits on GitHub.** The server downloads them with your `gh` login, at most every five minutes per project, into its own copy. Your project folders are not touched. Without a connection, a session starts from the last known commits, and `.data/logs/server.log` has a line that starts with `[mirror]`.

**Do not edit files in `src` while the factory runs in watch mode, which is the default.** Each change restarts the server at once. That stops the agents that are working and drops the questions that are waiting. Switching this folder to another branch or commit changes `src` too. To install a change:

1. Make and test it in a copy of this folder.
2. Run `./idle.sh` until it says "A restart loses nothing." It lists the agents that work and the questions that wait, and ends with 0 only when there are none. When it says that its list is not complete, look at the board too.
3. Run `login/uninstall.sh`.
4. Run `./backup.sh`. Keep a copy of the files that you replace, then copy the new files.
5. When `pnpm-lock.yaml` or `patches` is among them, run `pnpm install --frozen-lockfile`. Without it, the factory starts with the old packages and does not say so.
6. In built mode, run `./build.sh`.
7. Run `login/install.sh`, or `MODE=built login/install.sh` for built mode.

In built mode a change does nothing until you run `./build.sh` and restart. `hooks/gate.mjs` and `phone.mjs` are not part of a build. A change in `hooks/gate.mjs` counts at once in both modes. To go back to an older build, write its folder name from `dist` into `dist/current` and restart.

## Set it up on a new Mac

You need Node 24 from Homebrew (`login/install.sh` looks for it in `/opt/homebrew/opt/node@24`), pnpm, Git, `gh` with your login, and `claude` in `~/.local/bin` with your login.

1. Run `pnpm install`.
2. Name your projects in `factories` and `folders` in `src/mastra/index.ts`.
3. Run `./start.sh` and open <http://localhost:4111>. Create your account.
4. Stop the server with Ctrl-C at once. A start without any account opens sign-up, and it stays open until the next start.
5. Create `.data/phone.json`. See [The iPhone link](#the-iphone-link). `login/install.sh` does not start without it.
6. Run `login/install.sh`.

`./start.sh` also takes a data folder, a port and a mode: `./start.sh <data folder> <port> <dev or built>`. For a second factory beside the first, set `CLAUDE_PORT` too. It does not start on a database that another factory has open.

## The iPhone link

`phone.mjs` lets your own Tailscale devices reach the factory. It listens on `127.0.0.1:4115` and passes requests on to port 4111. `tailscale serve` must stand in front of it: it takes the https requests from your devices, adds the visitor's Tailscale login, and sends them to port 4115. Set that up in Tailscale yourself. Nothing in this folder does it.

The link refuses every other login, every other address, and requests made by another website. The factory then still asks for your password.

`.data/phone.json` holds the two values that it checks. Write it by hand, and run `chmod 600 .data/phone.json`:

```json
{ "login": "<your Tailscale login>", "origin": "https://<this Mac's Tailscale name>" }
```

- `login` must be exactly the login that Tailscale sends for you.
- `origin` is the address you open on the iPhone. It starts with `https://` and has no slash at the end.

The link reads this file when it starts.

## Connect GitHub and Linear issues

Both are optional and only read.

**GitHub:** run `node connect-github.mjs`. It opens a page on this Mac, and you press the button on GitHub yourself. The keys go to `.data/github`. If that file exists already, nothing changes.

**Linear:** make an OAuth app in Linear with the callback address `http://localhost:4111/auth/linear/callback`. Then run `./connect-linear.sh <client id>`. It asks for the client secret in a private window and saves both in `.data/linear`.

Restart the factory after either one. Then choose what comes in under **Settings**, **Work Intake**. New issues of the Linear projects that `factories` in `src/mastra/index.ts` names are connected to their factory by themselves, once Linear is connected.

## What is in `.data`

This folder is private. It is not in Git. Losing `secrets` makes the saved credentials unreadable, so back it up together with `factory.db`.

| Name | What it holds |
| --- | --- |
| `factory.db`, with `-wal` and `-shm` | Everything the factory saves: account, cards, chats. Do not open it with `sqlite3` while the factory runs. Copy `factory.db` and `factory.db-wal` first, and read the copy |
| `secrets` | The three keys that `start.sh` makes at the first start |
| `github`, `linear` | The keys of the two issue connections |
| `phone.json` | Who may use the iPhone link, and at which address |
| `merge.json` | Whether approved work is merged for you. Use `./merge.sh` |
| `always.json` | What you chose to always allow. Each line is signed, so use `./always.sh` and do not edit it |
| `factories.json` | Which factory belongs to which project, and whether its Linear project was connected. The server writes it. It is how you can rename a factory without getting a second one |
| `reviews` | The reviews of pull requests |
| `second-reviews` | What Codex said about them |
| `logs` | `server.log`, `phone.log` and `merges.log` |
| `backups` | What `./backup.sh` saved. It holds your keys too |
| `home` | The home folder of the server, so that it does not find your own logins. Mastra's settings and the [traces](#traces) are in it, under `Library/Application Support/mastracode` |
| `claude` | Working files of the `claude` runs. Emptied at each start |
| `claude-resume` | One private checkpoint per completed `-my-mac` chat. It contains a version, a Claude conversation ID and a signature. The conversation itself stays with Claude Code. Removing these checkpoints while Factory is stopped makes the next turns use Factory history |
| `sandboxes`, `locks` | The folder and the lock of each session |
| `mirrors` | Git copies of your projects that sessions read |
| `outbox` | What sessions pushed. It is still only on this Mac |
| `publish` | The server's own copy of the commits that it was asked to publish |

## Traces

A trace is the record of one agent run: its model calls, tools and memory, with their times. `node traces.mjs` lists the newest ones, and `node traces.mjs <start of its name>` shows the steps of one. It reads a copy, so you can use it while the factory works. With the `-my-mac` models the tools that Claude Code uses by itself are not in the trace file. The steps of one trace show them all the same, as `claude code: '<tool>'`. A call of one of its subagents shows as `claude code agent: '<tool>'`. They come from Claude Code's own logs in `~/.claude/projects`, which Claude Code removes by its own rules. A chat that works in a worktree that was there before, and not in `factory-<chat>`, has no such lines. Two chats that work on one card share a worktree, and their calls are then not told apart. Whether a call was allowed at once or asked about is not shown.

Traces stay on this Mac, in `observability.duckdb` in the folder that the table above names. Do not open that file while the factory runs. It holds what was said in the chats, as plain text, also a password that somebody typed there. `./backup.sh` leaves it out.

The file grows fast, often by more than 10 MB for one run. Traces older than 14 days are removed only when the factory starts. To turn traces off, set `localTracing` to `false` in `settings.json` in the same folder, and restart the factory.

## Environment files

You need no `.env` file. `start.sh` starts the server with an empty environment (`env -i`) and gives it only its own settings and the keys in `.data`. So keys in your shell do not reach it.

`npm run dev`, which `start.sh` uses in the same form in watch mode, does read `.env`, `.env.local` and `.env.development` in this folder if they exist. A value there counts only when `start.sh` does not set the same name. Keep keys out of them. See `.env.example`.

## Change a part

These pages describe the general product. The names in `src/mastra/index.ts` are the ones to replace.

| Page | Here |
| --- | --- |
| [Models](https://factory.mastra.ai/configure/models) | `ClaudeCode` adds this Mac's `claude`. |
| [GitHub](https://factory.mastra.ai/configure/github) | `ReadOnlyGithub`, in `integrations`. |
| [Linear](https://factory.mastra.ai/configure/linear) | `ReadOnlyLinear`, in `integrations`. |
| [Auth](https://factory.mastra.ai/configure/auth) | `MastraAuthBetterAuth`. |
| [Storage](https://factory.mastra.ai/configure/storage) | `LibSQLFactoryStorage`. |
| [Sandboxes](https://factory.mastra.ai/configure/sandboxes) | `LockedSandbox`. |

## Checks

Run these in a copy of this folder before you install a change:

| Command | What it does |
| --- | --- |
| `npm run check` | Checks the types. |
| `npm run checks` | Builds every `src/*-check.ts` into `checks/`, then runs all that need nothing else, a few at a time. |
| `npm run checks -- risk` | Builds, then runs one by its name. |
| `npm run checks -- risk,phone` | Builds, then runs these together. |
| `npm run checks -- list` | Shows the names, and what some of them need. |
| `npm run checks:build` | Builds only. |

The command prints PASS or FAIL for each check, and ends with an error when one fails. For `claude` it prints READ: that check judges nothing, so read its answers. The checks use made-up data in the temporary folder, and all but `risk` leave it there. `risk` also needs a script outside of it: it makes a folder `.risk-check-…` in your home folder and removes it when it ends. When you stop it before that, its next run removes the folder. Where it cannot make one, it leaves out the five rows that need the folder, and its last line says so. `claude`, `full` and `gate all` start your real `claude` and use your plan. `lock` tries to get out of the sandbox, so it runs only when you name it. `start` starts a whole factory of its own, first in watch mode and then from a build. It takes minutes, and it needs a copy of this folder without `.data`.

GitHub runs all of them, also `lock` and `start`, on a fresh Mac for each push. See `.github/workflows/checks.yml`. Only `claude`, `full` and `gate all` are left out, because they need your login. The checks have no key, and a pull request from someone else gets none either.

The Mastra packages have exact versions in `package.json`, because the code here leans on their insides. To upgrade on purpose, change the versions in a copy of this folder, run `pnpm install` and the checks there, and only then install the change and run `pnpm install --frozen-lockfile` here while the factory is stopped.

`pnpm install` applies the changes in `patches`. The patch for `@mastra/factory` lets a chat start side sessions when its repository leaves the factory's environment and finds a model named without its provider. It also routes a locked session's handoff through the owner-approved publisher when an open PR needs a new commit. On upgrade, run `npm run checks -- side-session,publish,review` without the patch and port any changes the new version still needs.

The patch for `mastra` stops the message box from opening and closing by itself on a phone. It adds one style rule to the page. It is for one version only: when you upgrade, look at the message box on a phone without the patch, and make it again only if the box still flickers.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Starts Mastra's development server, which restarts at each change in `src`. By itself it stops with "FACTORY_DATA is missing", because the settings come from `start.sh`. Use `./start.sh`. |
| `npm run build` | Builds the server and its page into `.mastra/output`. A factory in watch mode uses that folder too, so do not run it here. `./build.sh` builds in a folder of its own in `dist`. |
| `npm run start` | Starts what `npm run build` made. It needs the same settings as `npm run dev`, and `start.sh` does not use it, also not in built mode. |

## Troubleshooting

- **The log says that a setting is missing:** start the factory with `./start.sh` or `login/install.sh`, not with `npm run dev`.
- **The iPhone shows "Not allowed.":** the login or the address is not the one in `.data/phone.json`.
- **The iPhone shows "The factory is not running on your Mac.":** see `.data/logs/server.log`.
- **You cannot create an account:** there is one already, or the accounts could not be counted. The log says so in the second case.
- **`login/install.sh` says that a factory already runs:** another program uses port 4111, 4113 or 4115. Run `login/uninstall.sh` first.
- **An issue does not come in:** check **Settings**, **Work Intake**. See also [Mastra's page](https://factory.mastra.ai/troubleshooting#intake-is-empty).

## License

Apache-2.0
