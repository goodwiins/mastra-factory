/**
 * Gives each `-my-mac` session its own copy of a project: a Git worktree inside the project folder,
 * on the branch of the session's card. The project's main folder stays the owner's.
 *
 * Git allows a branch in one worktree only. When another one already has the card's branch, that one is
 * used: a card has one copy, also when it has two sessions. Nothing here forces, downloads or deletes a branch.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { promisify } from 'node:util';

import { CopyUse } from './copy-use.js';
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
const users = (note: string) => join(dirname(note), 'used-by-sessions');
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

// Queue the whole group in one synchronous step. Requests in opposite orders
// wait on the same predecessor and never hold one project while awaiting another.
const queues = new Map<string, Promise<void>>();
function inTurn<T>(mains: string[], work: () => Promise<T>): Promise<T> {
  const next = Promise.all(mains.map(main => queues.get(main))).then(work);
  const done = next.then(() => {}, () => {});
  for (const main of mains) queues.set(main, done);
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

// During a refresh, a destination may still have the old stamp or already
// have the new one. A different stamp belongs to the session in either case.
type CarryStamp = string | [before: string | null, after: string];
const matches = (old: CarryStamp, actual: string) => Array.isArray(old) ? old.includes(actual) : old === actual;

function replaceFile(from: string, to: string, expected: string) {
  // Stage beside the destination so even a failed copy leaves a whole file.
  const staged = join(dirname(to), '.factory-carry-' + randomUUID());
  try {
    cpSync(from, staged);
    if (stamp(staged) !== expected) throw new Error(`${from} changed while it was being copied. Try again.`);
    renameSync(staged, to);
  } finally {
    rmSync(staged, { force: true });
  }
}

async function carry(main: string, copy: string, record: string, owned: boolean) {
  const ignored = (await git(main, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...CARRY)).split('\0').filter(Boolean);
  const sources = new Map<string, string>();
  for (const name of ignored) collect(sources, name, join(main, name));
  const before = existsSync(record) ? readFileSync(record, 'utf8') : undefined;
  const previous = new Map<string, CarryStamp>(JSON.parse(before ?? '[]')), next = new Map<string, CarryStamp>();
  const updates: { name: string; from: string; current: string }[] = [];
  const names = [...new Set([...sources.keys(), ...previous.keys()])].filter(name =>
    name.split('/').every(part => part && part !== '.' && part !== '..' && part !== '.git') &&
    CARRY.some(root => name === root || name.startsWith(root + '/')));
  // A file may have become a directory. Remove unchanged, still-ignored files
  // first so Git can check their new descendants during this same refresh.
  for (const name of await ignoredIn(copy, names.filter(name => !sources.has(name)))) {
    const to = join(copy, name), old = previous.get(name);
    if (old && lstatSync(to, { throwIfNoEntry: false })?.isFile() && matches(old, stamp(to))) rmSync(to);
  }
  // Only empty ancestors of previously managed files can make way for a
  // directory-to-file change. An edited or session-created child keeps it.
  for (const name of sources.keys()) {
    const descendants = names.filter(old => previous.has(old) && old.startsWith(name + '/'));
    if (!descendants.length) continue;
    const directories = new Set<string>();
    for (const old of descendants) for (let dir = dirname(old); dir === name || dir.startsWith(name + '/'); dir = dirname(dir)) directories.add(dir);
    for (const dir of await ignoredIn(copy, [...directories].sort((a, b) => b.length - a.length))) {
      const path = join(copy, dir);
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
    }
  }
  for (const name of await ignoredIn(copy, names.filter(name => sources.has(name)))) {
    const from = sources.get(name)!, to = join(copy, name), old = previous.get(name);
    const entry = lstatSync(to, { throwIfNoEntry: false });
    let actual: string | null = null;
    if (entry) {
      if (!old) {
        // Migrate only on the first resume of our own pre-manifest copy. An
        // empty manifest also records that this one-time comparison is over.
        if (owned && before === undefined && entry.isFile()) {
          const current = stamp(from);
          if (stamp(to) === current) next.set(name, current);
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        // Replace a link back into the owner's files, but leave the session's own links alone.
        const target = existsSync(to) && realpathSync(to);
        if (!target || !target.startsWith(main + sep) || target.startsWith(copy + sep)) continue;
      } else {
        if (!entry.isFile()) continue;
        actual = stamp(to);
        if (!matches(old, actual)) continue;
      }
    }
    const current = stamp(from);
    if (actual === current) next.set(name, current);
    else {
      next.set(name, [actual, current]);
      updates.push({ name, from, current });
    }
  }
  const save = (contents: string) => {
    writeFileSync(record + '.new', contents, { mode: 0o600 });
    renameSync(record + '.new', record);
  };
  // Record both possible versions before copying any file. A retry uses
  // the version actually on disk, even if the source has since changed again.
  const planned = JSON.stringify([...next]);
  if (before !== planned) save(planned);
  if (!updates.length) return;
  for (const { name, from, current } of updates) {
    replaceFile(from, join(copy, name), current);
    next.set(name, current);
  }
  save(JSON.stringify([...next]));
}

/** Reuse the sandbox's choice of the newer download or origin. Import only
 * missing objects from that local mirror, leaving the owner's refs and FETCH_HEAD alone. */
