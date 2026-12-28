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
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { FactorySandbox, LocalSandbox } from '@mastra/core/workspace';
import type { FactorySandboxContext } from '@mastra/core/workspace';

export type LocalProject = { name: string; path: string };

const SYSTEM = ['/System', '/usr', '/bin', '/sbin', '/Library', '/opt/homebrew', '/private/etc', '/private/var/db', '/dev'];
const quote = (path: string) => JSON.stringify(path);

export const localCloneUrl = (name: string) => `https://this-mac.invalid/${name}.git`;

/**
 * A project's branches as they were on GitHub at the last download, in a Git folder of our own.
 * The project's local branches can be months old, because engine jobs start from `origin/...`.
 * Commits are read from the project itself, so this copies nothing and changes nothing there.
 */
export function mirror(data: string, { name, path }: LocalProject) {
  const folder = join(data, 'mirrors', `${name}.git`);
  const source = realpathSync(join(path, '.git'));
  const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { encoding: 'utf8', stdio: 'pipe' });
  if (!existsSync(join(folder, 'HEAD'))) git('init', '-q', '--bare', folder);
  writeFileSync(join(folder, 'objects', 'info', 'alternates'), `${join(source, 'objects')}\n`);
  const online = git('-C', source, 'for-each-ref', '--count=1', 'refs/remotes/origin');
  const from = online ? 'refs/remotes/origin/*' : 'refs/heads/*';
  // `origin/HEAD` only points at another branch. Earlier runs copied it as a branch named HEAD, so that one goes.
  git('-C', folder, 'update-ref', '--no-deref', '-d', 'refs/heads/HEAD');
  git('-C', folder, 'fetch', '-q', '--prune', '--no-tags', '--no-auto-gc', source, `+${from}:refs/heads/*`, '^refs/remotes/origin/HEAD');
  return folder;
}

/**
 * Makes a pull request's newest commit loadable from the project's mirror, where a reviewer's copy looks for it.
 * The card's own chats made it on this Mac, so it is in the project folder, which the mirror reads, or in this
 * server's own copy of what it published. Nothing is downloaded.
 */
export function lendCommit(data: string, name: string, number: number, commit: string) {
  if (!/^[0-9a-f]{40}$/.test(commit) || !Number.isInteger(number)) throw new Error('GitHub named no commit.');
  const git = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['--git-dir', join(data, 'mirrors', `${name}.git`), ...args], { encoding: 'utf8', stdio: 'pipe', timeout: 60_000 });
  try {
    git('cat-file', '-e', `${commit}^{commit}`);
  } catch {
    try {
      git('fetch', '-q', '--no-tags', '--no-auto-gc', join(data, 'publish', `${name}.git`), commit);
    } catch {
      throw new Error(`Commit ${commit.slice(0, 12)} of pull request ${number} is not on this Mac. Run git fetch in the project folder, then move the card to Review.`);
    }
  }
  git('update-ref', `refs/pull/${number}/head`, commit);
}

/** Where one session's pushes of one project land. */
export const outboxOf = (data: string, sessionId: string, name: string) => join(data, 'outbox', sessionId, `${name}.git`);

/**
 * Makes the session's outbox for a project, if it is not there yet. The mirror lends it the
 * project's history, so a push sends new commits only.
 */
export function outbox(data: string, sessionId: string, name: string, mirrored: string) {
  const folder = outboxOf(data, sessionId, name);
  if (!existsSync(join(folder, 'HEAD'))) {
    mkdirSync(join(data, 'outbox', sessionId), { recursive: true });
    // An empty template: no sample hooks.
    execFileSync('/usr/bin/git', ['init', '-q', '--bare', '--template=', folder], { stdio: 'pipe' });
    // Mastra's clones hold the newest commit only. Git refuses a push from such a clone without this.
    execFileSync('/usr/bin/git', ['--git-dir', folder, 'config', 'receive.shallowUpdate', 'true'], { stdio: 'pipe' });
    mkdirSync(join(folder, 'objects', 'info'), { recursive: true });
    mkdirSync(join(folder, 'hooks'), { recursive: true });
    writeFileSync(join(folder, 'objects', 'info', 'alternates'), `${join(mirrored, 'objects')}\n`);
  }
  return realpathSync(folder);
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
  #profile: () => string;

  constructor(options: ConstructorParameters<typeof LocalSandbox>[0], profile: () => string) {
    super(options);
    this.#profile = profile;
  }

  override wrapCommandForIsolation(command: string) {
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

export class LockedSandbox extends FactorySandbox<Record<string, never>> {
  readonly provider = 'local';
  readonly #data: string;
  readonly #projects: () => LocalProject[];

  constructor(options: { data: string; projects: () => LocalProject[] }) {
    super();
    this.#data = options.data;
    this.#projects = options.projects;
  }

  create({ sessionId }: FactorySandboxContext) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('Unexpected session id.');
    const workingDirectory = join(this.#data, 'sandboxes', sessionId);
    const home = join(workingDirectory, '.home');
    const locks = join(this.#data, 'locks');
    mkdirSync(join(home, 'tmp'), { recursive: true });
    mkdirSync(locks, { recursive: true });
    const projects = this.#projects();
    const mirrors = projects.map(project => realpathSync(mirror(this.#data, project)));
    // Outside the session folder, so a command cannot loosen its own lock.
    const profile = join(locks, `${sessionId}.sb`);
    const outboxes = projects.map(({ name }, index) => outbox(this.#data, sessionId, name, mirrors[index]!));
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
    const current = () => {
      const open = openedFolder(this.#data, sessionId, projects);
      return open ? `${locked}\n${openRules(open)}` : locked;
    };
    return new SwitchedSandbox({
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
    }, current);
  }
}
