/**
 * Gives each `-my-mac` session its own copy of a project: a Git worktree inside the project folder,
 * on the branch of the session's card. The project's main folder stays the owner's.
 *
 * Git allows a branch in one worktree only. When another one already has the card's branch, that one is
 * used: a card has one copy, also when it has two sessions. Nothing here forces, downloads or deletes a branch.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

import { mirror } from './locked-sandbox.js';

const run = promisify(execFile);
const SESSION = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What Claude Code reads from a project. Projects may keep these out of Git, and then a new worktree lacks them. */
const CARRY = ['.mcp.json', '.claude/mcp.json', '.claude/settings.json', '.claude/settings.local.json', '.claude/agents', '.claude/commands', '.claude/skills'];

/** The owner's own ignore file. This server has another home folder, so Git does not find it by itself. */
const IGNORE = join(userInfo().homedir, '.config', 'git', 'ignore');

export type Source = { name: string; path: string; base: string };
type Entry = { path: string; branch?: string };

const start = (folder: string, ...args: string[]) =>
  run('/usr/bin/git', ['-C', folder, '-c', 'core.hooksPath=/dev/null', '-c', `core.excludesFile=${IGNORE}`, ...args], {
    env: { PATH: '/opt/homebrew/bin:/usr/bin:/bin', LANG: 'en_US.UTF-8', GIT_TERMINAL_PROMPT: '0' }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  });
const git = async (folder: string, ...args: string[]) => (await start(folder, ...args)).stdout;
const works = (folder: string, ...args: string[]) => git(folder, ...args).then(() => true, () => false);
const tip = (folder: string, ref: string) => git(folder, 'rev-parse', '--verify', '-q', `${ref}^{commit}`).then(
  value => value.trim(), error => { if (error.code === 1) return undefined; throw error; },
);

/**
 * Where a copy says which factory made it: in Git's own folder for that copy, so it is in no commit and goes with
 * the copy. Another factory on this Mac, such as one for a test, does not know this one's sessions.
 */
const maker = async (copy: string) => join((await git(copy, 'rev-parse', '--absolute-git-dir')).trim(), 'made-by-factory');

/**
 * Where a copy lists the sessions that worked in it. A card has one copy, so a second session works in the first
 * one's. The branch does not always show that: for a review, the copy can be on a commit without a branch.
 */
const users = async (copy: string) => join(dirname(await maker(copy)), 'used-by-sessions');
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