async function startPoint(project: Source, factory: string, branch: string) {
  const { path: main, base } = project;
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

type Session = { id: string; branch: string };

/** Locate a session's copy without creating worktrees, fetching, or writing to them. */
async function planCopy(project: Source, { id, branch }: Session, factory: string) {
  const main = project.path;
  if (!(await works(main, 'check-ref-format', '--branch', branch))) throw new Error('Unexpected branch name.');
  const own = join(main, '.claude', 'worktrees', `factory-${id}`);
  const all = await entries(main);
  const known = all.find(({ path }) => path === own);
  let copy = own;
  let create: (() => Promise<void>) | undefined;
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
      create = async () => {
        // `-f` only takes over an entry whose folder is gone.
        const again = known || holder ? ['-f'] : [];
        if (await tip(main, `refs/heads/${branch}`)) await git(main, 'worktree', 'add', '-q', ...again, own, branch);
        else {
          const from = await startPoint(project, factory, branch);
          await git(main, 'worktree', 'add', '-q', '--no-track', ...again, '-b', branch, own, from);
        }
      };
    }
  }
  const prepare = async () => {
    await create?.();
    const note = await maker(copy);
    const owned = existsSync(note) && readFileSync(note, 'utf8') === factory;
    if (copy === own && !existsSync(note)) writeFileSync(note, factory);
    const list = users(note);
    if (!lines(list).includes(id)) appendFileSync(list, `${id}\n`);
    await carry(main, copy, join(dirname(list), 'factory-carried.json'), owned);
    // maker resolved this worktree's own Git directory. A worker can detach during a
    // review, so recovery needs to read its HEAD again when the answer is complete.
    return { path: copy, checkout: { headFile: join(dirname(note), 'HEAD') } };
  };
  return { copy, prepare };
}

/** Reserve all copies together before even one of them is touched. The bridge
 * holds its reservation through the worker's lifetime. Standalone callers only
 * need it during preparation. */
export async function copiesWithCheckouts(projects: Source[], session: Session, factory: string, use?: CopyUse) {
  if (!SESSION.test(session.id) || (use && use.session !== session.id)) throw new Error('Unexpected session id.');
  const mains = projects.map(project => realpathSync(project.path));
  if (new Set(mains).size !== mains.length) throw new Error('Two projects share the same folder.');
  return inTurn(mains, async () => {
    const plans = await Promise.all(projects.map((project, i) => planCopy({ ...project, path: mains[i] }, session, factory)));
    const paths = plans.map(plan => plan.copy);
    const reservation = use ?? new CopyUse(session.id);
    reservation.reserve(paths);
    // A failed preparation must not release a sibling's copy while it is still writing.
    const results = await Promise.allSettled(plans.map(plan => plan.prepare()));
    if (!use || results.some(result => result.status === 'rejected')) reservation.release();
    return results.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  });
}

export async function copiesFor(projects: Source[], session: Session, factory: string, use?: CopyUse): Promise<string[]> {
  return (await copiesWithCheckouts(projects, session, factory, use)).map(({ path }) => path);
}

/** The folder where this session works on one project. */
export async function copyFor(project: Source, session: Session & { base?: string }, factory: string): Promise<string> {
  const [copy] = await copiesFor([{ ...project, base: session.base ?? project.base }], session, factory);
  return copy;
}

/**
 * Removes the copies of sessions that no longer exist. Git refuses when a file was changed or added. A copy with
 * another worktree inside it is left alone, and so is one that another factory made, that does not say who made it, or
 * that another session worked in which still exists. The branch always stays. `live` tells whether a session exists,
 * or whether any session has this branch.
 */
export function sweep(project: Source, live: (what: { session: string; branch?: string }) => Promise<boolean>, factory: string): Promise<string[]> {
  const main = realpathSync(project.path);
  return inTurn([main], async () => {
    const removed: string[] = [];
    const all = await entries(main);
    for (const { path, branch } of all) {
      const session = basename(path).replace(/^factory-/, '');
      if (dirname(path) !== join(main, '.claude', 'worktrees') || !basename(path).startsWith('factory-') || !SESSION.test(session)) continue;
      if (!existsSync(path) || CopyUse.busy([path])) continue;
      const note = await maker(path);
      if (!existsSync(note)) {
        // A copy from before these notes. The factory that has its session takes it over now, and can remove it later.
        if (await live({ session })) writeFileSync(note, factory);
        continue;
      }
      if (readFileSync(note, 'utf8') !== factory || (await live({ session, branch }))) continue;
      const others = await Promise.all(lines(users(note)).map(other => live({ session: other })));
      if (others.includes(true)) continue;
      // Git does not look into ignored folders. It would delete a worktree that an agent made in there, with unsaved files.
      if (all.some(other => other.path.startsWith(path + sep) && existsSync(other.path))) continue;
      // A commit that no branch holds would be lost with the folder.
      if (!branch && !(await git(path, 'for-each-ref', '--count=1', '--contains', 'HEAD')).trim()) continue;
      // Git removes ignored files without warning. Only unchanged files that
      // Factory carried are disposable; unknown ignored content may be work.
      try {
        const record = join(dirname(note), 'factory-carried.json');
        const carried = new Map<string, CarryStamp>(existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')) : []);
        const ignored = (await git(path, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard')).split('\0').filter(Boolean);
        if (ignored.some(name => {
          const old = carried.get(name), file = join(path, name);
          return !old || !lstatSync(file, { throwIfNoEntry: false })?.isFile() || !matches(old, stamp(file));
        })) continue;
      } catch (error) {
        // A partial listing (for example, Git exceeded maxBuffer) cannot prove this copy is clean.
        console.warn(`[sweep] Keeping ${path}. Could not check ignored files. ${String(error).split('\n')[0]}`);
        continue;
      }
      if (await works(main, 'worktree', 'remove', path)) removed.push(path);
    }
    return removed;
  });
}
