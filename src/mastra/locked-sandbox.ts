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
 * The owner can open one real project folder to one session by writing real-files.json in the data folder
 * (see `openedFolder` for what is in it). Agents cannot: that file is outside everything they can write,
 * and it is read again for every command.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';

import { FactorySandbox, LocalSandbox } from '@mastra/core/workspace';
import type { FactorySandboxContext } from '@mastra/core/workspace';

import { withCloneTemplate } from './clone-template.js';

export type LocalProject = { name: string; path: string; base?: string; github?: string };
/** How to reach GitHub, and the limits. Tests give their own. */
export type Downloads = { remote?: (github: string) => string; every?: number; patience?: number; longest?: number };

/** A project is downloaded at most this often, whether that works or not. */
const EVERY = 5 * 60_000;
/** A session waits this long for a download, then starts with what is there. The download may still finish for the next one. */
const PATIENCE = 20_000;
const LONGEST = 120_000;
/** The author of every commit made in a session. */
export const AUTHOR: Record<string, string> = { 'user.name': 'Mastra Code', 'user.email': 'mastra-code@users.noreply.github.com' };
const downloads = new Map<string, { at: number; done: Promise<boolean> }>();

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
 * What `download` brought is used where it is newer. The mirror borrows objects from the project,
 * so only the names of changed branches are written.
 *
 * With `after`, preparation that has already begun does not count, because it may have missed a download.
 */
export async function mirror(data: string, { name, path }: LocalProject, after = false) {
  const folder = join(data, 'mirrors', `${name}.git`);
  if (after) await preparing.get(folder)?.catch(() => {});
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

    const [remote, current, fresh] = await Promise.all([
      branches(source, 'refs/remotes/origin/'),
      branches(folder, 'refs/heads/'),
      branches(folder, 'refs/fresh/'),
    ]);
    // origin/HEAD is a symbolic alias, and earlier runs copied it as a branch named HEAD.
    const online = remote.size > 0;
    remote.delete('HEAD');
    const known = online ? remote : await branches(source, 'refs/heads/');
    try {
      // A successful fetch is authoritative even when it rewinds or deletes a branch.
      // Only owner refs changed since that fetch may supersede its cached result.
      const snapshot = join(folder, 'factory-fetch.json');
      let wanted: Map<string, string>;
      if (existsSync(snapshot)) {
        const saved = JSON.parse(readFileSync(snapshot, 'utf8')) as { owner: [string, string][]; fresh: [string, string][] };
        const downloaded = new Map(saved.fresh), owner = new Map(saved.owner);
        // With no origin refs, known holds local heads. An absent remote branch
        // says nothing about a local-only base, even when the fetch was empty.
        const changed = new Map([...known].filter(([branch, commit]) =>
          owner.get(branch) !== commit || (!online && !downloaded.has(branch))));
        // Another fetch may already be updating refs/fresh. Use the last complete snapshot.
        wanted = await newest(folder, changed, downloaded);
      } else wanted = await newest(folder, known, fresh);
      await move(folder, current, wanted);
    } catch (error) {
      if (!fresh.size) throw error;
      console.warn(`[mirror] ${name}: the newest download could not be used, so sessions start from the project folder's own origin. ${reasonOf(error)}`);
      await move(folder, await branches(folder, 'refs/heads/'), known);
    }
  });
}

/**
 * Makes the mirror's branches what is wanted. Only refs/heads is written: refs/pull/* can be in use by a review.
 * A branch that stays never disappears in between, not even for a session that clones right now.
 */
async function move(folder: string, current: Map<string, string>, wanted: Map<string, string>) {
  const gone = [...current.keys()].filter(branch => !wanted.has(branch));
  const moved = [...wanted].filter(([branch, commit]) => current.get(branch) !== commit);
  // Old names go first, because `a` and `a/b` exclude each other.
  await write(folder, gone.map(branch => `option no-deref\ndelete refs/heads/${branch}\n`));
  await write(folder, moved.map(([branch, commit]) => `update refs/heads/${branch} ${commit}\n`));
}

