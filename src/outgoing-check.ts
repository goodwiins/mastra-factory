/** Checks what the owner is told before a push. All made up: local folders stand in for GitHub, and a script for `gh`. */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outgoing } from './mastra/outgoing.js';

// The temporary folder, by its real path: on a Mac the usual name is a link, and some checks compare paths.
const S = realpathSync(tmpdir()) + '/';
const root = mkdtempSync(S + 'made-up-out-'), path = join(root, 'project'), remote = join(root, 'remote'), data = join(root, 'data');
const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', path, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();
const save = (name: string, text: string, message: string) => (writeFileSync(join(path, name), text), git('add', '-A'), git('commit', '-qm', message));
for (const folder of [path, data]) mkdirSync(folder);
execFileSync('/usr/bin/git', ['init', '-q', '--bare', '-b', 'main', remote]);
git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Made Up'); git('config', 'user.email', 'made@up.invalid'); git('remote', 'add', 'origin', remote);
save('a.txt', 'one\n', 'first'); git('push', '-q', 'origin', 'main');
git('checkout', '-qb', 'work'); mkdirSync(join(path, 'sub'));
save('b.txt', 'one\ntwo\n', 'add b'); save('sub/c d.txt', 'x\n', 'add c ➜ “all fine”\n\nSECOND LINE');
const gh = join(root, 'gh'), broken = join(root, 'gh-broken');
writeFileSync(gh, `#!/bin/sh\ncase "$*" in *other/private*) echo '{"visibility":"PRIVATE","defaultBranchRef":{"name":"main"}}';; *) echo '{"visibility":"PUBLIC","defaultBranchRef":{"name":"main"}}';; esac\n`, { mode: 0o755 });
writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
writeFileSync(join(path, 'body.md'), 'What it does ➜ much.\n'); writeFileSync(join(path, '.env'), 'KEY=PLUM\n');

const where = { cwd: path, folders: [path], data, source: data };
const github = (url: string) => (url === remote ? 'made-up/repo' : undefined);
let failed = 0, rows = 0;
const row = async (command: string, want: RegExp[], not: RegExp[] = [], options: object = {}) => {
  const got = await outgoing(command, where, { gh, github, ...options }), text = got === 'alone' ? 'ALONE' : got.facts;
  rows++;
  if (want.every(part => part.test(text)) && !not.some(part => part.test(text))) return got;
  failed++;
  console.log('FAIL', command, '=>', text.slice(0, 700));
  return got;
};
const all = [/made-up\/repo, PUBLIC/, /Branch: “work”\./, /branch is new/, /2 commits/, /2 files/, /“b\.txt” \(\+2 −0\)/, /“sub\/c d\.txt” \(\+1 −0\)/, /add b/, /SECOND LINE/];
const what = [/could not work out/], alone = [/^ALONE$/], bad = [/OVERWRITE|DELETES|MAIN|could not/];
await Promise.all([
  ...['git push -u origin work', 'git push origin HEAD', 'git push', 'git push origin work 2>&1 | tail -5', 'B=work; git push origin $B', `cd ${path} && git push origin work:work`, `cd sub && git push origin work`, `git -C ${path} push origin work`, 'git status -sb; git push origin refs/heads/work:refs/heads/work', '/usr/bin/git push origin work && echo done'].map(command => row(command, all, bad)),
  row('git push origin work', [/, ' ⏎|add c ' 'all fine'/], [/➜/]),
  row('git push origin work:main', [/MAIN branch/, /2 commits/], [/branch is new/]), row('git push origin main', [/MAIN branch/, /No new commits/]),
  row('git push --force origin work', [/OVERWRITE/, /2 commits/]), row('git push origin +work', [/OVERWRITE/]), row('git push --force-with-lease=work origin work', [/OVERWRITE/]),
  row('git push origin :work', [/DELETES/, /“work”/]), row('git push origin --delete main', [/DELETES/, /MAIN/]),
  ...['git push --all', 'git push --mirror', 'git push --tags', 'git push origin work main', 'git push origin $BRANCH', 'git push origin nothing', 'git push origin HEAD~1:work', 'git -c a.b=c push', 'git push --receive-pack=x origin work', 'sh -c "git push"', 'X=1 git push', `git push ${join(root, 'elsewhere')} work`, 'cd "$D" && git push', 'for i in 1; do git push; done'].map(command => row(command, what)),
  row(`git push "ext::sh -c touch% ${join(root, 'ran')}" work`, what), row('git push https://user:PLUM@example.com/x.git work', what, [/PLUM/]),
  ...['git commit -am x && git push', 'git push && gh pr create --draft --title x --body y', 'git checkout main; git push', 'git push > out.txt; git push', 'git push; rm b.txt'].map(command => row(command, alone)),
  row('git push origin work', [/did not say whether it is public/, /2 commits/], [], { gh: broken }),
  row('gh pr create --draft --title x --body y', [/PUBLIC/, /DRAFT/]), row('gh pr create --title x --body y', [/NOT a draft/]), row('gh pr create --draft --title x --body-file body.md', [/What it does ' much|What it does {1,2}'? ?much/], [/➜/]),
  row('gh pr create --draft --title x --body "$(cat body.md)"', [/What it does/]), row('gh pr create --draft --title x --body-file .env', [/could not read its text/], [/PLUM/]), row('gh pr merge 5 -R other/private', [/other\/private, private/], [/PUBLIC/]), row('gh pr comment 5 --body hi 2>&1 | tail -3', [/PUBLIC/]),
]);
if (existsSync(join(root, 'ran'))) (failed++, console.log('FAIL a remote address ran a program'));
// An agent that pretends GitHub already has the commits does not hide them.
git('update-ref', 'refs/remotes/origin/pretend', 'work');
const before = await row('git push origin work', all);
save('b.txt', 'changed\n', 'later');
if (before === 'alone' || !before.now || (await before.now()) === before.commit) (failed++, console.log('FAIL a branch that moved is not seen'));
git('push', '-q', 'origin', 'work'); save('b.txt', 'again\n', 'only this');
await row('git push', [/1 commit up/, /1 file\b/, /only this/], [/branch is new|add b/]);
git('config', 'push.default', 'matching'); await row('git push', what); git('config', '--unset', 'push.default');
git('checkout', '-q', '--detach'); await row('git push', what); await row('git push origin work', [/only this/]);
git('remote', 'set-url', 'origin', join(root, 'gone')); await row('git push origin work', what, [], { github: () => 'made-up/repo' });
console.log(`${rows} rows, ${failed} failed`);
process.exit(failed ? 1 : 0);