/** The project's worktrees, the main folder first. */
async function entries(main: string): Promise<Entry[]> {
  const text = await git(main, 'worktree', 'list', '--porcelain', '-z');
  return text.split('\0\0').filter(Boolean).map(part => {
    const lines = part.split('\0');
    const value = (key: string) => lines.find(line => line.startsWith(`${key} `))?.slice(key.length + 1);
    return { path: value('worktree')!, branch: value('branch')?.replace(/^refs\/heads\//, '') };
  });
}

// Finding a copy and making one must not overlap for the same project.
const queues = new Map<string, Promise<unknown>>();
function inTurn<T>(main: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(main) ?? Promise.resolve()).then(work, work);
  queues.set(main, next.catch(() => {}));
  return next;
}

/** Those of these files that Git ignores in this folder. A file that the branch has in Git is not one of them. */
async function ignoredIn(folder: string, names: string[]) {
  // Git refuses all of them when one leads through a link. A branch with such a link brings its own files.
  const direct = names.filter(name => name.split('/').slice(0, -1).every((_, at, parts) =>
    lstatSync(join(folder, ...parts.slice(0, at + 1)), { throwIfNoEntry: false })?.isDirectory() ?? true));
  if (!direct.length) return [];
  const asked = start(folder, 'check-ignore', '-z', '--stdin');
  asked.child.stdin!.on('error', () => {}); // Git ended before it read everything. Then `asked` fails too.
  asked.child.stdin!.end(direct.join('\0'));
  // Code 1 means that none of them is ignored.
  return (await asked.catch(error => { if (error.code === 1) return { stdout: '' }; throw error; })).stdout.split('\0').filter(Boolean);
}

// A linked skill can contain both files supplied by the project and files created in the session.
// Expand links at the source so the destination can be checked one file at a time.
function collect(files: Map<string, string>, name: string, path: string, parents = new Set<string>()) {
  if (!existsSync(path)) return;
  const from = realpathSync(path), entry = lstatSync(from);
  if (entry.isFile()) files.set(name, from);
  if (!entry.isDirectory() || parents.has(from)) return;
  parents.add(from);
  for (const part of readdirSync(from)) if (part !== '.git') collect(files, join(name, part), join(from, part), parents);
  parents.delete(from);
}

const stamp = (path: string) => createHash('sha256').update(String(lstatSync(path).mode)).update(readFileSync(path)).digest('hex');

async function carry(main: string, copy: string, record: string, owned: boolean) {
  const ignored = (await git(main, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...CARRY)).split('\0').filter(Boolean);
  const sources = new Map<string, string>();
  for (const name of ignored) collect(sources, name, join(main, name));
  const before = existsSync(record) ? readFileSync(record, 'utf8') : undefined;
  const previous = new Map<string, string>(JSON.parse(before ?? '[]')), next = new Map<string, string>();
  const names = [...new Set([...sources.keys(), ...previous.keys()])].filter(name =>
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git') &&
    CARRY.some(root => name === root || name.startsWith(root + '/')));
  // Recheck the index even for deleted sources. The card's branch may now track the destination.
  for (const name of await ignoredIn(copy, names)) {
    const from = sources.get(name), to = join(copy, name), old = previous.get(name);
    const entry = lstatSync(to, { throwIfNoEntry: false });
    if (entry) {
      if (!old) {
        // Migrate only on the first resume of our own pre-manifest copy. An
        // empty manifest also records that this one-time comparison is over.
        if (owned && before === undefined && from && entry.isFile()) {
          const current = stamp(from);
          if (stamp(to) === current) next.set(name, current);
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        // Replace a link back into the owner's files, but leave the session's own links alone.
        const target = existsSync(to) && realpathSync(to);
        if (!from || !target || !target.startsWith(main + sep) || target.startsWith(copy + sep)) continue;
        rmSync(to);
      } else if (!entry.isFile() || stamp(to) !== old) continue; // The session edited it.
      else if (!from) rmSync(to);
    }
    if (!from) continue;
    const current = stamp(from);
    if (!entry?.isFile() || old !== current) cpSync(from, to);
    next.set(name, current);
  }
  const after = JSON.stringify([...next]);
  if (before !== after) {
    writeFileSync(record + '.new', after, { mode: 0o600 });
    renameSync(record + '.new', record);
  }
}

/** Reuse the sandbox's choice of the newer download or origin. Import only
 * missing objects from that local mirror, leaving the owner's refs and FETCH_HEAD alone. */
async function startPoint(project: Source, factory: string, branch: string, base: string) {
  const main = project.path;
  if (existsSync(join(factory, 'mirrors', `${project.name}.git`, 'HEAD'))) {
    const folder = await mirror(factory, project, true);
    for (const name of [branch, base]) {
      const commit = await tip(folder, `refs/heads/${name}`);
      if (!commit) continue;
      if (!(await works(main, 'cat-file', '-e', `${commit}^{commit}`))) {
        await git(main, 'fetch', '-q', '--no-tags', '--no-prune', '--no-auto-gc', '--no-write-fetch-head', '--no-recurse-submodules', '--', folder, commit);
      }
      return commit;
    }
  }
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/remotes/origin/${base}`, `refs/heads/${base}`]) {
    const commit = await tip(main, ref);
    if (commit) return commit;
  }
  throw new Error(`${project.name} has no branch ${base}.`);
}

/** The folder where this session works on this project. Made when it is not there yet. `factory` is this factory's data folder. */
export function copyFor(project: Source, session: { id: string; branch: string; base?: string }, factory: string): Promise<string> {
  const main = realpathSync(project.path);
  return inTurn(main, async () => {
    const { id, branch } = session;
    if (!SESSION.test(id)) throw new Error('Unexpected session id.');
    if (!(await works(main, 'check-ref-format', '--branch', branch))) throw new Error('Unexpected branch name.');
    const own = join(main, '.claude', 'worktrees', `factory-${id}`);
    const all = await entries(main);
    const known = all.find(({ path }) => path === own);
    let copy = own;
    if (known && existsSync(own)) {
      // A review can deliberately be detached. A different named branch is never this card's.
      if (known.branch && known.branch !== branch) {
        throw new Error(`${own} is on ${known.branch}. Save your changes and switch it back to ${branch}, then send the message again.`);
      }
    } else {
      if (!known && existsSync(own)) throw new Error(`${own} is there, but it is not a worktree of ${project.name}.`);
      const holder = all.find(entry => entry.branch === branch && entry.path !== own);
      if (holder?.path === all[0].path) {
        throw new Error(`The branch ${branch} is checked out in the main folder of ${project.name}. Switch that folder to ${project.base}, then send the message again.`);
      }
      if (holder && existsSync(holder.path)) copy = realpathSync(holder.path);
      else {
        // `-f` only takes over an entry whose folder is gone.
        const again = known || holder ? ['-f'] : [];
        if (await tip(main, `refs/heads/${branch}`)) await git(main, 'worktree', 'add', '-q', ...again, own, branch);
        else {
          const from = await startPoint(project, factory, branch, session.base ?? project.base);
          await git(main, 'worktree', 'add', '-q', '--no-track', ...again, '-b', branch, own, from);
        }
      }
    }
    const note = await maker(copy);
    const owned = existsSync(note) && readFileSync(note, 'utf8') === factory;
    if (copy === own && !existsSync(note)) writeFileSync(note, factory);
    const list = join(dirname(note), 'used-by-sessions');
    if (!lines(list).includes(id)) appendFileSync(list, `${id}\n`);
    await carry(main, copy, join(dirname(list), 'factory-carried.json'), owned);
    return copy;
  });
}

/**
 * Removes the copies of sessions that no longer exist. Git refuses when a file was changed or added. A copy with
 * another worktree inside it is left alone, and so is one that another factory made, that does not say who made it, or
 * that another session worked in which still exists. The branch always stays. `live` tells whether a session exists,
 * or whether any session has this branch.
 */
export function sweep(project: Source, live: (what: { session: string; branch?: string }) => Promise<boolean>, factory: string): Promise<string[]> {
  const main = realpathSync(project.path);
  return inTurn(main, async () => {
    const removed: string[] = [];
    const all = await entries(main);
    for (const { path, branch } of all) {
      const session = basename(path).replace(/^factory-/, '');
      if (dirname(path) !== join(main, '.claude', 'worktrees') || !basename(path).startsWith('factory-') || !SESSION.test(session)) continue;
      if (!existsSync(path)) continue;
      const note = await maker(path);
      if (!existsSync(note)) {
        // A copy from before these notes. The factory that has its session takes it over now, and can remove it later.
        if (await live({ session })) writeFileSync(note, factory);
        continue;
      }
      if (readFileSync(note, 'utf8') !== factory || (await live({ session, branch }))) continue;
      const others = await Promise.all(lines(await users(path)).map(other => live({ session: other })));
      if (others.includes(true)) continue;
      // Git does not look into ignored folders. It would delete a worktree that an agent made in there, with unsaved files.
      if (all.some(other => other.path.startsWith(path + sep) && existsSync(other.path))) continue;
      // A commit that no branch holds would be lost with the folder.
      if (!branch && !(await git(path, 'for-each-ref', '--count=1', '--contains', 'HEAD')).trim()) continue;
      if (await works(main, 'worktree', 'remove', path)) removed.push(path);
    }
    return removed;
  });
}
