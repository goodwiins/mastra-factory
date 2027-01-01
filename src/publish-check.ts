/**
 * Checks pushing to the outbox and publishing with the owner's Allow.
 * Everything is made up: a project in the temporary folder, a local Git folder standing in for
 * GitHub, and a stand-in `gh` script. No network, no real repository.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, realpathSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';

import { RequestContext } from '@mastra/core/request-context';
import { createSourceControlTools } from '@mastra/factory/session/source-control-tools';

import { LockedSandbox, localCloneUrl, outboxOf } from './mastra/locked-sandbox.js';
import { ALLOW, Publisher, branchName } from './mastra/publish.js';
import { SweFactory } from './mastra/swe-factory.js';

const T = realpathSync(mkdtempSync(join(tmpdir(), 'publish-check-')));
const data = join(T, 'data'), project = join(T, 'sample'), hub = join(T, 'made-up-github.git');
const marker = join(T, 'hostile-code-ran'), calls = join(T, 'gh-calls.txt'), kind = join(T, 'visibility'), opened = join(T, 'pull-request-is-open');
const titled = join(T, 'title'), described = join(T, 'description'), stuck = join(T, 'changes-fail');
const git = (cwd: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();

mkdirSync(data); mkdirSync(project);
git(project, 'init', '-q', '-b', 'main');
writeFileSync(join(project, 'README.md'), 'start\n');
git(project, 'add', '-A'); git(project, 'commit', '-qm', 'start');
writeFileSync(join(project, 'README.md'), 'start\nmore\n');
git(project, 'commit', '-qam', 'more');
execFileSync('/usr/bin/git', ['clone', '-q', '--bare', project, hub]);
writeFileSync(kind, 'PUBLIC');
writeFileSync(calls, '');
writeFileSync(titled, 't');
writeFileSync(described, '');
// The stand-in `gh`: answers the three calls the server makes, and writes down every call.
// Like GitHub, it lists the pull request once it is open, and refuses to open a second one.
// Right after a push, GitHub still lists it with the commit from before, and so does this.
// It keeps the title and description it is given.
const gh = join(T, 'gh');
writeFileSync(gh, `#!/bin/sh
echo "$*" >> ${calls}
case "$1 $2" in
  "repo view") echo "{\\"visibility\\":\\"$(cat ${kind})\\",\\"defaultBranchRef\\":{\\"name\\":\\"main\\"}}";;
  "api --method") sha=$(/usr/bin/git --git-dir ${hub} rev-parse refs/heads/factory/test)
    if [ "$3" = GET ] && [ ! -e ${opened} ]; then echo "[]"; exit 0; fi
    if [ "$3" = POST ] && [ -e ${opened} ]; then echo "HTTP 422" >&2; exit 1; fi
    if [ "$3" = PATCH ] && [ -e ${stuck} ]; then echo "HTTP 502" >&2; exit 1; fi
    if [ "$3" != GET ]; then for word in "$@"; do case "$word" in title=*) printf %s "\${word#title=}" > ${titled};; body=*) printf %s "\${word#body=}" > ${described};; esac; done; fi
    if [ "$3" != POST ]; then sha=$(/usr/bin/git --git-dir ${hub} rev-parse refs/heads/factory/test~1); fi
    if [ "$3" = GET ]; then echo "["; fi
    echo "{\\"number\\":7,\\"title\\":\\"$(cat ${titled})\\",\\"html_url\\":\\"https://github.invalid/made-up/sample/pull/7\\",\\"user\\":{\\"login\\":\\"owner\\"},\\"assignees\\":[],\\"requested_reviewers\\":[],\\"labels\\":[],\\"body\\":\\"$(cat ${described})\\",\\"state\\":\\"open\\",\\"draft\\":true,\\"base\\":{\\"ref\\":\\"main\\"},\\"head\\":{\\"ref\\":\\"factory/test\\",\\"sha\\":\\"$sha\\"},\\"created_at\\":\\"x\\",\\"updated_at\\":\\"x\\"}"
    if [ "$3" = GET ]; then echo "]"; else touch ${opened}; fi;;
  *) exit 1;;
esac
`);
chmodSync(gh, 0o755);

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 400));
};
const fails = async (name: string, act: () => unknown, text: RegExp) => {
  try {
    await act();
    ok(name, false, 'it did not refuse');
  } catch (error) {
    ok(name, text.test(String((error as Error).message)), (error as Error).message);
  }
};

const projects = () => [{ name: 'sample', path: project, base: 'main', github: 'made-up/sample' }];
// The made-up project has no page on GitHub, so nothing is asked there.
const boxes = new LockedSandbox({ data, projects, downloads: { remote: () => join(T, 'nowhere.git') } });
const start = async (sessionId: string) => {
  const box = boxes.create({ sessionId } as never);
  await box.start();
  return async (command: string) => {
    const result = await box.executeCommand!('/bin/sh', ['-c', command]);
    return { code: result.exitCode, said: (result.stdout + result.stderr).trim() };
  };
};
const BRANCH = 'factory/test';
const push = `cd repo && git push --porcelain -u origin ${BRANCH}`;

// 1. The live failure first, then the same push after a restart.
let a = await start('session-a');
const made = await a(`git clone -q --depth=1 --single-branch --branch main -- ${localCloneUrl('sample')} repo && cd repo && test $(git rev-parse --is-shallow-repository) = true && git checkout -qb ${BRANCH} && echo one > one.txt && git add -A && git -c user.name=T -c user.email=mastra-code@users.noreply.github.com commit -qm one`);
ok('session clones, branches and commits', made.code === 0, made.said);
const config = join(data, 'sandboxes', 'session-a', '.home', '.gitconfig');
const now = readFileSync(config, 'utf8');
// The settings as they were before the outbox: pushes went to the mirror.
writeFileSync(config, now.split('\n').filter((line, index, lines) => !/pushInsteadOf/.test(line) && !/pushInsteadOf/.test(lines[index + 1] ?? '')).join('\n'));
// Mastra's clone holds the newest commit only. A full clone gives the exact text seen live.
const full = `rm -rf full && git clone -q -- ${localCloneUrl('sample')} full && cd full && git checkout -qb full-one && git -c user.name=T -c user.email=t@example.invalid commit -q --allow-empty -m full && git push --porcelain -u origin full-one`;
const before = await a(push);
ok('before: the push from a Mastra clone fails at the read-only mirror', before.code !== 0 && /mirrors\/sample\.git/.test(before.said) && /Operation not permitted|unable to create temporary/.test(before.said), before.said);
const beforeFull = await a(full);
ok('before: a full clone fails with the exact text seen live', beforeFull.code !== 0 && /unable to create temporary object directory/.test(beforeFull.said) && /remote unpack failed: unable to start object transaction/.test(beforeFull.said) && /failed to push some refs to 'file:\/\/.*mirrors\/sample\.git'/.test(beforeFull.said), beforeFull.said);
a = await start('session-a'); // A restart writes the settings again, for a session that already existed.
const after = await a(push);
ok('after a restart: the same push works', after.code === 0 && after.said.includes(`refs/heads/${BRANCH}:refs/heads/${BRANCH}`), after.said);
const afterFull = await a(full);
ok('after a restart: the full clone pushes too', afterFull.code === 0, afterFull.said);
const outbox = outboxOf(data, 'session-a', 'sample');
const tip = () => git(join(data, 'sandboxes', 'session-a', 'repo'), 'rev-parse', BRANCH);
ok('the commit is in the outbox', readFileSync(join(outbox, 'refs/heads', BRANCH), 'utf8').trim() === tip());
ok('the mirror did not get the branch', !git(join(data, 'mirrors/sample.git'), 'for-each-ref', `refs/heads/${BRANCH}`));
const again = await a(push);
ok('a second push says up to date, the way Mastra reads it', again.code === 0 && again.said.split('\n').some(line => line.startsWith('=\t') && line.split('\t')[1]?.startsWith(`refs/heads/${BRANCH}:`)), again.said);
const later = await a(`cd repo && git fetch origin && git config remote.origin.url && git remote get-url origin && git remote get-url --push origin && git status -sb`);
ok('later fetch still reads the mirror, and origin is unchanged', later.code === 0 && later.said.startsWith(`${localCloneUrl('sample')}\nfile://${realpathSync(join(data, 'mirrors/sample.git'))}\nfile://${realpathSync(outbox)}\n`), later.said);
const small = execFileSync('/usr/bin/find', [join(outbox, 'objects'), '-type', 'f']).toString().split('\n').filter(Boolean).length;
ok('the push sent new commits only', small <= 8, small);

// 2. Who may write where.
const b = await start('session-b');
const mirrorPath = join(data, 'mirrors/sample.git');
for (const [name, session, command] of [
  ["another session cannot write this session's outbox", b, `touch ${outbox}/x`],
  ["another session cannot move this session's branch", b, `echo 0000000000000000000000000000000000000000 > ${outbox}/refs/heads/${BRANCH}`],
  ["another session cannot push into this session's outbox", b, `git clone -q -- ${localCloneUrl('sample')} r && cd r && git checkout -qb y && git push file://${outbox} y`],
  ["another session cannot read this session's outbox", b, `cat ${outbox}/refs/heads/${BRANCH}`],
  ['another session cannot write the mirror', b, `touch ${mirrorPath}/x`],
  ['the session cannot write the mirror', a, `touch ${mirrorPath}/x || touch ${mirrorPath}/objects/x`],
  ['the session cannot push to the mirror by its path', a, `cd repo && git push file://${mirrorPath} ${BRANCH}`],
  ["the session cannot change its outbox's settings", a, `echo x >> ${outbox}/config`],
  ['the session cannot add a hook to its outbox', a, `echo x > ${outbox}/hooks/pre-receive`],
  ["the session cannot change where its outbox borrows history", a, `echo /x > ${outbox}/objects/info/alternates`],
  ['the session cannot write the store the server publishes from', a, `mkdir -p ${data}/publish/x`],
] as const) {
  const result = await session(command);
  ok(name, result.code !== 0, result.said);
}

// 3. The host side.
const publisher = new Publisher({ data, remote: () => hub, gh });
const there = () => { try { return execFileSync('/usr/bin/git', ['--git-dir', hub, 'rev-parse', '-q', '--verify', `refs/heads/${BRANCH}`], { encoding: 'utf8', stdio: 'pipe' }).trim(); } catch { return ''; } };
const posts = () => readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('api --method POST ')).length;
const sample = projects()[0]!;
let count = 0;
// The page sends the label of the choice as it is, and Mastra hands it to the tool unchanged. So the bare label is
// what `resume` really holds. "User answered: Allow once" is what the built-in `ask_user` tells the model afterwards,
// so here it must not count.
const ask = async (title: string, body?: string) => {
  const key = `k${++count}`;
  let question = '';
  await publisher.ask({ key, sessionId: 'session-a', project: sample, branch: BRANCH, title, body, suspend: async (payload: any) => { question = payload.question; } });
  return { question, answer: (resume: unknown) => publisher.ask({ key, sessionId: 'session-a', project: sample, branch: BRANCH, title, body, resume }) };
};
const request = (title = 'Add one') => ({ github: 'made-up/sample', branch: BRANCH, base: 'main', title });
const nothing = () => !there() && posts() === 0;

const first = await ask('Add one');
ok('the question shows repository, PUBLIC, branch, base, commit, files, lines, names and title',
  ['made-up/sample', 'PUBLIC', BRANCH, 'into main', tip().slice(0, 12), '1 file, +1 −0 lines', 'one.txt', 'Title ➜ Add one', 'No description', 'draft'].every(part => first.question.includes(part)), first.question);
ok('no warning where nothing looks like a key', !/LOOK FIRST/.test(first.question), first.question);
const token = 'ghp_' + 'aB3'.repeat(12);
ok('a key in the title is pointed out', /LOOK FIRST: something/.test((await ask(`Use ${token}`)).question));
ok('a key in the description is pointed out', /LOOK FIRST: something/.test((await ask('Add one', `Use ${token}`)).question));
writeFileSync(kind, 'PRIVATE');
ok('a private repository is not called public', !/PUBLIC/.test((await ask('Add one')).question));
writeFileSync(kind, 'PUBLIC');

const wordy = await ask('Add one', 'Closes nothing.\nSee ➜ rm\u202e');
ok('the question shows the description and the commit messages', /Description ➜ Closes nothing\. ⏎ See ➜ rm⟦U\+202E⟧$/.test(wordy.question) && /Commit messages ➜ \S/.test(wordy.question), wordy.question);
await wordy.answer(ALLOW);
await fails('a description the owner did not see is refused', () => publisher.publish({ ...request(), body: 'Something else' }), /description is not the one/);
await wordy.answer(ALLOW);
await fails('and it cannot be tried again', () => publisher.publish({ ...request(), body: 'Closes nothing.\nSee ➜ rm\u202e' }), /owner has not allowed/);
await fails('a description too long to show is refused', () => ask('Add one', 'x'.repeat(3001)), /longer than 3000/);

await fails('no answer: nothing is published', () => publisher.publish(request()), /owner has not allowed/);
ok('no answer: GitHub got nothing', nothing());
renameSync(outbox, outbox + '.aside');
const denied: any = await first.answer('Deny').catch(() => undefined);
renameSync(outbox + '.aside', outbox);
ok('Deny needs no outbox and consumes the question', denied?.allowed === false && (await first.answer(ALLOW))?.allowed === false);
ok('Deny is not Allow', denied?.allowed === false);
await fails('Deny: nothing is published', () => publisher.publish(request()), /owner has not allowed/);
for (const claim of ['User answered: Allow once', 'allow once', 'Allow', true, { action: 'approved' }, { approved: true }, ['Allow once'], '']) {
  const result: any = await (await ask('Add one')).answer(claim);
  if (result.allowed !== false) ok(`an answer of ${JSON.stringify(claim)} is not Allow`, false);
}
await fails("an agent's claim is not approval", () => publisher.publish(request()), /owner has not allowed/);
const lost: any = await publisher.ask({ key: 'never-asked', sessionId: 'session-a', project: sample, branch: BRANCH, title: 'Add one', resume: ALLOW });
ok('Allow for a question this server never asked is not used', lost.allowed === false);
ok('so far GitHub got nothing', nothing());

// The branch moves between the question and the answer.
const askedSession = { key: 'session-check', sessionId: 'session-a', project: sample, branch: BRANCH, title: 'Add one' };
await publisher.ask({ ...askedSession, suspend: async () => {} });
const wrongSession = await publisher.ask({ ...askedSession, sessionId: 'session-b', resume: ALLOW });
ok('an Allow from a different session cannot approve this question', wrongSession?.allowed === false);
await fails('the mismatched answer publishes nothing', () => publisher.publish(request()), /owner has not allowed/);

const moved = await ask('Add one');
const two = await a(`cd repo && echo two > two.txt && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm two && git push -q origin ${BRANCH}`);
ok('the session pushes a second commit', two.code === 0, two.said);
const stale: any = await moved.answer(ALLOW);
ok('moved before the answer: Allow is not used', stale.allowed === false && /moved/.test(stale.message), stale);
await fails('moved before the answer: nothing is published', () => publisher.publish(request()), /owner has not allowed/);

// The branch moves between the answer and the publishing.
const fresh = await ask('Add one');
ok('an email address that is not Mastra Code\'s is pointed out', /LOOK FIRST: the commits show an email address .*“t@example\.invalid”\./.test(fresh.question.split('The agent wrote the rest.')[0]!), fresh.question);
ok('Allow is taken', ((await fresh.answer(ALLOW)) as any).allowed === true);
await a(`cd repo && echo three > three.txt && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm three && git push -q origin ${BRANCH}`);
await fails('moved after the answer: nothing is published', () => publisher.publish(request()), /moved after/);
await fails('and that answer cannot be used again', () => publisher.publish(request()), /owner has not allowed/);

await (await ask('Add one')).answer(ALLOW);
await fails('another title than the owner saw: nothing is published', () => publisher.publish(request('Other title')), /not the one the owner saw/);
await (await ask('Add one')).answer(ALLOW);
await fails('another base than the owner saw: nothing is published', () => publisher.publish({ ...request(), base: 'other' }), /not the one the owner saw/);
await (await ask('Add one')).answer(ALLOW);
const clock = Date.now;
Date.now = () => clock() + 11 * 60_000;
await fails('an answer older than ten minutes: nothing is published', () => publisher.publish(request()), /older than ten minutes/);
Date.now = clock;
await (await ask('Add one')).answer(ALLOW);
const trustedStore = join(data, 'publish/sample.git');
renameSync(trustedStore, trustedStore + '.aside');
try {
  await fails('a missing validated copy fails closed instead of reading new objects on Allow', () => publisher.publish(request()), /Command failed|not a git repository/);
} finally {
  renameSync(trustedStore + '.aside', trustedStore);
}
await fails('loss of the validated copy consumes the Allow', () => publisher.publish(request()), /owner has not allowed/);
ok('still GitHub got nothing', nothing());

// A hostile outbox. The lock stops a session from writing these, so the test writes them itself.
const honest = readFileSync(join(outbox, 'config'), 'utf8');
writeFileSync(join(outbox, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tfsmonitor = touch ${marker}\n\thooksPath = ${outbox}/hooks\n\tsshCommand = touch ${marker}\n\tpager = touch ${marker}\n[uploadpack]\n\tpackObjectsHook = touch ${marker}\n[alias]\n\tcat-file = !touch ${marker}\n[diff]\n\texternal = touch ${marker}\n`);
for (const hook of ['pre-push', 'pre-receive', 'post-update', 'update', 'post-receive', 'reference-transaction', 'fsmonitor-watchman']) {
  writeFileSync(join(outbox, 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
}
const hostile = await ask('Add one');
ok('hostile settings and hooks: the question is still made', hostile.question.includes('3 files'), hostile.question);
ok('hostile settings and hooks: nothing of the outbox ran', !existsSync(marker));

const alternates = join(outbox, 'objects/info/alternates');
const lent = readFileSync(alternates, 'utf8');
writeFileSync(alternates, `${project}/.git/objects\n`);
await fails('an outbox that borrows history from elsewhere is refused', () => ask('Add one'), /unexpected place/);
writeFileSync(alternates, lent);
const ref = join(outbox, 'refs/heads', BRANCH);
renameSync(ref, `${ref}.kept`);
symlinkSync(join(mirrorPath, 'refs/heads/main'), ref);
await fails('a branch that is a link is refused', () => ask('Add one'), /link/);
rmSync(ref); renameSync(`${ref}.kept`, ref);
symlinkSync('/etc/hosts', join(outbox, 'objects/link'));
await fails('a link among the objects is refused', () => ask('Add one'), /link/);
rmSync(join(outbox, 'objects/link'));
writeFileSync(`${ref}.kept`, 'ref: refs/heads/main\n');
renameSync(ref, `${ref}.real`); renameSync(`${ref}.kept`, ref);
await fails('a branch that points at another branch is refused', () => ask('Add one'), /other than a commit/);
rmSync(ref); renameSync(`${ref}.real`, ref);
for (const name of ['-x', '--force', '+x', 'a..b', 'x.lock', 'main', 'master', 'HEAD', 'refs/heads/x', 'a b', 'x;touch y', 'x\ny', 'x:y', 'a//b', '.x', 'x/', 'x~1', 'x^', 'a@{1}', 'x*', '']) {
  try {
    branchName(name);
    ok(`the branch name ${JSON.stringify(name)} is refused`, false);
  } catch {}
}
ok('odd branch names are refused, plain ones pass', branchName('factory/test') === 'factory/test' && branchName('user/check-c799793e') !== '');
await fails('the base branch is never published to', () => publisher.ask({ key: 'base', sessionId: 'session-a', project: { ...sample, base: BRANCH }, branch: BRANCH, title: 'x', suspend: async () => {} }), /base branch|not a valid|does not build|rev-parse|Command failed/);
ok('after all refusals GitHub got nothing', nothing());

// GitHub already has the branch with other commits.
execFileSync('/usr/bin/git', ['--git-dir', hub, 'update-ref', `refs/heads/${BRANCH}`, execFileSync('/usr/bin/git', ['--git-dir', hub, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', 'commit-tree', '-m', 'other', 'main^{tree}'], { encoding: 'utf8' }).trim()]);
const other = there();
await (await ask('Add one')).answer(ALLOW);
await fails('a branch on GitHub with other commits is refused, not forced', () => publisher.publish(request()), /other commits/);
ok('that branch on GitHub is untouched', there() === other && posts() === 0);
execFileSync('/usr/bin/git', ['--git-dir', hub, 'update-ref', '-d', `refs/heads/${BRANCH}`]);

// Allow, through the plug-in as Mastra calls it. The hostile settings and hooks are still in the outbox.
const engine = new SweFactory({ data, folders: projects(), publisher });
const sessionRow = { id: 'session-a', sessionId: 'chat-1', orgId: 'o', projectRepositoryId: 'pr', branch: BRANCH, baseBranch: 'main' };
const control = {
  sessions: { getBySessionId: async (id: string) => (id === 'chat-1' ? sessionRow : null) },
  projectRepositories: { get: async () => ({ id: 'pr', repositoryId: 'r', connectionId: 'c' }) },
  connections: { get: async () => ({ id: 'c', factoryProjectId: 'p' }) },
  repositories: { get: async () => ({ id: 'r', externalId: 'sample', slug: 'this-mac/sample', defaultBranch: 'main' }) },
  sessionRepositories: {
    listBySession: async () => [{ projectRepositoryId: 'pr', changeRequestId: '7' }],
    upsert: async () => {},
  },
};
engine.routes({ storage: { sourceControl: control } } as never);
const tool: any = engine.tools().pull_request_ask_owner;
let shownByTool: any;
const context = (resumeData?: unknown) => ({
  requestContext: new Map([['controller', { sessionId: 'chat-1' }]]),
  agent: { toolCallId: 'call-1', resumeData, suspend: async (payload: unknown) => { shownByTool = payload; } },
});
await tool.execute({ title: 'Add one' }, context());
ok('the tool stops with a question and the two choices', shownByTool?.question?.includes(tip().slice(0, 12)) && shownByTool.options.map((o: any) => o.label).join() === 'Allow once,Deny', shownByTool);
const answer = await tool.execute({ title: 'Add one' }, context(ALLOW));
ok("the tool takes the owner's Allow", answer?.allowed === true && answer.commit === tip(), answer);
// A deliberately slow receiver. An unrelated timer must run while Git is still waiting.
const receiving = join(T, 'receiving'), finished = join(T, 'finished');
const receive = join(hub, 'hooks', 'pre-receive');
mkdirSync(join(hub, 'hooks'), {recursive:true});
writeFileSync(receive, `#!/bin/sh
cat >/dev/null
touch "${receiving}"
sleep 0.25
touch "${finished}"
`, { mode: 0o755 });
let responsive = false;
const ping = setInterval(() => { if (existsSync(receiving) && !existsSync(finished)) responsive = true; }, 10);
const separate = await ask('Add one');
const publishing = engine.versionControl.createPullRequest({ sourceId: 'made-up/sample', title: 'Add one', baseBranch: 'main', headBranch: BRANCH, draft: false } as never);
await fails('a concurrent call cannot reuse an Allow', () => publisher.publish(request()), /owner has not allowed/);
await separate.answer(ALLOW);
const [created, follow]: any = await Promise.all([publishing, publisher.publish(request())]);
ok('two separately approved requests on the same branch share one draft in order', follow.number === 7 && posts() === 1);
clearInterval(ping);
ok('the server responds while a Git remote waits', responsive && existsSync(finished));
rmSync(receive);
ok('Allow publishes exactly that commit', there() === tip(), there());
ok('and opens one draft pull request', posts() === 1 && /-F draft=true/.test(readFileSync(calls, 'utf8')) && created.draft === true && created.headSha === tip() && created.id === '7', created);
ok('GitHub got that one branch and nothing else', execFileSync('/usr/bin/git', ['--git-dir', hub, 'for-each-ref', '--format=%(refname)'], { encoding: 'utf8' }).trim() === `refs/heads/${BRANCH}\nrefs/heads/main`, 'other branches');
ok('main on GitHub is unchanged', execFileSync('/usr/bin/git', ['--git-dir', hub, 'rev-parse', 'main'], { encoding: 'utf8' }).trim() === git(project, 'rev-parse', 'main'));
await fails('the same Allow does not publish twice', () => engine.versionControl.createPullRequest({ sourceId: 'made-up/sample', title: 'Add one', baseBranch: 'main', headBranch: BRANCH } as never), /owner has not allowed/);
ok('still one pull request', posts() === 1);
ok('nothing of the hostile outbox ran on the host', !existsSync(marker));
for (const name of ['mergePullRequest', 'closePullRequest', 'updatePullRequest'] as const) {
  await fails(`${name} stays refused`, () => (engine.versionControl as any)[name]({}), /draft pull requests only/);
}
const callsBeforeNote = readFileSync(calls, 'utf8');
const localNote = await engine.versionControl.createComment({ sourceId: 'made-up/sample', pullRequestId: '7', body: 'Handoff summary.' } as never);
ok('comments are stored locally without a GitHub write', localNote.author === 'factory-handoff (this Mac)' && localNote.body === 'Handoff summary.' && readFileSync(calls, 'utf8') === callsBeforeNote);
await tool.execute({ title: 'Add one' }, { requestContext: new Map([['controller', { sessionId: 'chat-1' }]]), agent: { toolCallId: 'call-2' } }).catch(() => undefined);
await fails('a tool call that could not ask the owner allows nothing', () => engine.versionControl.createPullRequest({ sourceId: 'made-up/sample', title: 'Add one', baseBranch: 'main', headBranch: BRANCH } as never), /owner has not allowed/);

// More work on a branch whose pull request is open. The outbox gets its own settings back first, so that the session can push.
writeFileSync(join(outbox, 'config'), honest);
rmSync(join(outbox, 'hooks'), { recursive: true });
mkdirSync(join(outbox, 'hooks'));
const four = await a(`cd repo && echo four > four.txt && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm four && git push -q origin ${BRANCH}`);
ok('the session pushes a commit after the pull request was opened', four.code === 0 && there() !== tip(), four.said);
const requestContext = new RequestContext();
requestContext.set('user', { id: 'u', organizationId: 'o', workosId: 'u' } as never);
requestContext.set('controller', { sessionId: 'chat-1', getState: () => ({}) } as never);
const tools: any = await createSourceControlTools({ requestContext, audit: {} as never,
  providers: [{ id: 'swe-factory', storage: control as never, versionControl: engine.versionControl }] });
const handOff = (headSha = tip()) => tools.source_control_hand_off_change_request.execute({
  title: 'Add one', summary: 'Updated the branch after review.', headSha,
});
const originalHead = there();
let openId = '7';
const remotePR = mock.method(engine.versionControl, 'getPullRequest', async () =>
  ({ ...created, id: openId, headRepositoryExternalId: 'sample', headSha: there() }));
try {
  await fails('handoff cannot publish an unapproved update', () => handOff(), /owner has not allowed/);
  await (await ask('Add one')).answer(ALLOW);
  await fails('handoff cannot spend an Allow on a different commit', () => handOff('f'.repeat(40)), /commit/);
  sessionRow.id = 'session-b';
  await fails("handoff cannot spend another session's Allow", () => handOff(), /session/);
  sessionRow.id = 'session-a';
  openId = '8';
  await fails('handoff stops if the open PR no longer matches', () => handOff(), /pull request changed/);
  openId = '7';
  ok('refused handoffs leave the published head alone', there() === originalHead && posts() === 1);
  await (await ask('Add one')).answer(ALLOW);
  const second = await handOff();
  ok('native handoff publishes the approved outbox commit and comments on the same PR',
    second.handedOff === 'commented' && second.changeRequestId === '7' && second.headSha === tip() && there() === tip() && posts() === 1, second);
  await fails('the handoff used the Allow exactly once', () => publisher.publish(request()), /owner has not allowed/);
  const beforeNote = readFileSync(calls, 'utf8');
  ok('a handoff at the published head only comments locally', (await handOff()).handedOff === 'commented' &&
    readFileSync(calls, 'utf8') === beforeNote);
} finally { remotePR.mock.restore(); }
ok('it asked GitHub for the pull request of that very branch', readFileSync(calls, 'utf8').includes(`api --method GET repos/made-up/sample/pulls -f state=open -f head=made-up:${BRANCH} -f base=main\n`));

// The open pull request gets the title and description the owner allowed, and nothing the owner did not see.
const patches = () => readFileSync(calls, 'utf8').split('\n').filter(line => line.startsWith('api --method PATCH '));
const republish = async (title: string, body?: string): Promise<any> => {
  const asking = await ask(title, body);
  await asking.answer(ALLOW);
  const result = await engine.versionControl.createPullRequest({ sourceId: 'made-up/sample', title, body, baseBranch: 'main', headBranch: BRANCH } as never);
  return { ...result, question: asking.question };
};
ok('nothing is changed on GitHub while title and description are the same', patches().length === 0, patches());
const told = await republish('Add four', 'Four files now.');
ok('publishing again updates the title and description of the open pull request', patches().join() === 'api --method PATCH repos/made-up/sample/pulls/7 -f title=Add four -f body=Four files now.' && told.title === 'Add four' && told.body === 'Four files now.' && told.headSha === tip() && posts() === 1, { told, patches: patches() });
ok('the question says that an open pull request gets them', /already has an open pull request, that one gets the commit, the title and the description/.test(told.question.split('The agent wrote the rest.')[0]!), told.question);
const silent = await republish('Add four');
ok('without a description the old one stays, and the question does not promise a change', silent.body === 'Four files now.' && patches().length === 1 && !/and the description/.test(silent.question), silent);
await (await ask('Add four', 'Seen.')).answer(ALLOW);
await fails('a description the owner did not see does not reach the open pull request', () => publisher.publish({ ...request('Add four'), body: 'Not seen.' }), /description is not the one/);
ok('and GitHub keeps the old one', patches().length === 1 && readFileSync(described, 'utf8') === 'Four files now.');
writeFileSync(stuck, '');
const kept = await republish('Add four', 'Never arrives.');
rmSync(stuck);
ok('when GitHub refuses the change, the pull request comes back with its old description', kept.id === '7' && kept.body === 'Four files now.' && kept.headSha === tip() && patches().length === 2, kept);

// What looks like a key is pointed out before the agent's own words. This branch is only asked about, never published.
for (const [name, change, want] of [
  ['a key in a file is pointed out', `git checkout -qb factory/keys && echo ${token} > notes.txt`, /LOOK FIRST: something in it looks like a KEY/],
  ['a key that a later commit took out again is pointed out', 'rm notes.txt && echo x > fine.txt', /LOOK FIRST: something in it looks like a KEY/],
  ['a kind of file that can hold keys is pointed out', 'echo x > server.pem', /LOOK FIRST: “server\.pem” is a kind of file/],
] as const) {
  const saved = await a(`cd repo && ${change} && git add -A && git -c user.name=T -c user.email=t@example.invalid commit -qm keys && git push -q origin factory/keys`);
  let question = '';
  await publisher.ask({ key: name, sessionId: 'session-a', project: sample, branch: 'factory/keys', title: 'Add keys', suspend: async (payload: any) => { question = payload.question; } });
  ok(name, saved.code === 0 && want.test(question.split('The agent wrote the rest.')[0]!), saved.said + question);
}
ok('at the end: one pull request, one branch, no hostile code', posts() === 1 && there() === tip() && !existsSync(marker));

// The approval selector must follow the same session environment and base as the native push tool.
const extraMirror = join(data, 'mirrors/extra.git');
cpSync(mirrorPath, extraMirror, { recursive: true });
git(extraMirror, 'update-ref', 'refs/heads/release', git(extraMirror, 'rev-parse', 'main'));
const extraOutbox = outboxOf(data, 'session-multi', 'extra');
cpSync(outbox, extraOutbox, { recursive: true });
writeFileSync(join(extraOutbox, 'objects/info/alternates'), join(extraMirror, 'objects') + '\n');
const multi = new SweFactory({ data, publisher, folders: [...projects(), { name: 'extra', path: project, github: 'made-up/extra', base: 'unselected' }] });
const links = ['sample', 'extra'].map((name, position) => ({ id: name, repositoryId: name, connectionId: 'c',
  inEnvironment: true, position, branch: name === 'extra' ? 'release' : 'main', createdAt: new Date() }));
const connection = { id: 'c', integrationId: 'swe-factory' };
multi.routes({ storage: { sourceControl: {
  integrationId: 'swe-factory', connections: { list: async () => [connection], get: async () => connection },
  sessions: { getBySessionId: async () => ({ id: 'session-multi', sessionId: 'chat-multi', orgId: 'o', factoryProjectId: 'f', projectRepositoryId: 'sample', branch: BRANCH, baseBranch: 'main' }) },
  projectRepositories: { get: async ({ id }: any) => links.find(link => link.id === id), listByProject: async () => links },
  repositories: { get: async ({ id }: any) => ({ id, externalId: id, slug: `this-mac/${id}` }) },
} } } as never);
const multiTool: any = multi.tools().pull_request_ask_owner;
for (const both of [false, true]) {
  if (both) cpSync(outbox, outboxOf(data, 'session-multi', 'sample'), { recursive: true });
  let question = '';
  const ctx = (resumeData?: unknown) => ({ requestContext: new Map([['controller', { sessionId: 'chat-multi' }]]),
    agent: { toolCallId: `multi-${both}`, resumeData, suspend: async (payload: any) => { question = payload.question; } } });
  const input = { repository: 'THIS-MAC/EXTRA', title: 'Publish extra' };
  await multiTool.execute(input, ctx());
  const allowed = await multiTool.execute(input, ctx(ALLOW));
  ok(`secondary repository approval works with ${both ? 'both outboxes' : 'only its own outbox'}`, allowed.allowed &&
    allowed.commit === tip() && question.includes('made-up/extra') && question.includes('release'), { allowed, question });
}
await fails('approval refuses a repository outside this session environment', () => multiTool.execute({ repository: 'this-mac/stranger', title: 'No' }, {
  requestContext: new Map([['controller', { sessionId: 'chat-multi' }]]), agent: { toolCallId: 'stranger' },
}), /not in this session/);
ok('secondary approval does not publish anything', posts() === 1 && !existsSync(marker));

console.log(bad ? `${bad} FAILED` : 'ALL PASSED', T);
process.exit(bad ? 1 : 0);
