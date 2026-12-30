/** Checks what "Always allow" may cover. All made up: a local folder stands in for GitHub, and a script for `gh`. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outgoing } from './mastra/outgoing.js';

// The temporary folder, by its real path: on a Mac the usual name is a link, and some checks compare paths.
const S = realpathSync(tmpdir()) + '/';
const root = mkdtempSync(S + 'made-up-always-'), path = join(root, 'project'), remote = join(root, 'remote'), data = join(root, 'data');
const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', path, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();
const save = (name: string, text: string, message = 'change') => (mkdirSync(join(path, name, '..'), { recursive: true }), writeFileSync(join(path, name), text), git('add', '-Af'), git('commit', '-qm', message));
for (const folder of [path, data]) mkdirSync(folder);
execFileSync('/usr/bin/git', ['init', '-q', '--bare', '-b', 'main', remote]);
git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Made Up'); git('config', 'user.email', 'made@up.invalid'); git('remote', 'add', 'origin', remote);
save('a.txt', 'one\n'); git('push', '-q', 'origin', 'main'); git('checkout', '-qb', 'factory/linear-card-1'); save('b.txt', 'two\n');
const gh = join(root, 'gh');
writeFileSync(gh, `#!/bin/sh\necho '{"visibility":"PUBLIC","defaultBranchRef":{"name":"main"}}'\n`, { mode: 0o755 });
const body = join(root, 'body.md'), leak = join(root, 'leak.md');
const token = 'ghp_' + 'aB3'.repeat(12);
writeFileSync(body, 'What it does, with `code`.\n'); writeFileSync(leak, `Use ${token}\n`);
const where = { cwd: path, folders: [path], data, source: data };
let failed = 0, rows = 0;
const row = async (command: string, want: string | undefined, look = false) => {
  const got = await outgoing(command, where, { gh, github: url => (url === remote ? 'made-up/repo' : url.includes('other') ? 'other/repo' : undefined) });
  const is = got === 'alone' ? undefined : got.routine && `${got.routine.kind} ${got.routine.repository}`, warns = got !== 'alone' && /LOOK FIRST/.test(got.facts);
  rows++;
  if (is !== want || warns !== look) failed++, console.log('FAIL', command.slice(0, 200), '=>', is, warns, got === 'alone' ? got : got.facts.slice(0, 300));
};
const push = 'push made-up/repo', draft = 'draft made-up/repo', D = 'gh pr create --draft --base main --head factory/linear-card-1 --title x';
// Option-looking text is still the title or body. Improving a preview must not broaden the standing answer.
await row('gh pr create --draft --title -Rother/repo --body y', draft);
await row('gh pr create --draft --title x --body -Rother/repo', draft);
await row('gh pr create --title x --body -docs', undefined);
await row('gh -R other/repo pr create --draft -t x -b y', undefined);
await Promise.all([
  ...['git push -u origin factory/linear-card-1', 'git push', 'git push origin HEAD', 'git push origin factory/linear-card-1:factory/linear-card-1', 'git push origin factory/linear-card-1 2>&1 | tail -5', `cd ${path} && git push -u origin factory/linear-card-1`, `git -C ${path} push origin factory/linear-card-1`, 'git push && echo done', 'git push 2>/dev/null', 'B=factory/linear-card-1; git push origin $B'].map(command => row(command, push)),
  ...['git push --force origin factory/linear-card-1', 'git push --force-with-lease', 'git push origin +factory/linear-card-1', 'git push origin :factory/linear-card-1', 'git push origin --delete factory/linear-card-1', 'git push origin main', 'git push origin factory/linear-card-1:main', 'git push origin factory/linear-card-1:develop', 'git push origin main:factory/linear-card-1', 'git push origin factory/linear-card-1:factory/linear-card-2', 'git push --tags', 'git push --all', 'git push origin factory/linear-card-1 main', `git push ${join(root, 'elsewhere')} factory/linear-card-1`,
    'git push; cat .env', 'git push; cat a.txt', 'git push | grep x', 'git push && git log', 'echo $(id); git push', 'echo $HOME && git push', 'git push > log.txt', 'git commit -am x && git push', 'PATH=/x; git push', 'export GIT_SSH_COMMAND=x; git push', 'GIT_SSH_COMMAND=x git push', 'git push < a.txt', 'git push &> a.txt', 'git push | tail /etc/passwd', 'git push; sleep 5', 'cat a.txt | git push'].map(command => row(command, undefined)),
  // A redirect counts the same wherever it stands: only one to /dev/null leaves the standing answer.
  ...['2>/dev/null git push', 'git >/dev/null push origin factory/linear-card-1'].map(command => row(command, push)), row(`2>/dev/null ${D} --body y`, draft),
  ...['>log.txt git push', 'git >log.txt push', '<.env git push', 'git push <&3', '>| log.txt git push', '&>>log.txt git push', '2>/dev/null >log.txt git push', '2>/dev/null git push origin main', 'git 2>/dev/null push --force', '>"$F" git push', '2>/dev/null cat .env; git push', `>log.txt ${D} --body y`].map(command => row(command, undefined)),
  // Nor does it hold for a command that another shell reads in another way: in bash `>!` writes a file `!`.
  ...['git push 2>! /dev/null', 'git push >>! /dev/null origin HEAD', '&>| /dev/null git push'].map(command => row(command, undefined)),
  // The folder of the push must be certain: this one runs in the folder of the chat, whatever branch that is on.
  ...[`(cd ${path}); git push`, `cd ${path} | cat; git push`, `cd ${path} & git push`, `true || cd ${path}; git push`, `(cd ${path}) && ${D} --body y`].map(command => row(command, undefined)),
  row(`${D} --body-file ${body}`, draft), row(`${D} --body hello --repo made-up/repo`, draft), row(`gh pr create -d -t x -b y`, draft), row(`${D} --body-file=${body} 2>&1 | tail -3`, draft), row(`${D} --body y -R other/repo`, 'draft other/repo'),
  ...['gh pr create --base main --head factory/linear-card-1 --title x --body y', 'gh pr create --title -d --body y --head factory/linear-card-1', 'gh pr create --draft --head main --title x --body y', 'gh pr create --draft --head someone:factory/linear-card-1 --title x --body y', `${D} --body y --reviewer someone`, `${D} --body y --web`, `${D} --body "$(cat ${body})"`, `${D} --body "$(id)"`, `${D} --body "$TOKEN"`, `${D} --body-file ${join(root, 'none')}`, `${D} --body-file -`, `${D} --body y --title z`, `${D} --body y && gh pr merge 1`, `${D} --body y; gh pr ready 1`,
    'gh pr merge 5', 'gh pr ready 5', 'gh pr comment 5 --body hi', 'gh pr edit 5 --title x', 'gh pr close 5', 'gh release create v1', 'gh api -X POST repos/made-up/repo/pulls', 'gh workflow run x', 'gh secret set X --body y', 'gh repo edit --visibility public'].map(command => row(command, undefined)),
  row(`${D} --body-file ${leak}`, undefined, true), row(`${D} --body ${token}`, undefined, true),
]);
// Something that looks like a key is asked, wherever it stands in what goes out.
const branch = async (name: string, change: () => void, want: string | undefined, look: boolean) => (git('checkout', '-q', 'main'), git('checkout', '-qb', `factory/linear-${name}`), change(), await row(`git push origin factory/linear-${name}`, want, look));
git('checkout', '-qb', 'factory/2026-01-01-job', 'main'); await row('git push origin factory/2026-01-01-job', undefined);
await branch('clean', () => save('c.ts', `const token = process.env.TOKEN;\nconst url = 'postgres://user:password@localhost:5432/x';\n`), push, false);
await branch('token', () => save('c.ts', `const x = '${token}';\n`), undefined, true);
await branch('gone-again', () => (save('c.ts', `const x = '${token}';\n`), save('c.ts', 'const x = 1;\n')), undefined, true);
await branch('message', () => save('c.ts', 'x\n', `use ${token}`), undefined, true);
await branch('pem', () => save('d.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n'), undefined, true);
await branch('env', () => save('.env', 'A=1\n'), undefined, true);
await branch('example', () => save('.env.example', 'A=\n'), push, false);
await branch('password', () => save('c.py', `password = "correct-horse-battery"\n`), undefined, true);
await branch('database', () => save('c.py', `DB = "postgres://admin:Sup3rSecret@db.example-host.net/x"\n`), undefined, true);
await branch('removes', () => (git('checkout', '-q', 'factory/linear-token'), git('checkout', '-qB', 'factory/linear-removes', 'main'), save('c.ts', 'fine\n')), push, false);
await branch('merge', () => {
  save('m.txt', 'mine\n'); git('checkout', '-qb', 'side', 'main'); save('m.txt', 'theirs\n'); git('checkout', '-q', 'factory/linear-merge');
  try { git('merge', '-q', 'side'); } catch {}
  save('m.txt', `both ${token}\n`, 'merge');
}, undefined, true);
console.log(`${rows} rows, ${failed} failed`);
process.exit(failed ? 1 : 0);
