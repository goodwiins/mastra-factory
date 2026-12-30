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
  // A redirect can stand in front of a command and among its words.
  ...['>log.txt git push origin work', '2>/dev/null git push origin work', 'git 2>/dev/null push origin work', 'git push >>log.txt origin work', 'git push origin work <&3', 'git push <<E origin work\nx\nE'].map(command => row(command, all, bad)),
  row('git push origin work', [/, ' ⏎|add c ' 'all fine'/], [/➜/]),
  row('git push origin work:main', [/MAIN branch/, /2 commits/], [/branch is new/]), row('git push origin main', [/MAIN branch/, /No new commits/]),
  row('git push --force origin work', [/OVERWRITE/, /2 commits/]), row('git push origin +work', [/OVERWRITE/]), row('git push --force-with-lease=work origin work', [/OVERWRITE/]),
  row('git push origin :work', [/DELETES/, /“work”/]), row('git push origin --delete main', [/DELETES/, /MAIN/]),
  ...['git push --all', 'git push --mirror', 'git push --tags', 'git push origin work main', 'git push origin $BRANCH', 'git push origin nothing', 'git push origin HEAD~1:work', 'git -c a.b=c push', 'git push --receive-pack=x origin work', 'sh -c "git push"', 'X=1 git push', `git push ${join(root, 'elsewhere')} work`, 'cd "$D" && git push', 'for i in 1; do git push; done'].map(command => row(command, what)),
  row(`git push "ext::sh -c touch% ${join(root, 'ran')}" work`, what), row('git push https://user:PLUM@example.com/x.git work', what, [/PLUM/]),
  ...['git commit -am x && git push', 'HUSKY=0 git commit -am x && git push', 'A=1 cd sub; git push', 'A=1 cd sub; git push <&3', 'A+=1 git commit -am x; git push', `sed -i '' 's/r1/r2/' .git/config && git push origin work`, `sed --in-place 's/a/b/' x; git push origin work`, `sed 's/a/b/w .git/config' x; git push origin work`, 'git push && gh pr create --draft --title x --body y', 'git checkout main; git push', 'git push > out.txt; git push', 'git push; rm b.txt'].map(command => row(command, alone)),
  // A `cd` that ends with its brackets or its pipe, or that may not run, does not say where the push runs.
  ...['(cd sub); git push origin HEAD', 'cd sub | cat; git push origin HEAD', 'cd sub & git push origin HEAD', 'echo x || cd sub; git push origin HEAD', 'echo $(cd sub); git push origin HEAD', '(cd sub && true) && git push', 'cd sub; cd ..; git push'].map(command => row(command, alone)),
  // A bracket that is taken for the end of a pattern of `case` hides no other push.
  row('echo "$(nohup case)"; git push origin HEAD:main; echo ";esac)"; git push origin work', alone),
  ...['cd sub; git push origin work', '(cd sub && git push origin work)', 'cd "sub"\ngit push origin work', " cd './sub' && git push origin work", 'cd sub && git push origin work 2>&1 | tail -5'].map(command => row(command, all, bad)),
  row('git push origin work', [/did not say whether it is public/, /2 commits/], [], { gh: broken }),
  row('gh pr create --draft --title x --body y', [/PUBLIC/, /DRAFT/]), row('gh pr create -dt x -b y', [/DRAFT/], [/NOT a draft/]), row('gh pr create -td -b y', [/NOT a draft/]),
  row('gh repo delete other/private --yes', [/other\/private, private/], [/PUBLIC/]), row('gh repo delete --yes other/private', [/other\/private, private/], [/PUBLIC/]), row('gh repo delete made-up --yes', [], [/PUBLIC/]), row('gh pr merge https://github.com/other/private/pull/5', [/other\/private, private/], [/PUBLIC/]), row('git push origin work 2>&1 | sed s/a/b/', [/PUBLIC/]), row('gh pr create --title x --body y', [/NOT a draft/]), row('gh pr create --draft --title x --body-file body.md', [/What it does ' much|What it does {1,2}'? ?much/], [/➜/]),
  // The repository is the one that the command works on: not one that a text only speaks of, and none when that is not clear.
  row('gh pr comment 5 --body "https://github.com/other/private/pull/9 has the fix"', [/made-up\/repo, PUBLIC/]), row('gh pr comment --body "https://github.com/other/private/pull/9 has the fix" 5', [/made-up\/repo, PUBLIC/]), row('gh issue create --title x --body "https://github.com/other/private/issues/1"', [/made-up\/repo, PUBLIC/]), row('gh pr create -dt x -b "https://github.com/other/private/issues/1"', [/made-up\/repo, PUBLIC/]), row('gh repo edit --default-branch other/private', [/made-up\/repo, PUBLIC/]), row('gh repo edit --visibility public', [/made-up\/repo, PUBLIC/]), row('gh repo edit --enable-wiki=false -h https://github.com/other/private', [/made-up\/repo, PUBLIC/]), row('gh repo deploy-key add other/private -w', [/made-up\/repo, PUBLIC/]), row('gh repo rename other-name --yes', [/made-up\/repo, PUBLIC/]), row('gh pr merge feature/x --squash', [/made-up\/repo, PUBLIC/]), row('gh pr merge -sd', [/made-up\/repo, PUBLIC/]), row('gh pr close 5 -c "see https://github.com/other/private/pull/9"', [/made-up\/repo, PUBLIC/]),
  row('gh repo edit --visibility public other/private', [/other\/private, private/], [/PUBLIC/]), row('gh repo edit other/private --visibility public', [/other\/private, private/], [/PUBLIC/]), row('gh repo delete -- other/private', [/other\/private, private/], [/PUBLIC/]), row('gh pr merge --squash --subject "x y" https://github.com/other/private/pull/5', [/other\/private, private/], [/PUBLIC/]), row('gh pr merge -sd https://github.com/other/private/pull/5', [/other\/private, private/], [/PUBLIC/]), row('gh pr review -r -b x https://github.com/other/private/pull/5', [/other\/private, private/], [/PUBLIC/]), row('gh pr merge https://github.com/other/private/pull/5 -R other/private', [/other\/private, private/], [/PUBLIC/]), row('gh pr merge 5 -Rother/private', [/other\/private, private/], [/PUBLIC/]), row('gh issue close -c done https://github.com/other/private/issues/5', [/other\/private, private/], [/PUBLIC/]), row('gh repo archive -y other/private', [/other\/private, private/], [/PUBLIC/]),
  row('gh repo create x --public --source .', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh repo create --public --source . --push', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh repo delete --unknown other/private', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh pr merge --unknown https://github.com/other/private/pull/5', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh pr merge https://github.com/other/private/pull/5 -R made-up/repo', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh pr merge https://git.example.com/other/private/pull/5', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh repo delete "$X" --yes', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh pr merge 5 -sR made-up/repo', [/^(?!Repository)/], [/PUBLIC/, /private,/]),
  row('gh pr new -f -b "https://github.com/other/private/issues/1"', [/made-up\/repo, PUBLIC/]), row('gh issue new -w -b "https://github.com/other/private/issues/1"', [/made-up\/repo, PUBLIC/]), row('gh release create v1 --notes "see https://github.com/other/private/pull/9"', [/made-up\/repo, PUBLIC/]), row('gh workflow run x.yml', [/made-up\/repo, PUBLIC/]), row('gh secret set K --body x', [/made-up\/repo, PUBLIC/]), row('gh discussion comment 5 -b "https://github.com/other/private/issues/1"', [/made-up\/repo, PUBLIC/]), row('gh issue artifact create 5 a.md', [/made-up\/repo, PUBLIC/]),
  row('gh pr revert -d https://github.com/other/private/pull/5', [/other\/private, private/], [/PUBLIC/]), row('gh repo new other/private --public --source=. --push', [/other\/private, private/], [/PUBLIC/]), row('gh issue artifact create https://github.com/other/private/issues/5 a.md', [/other\/private, private/], [/PUBLIC/]), row('gh issue artifact new --name x https://github.com/other/private/issues/5 a.md', [/other\/private, private/], [/PUBLIC/]), row('gh discussion comment https://github.com/other/private/discussions/5 -b hi', [/other\/private, private/], [/PUBLIC/]),
  row('gh pr merge "$URL" --squash', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh gist create a.txt --public', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh secret set K --org acme', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh variable set K -o acme', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh project item-add 1 --owner x --url https://github.com/other/private/issues/5', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh extension install other/private', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh pr -R made-up/repo merge https://github.com/other/private/pull/5', [/^(?!Repository)/], [/PUBLIC/, /private,/]), row('gh made-up-extension x', [/^(?!Repository)/], [/PUBLIC/, /private,/]),
  row('gh pr new -d -t x -b y', [/DRAFT/], [/NOT a draft/]), row('gh pr -R other/private merge 5', [/other\/private, private/], [/PUBLIC/]),
  row('gh repo create other/private --private --source . -r origin', [/other\/private, private/], [/PUBLIC/]), row(`sed -n '1w .git/HEAD' a; git push origin work`, alone), row(`git push origin work 2>&1 | sed -E 's/^/  /'`, [/PUBLIC/]),
  row('>log.txt gh pr create --draft --title x --body y', [/PUBLIC/, /DRAFT/]), row('gh pr create --draft --title x --body "$(cat body.md)"', [/What it does/]), row('gh pr create --draft --title x --body-file .env', [/could not read its text/], [/PLUM/]), row('gh pr merge 5 -R other/private', [/other\/private, private/], [/PUBLIC/]), row('gh pr comment 5 --body hi 2>&1 | tail -3', [/PUBLIC/]),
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
// The repository of a folder is the one that `gh` takes: the remote that is set as the default, or else upstream, github and origin in this order.
git('remote', 'set-url', 'origin', 'https://github.com/made-up/repo.git');
const own = { github: undefined }, create = 'gh pr create --draft --title x --body y';
await row(create, [/made-up\/repo, PUBLIC/], [], own);
// The repository option belongs to the command wherever gh accepts it.
for (const start of ['-R other/private pr create', '--repo other/private pr create', '--repo=other/private pr new', '-Rother/private pr create', 'pr -R other/private create']) {
  await row(`gh ${start} --draft -t Preview -b Notes`, [/other\/private, private/, /DRAFT/], [/PUBLIC/], own);
}
await row('gh -R other/private pr create --title Preview --body "-docs"', [/other\/private, private/, /NOT a draft/], [/DRAFT/], own);
await row('gh pr create --title Preview --body "-docs"', [/NOT a draft/], [/DRAFT/], own);
await row('gh pr create --draft -d=false -t Preview -b Notes', [/NOT a draft/], [/DRAFT/], own);
await row('gh pr create -d=false --draft=true -t Preview -b Notes', [/DRAFT/], [/NOT a draft/], own);
await row('gh -R other/private pr comment https://github.com/made-up/repo/pull/5 -b Notes', [], [/Repository:/], own);
git('remote', 'add', 'other', 'https://github.com/other/private.git'); await row(create, [/made-up\/repo, PUBLIC/], [], own);
git('remote', 'rename', 'other', 'upstream'); await row(create, [/other\/private, private/], [/PUBLIC/], own); await row('gh pr merge 5', [/other\/private, private/], [/PUBLIC/], own);
await row('gh pr merge 5 -R made-up/repo', [/made-up\/repo, PUBLIC/], [], own); await row('gh pr merge https://github.com/made-up/repo/pull/5', [/made-up\/repo, PUBLIC/], [], own);
git('config', 'remote.origin.gh-resolved', 'base'); await row(create, [/made-up\/repo, PUBLIC/], [], own);
// Behind `&& true &` the variable is only set in the background.
await row('R=q/q && true & gh pr merge 5 -R $R', [], [/q\/q/], own); await row('R=made-up/repo && gh pr merge 5 -R $R', [/made-up\/repo, PUBLIC/], [], own);
// The value of an option is no option: a title can start with `-`.
await row('gh pr create --draft --title -Rother/private --body y', [/made-up\/repo, PUBLIC/, /DRAFT/], [/other\/private/], own); await row('gh pr create --title x --body -Rother/private', [/made-up\/repo, PUBLIC/], [/other\/private/], own); await row('gh pr create --title -R --body x', [/made-up\/repo, PUBLIC/], [], own); await row('gh pr create -tRother/private -b y', [/made-up\/repo, PUBLIC/], [/other\/private/], own);
await row('gh pr create --title -draft --body y', [/NOT a draft/], [], own); await row('gh pr create --title -ed --body y', [/NOT a draft/], [], own); await row('gh pr create --title a --body --draft=true', [/NOT a draft/], [], own); await row('gh pr create -t -d -b y', [/NOT a draft/], [], own);
await row('gh pr create -d -Rmade-up/repo -t x -b y', [/made-up\/repo, PUBLIC/, /DRAFT/], [], own); await row('gh pr create -dRmade-up/repo -t x -b y', [/made-up\/repo, PUBLIC/, /DRAFT/], [], own); await row('gh pr new --title -draft --body y', [/NOT a draft/], [], own);
await row("gh release create v1 --title v1 --notes \"- Update Readme/docs\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh release create v1 --notes \"- Removed the old flag\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh release create v1 -dn \"- Read a/b\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh release create v1 --notes -Rother/private", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh issue edit 5 -tRead/write", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh issue edit 5 -b \"- Refactor x\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh issue close 5 --comment \"- Read other/private\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh issue close 5 -c -Rother/private", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh pr edit 5 -b \"- Removed x\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh pr review 5 --comment -b \"- Read other/private\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh pr review 5 --comment -R made-up/repo", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh label create x -d \"-Read other/private\"", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
await row("gh workflow run x.yml -f note=- -r -Rother", [/made-up\/repo, PUBLIC/], [/(?:other|eadme|ead)\//], own);
// Of a command whose letters are not known, only a `-R` of its own is read.
await row('gh cache delete 5 -xRother/private', [], [/other\/private/], own); await row('gh pr review 5 --comment -Rother/private', [/other\/private/], [/made-up/], own);
// For secrets `gh` uses no default.
await row('gh secret set K --body x', [/^(?!Repository)/], [/PUBLIC/, /private,/], own); await row('gh secret set K --body x -R made-up/repo', [/made-up\/repo, PUBLIC/], [], own);
git('config', 'remote.origin.gh-resolved', 'third/private'); await row(create, [/third\/private/], [/made-up/], own);
git('config', '--unset', 'remote.origin.gh-resolved'); git('remote', 'set-url', 'upstream', 'git@work:other/private.git'); await row(create, [/^(?!Repository)/], [/PUBLIC/, /private,/], own);
git('remote', 'rename', 'upstream', 'second'); await row(create, [/made-up\/repo, PUBLIC/], [], own);
git('remote', 'set-url', 'second', 'https://github.com/other/private.git'); git('remote', 'rename', 'origin', 'first'); await row(create, [/^(?!Repository)/], [/PUBLIC/, /private,/], own);
git('remote', 'remove', 'second'); await row(create, [/made-up\/repo, PUBLIC/], [], own);
// Each `gh` command in a text is judged again for the facts. Together they may not take long.
const start = performance.now();
await row('gh pr list <&3\n'.repeat(5155) + 'gh pr merge 1', alone);
if (performance.now() - start > 2000) (failed++, console.log(`FAIL the facts of a long text took ${Math.round(performance.now() - start)} ms`));
console.log(`${rows} rows, ${failed} failed`);
process.exit(failed ? 1 : 0);
