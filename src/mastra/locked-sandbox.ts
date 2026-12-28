/**
 * Runs agent commands on this Mac inside a macOS sandbox, one folder per session.
 *
 * Mastra's own macOS profile lets commands read every file. This one denies all by default:
 * a command can change files in its session folder only, and can read that folder, system
 * tools and the Git data of the engine's projects. It has no network, no keychain and no
 * access to other apps. Project working folders stay unreadable because they can hold .env files.
 *
 * `git push` goes to the session's own outbox, a Git folder outside the session folder that no
 * other session can write. Nothing leaves this Mac from there: publish.ts does that, and asks first.
 *
 * The owner can open one real project folder to one session with real-files.py. Agents cannot:
 * the switch is a file outside everything they can write, read again for every command.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { FactorySandbox, LocalSandbox } from '@mastra/core/workspace';
import type { FactorySandboxContext } from '@mastra/core/workspace';

import { withCloneTemplate } from './clone-template.js';

export type LocalProject = { name: string; path: string; base?: string };

const SYSTEM = ['/System', '/usr', '/bin', '/sbin', '/Library', '/opt/homebrew', '/private/etc', '/private/var/db', '/dev'];
const quote = (path: string) => JSON.stringify(path);

export const localCloneUrl = (name: string) => `https://this-mac.invalid/${name}.git`;

const run = promisify(execFile);
const git = async (...args: string[]) => (await run('/usr/bin/git', args, {
  encoding: 'latin1', timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
})).stdout;

// Simultaneous starts can share preparation, but the next start must check the source again.
const preparing = new Map<string, Promise<string>>();
function prepare(folder: string, work: () => Promise<void>) {
  const current = preparing.get(folder);
  if (current) return current;
  const ready = work().then(() => realpathSync(folder)).finally(() => preparing.delete(folder));
  preparing.set(folder, ready);
  return ready;
}

/**
 * Keep Git's branch names and object ids together. Git sees both packed and loose refs. Use
 * origin when present and fall back to local heads for projects with no remote-tracking refs.
 * The mirror borrows objects from the project; only changed branches need a fetch.
 */
export function mirror(data: string, { name, path }: LocalProject) {
  const folder = join(data, 'mirrors', `${name}.git`);
  return prepare(folder, async () => {
    const source = realpathSync(join(path, '.git'));
    if (!existsSync(join(folder, 'HEAD'))) {
      // A large new mirror imports thousands of branch heads. Git can commit them as
      // a single table. Keep existing mirrors in their own format and support older Git.
      try {
        await git('init', '-q', '--bare', '--ref-format=reftable', folder);
      } catch {
        await git('init', '-q', '--bare', folder);
      }
    }
    const alternate = join(folder, 'objects', 'info', 'alternates');
    const objects = join(source, 'objects') + '\n';
    if (!existsSync(alternate) || readFileSync(alternate, 'utf8') !== objects) writeFileSync(alternate, objects);

    const heads = (dir: string) => git('-C', dir, 'for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads/');
    const [remote, current] = await Promise.all([
      git('-C', source, 'for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/'),
      heads(folder),
    ]);
    // origin/HEAD is a symbolic alias. Never prune refs/pull/* that a review is using.
    const wanted = remote ? remote.replace(/^HEAD .*\n/gm, '') : await heads(source);
    if (current === wanted) return;
    const from = remote ? 'refs/remotes/origin/*' : 'refs/heads/*';
    if (/^HEAD /m.test(current)) await git('-C', folder, 'update-ref', '--no-deref', '-d', 'refs/heads/HEAD');
    await git('-C', folder, 'fetch', '-q', '--prune', '--no-tags', '--no-auto-gc', source, `+${from}:refs/heads/*`, '^refs/remotes/origin/HEAD');
  });
}

/**
 * Makes a pull request's newest commit loadable from the project's mirror, where a reviewer's copy looks for it.
 * The card's own chats made it on this Mac, so it is in the project folder, which the mirror reads, or in this
 * server's own copy of what it published. Nothing is downloaded.
 */
