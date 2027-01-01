/**
 * Checks that a new session starts from the newest commits on GitHub, and that a download which fails changes
 * nothing but a line in the log. Everything is made up: a local folder stands in for GitHub. No network, no login.
 *
 * Usage: node base-check.mjs
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { LockedSandbox, localCloneUrl, type Downloads } from './mastra/locked-sandbox.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};
const said: string[] = [];
console.warn = (...words: unknown[]) => void said.push(words.join(' '));

const T = mkdtempSync(join(tmpdir(), 'base-check-'));
const data = join(T, 'data'), path = join(T, 'sample'), remote = join(T, 'remote.git'), other = join(T, 'other');
let clock = Date.parse('2026-01-01T00:00:00Z') / 1000;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], {
    encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_COMMITTER_DATE: `${clock} +0000`, GIT_AUTHOR_DATE: `${clock} +0000` },
  }).trim();
const commit = (folder: string, text: string) => {
  clock += 60;
  writeFileSync(join(folder, 'a.txt'), text);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-qm', text);
  return git(folder, 'rev-parse', 'HEAD');
};
mkdirSync(data);
git(T, 'init', '-q', '--bare', '-b', 'main', remote);
git(T, 'init', '-q', '-b', 'main', path);
git(path, 'remote', 'add', 'origin', remote);
const old = commit(path, 'old');
/** Everything in the owner's folder that a download could change. */
const owners = () => [git(path, 'for-each-ref'), git(path, 'status', '--porcelain=v2', '--branch'), readFileSync(join(path, '.git/config'), 'utf8'), git(path, 'stash', 'list')].join('\n');

let asked = 0, count = 0;
const good: Downloads = { remote: () => (asked++, remote), every: 0 };
/** Starts a session and clones as Mastra does. Returns the commit that the clone is at. */
async function session(downloads: Downloads) {
  const box = new LockedSandbox({ data, projects: () => [{ name: 'sample', path, github: 'made-up/sample' }], downloads }).create({ sessionId: `s${++count}` } as never);
  const began = Date.now();
  await box.start();
  const took = Date.now() - began;
  const { stdout, stderr } = await box.executeCommand!(`git clone -q --depth=1 --branch main ${localCloneUrl('sample')} repo && git -C repo rev-parse HEAD`);
  return { at: stdout.trim(), stderr, took };
}
const mirrored = (branch: string) => git(join(data, 'mirrors/sample.git'), 'rev-parse', '--verify', '-q', `refs/heads/${branch}`);

const localOnly = owners();
const empty = await session(good);
ok('a successful fetch from an empty remote keeps the local main cloneable',
  asked === 1 && !said.length && empty.at === old && owners() === localOnly, { empty, said });
const cachedEmpty = await session({ ...good, every: 60_000 });
ok('the cached empty fetch also keeps the local base', asked === 1 && cachedEmpty.at === old, cachedEmpty);

// On its own, because `-u` with several branches makes the last one the upstream of `main`.
git(path, 'push', '-q', '-u', 'origin', 'main');
git(path, 'push', '-q', 'origin', 'main:rewritten', 'main:gone');
git(T, 'clone', '-q', remote, other);
const fresh = commit(other, 'new on GitHub');
git(other, 'push', '-q', 'origin', 'main', 'main:feature/new');
const before = owners();
const one = await session(good);
ok('a new session starts from the newest commit on the remote', one.at === fresh && one.at !== old, one);
ok('and has a branch that the project folder does not know', mirrored('feature/new') === fresh);
ok('the project folder did not change at all', owners() === before);
ok('nothing was logged', !said.length, said);

const newer = commit(other, 'newer on GitHub');
git(other, 'push', '-q', 'origin', 'main');
asked = 0;
const two = await session({ ...good, every: 60_000 });
ok('within the limit nothing is downloaded again, and the base does not go back', asked === 0 && two.at === fresh, { asked, two });

const three = await session({ remote: () => join(T, 'nowhere.git'), every: 0 });
ok('a broken remote still gives a session, at the last known commit', three.at === fresh, three);
ok('and logs one line', said.length === 1 && /^\[mirror\] sample: the newest commits could not be downloaded/.test(said[0]!) && !said[0]!.includes('\n'), said);
console.log('     log:', said.splice(0)[0]);

const slow = await session({ ...good, patience: 0 });
ok('a slow remote does not hold a session back', slow.at === fresh && said.length === 1 && /takes long/.test(said[0]!), { slow, said });
said.length = 0;
const after = await session(good);
ok('the next session has it', after.at === newer, after);

// The owner pushes from the project folder, which then knows more than the last download.
git(path, 'pull', '-q', '--ff-only');
const mine = commit(path, 'pushed by the owner');
git(path, 'push', '-q', 'origin', 'main');
const five = await session({ remote: () => join(T, 'nowhere.git'), every: 0 });
ok('what the owner fetched or pushed later counts, not an older download', five.at === mine, five);

// An origin update can arrive during the download cache window. Even two commits
// in one second, or a machine clock behind the other one, have an order in Git.
await session(good);
for (const skew of [0, 120]) {
  clock -= 60 + skew;
  const tip = commit(path, `descendant, clock behind by ${skew}s`);
  git(path, 'push', '-q', 'origin', 'main');
  const cached = await session({ ...good, every: 60_000 });
  ok(`a cached parent cannot replace a local descendant (skew ${skew}s)`, cached.at === tip, { tip, cached });
}
clock += 180;

git(other, 'checkout', '-q', '-b', 'rewritten', old);
const again = commit(other, 'rewritten on GitHub');
git(other, 'push', '-q', '--no-verify', 'origin', '+rewritten', ':gone');
const kept = git(path, 'rev-parse', 'refs/remotes/origin/gone');
await session(good);
ok('a branch that was rewritten on the remote follows it', mirrored('rewritten') === again);
ok("a branch that was deleted there stays in the owner's folder", git(path, 'rev-parse', 'refs/remotes/origin/gone') === kept);
let gone = false;
try { mirrored('gone'); } catch { gone = true; }
ok('but a successful fetch removes the deleted branch from the mirror', gone);
git(other, 'push', '-q', 'origin', `+${old}:refs/heads/main`);
const ownerBeforeRewind = owners();
const rewound = await session(good);
ok('an intentional remote rewind wins over the stale owner descendant', rewound.at === old, rewound);
const cachedRewind = await session({ ...good, every: 60_000 });
const offlineRewind = await session({ remote: () => join(T, 'nowhere.git'), every: 0 });
ok('cached and offline sessions keep the withdrawn tip out', cachedRewind.at === old && offlineRewind.at === old, { cachedRewind, offlineRewind });
ok('rewinding the mirror leaves all owner refs and work untouched', owners() === ownerBeforeRewind);
ok('no login is in what a session can read', !/credential|password|token|helper/i.test(readFileSync(join(data, 'mirrors/sample.git/config'), 'utf8')));
ok('a project without a GitHub repository is not downloaded', await (async () => {
  asked = 0;
  const box = new LockedSandbox({ data, projects: () => [{ name: 'sample', path }], downloads: good }).create({ sessionId: 'plain' } as never);
  await box.start();
  return asked === 0;
})());

console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);
