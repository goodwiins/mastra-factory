/** Local repositories only. Exercise the same start/connect lifecycle Mastra uses. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isCheckoutOf, materializeRepo, checkoutSessionBranch, syncEnvironmentRepository } from '@mastra/factory/integrations/github/sandbox';
import { requireExec } from '@mastra/factory/sandbox/materialization';
import { LockedSandbox, localCloneUrl, mirror, outboxOf } from './mastra/locked-sandbox.js';

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'factory-start-')));
const data = join(temp, 'data');
const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', [
  '-C', cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Tester', '-c', 'user.email=t@example.invalid', ...args,
], { encoding: 'utf8', stdio: 'pipe' }).trim();
const project = (name: string) => {
  const path = join(temp, name);
  mkdirSync(path);
  git(path, 'init', '--template=', '-q', '-b', 'main');
  writeFileSync(join(path, 'README'), name);
  git(path, 'add', 'README');
  git(path, 'commit', '-qm', 'start');
  return { name, path };
};
const repo = (name: string) => ({ getRepositoryAccess: async () => ({ cloneUrl: localCloneUrl(name) }) });

try {
  const a = { ...project('api'), base: 'main' }, b = { ...project('app'), base: 'main' }, c = project('unrelated');
  const provider = new LockedSandbox({ data, projects: () => [a, b, c] });
  const context = {
    sessionId: 'one', repoFullName: 'this-mac/api', getRepositoryAccess: undefined,
    repos: [repo('api'), repo('app')],
  };
  const first = provider.create(context);
  assert(!existsSync(data), 'constructing a sandbox performed I/O');
  const same = await Promise.all([first.start(), first.start()]);
  assert.equal(same[0]?.outcome, 'created');
  assert.equal(same[1]?.outcome, 'created');
  const run = async (command: string) => {
    const result = await first.executeCommand!('/bin/sh', ['-c', command]);
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  for (const name of ['api', 'app']) {
    assert(existsSync(outboxOf(data, 'one', name)));
    assert.equal(await run('git clone -q --depth=1 -b main ' + localCloneUrl(name) + ' ' + name + ' && cat ' + name + '/README'), name);
  }
  assert(!existsSync(join(data, 'mirrors/unrelated.git')));
  assert(!existsSync(outboxOf(data, 'one', 'unrelated')));
  assert(!readFileSync(join(data, 'locks/one.sb'), 'utf8').includes(c.path));
  console.log('PASS lazy construction, concurrent starts, both configured clones and unrelated repository omitted');

  // Factory probes "git remote get-url origin" on every start. Git expands insteadOf
  // to file://, while Mastra compares against https:// and clears an unrecognized checkout.
  const existing = join(first.workingDirectory, 'api');
  // Mastra passes the signed-in owner. No commit may get that name or address.
  const owner = {name: 'Owner', email: 'owner@example.invalid'};
  const author = 'Mastra Code <mastra-code@users.noreply.github.com>';
  const doSetup = async (box: ReturnType<LockedSandbox['create']>) => {
    const sandbox = requireExec(box);
    const repoInfo = {repoFullName: 'this-mac/api', defaultBranch: 'main', cloneUrl: localCloneUrl('api')};
    await materializeRepo({
      row: {id: 'one', sandboxWorkdir: existing, materializedAt: new Date()}, sandbox, repoInfo,
      token: 'local', storage: {markMaterialized: async () => {}},
    });
    await checkoutSessionBranch(sandbox, existing, { ...repoInfo, baseBranch: 'main', branch: 'factory/item-one', token: 'local', identity: owner });
  };
  await run('cd api && git checkout -qb factory/item-one && git -c user.name=T -c user.email=t@example.invalid commit --allow-empty -qm test');
  const unpublished = git(existing, 'rev-parse', 'HEAD');
  writeFileSync(join(existing, 'README'), 'edited');
  writeFileSync(join(existing, 'draft.txt'), 'untracked');
  const resumed = provider.create(context);
  await resumed.start();
  await doSetup(resumed);
  assert.equal(git(existing, 'rev-parse', 'HEAD'), unpublished, 'resume discarded a local commit');
  for (const who of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    assert.equal((await run('cd api && git var ' + who)).replace(/>.*/, '>'), author, 'a resumed session would commit as someone else');
  }
  assert.equal(readFileSync(join(existing, 'README'), 'utf8'), 'edited');
  assert.equal(readFileSync(join(existing, 'draft.txt'), 'utf8'), 'untracked');
  assert(await isCheckoutOf(requireExec(resumed), existing, localCloneUrl('api')));
  assert(!await isCheckoutOf(requireExec(resumed), existing, localCloneUrl('app')));
  assert((await run('cd api && git remote get-url origin')).startsWith('file://'));
  assert((await run('cd api && git remote get-url --push origin')).endsWith('outbox/one/api.git'));
  git(existing, 'remote', 'set-url', 'origin', localCloneUrl('app'));
  await assert.rejects(doSetup(resumed), /checkout/);
  assert.equal(readFileSync(join(existing, 'draft.txt'), 'utf8'), 'untracked');
  git(existing, 'remote', 'set-url', 'origin', localCloneUrl('api'));
  console.log('PASS Mastra resume preserves a local commit, edits, drafts and origin routing, and refuses a mismatched checkout');

  const api = join(data, 'mirrors/api.git');
  const original = git(a.path, 'rev-parse', 'main');
  git(a.path, 'branch', 'local-only');
  git(a.path, 'update-ref', 'refs/remotes/origin/main', original);
  git(a.path, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  git(a.path, 'update-ref', 'refs/remotes/origin/topic/nested', original);
  git(api, 'update-ref', 'refs/pull/123/head', original);
  git(api, 'update-ref', 'refs/heads/HEAD', original);
  git(a.path, 'pack-refs', '--all', '--prune');
  git(api, 'pack-refs', '--all', '--prune');
  const heads = () => git(api, 'for-each-ref', '--format=%(refname:short)', 'refs/heads');
  await Promise.all(Array.from({length: 5}, (_, i) => provider.create({ ...context, sessionId: 'burst-' + i }).start()));
  assert.equal(heads(), 'main\ntopic/nested');
  assert.equal(git(api, 'rev-parse', 'refs/pull/123/head'), original);
  git(a.path, 'commit', '--allow-empty', '-qm', 'second');
  const second = git(a.path, 'rev-parse', 'main');
  git(a.path, 'update-ref', 'refs/remotes/origin/main', second);
  git(a.path, 'update-ref', '-d', 'refs/remotes/origin/topic/nested');
  await mirror(data, a);
  assert.equal(git(api, 'rev-parse', 'refs/heads/main'), second);
  assert.equal(heads(), 'main');
  // The only source for the checkout template is the mirror. Neither the session above
  // nor its unpublished commit is ever copied. Every new checkout owns its objects.
  const fresh = async (sessionId: string, head: string, pullRequestNumber?: number) => {
    const box = provider.create({ ...context, sessionId });
    await box.start();
    const directory = join(box.workingDirectory, 'api');
    const sandbox = requireExec(box);
    const repoInfo = { repoFullName: 'this-mac/api', cloneUrl: localCloneUrl('api'), defaultBranch: 'main' };
    await materializeRepo({
      row: {id: sessionId, sandboxWorkdir: directory, materializedAt: null}, sandbox, repoInfo, token: 'local',
      storage: {markMaterialized: async () => {}},
    });
    const sibling = join(box.workingDirectory, 'app');
    assert.equal(readFileSync(join(sibling, 'README'), 'utf8'), 'app');
    await syncEnvironmentRepository(sandbox, sibling, {
      repoFullName: 'this-mac/app', cloneUrl: localCloneUrl('app'), defaultBranch: 'main',
      branch: 'factory/' + sessionId, token: 'local', identity: owner,
    });
    assert.equal(git(sibling, 'branch', '--show-current'), 'factory/' + sessionId);
    assert.equal(git(sibling, 'rev-parse', 'HEAD'), git(b.path, 'rev-parse', 'main'));
    assert.equal(git(sibling, 'status', '--porcelain'), '');
    await checkoutSessionBranch(sandbox, directory, { ...repoInfo, branch: 'factory/' + sessionId, baseBranch: 'main', token: 'local', pullRequestNumber, identity: owner });
    for (const checkout of [directory, sibling]) {
      assert.equal(`${git(checkout, 'config', '--local', 'user.name')} <${git(checkout, 'config', '--local', 'user.email')}>`, author, 'a new checkout would commit as someone else');
    }
    assert.equal(git(directory, 'rev-parse', 'HEAD'), head);
    assert.equal(git(directory, 'branch', '--show-current'), 'factory/' + sessionId);
    assert.equal(git(directory, 'config', '--get', 'remote.origin.url'), repoInfo.cloneUrl);
    assert.equal(git(directory, 'rev-parse', '--is-shallow-repository'), pullRequestNumber ? 'false' : 'true');
    assert.equal(git(directory, 'status', '--porcelain'), '');
    assert.equal(readFileSync(join(directory, 'README'), 'utf8'), 'api');
    assert(!existsSync(join(directory, 'draft.txt')));
    assert(!existsSync(join(directory, '.git/objects/info/alternates')));
    git(directory, 'fsck', '--connectivity-only');
    await box.stop();
    return directory;
  };
  const [one, two] = await Promise.all([fresh('alpha', second), fresh('beta', second)]);
  await fresh('different-head', original, 123);
  console.log('PASS a review checks out its own PR commit when it differs from the default branch');
  const template = join(api, 'factory-template');
  assert.equal(readFileSync(join(template, 'refs/heads/main'), 'utf8').trim(), second);
  for (const part of ['config', 'hooks', 'index', 'objects/info/alternates']) assert(!existsSync(join(template, part)));
  writeFileSync(join(one, 'README'), 'only in alpha');
  assert.equal(readFileSync(join(two, 'README'), 'utf8'), 'api');
  rmSync(join(template, 'objects'), {recursive: true});
  await fresh('gamma', second);
  assert(existsSync(join(template, 'objects')));
  console.log('PASS concurrent fresh sessions use independent shallow clones and rebuild an incomplete template');

  git(a.path, 'update-ref', 'refs/remotes/origin/main', original);
  await mirror(data, a);
  assert.equal(git(api, 'rev-parse', 'refs/heads/main'), original);
  await fresh('rewind', original);
  assert.equal(readFileSync(join(template, 'refs/heads/main'), 'utf8').trim(), original);
  git(one, 'fsck', '--connectivity-only');
  assert.equal(git(one, 'rev-parse', 'HEAD'), second);
  assert.equal(git(api, 'rev-parse', 'refs/pull/123/head'), original);
  console.log('PASS packed and loose refs, origin/HEAD, additions, deletions, rewind, PR refs and burst starts');

  writeFileSync(join(api, 'objects/info/alternates'), join(c.path, '.git/objects') + '\n');
  const restarted = provider.create(context);
  assert.equal((await restarted.start())?.outcome, 'connected');
  assert.equal(readFileSync(join(api, 'objects/info/alternates'), 'utf8').trim(), join(a.path, '.git/objects'));
  assert.equal(readFileSync(join(first.workingDirectory, 'api/README'), 'utf8'), 'edited');
  rmSync(c.path, {recursive: true});
  await provider.create({sessionId: 'old', repoFullName: 'this-mac/app', getRepositoryAccess: undefined}).start();
  assert(existsSync(outboxOf(data, 'old', 'app')));
  assert(!existsSync(outboxOf(data, 'old', 'api')));
  await assert.rejects(async () => provider.create({...context, repos: [repo('missing')]}).start());
  const broken = provider.create({sessionId: 'later', repoFullName: 'this-mac/unrelated', getRepositoryAccess: undefined});
  await assert.rejects(async () => broken.start());
  project('unrelated');
  await broken.start();
  assert.equal(broken.status, 'running');
  console.log('PASS resume keeps files, repairs alternates, handles legacy scopes and retries failed preparation');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