export async function lendCommit(data: string, name: string, number: number, commit: string) {
  if (!/^[0-9a-f]{40}$/.test(commit) || !Number.isInteger(number)) throw new Error('GitHub named no commit.');
  const inMirror = (...args: string[]) => git('--git-dir', join(data, 'mirrors', `${name}.git`), ...args);
  // Git resolves the typed commit expression before it moves the ref. The common
  // path needs one process, and an absent object leaves the previous review intact.
  const attach = () => inMirror('update-ref', `refs/pull/${number}/head`, `${commit}^{commit}`);
  try {
    await attach();
  } catch (error) {
    // A busy reference or a write error is not a missing commit.
    if (await inMirror('cat-file', '-e', `${commit}^{commit}`).then(() => true, () => false)) throw error;
    try {
      await inMirror('fetch', '-q', '--no-write-fetch-head', '--no-tags', '--no-auto-gc', join(data, 'publish', `${name}.git`), commit);
    } catch {
      throw new Error(`Commit ${commit.slice(0, 12)} of pull request ${number} is not on this Mac. Run git fetch in the project folder, then move the card to Review.`);
    }
    await attach();
  }
}

/** Where one session's pushes of one project land. */
export const outboxOf = (data: string, sessionId: string, name: string) => join(data, 'outbox', sessionId, `${name}.git`);

/**
 * Makes the session's outbox for a project, if it is not there yet. The mirror lends it the
 * project's history, so a push sends new commits only.
 */
export function outbox(data: string, sessionId: string, name: string, mirrored: string) {
  const folder = outboxOf(data, sessionId, name);
  return prepare(folder, async () => {
    if (existsSync(join(folder, 'HEAD'))) return;
    mkdirSync(join(data, 'outbox', sessionId), { recursive: true });
    // Publish the outbox only when all settings are installed. An interrupted init must
    // not leave a HEAD that makes the next start accept an incomplete outbox.
    const temp = await mkdtemp(folder + '.new-');
    try {
      await git('init', '-q', '--bare', '--template=', temp);
      await git('--git-dir', temp, 'config', 'receive.shallowUpdate', 'true');
      mkdirSync(join(temp, 'objects', 'info'), { recursive: true });
      mkdirSync(join(temp, 'hooks'), { recursive: true });
      writeFileSync(join(temp, 'objects', 'info', 'alternates'), `${join(mirrored, 'objects')}\n`);
      await rename(temp, folder);
    } finally {
      await rm(temp, {recursive: true, force: true});
    }
  });
}

/** Never opened, at any depth of a real project folder, whatever its parent folders are renamed to. */
const SECRET = [
  '/[.]env([.][^/]*)?(/|$)',
  '/[^/]*[.](key|pem|p12|pfx|jks|keystore|kubeconfig|tfvars|tfstate)([.][^/]*)?$',
  '/[^/]*secrets?([.](ya?ml|json|toml|txt|env))?(/|$)',
  '/[^/]*(credentials?|service-?account)[^/]*[.](json|ya?ml|toml|txt)$',
  '/([.]npmrc|[.]netrc|[.]pypirc|[.]git-credentials|kubeconfig[^/]*|id_(rsa|ecdsa|ed25519))$',
  // Other agents and the engine work in these.
  '/([.]worktrees|worktrees)(/|$)',
];
/** Can be read but not changed: Git history, and what runs or steers other programs on this Mac. */
const FIXED = [
  '/[.](git|claude|codex|agents|husky|githooks|vscode|idea|chunk)(/|$)',
  '/[.]mcp[.]json$',
  '/docker-compose[.]prod[.]yml$',
];

/** The rules that open one real folder. They come last, because the last rule that matches wins. */
export function openRules(path: string) {
  const root = path.replace(/[^A-Za-z0-9/_-]/g, '[$&]');
  const match = (tail: string) => `(regex #"^${root}(/.*)?${tail}")`;
  return [
    `(allow file-read* file-write* (subpath ${quote(path)}))`,
    ...FIXED.map(tail => `(deny file-write* ${match(tail)})`),
    ...SECRET.map(tail => `(deny file-read-data file-read-xattr file-write* ${match(tail)})`),
    `(deny file-write* (literal ${quote(path)}))`,
  ].join('\n');
}

/** The path the owner opened to this session, or nothing. Anything unclear means closed. */
export function openedFolder(data: string, sessionId: string, projects: LocalProject[], now = Date.now()) {
  try {
    const open = JSON.parse(readFileSync(join(data, 'real-files.json'), 'utf8'));
    if (open.session !== sessionId || !(Date.parse(open.until) > now)) return undefined;
    const project = projects.find(({ name }) => name === open.project);
    return project && realpathSync(project.path);
  } catch {
    return undefined;
  }
}

class SwitchedSandbox extends LocalSandbox {
  #profile?: () => string;
  readonly #setup: () => Promise<() => string>;

  constructor(options: ConstructorParameters<typeof LocalSandbox>[0], setup: () => Promise<() => string>) {
    super(options);
    this.#setup = setup;
  }

  // LocalSandbox reads the seatbelt file on both paths, before Factory's checkout hook.
  protected override async create() {
    this.#profile = await this.#setup();
    await super.create();
  }

