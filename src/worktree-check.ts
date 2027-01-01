/** Checks the copy of a project that each `-my-mac` session gets. Everything is made up. No network, no `claude`. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { CopyUse } from './mastra/copy-use.js';
import { mirror } from './mastra/locked-sandbox.js';
import * as copies from './mastra/worktree.js';

const FIRST = 'first factory', SECOND = 'second factory';
const copyFor = (project: copies.Source, session: { id: string; branch: string }, factory = FIRST) => copies.copyFor(project, session, factory);
const sweep = (project: copies.Source, live: (what: { session: string; branch?: string }) => Promise<boolean>, factory = FIRST) => copies.sweep(project, live, factory);

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'factory-worktree-')));
const main = join(temp, 'made up'), project = { name: 'made', path: main, base: 'main' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Made Up', '-c', 'user.email=made@up.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const on = (folder: string) => git(folder, 'branch', '--show-current');

try {
  mkdirSync(join(main, '.claude/skills/one'), { recursive: true });
  git(main, 'init', '-q', '-b', 'main');
  writeFileSync(join(main, '.gitignore'), '.claude/worktrees/\n.worktrees/\n.claude/settings.json\n.claude/skills/\n.agents/\n.env\n');
  writeFileSync(join(main, 'a.txt'), 'one\n');
  writeFileSync(join(main, '.mcp.json'), '{}');
  git(main, 'add', '-A');
  git(main, 'commit', '-qm', 'start');
  writeFileSync(join(main, '.claude/settings.json'), '{"v":1}');
  writeFileSync(join(main, '.claude/skills/one/SKILL.md'), 'skill');
  writeFileSync(join(main, '.env'), 'KEY=made-up');
  writeFileSync(join(main, 'a.txt'), 'the owner is editing this\n');

  const [one, two] = await Promise.all([copyFor(project, { id: id(1), branch: 'factory/item-1' }), copyFor(project, { id: id(2), branch: 'factory/item-2' })]);
  assert.notEqual(one, two);
  assert.equal(on(one), 'factory/item-1');
  assert.equal(on(two), 'factory/item-2');
  assert.equal(on(main), 'main');
  assert.equal(readFileSync(join(one, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(readFileSync(join(main, 'a.txt'), 'utf8'), 'the owner is editing this\n');
  console.log('PASS two sessions get two copies, and the main folder is not touched');

  assert.equal(readFileSync(join(one, '.claude/settings.json'), 'utf8'), '{"v":1}');
  assert(existsSync(join(one, '.claude/skills/one/SKILL.md')));
  assert(!existsSync(join(one, '.env')));
  assert.equal(git(one, 'status', '--porcelain'), '');
  assert.equal(git(main, 'status', '--porcelain'), 'M a.txt');
  writeFileSync(join(main, '.claude/settings.json'), '{"v":2}');
  writeFileSync(join(one, 'draft.txt'), 'mine');
  assert.equal(await copyFor(project, { id: id(1), branch: 'factory/item-1' }), one);
  assert.equal(readFileSync(join(one, '.claude/settings.json'), 'utf8'), '{"v":2}');
  assert.equal(readFileSync(join(one, 'draft.txt'), 'utf8'), 'mine');
  console.log('PASS ignored Claude settings come along and stay current, .env does not, and drafts stay');

  // Before the first upgrade Factory marked its worktrees, but had no per-file manifest.
  const oldCard = { id: id(21), branch: 'factory/upgrade' };
  const legacy = await copyFor(project, oldCard);
  const record = join(git(legacy, 'rev-parse', '--absolute-git-dir'), 'factory-carried.json');
  rmSync(record);
  const file = (folder: string, name: string) => join(folder, '.claude/skills/one', name);
  writeFileSync(file(legacy, 'edited.md'), 'local edits');
  writeFileSync(file(main, 'edited.md'), 'project version');
  writeFileSync(file(legacy, 'mine.md'), 'independent');
  await copyFor(project, oldCard);
  writeFileSync(join(main, '.claude/settings.json'), '{"v":3}');
  rmSync(file(main, 'SKILL.md'));
  writeFileSync(file(main, 'mine.md'), 'independent');
  await copyFor(project, oldCard);
  assert.equal(readFileSync(join(legacy, '.claude/settings.json'), 'utf8'), '{"v":3}');
  assert(!existsSync(file(legacy, 'SKILL.md')));
  rmSync(file(main, 'edited.md'));
  rmSync(file(main, 'mine.md'));
  await copyFor(project, oldCard);
  assert.equal(readFileSync(file(legacy, 'edited.md'), 'utf8'), 'local edits');
  assert.equal(readFileSync(file(legacy, 'mine.md'), 'utf8'), 'independent');
  writeFileSync(file(main, 'SKILL.md'), 'skill');
  writeFileSync(join(main, '.claude/settings.json'), '{"v":2}');
  assert.deepEqual(await sweep(project, async ({ session }) => session !== oldCard.id), []);
  assert.equal(readFileSync(file(legacy, 'edited.md'), 'utf8'), 'local edits');
  assert.equal(readFileSync(file(legacy, 'mine.md'), 'utf8'), 'independent');
  console.log('PASS upgrade adopts matching managed files once, preserving different and later coincidentally identical files');

  git(one, 'switch', '-qc', 'scratch/other');
  await assert.rejects(copyFor(project, { id: id(1), branch: 'factory/item-1' }), /scratch\/other.*factory\/item-1/);
  assert.equal(on(one), 'scratch/other');
  assert.equal(readFileSync(join(one, 'draft.txt'), 'utf8'), 'mine');
  git(one, 'switch', '-q', 'factory/item-1');
  assert.equal(await copyFor(project, { id: id(1), branch: 'factory/item-1' }), one);
  console.log('PASS a session that switched branches stops before touching its draft, then resumes on the card branch');

  // NOUS links some skills to a folder that Git ignores too. Every message brings them along again.
  mkdirSync(join(main, '.agents/two'), { recursive: true });
  writeFileSync(join(main, '.agents/two/SKILL.md'), 'linked');
  symlinkSync('../../.agents/two', join(main, '.claude/skills/two'));
  symlinkSync('../../.agents/two/SKILL.md', join(main, '.claude/skills/file.md'));
  symlinkSync('../../nowhere', join(main, '.claude/skills/dead'));
  for (let message = 0; message < 2; message++) await copyFor(project, { id: id(1), branch: 'factory/item-1' });
  for (const name of ['two/SKILL.md', 'file.md']) {
    assert.equal(readFileSync(join(one, '.claude/skills', name), 'utf8'), 'linked');
    assert(realpathSync(join(one, '.claude/skills', name)).startsWith(one));
  }
  assert(!existsSync(join(one, '.claude/skills/dead')));
  rmSync(join(one, '.claude/settings.json'));
  symlinkSync(join(main, 'a.txt'), join(one, '.claude/settings.json'));
  await copyFor(project, { id: id(1), branch: 'factory/item-1' });
  assert.equal(readFileSync(join(one, '.claude/settings.json'), 'utf8'), '{"v":2}');
  assert.equal(readFileSync(join(main, 'a.txt'), 'utf8'), 'the owner is editing this\n');
  assert.equal(git(one, 'status', '--porcelain'), '?? draft.txt');
  console.log('PASS what a linked skill leads to comes along with each message, and no link leads back to the main folder');

  const sync = () => copyFor(project, { id: id(1), branch: 'factory/item-1' });
  const skill = (where: string, name: string) => join(where, '.claude/skills/one', name);
  const linked = (where: string) => join(where, '.claude/skills/two/extra.md');
  const source = join(main, '.agents/two/extra.md');
  writeFileSync(source, 'linked extra');
  writeFileSync(skill(one, 'mine.md'), 'session original');
  for (const name of ['old.md', 'edited.md', 'mine.md', 'kept.md']) writeFileSync(skill(main, name), 'first');
  await sync();
  assert.equal(readFileSync(linked(one), 'utf8'), 'linked extra');
  writeFileSync(skill(one, 'edited.md'), 'session edit');
  git(one, 'add', '-f', '.claude/skills/one/kept.md');
  for (const name of ['old.md', 'edited.md']) writeFileSync(skill(main, name), 'second');
  await sync();
  assert.equal(readFileSync(skill(one, 'old.md'), 'utf8'), 'second');
  assert.equal(readFileSync(skill(one, 'edited.md'), 'utf8'), 'session edit');
  assert.equal(readFileSync(skill(one, 'mine.md'), 'utf8'), 'session original');
  for (const name of ['old.md', 'edited.md', 'mine.md', 'kept.md']) rmSync(skill(main, name));
  rmSync(source);
  await sync();
  assert(!existsSync(skill(one, 'old.md')));
  assert(!existsSync(linked(one)));
  assert.equal(readFileSync(skill(one, 'edited.md'), 'utf8'), 'session edit');
  assert.equal(readFileSync(skill(one, 'mine.md'), 'utf8'), 'session original');
  assert.equal(readFileSync(skill(one, 'kept.md'), 'utf8'), 'first');
  console.log('PASS removed skills disappear on resume while local edits, new files and tracked files stay');

  // Fail after the first refresh has reached disk. A retry must recognize
  // both the new version of the first file and the old version of the second.
  const files = ['a.md', 'b.md', 'c.md'];
  const version = (value: string) => files.forEach(name => writeFileSync(skill(main, name), value));
  const contents = () => files.map(name => readFileSync(skill(one, name), 'utf8'));
  version('v1');
  await sync();
  version('v2');
  const copy = fs.cpSync;
  try {
    fs.cpSync = (from, to, options) => {
      if (from === skill(main, 'b.md')) throw new Error('Interrupted refresh');
      copy(from, to, options);
    };
    syncBuiltinESMExports();
    await assert.rejects(sync(), /Interrupted refresh/);
  } finally {
    fs.cpSync = copy;
    syncBuiltinESMExports();
  }
  assert.deepEqual(contents(), ['v2', 'v1', 'v1']);
  writeFileSync(skill(one, 'c.md'), 'session edit');
  await sync();
  version('v3');
  await sync();
  assert.deepEqual(contents(), ['v3', 'v3', 'session edit']);

  // Lose the final manifest write after a new file has landed. Before retry
  // the owner updates one file and removes another, and the session edits a third.
  const added = 'new.md';
  writeFileSync(skill(main, added), 'new');
  version('v4');
  const rename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (String(to).endsWith('/factory-carried.json') && existsSync(skill(one, added))) throw new Error('Interrupted save');
      rename(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(sync(), /Interrupted save/);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(contents(), ['v4', 'v4', 'session edit']);
  writeFileSync(skill(one, 'b.md'), 'keep me');
  rmSync(skill(main, added));
  version('v5');
  await sync();
  assert.deepEqual(contents(), ['v5', 'keep me', 'session edit']);
  assert(!existsSync(skill(one, added)));
  for (const name of files) rmSync(skill(main, name));
  await sync();
  assert(!existsSync(skill(one, 'a.md')));
  assert.equal(readFileSync(skill(one, 'b.md'), 'utf8'), 'keep me');
  assert.equal(readFileSync(skill(one, 'c.md'), 'utf8'), 'session edit');
  console.log('PASS an interrupted refresh recovers completed copies and preserves session edits');

  const shapes = ['shape', 'edited-shape', 'tracked-shape'];
  for (const name of shapes) writeFileSync(skill(main, name), 'single file');
  await sync();
  writeFileSync(skill(one, 'edited-shape'), 'session version');
  git(one, 'add', '-f', '.claude/skills/one/tracked-shape');
  for (const name of shapes) {
    rmSync(skill(main, name));
    mkdirSync(skill(main, name));
    writeFileSync(skill(main, name + '/SKILL.md'), 'replacement');
  }
  await sync();
  assert.equal(readFileSync(skill(one, 'shape/SKILL.md'), 'utf8'), 'replacement');
  assert.equal(readFileSync(skill(one, 'edited-shape'), 'utf8'), 'session version');
  assert.equal(readFileSync(skill(one, 'tracked-shape'), 'utf8'), 'single file');
  for (const name of shapes) rmSync(skill(main, name), { recursive: true });
  await sync();
  assert(!existsSync(skill(one, 'shape/SKILL.md')));
  console.log('PASS a file becomes a full skill directory on the first refresh, except for edited and tracked files');

  assert.equal(await copyFor(project, { id: id(3), branch: 'factory/item-1' }), one);
  const older = join(main, '.worktrees/card');
  git(main, 'worktree', 'add', '-q', '-b', 'factory/linear-old', older);
  assert.equal(await copyFor(project, { id: id(4), branch: 'factory/linear-old' }), older);
  console.log('PASS a branch that another worktree has is worked on there');

  git(main, 'stash', '-q');
  git(main, 'checkout', '-qb', 'factory/item-5');
  await assert.rejects(copyFor(project, { id: id(5), branch: 'factory/item-5' }), /main folder/);
  git(main, 'checkout', '-q', 'main');
  assert.equal(on(await copyFor(project, { id: id(5), branch: 'factory/item-5' })), 'factory/item-5');
  await assert.rejects(copyFor(project, { id: '../x', branch: 'factory/item-6' }), /session/);
  await assert.rejects(copyFor(project, { id: id(6), branch: '--force' }), /branch name/);
  console.log('PASS a branch in the main folder is refused, and so are odd names');

  git(main, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(two, 'commit', '--allow-empty', '-qm', 'published');
  git(main, 'update-ref', 'refs/remotes/origin/factory/item-7', 'factory/item-2');
  const seven = await copyFor(project, { id: id(7), branch: 'factory/item-7' });
  assert.equal(git(seven, 'rev-parse', 'HEAD'), git(two, 'rev-parse', 'HEAD'));
  assert.throws(() => git(seven, 'config', '--get', 'branch.factory/item-7.merge'));
  rmSync(seven, { recursive: true });
  assert.equal(await copyFor(project, { id: id(7), branch: 'factory/item-7' }), seven);
  assert.equal(on(seven), 'factory/item-7');
  console.log('PASS a published branch is continued, and a deleted copy is made again');

  const lost = await copyFor(project, { id: id(8), branch: 'factory/item-8' });
  git(lost, 'checkout', '-q', '--detach');
  git(lost, 'commit', '--allow-empty', '-qm', 'on no branch');
  const removed = await sweep(project, async ({ session, branch }) => session === id(2) || branch === 'factory/item-5');
  assert.deepEqual(removed, [seven]);
  for (const kept of [one, two, lost, older]) assert(existsSync(kept));
  assert(git(main, 'branch', '--list', 'factory/item-7'));
  console.log('PASS only clean copies of ended sessions are removed, and their branches stay');

  // An agent can make a worktree of its own inside its copy. Git does not look into ignored folders, so it would delete that one too.
  const ten = await copyFor(project, { id: id(10), branch: 'factory/item-10' }), inner = join(ten, '.worktrees/inner');
  git(ten, 'worktree', 'add', '-q', '-b', 'inner', inner);
  writeFileSync(join(inner, 'draft.txt'), 'mine');
  const ended = async ({ session }: { session: string }) => session !== id(10);
  assert.deepEqual(await sweep(project, ended), []);
  assert.equal(readFileSync(join(inner, 'draft.txt'), 'utf8'), 'mine');
  rmSync(inner, { recursive: true });
  assert.deepEqual(await sweep(project, ended), [ten]);
  console.log('PASS a copy stays while another worktree lies inside it');

  // A second factory on this Mac has a database of its own, so it knows none of the first one's sessions. Both work on the same projects.
  const mine = await copyFor(project, { id: id(11), branch: 'factory/item-11' });
  const theirs = await copyFor(project, { id: id(12), branch: 'factory/item-12' }, SECOND);
  // The second one also has the first one's session, as after a copy of the data folder.
  assert.equal(await copyFor(project, { id: id(11), branch: 'factory/item-11' }, SECOND), mine);
  const others = async ({ session }: { session: string }) => ![11, 12, 13].map(id).includes(session);
  assert.deepEqual(await sweep(project, others, SECOND), [theirs]);
  assert(existsSync(mine));
  assert.equal(git(mine, 'status', '--porcelain'), '');
  assert.deepEqual(await sweep(project, others), [mine]);
  console.log('PASS a factory never removes the copy that another factory made');

  const before = await copyFor(project, { id: id(13), branch: 'factory/item-13' });
  const note = join(git(before, 'rev-parse', '--absolute-git-dir'), 'made-by-factory');
  rmSync(note);
  assert.deepEqual(await sweep(project, others, SECOND), []);
  assert.deepEqual(await sweep(project, others), []);
  assert(existsSync(before));
  assert.deepEqual(await sweep(project, async () => true), []);
  assert.deepEqual(await sweep(project, others, SECOND), []);
  assert.deepEqual(await sweep(project, others), [before]);
  console.log('PASS a copy that does not say who made it stays, until the factory that has its session takes it over');

  // A second session of a card works in the first one's copy. For a review it can be on a commit without a branch, and then the branch does not show that it is in use.
  const card = { id: id(15), branch: 'factory/item-15' }, reviewed = await copyFor(project, card);
  assert.equal(await copyFor(project, { ...card, id: id(16) }), reviewed);
  git(reviewed, 'checkout', '-q', '--detach');
  assert.equal(await copyFor(project, card), reviewed);
  assert.equal(on(reviewed), '');
  const without = (...deleted: number[]) => async ({ session }: { session: string }) => !deleted.map(id).includes(session);
  assert.deepEqual(await sweep(project, without(15)), []);
  assert(existsSync(reviewed));
  console.log('PASS a copy stays while a second session that worked in it exists, also on a commit without a branch');

  const parent = new CopyUse(card.id), side = new CopyUse(card.id);
  await copies.copiesFor([project], card, FIRST, parent);
  await copies.copiesFor([project], card, FIRST, side);
  parent.release();
  assert.deepEqual(await sweep(project, without(15, 16)), []);
  assert(existsSync(reviewed));
  side.release();
  assert.deepEqual(await sweep(project, without(15, 16)), [reviewed]);
  console.log('PASS a side chat keeps the worktree reserved when its parent finishes');

  const unavailable = { id: id(22), branch: 'factory/no-base' };
  await assert.rejects(copies.copiesFor([{ ...project, base: 'missing-base' }], unavailable, FIRST, new CopyUse(unavailable.id)), /no branch missing-base/);
  assert(!CopyUse.busy([join(main, '.claude/worktrees/factory-' + unavailable.id)]));
  console.log('PASS failed worktree creation releases the reservation');

  // NOUS: the main folder is on an old commit that ignores these files, while newer branches keep some of them in Git.
  const item = { id: id(14), branch: 'factory/item-14' }, newer = await copyFor(project, item);
  writeFileSync(join(newer, '.gitignore'), '.claude/skills/*\n!.claude/skills/one/\n');
  writeFileSync(join(newer, '.claude/settings.json'), '{"newer":1}');
  rmSync(join(newer, '.claude/skills/one'), { recursive: true });
  git(newer, 'add', '-A');
  git(newer, 'commit', '-qm', 'keep the settings in Git, and drop a skill');
  rmSync(join(newer, '.claude/skills/two'), { recursive: true });
  for (let message = 0; message < 2; message++) await copyFor(project, item);
  assert.equal(readFileSync(join(newer, '.claude/settings.json'), 'utf8'), '{"newer":1}');
  assert(!existsSync(join(newer, '.claude/skills/one')));
  assert.equal(readFileSync(join(newer, '.claude/skills/two/SKILL.md'), 'utf8'), 'linked');
  assert.equal(git(newer, 'status', '--porcelain'), '');
  console.log('PASS what the branch has in Git, or no longer ignores, is not replaced by an older file from the main folder');

  // A branch can keep a link in place of the folder. Nothing is written through it.
  rmSync(join(newer, '.claude/skills'), { recursive: true });
  mkdirSync(join(newer, 'shared'));
  writeFileSync(join(newer, 'shared/own.md'), 'own');
  symlinkSync('../shared', join(newer, '.claude/skills'));
  git(newer, 'add', '-A');
  git(newer, 'commit', '-qm', 'link the skills');
  await copyFor(project, item);
  assert.deepEqual(readdirSync(join(newer, 'shared')), ['own.md']);
  assert.equal(git(newer, 'status', '--porcelain'), '');
  console.log('PASS nothing is copied through a link that the branch has');

  // Only the factory mirror, not the owner's origin, has received the latest download.
  const data = join(temp, 'factory data'), remote = join(temp, 'upstream');
  mkdirSync(data);
  git(temp, 'clone', '-q', '--branch', 'main', main, remote);
  const initial = git(main, 'rev-parse', 'origin/main');
  writeFileSync(join(remote, 'a.txt'), 'downloaded\n');
  git(remote, 'commit', '-qam', 'new main');
  const head = git(remote, 'rev-parse', 'HEAD');
  const cached = await mirror(data, project);
  git(cached, 'fetch', '-q', remote, '+refs/heads/main:refs/fresh/main');
  await mirror(data, project, true);
  assert.equal(git(cached, 'rev-parse', 'main'), head);
  const fetchHead = join(main, '.git', 'FETCH_HEAD');
  writeFileSync(fetchHead, 'keep this\n');
  writeFileSync(join(main, 'a.txt'), 'owner draft\n');
  const fresh = await copyFor(project, { id: id(17), branch: 'factory/item-17' }, data);
  assert.equal(git(fresh, 'rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(fresh, 'a.txt'), 'utf8'), 'downloaded\n');
  assert.equal(git(main, 'rev-parse', 'origin/main'), initial);
  assert.equal(git(main, 'rev-parse', 'HEAD'), initial);
  assert.equal(readFileSync(fetchHead, 'utf8'), 'keep this\n');
  assert.equal(readFileSync(join(main, 'a.txt'), 'utf8'), 'owner draft\n');
  const continued = await copyFor(project, { id: id(18), branch: 'factory/item-7' }, data);
  assert.equal(git(continued, 'rev-parse', 'HEAD'), git(two, 'rev-parse', 'HEAD'));
  console.log('PASS new copies use the downloaded main without moving origin, the owner draft, FETCH_HEAD or an existing branch');

  const shape = '.claude/skills/shape';
  mkdirSync(join(main, shape, 'nested'), { recursive: true });
  writeFileSync(join(main, shape, 'nested/SKILL.md'), 'original');
  const shapeCopies = await Promise.all([30, 31, 32].map(n => copyFor(project, { id: id(n), branch: `factory/shape-${n}` })));
  writeFileSync(join(shapeCopies[1], shape, 'nested/SKILL.md'), 'edited locally');
  writeFileSync(join(shapeCopies[2], shape, 'new.md'), 'new local file');
  rmSync(join(main, shape), { recursive: true });
  writeFileSync(join(main, shape), 'now a file');
  for (const n of [30, 31, 32]) await copyFor(project, { id: id(n), branch: `factory/shape-${n}` });
  assert.equal(readFileSync(join(shapeCopies[0], shape), 'utf8'), 'now a file');
  assert.equal(readFileSync(join(shapeCopies[1], shape, 'nested/SKILL.md'), 'utf8'), 'edited locally');
  assert.equal(readFileSync(join(shapeCopies[2], shape, 'new.md'), 'utf8'), 'new local file');
  console.log('PASS a managed directory can become a file without removing edited or new children');

  const disposable = await copyFor(project, { id: id(34), branch: 'factory/pristine' });
  const edited = await copyFor(project, { id: id(35), branch: 'factory/edited-ignored' });
  const unknown = await copyFor(project, { id: id(36), branch: 'factory/new-ignored' });
  writeFileSync(join(edited, '.claude/settings.json'), '{"local":"keep"}');
  writeFileSync(join(unknown, '.env'), 'LOCAL=keep');
  assert.deepEqual(await sweep(project, async ({ session }) => ![id(34), id(35), id(36)].includes(session)), [disposable]);
  assert.equal(readFileSync(join(edited, '.claude/settings.json'), 'utf8'), '{"local":"keep"}');
  assert.equal(readFileSync(join(unknown, '.env'), 'utf8'), 'LOCAL=keep');
  console.log('PASS cleanup removes pristine carried files but preserves edited and unknown ignored files');

  // A failed ls-files (including output larger than its buffer) is inconclusive for this copy only.
  const unreadable = await copyFor(project, { id: id(37), branch: 'factory/unreadable' });
  const later = await copyFor(project, { id: id(38), branch: 'factory/later' });
  writeFileSync(join(git(unreadable, 'rev-parse', '--absolute-git-dir'), 'index'), 'broken index');
  assert.deepEqual(await sweep(project, async ({ session }) => ![id(37), id(38)].includes(session)), [later]);
  assert(existsSync(unreadable));
  console.log('PASS a failed ignored-file listing preserves that copy and cleanup reaches the next one');

  // Claude Code adds this rule to the owner's own ignore file. The server has another home folder, but the rule still counts.
  const ignore = join(userInfo().homedir, '.config/git/ignore');
  if (existsSync(ignore) && readFileSync(ignore, 'utf8').includes('**/.claude/settings.local.json')) {
    writeFileSync(join(main, '.claude/settings.local.json'), '{"local":1}');
    const nine = await copyFor(project, { id: id(9), branch: 'factory/item-9' });
    assert.equal(readFileSync(join(nine, '.claude/settings.local.json'), 'utf8'), '{"local":1}');
    assert.deepEqual(await sweep(project, async ({ session }) => session !== id(9)), [nine]);
    console.log("PASS settings that only the owner's own ignore file names come along, and do not keep an old copy");
  } else console.log("SKIP the owner's own ignore file has no rule for settings.local.json");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