/** Why Git failed, on one line and without any login in an address. */
function reasonOf(error: unknown) {
  const { stderr, message, killed } = error as { stderr?: string | Buffer; message?: string; killed?: boolean };
  const lines = String(stderr ?? '').trim().split('\n');
  const said = killed ? 'It took too long.' : (lines.find(line => /^(fatal|error):/.test(line)) ?? lines[0]) || String(message ?? error).split('\n')[0]!;
  return said.replace(/\/\/[^/@\s]*@/g, '//');
}

/** A folder's branches under one place, with the commit of each. */
async function branches(folder: string, where: string) {
  const depth = where.split('/').length - 1;
  const rows = (await git('-C', folder, 'for-each-ref', `--format=%(refname:strip=${depth}) %(objectname)`, where)).split('\n').filter(Boolean);
  return new Map(rows.map(row => row.split(' ') as [string, string]));
}

/** Another write to the same Git folder is short, so wait for it. By default Git gives up after a tenth of a second. */
const PATIENT = ['-c', 'core.filesRefLockTimeout=5000', '-c', 'reftable.lockTimeout=5000'];

/** Changes branches of the mirror, all of them or none. */
async function write(folder: string, lines: string[]) {
  if (!lines.length) return;
  const child = run('/usr/bin/git', ['--git-dir', folder, ...PATIENT, 'update-ref', '--stdin'], { timeout: 60_000 });
  const stdin = child.child.stdin!;
  const written = finished(stdin);
  // Names are read as latin1 above, which keeps every byte as it is.
  stdin.end(Buffer.from(lines.join(''), 'latin1'));
  await Promise.all([child, written]);
}

/**
 * The project folder's branches, moved on to what `download` left under refs/fresh. The owner's folder can know
 * newer commits, after a fetch or push of their own, so for each branch the newer one counts.
 */
async function newest(folder: string, known: Map<string, string>, fresh: Map<string, string>) {
  const wanted = new Map(known);
  const names = [...known.keys()];
  const both: [branch: string, mine: string, theirs: string][] = [];
  for (const [branch, theirs] of fresh) {
    const mine = known.get(branch);
    if (mine === theirs) continue;
    if (mine) both.push([branch, mine, theirs]);
    // Git cannot hold both `a` and `a/b`. One old name must not keep all the others from moving.
    else if (!names.some(name => name.startsWith(`${branch}/`) || branch.startsWith(`${name}/`))) wanted.set(branch, theirs);
  }
  if (!both.length) return wanted;
  const ids = [...new Set(both.flatMap(([, mine, theirs]) => [mine, theirs]))];
  const tips = new Map<string, { date: number; parents: string[] }>();
  for (let i = 0; i < ids.length; i += 1000) {
    const rows = (await git('--git-dir', folder, 'log', '--no-walk=unsorted', '--format=%H %ct %P', ...ids.slice(i, i + 1000))).split('\n').filter(Boolean);
    for (const row of rows) {
      const [id, date, ...parents] = row.split(' ');
      tips.set(id, { date: Number(date), parents });
    }
  }
  for (const [branch, mine, theirs] of both) {
    // A descendant always wins, even with equal or reversed clocks. For divergent
    // histories keep the newer timestamp, preferring the download on a tie.
    const local = tips.get(mine)!, remote = tips.get(theirs)!;
    if (local.parents.includes(theirs)) continue;
    if (remote.parents.includes(mine)) {
      wanted.set(branch, theirs);
      continue;
    }
    const [preferred, other] = local.date > remote.date ? [mine, theirs] : [theirs, mine];
    const behind = await git('--git-dir', folder, 'merge-base', '--is-ancestor', preferred, other).then(
      () => true, error => { if (error.code === 1) return false; throw error; },
    );
    wanted.set(branch, behind ? other : preferred);
  }
  return wanted;
}