  protected override async connect(handle: string) {
    this.#profile = await this.#setup();
    await super.connect(handle);
  }

  override wrapCommandForIsolation(command: string) {
    if (!this.#profile) throw new Error('The session lock is not ready.');
    return { command: 'sandbox-exec', args: ['-p', this.#profile(), 'sh', '-c', command] };
  }
}

export function lockProfile(folder: string, projects: LocalProject[], mirrors: string[] = [], outboxes: string[] = []) {
  const readable = [...SYSTEM, folder, ...mirrors, ...projects.map(({ path }) => realpathSync(join(path, '.git')))];
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow process-info* signal (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow ipc-posix-sem)',
    '(allow file-read-metadata)',
    '(allow file-read* (literal "/"))',
    ...readable.map(path => `(allow file-read* (subpath ${quote(path)}))`),
    `(allow file-write* (subpath ${quote(folder)}))`,
    // The session's own outboxes take its pushes. What steers Git there stays fixed.
    ...outboxes.map(path => `(allow file-read* file-write* (subpath ${quote(path)}))`),
    ...outboxes.flatMap(path => [
      `(deny file-write* (literal ${quote(path)}))`,
      `(deny file-write* (literal ${quote(join(path, 'config'))}))`,
      `(deny file-write* (literal ${quote(join(path, 'objects', 'info', 'alternates'))}))`,
      `(deny file-write* (subpath ${quote(join(path, 'hooks'))}))`,
    ]),
    ...['/dev/null', '/dev/zero', '/dev/tty'].map(path => `(allow file-write-data file-ioctl (literal "${path}"))`),
  ].join('\n');
}

type Checkout = { name: string; url: string; mirror: string; base?: string };

export class LockedSandbox extends FactorySandbox<Record<string, never>> {
  readonly provider = 'local';
  readonly #data: string;
  readonly #projects: () => LocalProject[];

  constructor(options: { data: string; projects: () => LocalProject[] }) {
    super();
    this.#data = options.data;
    this.#projects = options.projects;
  }

  /** Mastra supplies the environment's actual links, including both repositories of a multi-repo session. */
  async #scope({ repos, repoFullName }: FactorySandboxContext) {
    const projects = this.#projects();
    if (repos?.length) {
      const urls = await Promise.all(repos.map(async repo => (await repo.getRepositoryAccess()).cloneUrl));
      return [...new Set(urls)].map(url => {
        const project = projects.find(({ name }) => localCloneUrl(name) === url);
        if (!project) throw new Error('This environment refers to a missing local project.');
        return project;
      });
    }
    if (!repoFullName) return projects; // Legacy callers that predate per-session repository links.
    const own = projects.find(({ name }) => repoFullName === `this-mac/${name}`);
    if (!own) throw new Error('This session refers to a missing local project.');
    return [own];
  }

  create(context: FactorySandboxContext) {
    const { sessionId } = context;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Unexpected session id.');
    const workingDirectory = join(this.#data, 'sandboxes', sessionId);
    const home = join(workingDirectory, '.home');
    const locks = join(this.#data, 'locks');
    const profile = join(locks, `${sessionId}.sb`);
    const checkouts = new Map<string, Checkout>();
    const freshlyCloned = new Set<string>();
    const warming: Promise<void>[] = [];
    const box = new SwitchedSandbox({
      id: sessionId,
      timeout: 60_000,
      workingDirectory,
      isolation: 'seatbelt',
      nativeSandbox: { seatbeltProfilePath: profile },
      env: {
        HOME: home,
        TMPDIR: join(home, 'tmp'),
        PATH: '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin',
        LANG: 'en_US.UTF-8',
      },
    }, async () => {
      const projects = await this.#scope(context);
      checkouts.clear();
      freshlyCloned.clear();
      const mirrors = await Promise.all(projects.map(async project => {
        const { name, base } = project;
        const directory = join(workingDirectory, name);
        const path = await mirror(this.#data, project);
        checkouts.set(directory, { name, url: localCloneUrl(name), mirror: path, base });
        // Only a new environment checkout needs a first snapshot. Build it while the
        // other mirrors, outboxes and setup probes run. The clone shares the same lease.
        if (context.repos?.length && context.reattach !== 'required' && base && !existsSync(directory) &&
            !existsSync(join(path, 'factory-template'))) {
          warming.push(withCloneTemplate(path, base, async () => {}));
        }
        return path;
      }));
      const outboxes = await Promise.all(projects.map(({ name }, i) => outbox(this.#data, sessionId, name, mirrors[i]!)));
      mkdirSync(join(home, 'tmp'), { recursive: true });
      mkdirSync(locks, { recursive: true });
      const locked = lockProfile(realpathSync(workingDirectory), projects, mirrors, outboxes);
      writeFileSync(profile, locked);
      // Mastra only clones https addresses. Git reads these ones from the mirrors, and pushes to the outboxes.
      // Written again at every start, so sessions from before the outbox get it too.
      writeFileSync(
        join(home, '.gitconfig'),
        projects
          .map(
            ({ name }, index) =>
              `[url ${quote(`file://${mirrors[index]}`)}]\n\tinsteadOf = ${localCloneUrl(name)}\n` +
              `[url ${quote(`file://${outboxes[index]}`)}]\n\tpushInsteadOf = ${localCloneUrl(name)}\n`,
          )
          .join(''),
      );
      return () => {
        const open = openedFolder(this.#data, sessionId, projects);
        return open ? `${locked}\n${openRules(open)}` : locked;
      };
    });

    // Factory chains this hook after its checkout. Join any unused preparation too.
    box.setOnStart(previous => async args => {
      await Promise.all(warming.splice(0));
      await previous?.(args);
    });
    const execute = box.executeCommand!.bind(box);
    const clone = (repo: Checkout, args: string[], options?: Parameters<typeof execute>[2]) =>
      withCloneTemplate(repo.mirror, args[4], async template => {
        if (!template) return execute('git', args, options);
        const result = await execute('git', ['-c', 'checkout.workers=5', 'clone', '--template=' + template, ...args.slice(1)], options);
        if (result.exitCode === 0 || (existsSync(args[7]) && readdirSync(args[7]).length)) return result;
        return execute('git', args, options);
      }).then(result => {
        if (result.exitCode === 0) freshlyCloned.add(args[7]);
        return result;
      });

    // Factory clears a checkout when its origin does not match the HTTPS clone URL.
    // For this single structured probe, read the stored URL without the global insteadOf
    // rules. Shell commands, fetch and push still go to the mirror and private outbox.
    box.executeCommand = async (command, args, options) => {
      if (command === 'git' && args?.length === 5 && args[0] === '-C' && args[2] === 'remote' && args[3] === 'get-url' && args[4] === 'origin') {
        const directory = args[1];
        const expected = checkouts.get(directory)?.url;
        if (expected) {
          const result = await execute(command, args, { ...options, env: { ...options?.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
          if ((result.exitCode !== 0 || result.stdout.trim() !== expected) && existsSync(directory) && readdirSync(directory).length) {
            throw new Error('Cannot confirm the existing checkout belongs to this project. Its files were kept.');
          }
          return result;
        }
      }
      // On a fresh clone only, Git can create the session branch without rescanning
      // every file when the fetched commit is already checked out. A different base
      // or pull request must still use FETCH_HEAD, as must all existing sessions.
      if (command === 'git' && args?.length === 6 && args[0] === '-C' && args[2] === 'checkout' &&
          args[3] === '-b' && args[5] === 'FETCH_HEAD' && freshlyCloned.delete(args[1])) {
        const ids = await execute('git', ['-C', args[1], 'rev-parse', 'HEAD', 'FETCH_HEAD']);
        if (ids.exitCode === 0 && /^([a-f0-9]{40})\n\1$/.test(ids.stdout.trim())) {
          return execute(command, args.slice(0, -1), options);
        }
      }
      // Only Factory's exact shallow clone of a configured default branch can use a
      // template. Never change arbitrary shell commands or other destinations.
      if (command === 'git' && args?.length === 8 && args[0] === 'clone' && args[1] === '--depth=1' &&
          args[2] === '--single-branch' && args[3] === '--branch' && args[5] === '--') {
        const target = checkouts.get(args[7]);
        if (target && target.base === args[4] && target.url === args[6]) {
          const primary = clone(target, args, options);
          // In a pair, clone the absent sibling alongside the primary. It gets no primary
          // credentials. Factory still checks its origin, syncs its branch and runs setup.
          if (context.repos?.length === 2 && context.repoFullName === `this-mac/${target.name}`) {
            for (const [dir, sibling] of checkouts) {
              if (sibling === target || !sibling.base || existsSync(dir)) continue;
              const secondary = clone(sibling, [...args.slice(0, 4), sibling.base, '--', sibling.url, dir], {
                env: { GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0' },
              });
              // A secondary failure is retried by the normal environment setup hook.
              const [result] = await Promise.all([primary, secondary.catch(() => undefined)]);
              return result;
            }
          }
          return primary;
        }
      }
      return execute(command, args, options);
    };
    return box;
  }
}
