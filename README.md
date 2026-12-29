# Mastra Factory (self-hosted)

Mastra Factory is an open source environment for building software with coding agents. Connect your repository to turn issues into plans, implementations, and reviewed pull requests.

This template runs the Factory Server entirely on infrastructure you operate, with no Mastra platform services. Keep it separate from the repository you want agents to change.

Read the [documentation](https://factory.mastra.ai/) or [watch the Mastra Factory overview](https://youtu.be/iMA-Xkhj7fU).

## What it uses

`src/mastra/index.ts` wires each service explicitly:

| Service     | Provider                                   | Configured by                       |
| ----------- | ------------------------------------------ | ----------------------------------- |
| Storage     | PostgreSQL with pgvector                   | `DATABASE_URL`                      |
| Auth        | [WorkOS](https://workos.com)               | `WORKOS_*`                          |
| Source code | Your own GitHub App (here: only to read issues and pull requests, see `src/mastra/github-app.ts`) | `GITHUB_APP_*` |
| Sandboxes   | `LockedSandbox`: local, one locked folder per session (macOS only) | `src/mastra/locked-sandbox.ts` |
| Secrets     | AES encryption of stored credentials       | `FACTORY_CREDENTIAL_ENCRYPTION_KEY` |

To change a service, replace its instance in `src/mastra/index.ts`. See [Configure your Factory](#configure-your-factory).

### Sandboxes

Agent commands run on this Mac under `sandbox-exec`, not in a container or virtual machine. Each session works in its own clone in `.data/sandboxes/<session>`. The lock denies everything by default:

- **Write:** the session's folder and its own push outbox only.
- **Read:** those two, system tools, and the Git data of the session's projects. The contents of your real working folders, including `.env` files, stay closed. File names and sizes are visible across the Mac.
- **Network, keychain and other apps:** no access.

A `git push` in a session goes to `.data/outbox/<session>`, not to GitHub. The server publishes that commit as a draft pull request only after you choose **Allow once**. See `src/mastra/locked-sandbox.ts` and `src/mastra/publish.ts`.

> [!WARNING]
> The `-my-mac` models do not use this lock. They run Claude Code as your user, with network access and your own Claude Code settings. Claude Code's auto mode and `hooks/gate.mjs` check their tool calls, and you are asked about risky ones. Pushes and draft pull requests that you set to **Always allow** go out without a question. See `./always.sh`.

In every factory, each `-my-mac` session works in its own Git worktree of the project, on the card's branch: `.claude/worktrees/factory-<session>`, or the worktree that already has that branch. This keeps agents out of each other's files, and the gate turns away the changes to your main folder that it can see. It is not a lock: a script that an agent runs can still reach that folder. `.env` files and installed packages are not in a worktree.

The factory removes a worktree it made within an hour after you delete the session, unless it has changes that are not committed. A finished card keeps its worktree until then. The branch always stays. See `src/mastra/worktree.ts`.

## On this Mac

The factory and its iPhone link start when you log in, and again after a crash. They are two login items:

- `local.mastra-factory.server`: the factory, on port 4111.
- `local.mastra-factory.phone`: the iPhone link, on port 4115.

| To do this | Use this |
| --- | --- |
| See the logs | `.data/logs/server.log` and `.data/logs/phone.log` |
| Stop both, and stop starting them at login | `login/uninstall.sh` |
| Start both, now and at each login | `login/install.sh` |
| Connect GitHub issues, once and read-only | `node connect-github.mjs`, then restart the factory |
| See what is always allowed | `./always.sh` |
| Ask about everything again, at once | `./always.sh off` |
| See whether approved work is merged for you, and the last merges | `./merge.sh` |
| Turn that on, off, or only try it, at once | `./merge.sh on`, `./merge.sh off`, `./merge.sh try` |

When a card's builder has opened a pull request, the card goes to **Review**. A review that asks for changes sends it back to **Building** with the findings. A good review leaves it in Review as approved, for you to merge. Reviews are kept on the card and in `.data/reviews`, never on GitHub. After three reviews that ask for changes, the card waits in Review until you move it. When a card with an open pull request did not go to Review, the server tries again every two minutes. The board does not let you drag it there. See `src/mastra/review.ts`.

With `./merge.sh on`, the server marks an approved pull request ready and squash merges it into the main branch, at most one every two minutes. It does so only for the exact commit that was reviewed, when every check is green, there are no conflicts, nobody asked for changes on GitHub, and the main branch did not change the same files since. These always wait for you: database migrations, anything about CI, deployment, containers, infrastructure or secrets, and the agents' own rules. The label `hold` stops a merge too. `.data/logs/merges.log` says what was merged and why something waits. See `src/mastra/merge.ts`.

**Do not edit files in `src` while the factory runs.** Each change restarts the server at once. That stops the agents that are working and drops the questions that are waiting. To install a change:

1. Make and test it in a copy of this folder.
2. Wait until no agent works and no question waits.
3. Run `login/uninstall.sh`.
4. Back up `.data/factory.db` and the files that you replace, then copy the new files.
5. Run `login/install.sh`.

## Start the Factory Server

1. Install dependencies with `npm install` (`npm create factory` already did this).
1. Copy `.env.example` to `.env` (`npm create factory` already did this).
1. Generate a credential encryption key and save it as `FACTORY_CREDENTIAL_ENCRYPTION_KEY`. Preserve it across restarts and deployments, and keep a protected backup.

   ```bash
   openssl rand -base64 32
   ```

1. Start the local PostgreSQL service and set `DATABASE_URL=postgres://factory:factory@localhost:54330/factory`:

   ```bash
   npm run db:up
   ```

1. Create a [WorkOS](https://dashboard.workos.com) application. Set `WORKOS_API_KEY`, `WORKOS_CLIENT_ID`, and a 32+ character `WORKOS_COOKIE_PASSWORD`. Add `http://localhost:4111/auth/callback` as a redirect URI.
1. [Create a GitHub App](https://factory.mastra.ai/configure/github) and fill in the `GITHUB_APP_*` variables.
1. Install Git and your repository's build tools on this machine, then start the server:

   ```bash
   npm run dev
   ```

Open the local URL printed by the server and sign in. The onboarding wizard asks you to select the repository agents should change and connect a model provider.

## Run your first issue

1. Open **Settings → Work Intake → GitHub issues**. Enable **Sync GitHub issues** and select your repository.
1. Create a small GitHub issue, such as adding contribution guidance to the repository's README.
1. Find the issue in **Work → Intake**, select **Investigate**, and open its session to follow the agent's work.

Continue with the [issue-to-pull-request walkthrough](https://factory.mastra.ai/#create-your-first-pull-request).

## Configure your Factory

| Configuration                                              | What you can change                                                       |
| ---------------------------------------------------------- | ------------------------------------------------------------------------- |
| [Models](https://factory.mastra.ai/configure/models)       | Provider access, personal or organization credentials, and default model. |
| [GitHub](https://factory.mastra.ai/configure/github)       | Repository access and personal issue intake.                              |
| [Linear](https://factory.mastra.ai/configure/linear)       | Add a `LinearIntegration` to `integrations`.                              |
| [Jira](https://factory.mastra.ai/configure/jira)           | Add a `JiraIntegration` to `integrations`.                                |
| [Slack](https://factory.mastra.ai/configure/slack)         | Add a `SlackIntegration` to `integrations`.                               |
| [Auth](https://factory.mastra.ai/configure/auth)           | Replace `MastraAuthWorkos` with another auth provider.                    |
| [Storage](https://factory.mastra.ai/configure/storage)     | Replace `PgFactoryStorage` with another Factory storage adapter.          |
| [Sandboxes](https://factory.mastra.ai/configure/sandboxes) | Replace `LockedSandbox`. `src/mastra/publish.ts` reads its local outbox, so change that too. |

## Deploy

Run Factory as a persistent Node.js service on a virtual machine or in a container. Set `MASTRACODE_PUBLIC_URL` to the public HTTPS origin, update your WorkOS and GitHub App callback URLs to match, and supply the `.env` values through the deployment environment. Then build and start the server:

```bash
npm run build
npm run start
```

See [self-hosting](https://factory.mastra.ai/deployment#self-host) for runtime requirements.

## Scripts

| Script                              | What it does                                         |
| ----------------------------------- | ---------------------------------------------------- |
| `npm run dev`                       | Start the local Factory Server with its UI and API.  |
| `npm run build`                     | Build the server and Factory UI in `.mastra/output`. |
| `npm run start`                     | Run the production build.                            |
| `npm run db:up` / `npm run db:down` | Start or stop the local PostgreSQL service.          |

## Troubleshooting

- **Runtime:** Use a Node.js version that matches `engines.node` in this project's `package.json`.
- **Port changes:** Set `PORT` and update `MASTRACODE_PUBLIC_URL` to match. Update your WorkOS and GitHub App callback URLs.
- **Missing issues:** Check repository access and your **Work Intake** selections. See [intake troubleshooting](https://factory.mastra.ai/troubleshooting#intake-is-empty).

See [Troubleshooting](https://factory.mastra.ai/troubleshooting) or [Environment variables](https://factory.mastra.ai/reference/configuration).

## License

Apache-2.0
