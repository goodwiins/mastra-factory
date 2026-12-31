/**
 * Checks where `-my-mac` sessions work: in every factory, each session has its own copy of each project.
 * Mastra's own storage does the work here. The owner, the projects and the sessions are made up.
 * No agent, no network, no real data. How a copy is made and removed: worktree-check.ts.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

import { FactoryProjectsStorage } from '@mastra/factory/storage/domains/projects/base';
import { SourceControlStorage } from '@mastra/factory/storage/domains/source-control/base';
import { LibSQLFactoryStorage } from '@mastra/libsql';

import { ClaudeRecovery } from './mastra/claude-recovery.js';
import { SweFactory } from './mastra/swe-factory.js';

/** The second factory gains another project while its original sessions still exist. */
const BASES = { alone: 'develop', first: 'main', second: 'develop', third: 'main' };
type Name = keyof typeof BASES;
const NAMES = Object.keys(BASES) as Name[];

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'factory-places-')));
const data = join(temp, 'data'), orgId = 'o', userId = 'u';
const main = (name: Name) => join(temp, name);
const copy = (name: Name, session: { sessionId: string }) => join(main(name), '.claude/worktrees', `factory-${session.sessionId}`);
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Made Up', '-c', 'user.email=made@up.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const on = (folder: string) => git(folder, 'branch', '--show-current');