/**
 * Downloads a project's branches from GitHub into the mirror, at most once every few minutes. True when that
 * worked in time. It never throws: without a network or a login the session starts from what is there.
 *
 * Nothing goes into the owner's project folder. A download there would also move the `origin/...` that the
 * owner's own `git push --force-with-lease` relies on. The branches wait under refs/fresh, a place of this server,
 * so the `+` and `--prune` below touch no branch of anybody else.
 *
 * The login is the owner's `gh`, as for a push in publish.ts. Git asks for it over a pipe, and it is written nowhere,
 * so a session, which can read the mirror, finds none there.
 */
export async function download(data: string, { name, path, github }: LocalProject, options: Downloads = {}): Promise<boolean> {
  if (!github) return false;
  const folder = join(data, 'mirrors', `${name}.git`);
  const last = downloads.get(folder);
  const fetch = async () => {
    const url = (options.remote ?? (repository => `https://github.com/${repository}.git`))(github);
    const settings = ['core.hooksPath=/dev/null', 'protocol.ext.allow=never', 'credential.helper=', 'credential.helper=!gh auth git-credential'].flatMap(setting => ['-c', setting]);
    try {
      const source = realpathSync(join(path, '.git'));
      const remote = await branches(source, 'refs/remotes/origin/');
      const online = remote.size > 0;
      remote.delete('HEAD');
      const owner = online ? remote : await branches(source, 'refs/heads/');
      await run(
        '/usr/bin/git',
        ['--git-dir', folder, ...PATIENT, ...settings, 'fetch', '-q', '--prune', '--no-tags', '--no-auto-gc', '--no-write-fetch-head', '--no-recurse-submodules', url, '+refs/heads/*:refs/fresh/*'],
        {
          env: {
            PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
            HOME: userInfo().homedir,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_TERMINAL_PROMPT: '0',
            GH_PROMPT_DISABLED: '1',
          },
          timeout: options.longest ?? LONGEST,
        },
      );
      const snapshot = join(folder, 'factory-fetch.json');
      writeFileSync(`${snapshot}.new`, JSON.stringify({ owner: [...owner], fresh: [...await branches(folder, 'refs/fresh/')] }));
      renameSync(`${snapshot}.new`, snapshot);
      return true;
    } catch (error) {
      console.warn(`[mirror] ${name}: the newest commits could not be downloaded, so sessions start from the last ones known here. ${reasonOf(error)}`);
      return false;
    }
  };
  const due = !last || Date.now() - last.at >= (options.every ?? EVERY);
  const { done } = due ? { done: fetch() } : last;
  if (due) downloads.set(folder, { at: Date.now(), done });
  let timer: NodeJS.Timeout | undefined;
  const patience = new Promise<'late'>(resolve => (timer = setTimeout(resolve, options.patience ?? PATIENCE, 'late')));
  const result = await Promise.race([done, patience]);
  clearTimeout(timer);
  if (result === 'late') console.warn(`[mirror] ${name}: the download takes long, so this session starts from the last commits known here.`);
  return result === true;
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
  readonly #downloads?: Downloads;

  constructor(options: { data: string; projects: () => LocalProject[]; downloads?: Downloads }) {
    super();
    this.#downloads = options.downloads;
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
        let path = await mirror(this.#data, project);
        // Factory clones only after this, so the clone gets what the download brings.
        if (await download(this.#data, project, this.#downloads)) {
          try {
            path = await mirror(this.#data, project, true);
          } catch (error) {
            console.warn(`[mirror] ${name}: this session starts without the newest commits. ${reasonOf(error)}`);
          }
        }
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
      // At every start, Factory writes the signed-in owner's name and email into the checkout. Commits can become
      // public, so they get an address that belongs to nobody. Sessions from before this get it at their next start.
      if (command === 'git' && args?.length === 5 && args[0] === '-C' && args[2] === 'config' && AUTHOR[args[3]] && checkouts.has(args[1])) {
        return execute(command, [...args.slice(0, 4), AUTHOR[args[3]]], options);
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
