/**
 * Checks that a reviewer's copy can load a pull request's commits from this Mac alone. Everything is
 * made up: a project folder, and the server's own copy of what a locked chat published. No network.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SweFactory } from './mastra/swe-factory.js';
import { lendCommit, mirror } from './mastra/locked-sandbox.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};
const T = mkdtempSync(join(tmpdir(), 'review-git-check-'));
const data = join(T, 'data'), path = join(T, 'sample'), locked = join(T, 'locked'), store = join(data, 'publish', 'sample.git');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const commit = (folder: string, text: string) => {
  writeFileSync(join(folder, 'a.txt'), text);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-qm', 'change');
  return git(folder, 'rev-parse', 'HEAD');
};
mkdirSync(path);
mkdirSync(data);
git(path, 'init', '-q', '-b', 'main');
const initial = commit(path, 'start\n');
// A builder that used the Mac workspace can report a PR before a locked sandbox has started.
const factory = new SweFactory({ data, folders: [{ name: 'sample', base: 'main', path }] });
await factory.lendForReview('sample', 6, initial);
ok('review before the first sandbox has its commit', git(join(data, 'mirrors/sample.git'), 'rev-parse', 'refs/pull/6/head') === initial);
const folder = await mirror(data, { name: 'sample', path });
git(T, 'clone', '-q', path, locked);
writeFileSync(join(folder, 'objects/info/alternates'), join(locked, '.git/objects') + '\n');
const changed = commit(path, 'only here\n');
await factory.lendForReview('sample', 5, changed);
ok('review repairs a stale mirror object path', git(folder, 'rev-parse', 'refs/pull/5/head') === changed);

/** The steps of Mastra's own checkout for a review. */
const copy = join(T, 'copy');
git(T, 'clone', '-q', '--depth=1', '--single-branch', '--branch', 'main', `file://${folder}`, copy);
git(copy, 'fetch', '-q', '--unshallow', '--filter=blob:none', 'origin', 'main');
const load = (number: number) => {
  git(copy, 'fetch', '-q', '--filter=blob:none', 'origin', `refs/pull/${number}/head`);
  return git(copy, 'rev-parse', 'FETCH_HEAD');
};

git(path, 'checkout', '-qb', 'factory/linear-card-1');
const first = commit(path, 'one\n');
let missing = '';
try { load(7); } catch (error) { missing = String(error); }
ok('before: the copy finds no pull request', /refs\/pull\/7\/head/.test(missing), missing);
await lendCommit(data, 'sample', 7, first);
ok('a commit in the project folder can be loaded', load(7) === first);
const second = commit(path, 'one\ntwo\n');
await lendCommit(data, 'sample', 7, second);
ok('and so can the next one', load(7) === second && git(copy, 'show', `${second}:a.txt`) === 'one\ntwo');
await mirror(data, { name: 'sample', path });
ok('the next start of a chat keeps it', load(7) === second);

const tree = git(path, 'rev-parse', 'HEAD^{tree}');
let rejected = false;
try { await lendCommit(data, 'sample', 7, tree); } catch { rejected = true; }
ok('a non-commit cannot displace the previous review head', rejected && load(7) === second);

const third = commit(locked, 'from a locked chat\n');
let why = '';
try { await lendCommit(data, 'sample', 8, third); } catch (error) { why = (error as Error).message; }
ok('a commit that is not here is refused with the reason', /not on this Mac/.test(why), why);
mkdirSync(join(data, 'publish'));
git(T, 'clone', '-q', '--bare', locked, store);
// The server's copy holds commits and no branches.
git(store, 'update-ref', '-d', 'refs/heads/main');
await lendCommit(data, 'sample', 8, third);
ok('a commit that a locked chat published can be loaded', load(8) === third);
for (const name of ['--upload-pack=x', 'main', '']) {
  why = '';
  try { await lendCommit(data, 'sample', 9, name); } catch (error) { why = (error as Error).message; }
  ok(`${JSON.stringify(name)} is no commit`, why === 'GitHub named no commit.', why);
}

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