try {
  mkdirSync(data);
  const db = new DatabaseSync(join(data, 'factory.db'));
  db.exec("create table member (organizationId, userId, role); insert into member values ('o', 'u', 'owner')");
  db.close();
  for (const name of NAMES) {
    mkdirSync(main(name));
    git(main(name), 'init', '-q', '-b', BASES[name]);
    writeFileSync(join(main(name), '.gitignore'), '.claude/worktrees/\n');
    git(main(name), 'add', '-A');
    git(main(name), 'commit', '-qm', 'start');
  }

  const storage = new LibSQLFactoryStorage({ id: 'places-check', url: `file:${join(temp, 'mastra.db')}` });
  const sources = storage.registerDomain(new SourceControlStorage());
  const projects = storage.registerDomain(new FactoryProjectsStorage());
  await storage.init();
  const control = sources.forIntegration('swe-factory');

  /** Starts the factory as the server does. Each start also looks for copies to remove. */
  const start = async (addThird = false) => {
    const engine = new SweFactory({
      data,
      factories: [{ name: 'One', projects: ['alone'] }, { name: 'Two', projects: addThird ? ['first', 'second', 'third'] : ['first', 'second'] }],
      folders: NAMES.filter(name => addThird || name !== 'third').map(name => ({ name, path: main(name), base: BASES[name] })),
    });
    engine.routes({ runtime: { workItems: { listShared: async () => [] } }, storage: { projects, sourceControl: control } } as never);
    await engine.start();
    return engine;
  };
  const engine = await start();
  assert(engine.diagnostics().connected);

  const links = new Map<string, { factoryProjectId: string; projectRepositoryId: string }>();
  for (const { id: factoryProjectId } of await projects.list({ orgId })) {
    for (const { id: projectRepositoryId, repositoryId } of await control.projectRepositories.listByProject({ orgId, factoryProjectId })) {
      links.set((await control.repositories.get({ orgId, id: repositoryId }))!.externalId, { factoryProjectId, projectRepositoryId });
    }
  }
  const session = (name: Name, branch: string, who = userId) =>
    control.sessions.create({ orgId, userId: who, sessionId: randomUUID(), ...links.get(name)!, branch, baseBranch: BASES[name] });

  for (const name of NAMES) {
    if (name === 'third') continue;
    const [one, two] = [await session(name, `factory/${name}-1`), await session(name, `factory/${name}-2`)];
    const [a, b] = await Promise.all([engine.placesOf(one.sessionId), engine.placesOf(two.sessionId)]);
    assert.deepEqual([a[0]!.name, a[0]!.path, a[0]!.main], [name, copy(name, one), main(name)]);
    assert.deepEqual([b[0]!.name, b[0]!.path, b[0]!.main], [name, copy(name, two), main(name)]);
    assert.equal(on(a[0]!.path), `factory/${name}-1`);
    assert.equal(on(b[0]!.path), `factory/${name}-2`);
    assert.equal(on(main(name)), BASES[name]);
    assert.equal(git(main(name), 'status', '--porcelain'), '');
  }
  console.log('PASS in every factory, each session gets its own copy, and the main folders are not touched');

  const wide = await session('second', 'factory/wide');
  assert.deepEqual((await engine.projectsOf(wide.sessionId)).map(({ path }) => path), [main('second'), main('first')]);
  assert(!existsSync(copy('second', wide)));
  assert.deepEqual(await engine.placesOf(randomUUID()), []);
  console.log('PASS looking a project up makes no copy, and an unknown chat gets no folder');

  const places = await engine.placesOf(wide.sessionId);
  assert.deepEqual(places.map(place => [place.name, place.path, place.main]), [['second', copy('second', wide), main('second')], ['first', copy('first', wide), main('first')]]);
  for (const { path } of places) assert.equal(on(path), 'factory/wide');
  assert.deepEqual(places.map(({ base }) => base), ['develop', 'main']);
  for (const place of places) {
    assert.deepEqual(place.identity, {
      orgId, userId, branch: wide.branch, ...links.get(place.name as Name),
      checkout: { headFile: join(git(place.path, 'rev-parse', '--absolute-git-dir'), 'HEAD') },
    }, 'recovery uses the actual Factory owner, branch and each repository link');
  }
  console.log('PASS the other project of the same factory is a copy too, from its own base branch');

  // The session's configured branch stays the same when a reviewer detaches a worktree.
  const recovery = new ClaudeRecovery(data, 'places check');
  const firstTurn = [{ role: 'user', content: 'review' }];
  const follow = [...firstTurn, { role: 'assistant', content: 'done' }, { role: 'user', content: 'continue' }];
  const scope = async () => ({ model: 'sonnet-my-mac', folders: await engine.placesOf(wide.sessionId) });
  async function canResumeAfter(change: () => void) {
    const id = randomUUID();
    recovery.begin(wide.sessionId, await scope(), firstTurn).save(id, firstTurn, 'done');
    change();
    return recovery.begin(wide.sessionId, await scope(), follow).resume?.id === id;
  }
  const secondary = places[1].path;
  assert(await canResumeAfter(() => git(secondary, 'commit', '--allow-empty', '-qm', 'next')), 'same named branch');
  assert(!await canResumeAfter(() => git(secondary, 'checkout', '-q', '--detach')), 'detaching even at the same commit changes scope');
  assert(await canResumeAfter(() => {}), 'same detached commit');
  assert(!await canResumeAfter(() => git(secondary, 'checkout', '-q', '--detach', 'HEAD^')), 'different detached commit');
  assert(!await canResumeAfter(() => git(secondary, 'checkout', '-q', wide.branch)), 'back on the card branch');
  assert(!await canResumeAfter(() => git(places[0].path, 'checkout', '-q', '--detach')), 'primary worktree detached');
  git(places[0].path, 'checkout', '-q', wide.branch);
  // Reviewing a different commit can be part of the turn itself. Match its final checkout.
  for (const restore of [false, true]) {
    const id = randomUUID();
    const turn = recovery.begin(wide.sessionId, await scope(), firstTurn);
    git(secondary, 'checkout', '-q', '--detach', 'HEAD^');
    turn.save(id, firstTurn, 'done');
    if (restore) git(secondary, 'checkout', '-q', wide.branch);
    const next = recovery.begin(wide.sessionId, await scope(), follow);
    assert.equal(next.resume?.id, restore ? undefined : id, 'resume only at the checkout where work finished');
    if (!restore) git(secondary, 'checkout', '-q', wide.branch);
  }
  console.log('PASS recovery follows the actual branch or detached commit in each worktree');

  const made = async (branch: string) => {
    const it = await session('second', branch);
    await engine.placesOf(it.sessionId);
    return it;
  };
  const gone = await made('factory/gone'), unsaved = await made('factory/unsaved'), shared = await made('factory/shared');
  await session('second', 'factory/shared', 'somebody else');
  writeFileSync(join(copy('first', unsaved), 'draft.txt'), 'mine');
  for (const { id } of [gone, unsaved, shared]) await control.sessions.delete(id);
  // One project that cannot be looked at must not keep the others from being cleaned.
  renameSync(main('alone'), join(temp, 'moved'));
  const said: string[] = [];
  console.info = console.warn = (...what: unknown[]) => void said.push(what.map(String).join(' '));
  const draft = join(copy('second', wide), 'draft.txt');
  writeFileSync(draft, 'mine');
  const expanded = await start(true);
  const resumed = await expanded.placesOf(wide.sessionId);
  assert.deepEqual(resumed.slice(0, 2), places);
  assert.equal(resumed.length, 3);
  assert.equal(resumed[2]!.path, copy('third', wide));
  assert.equal(on(resumed[2]!.path), wide.branch);
  assert.equal(readFileSync(draft, 'utf8'), 'mine');
  // Branch claims span a single user's sessions. A second user can still share the card.
  const reverse = await session('first', wide.branch, 'another reviewer');
  const swapped = await expanded.placesOf(reverse.sessionId);
  assert.deepEqual(swapped.map(p => p.path), [resumed[1]!.path, resumed[0]!.path, resumed[2]!.path]);
  console.log('PASS an existing session gains the third copy, keeps its draft and shares the same copies with a different primary');
  // The projects are done in order, so `first` is done once `second` is.
  for (let wait = 0; wait < 200 && existsSync(copy('second', gone)); wait++) await sleep(50);
  assert(!existsSync(copy('second', gone)) && !existsSync(copy('first', gone)), said.join('\n'));
  for (const stays of [wide, unsaved, shared]) assert(existsSync(copy('first', stays)));
  assert(git(main('first'), 'branch', '--list', 'factory/gone'));
  assert(said.some(line => line.includes('alone')), said.join('\n'));
  console.log('PASS the copies of a deleted session go, but not with unsaved files or when the card has another session');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
