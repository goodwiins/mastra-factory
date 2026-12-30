/**
 * Checks how the second reviewer is started, and that nothing of it is left behind. A made-up command stands in for
 * `codex`, so nothing is sent anywhere and nothing is paid for.
 */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { codex } from './mastra/codex.js';
import { ANSWER, ReviewOff } from './mastra/second.js';

const leaving = process.argv[2] === 'leave';
const T = realpathSync(leaving ? process.argv[3]! : mkdtempSync(join(tmpdir(), 'codex-check-')));
// The copies that it makes, and those that it cleans up, are then all in this folder.
const temp = join(T, 'temp');
mkdirSync(temp, { recursive: true });
process.env.TMPDIR = temp;
process.env.MADE_UP_KEY = 'must not come along';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1500));
};
const until = async (what: () => unknown, ms = 5_000) => {
  for (const stop = Date.now() + ms; Date.now() < stop && !what(); ) await new Promise(done => setTimeout(done, 20));
  return Boolean(what());
};
const alive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
const copies = () => readdirSync(temp).filter(name => name.startsWith('second-review-'));

/** A project with one change, and the bare repository that the factory keeps of it. */
const project = join(T, 'project'), repository = join(T, 'mirror.git');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Made Up', '-c', 'user.email=made@up.invalid', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
if (!leaving) {
  mkdirSync(project);
  git(project, 'init', '-q', '-b', 'main');
  for (const [file, branch] of [['old.txt', ''], ['new.txt', 'change'], ['later.txt', 'later']]) {
    if (branch) git(project, 'checkout', '-qb', branch);
    writeFileSync(join(project, file!), 'made up\n');
    git(project, 'add', '-A');
    git(project, 'commit', '-qm', file!);
  }
  git(T, 'clone', '-q', '--bare', project, repository);
}
const [baseId, commitId] = [git(project, 'rev-parse', 'main'), git(project, 'rev-parse', 'change')] as [string, string];

type Seen = { args: string[]; input: string; cwd: string; env: Record<string, string>; head: string; branch: string; changed: string; form: unknown; pid: number; child?: number };
let count = 0;
/** Asks a stand-in of its own. What it does follows from the title of the change. */
function ask(title: string, { enabled = () => true, commit = commitId, longest }: { enabled?: () => boolean; commit?: string; longest?: number } = {}) {
  const folder = join(T, `stand-in-${process.pid}-${count++}`), command = join(folder, 'codex'), note = join(folder, 'seen.json');
  mkdirSync(folder);
  writeFileSync(command, `#!${process.execPath}
const { execFileSync, spawn } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2), after = name => args[args.indexOf(name) + 1], title = ${JSON.stringify(title)};
const git = (...words) => execFileSync('/usr/bin/git', words, { encoding: 'utf8' }).trim();
const child = title.includes('child') ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' }).pid : undefined;
if (title.includes('stubborn')) process.on('SIGTERM', () => {});
writeFileSync(${JSON.stringify(note)}, JSON.stringify({
  args, input: readFileSync(0, 'utf8'), cwd: process.cwd(), env: process.env, pid: process.pid, child,
  head: git('rev-parse', 'HEAD'), branch: git('branch', '--show-current'), changed: git('diff', '--name-only', '${baseId}...HEAD'),
  form: JSON.parse(readFileSync(after('--output-schema'), 'utf8')),
}));
if (title.includes('stubborn')) setTimeout(() => {}, 60_000);
else if (title.includes('limit')) console.error('Reading the code.\\nERROR: You have hit your usage limit.\\nGoodbye.'), process.exit(1);
else {
  console.log('model: made-up-1\\nReading the code.');
  if (!title.includes('says nothing')) writeFileSync(after('-o'), JSON.stringify({ read_everything: true, summary: 'Fine.', findings: [] }));
  process.exit(0);
}
`, { mode: 0o755 });
  const change = { repository, objects: join(project, '.git', 'objects'), commitId: commit, baseId, title, body: 'What it does.' };
  const seen = () => (existsSync(note) ? (JSON.parse(readFileSync(note, 'utf8')) as Seen) : undefined);
  const result = codex(change, enabled, { command, ...(longest ? { longest } : {}) }).then(value => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
  return { result, seen };
}

if (leaving) {
  // The server stops in the middle of a review.
  const { seen } = ask('stubborn, with a child');
  await until(() => seen()?.child);
  console.log(JSON.stringify({ pids: [seen()!.pid, seen()!.child], copies: copies().length }));
  process.exit(0);
}

const hour = 60 * 60_000, old = new Date(Date.now() - hour);
for (const name of ['second-review-old', 'second-review-new', 'something-else']) mkdirSync(join(temp, name));
for (const name of ['second-review-old', 'something-else']) utimesSync(join(temp, name), old, old);
const refs = git(repository, 'for-each-ref');

const good = ask('A change'), { value } = await good.result, seen = good.seen()!;
ok('it answers, with the name of the model', value?.model === 'Codex (made-up-1)' && (value.answer as any)?.summary === 'Fine.', await good.result);
ok('it reads exactly the commit to review, on no branch', seen.head === commitId && seen.branch === '' && seen.changed === 'new.txt', seen);
ok('in a copy of its own', seen.cwd.startsWith(`${temp}/second-review-`) && seen.args[seen.args.indexOf('-C') + 1] === seen.cwd, seen.cwd);
ok('the question names both commits and what the change says', [commitId, baseId, '<title>A change</title>', 'What it does.'].every(word => seen.input.includes(word)), seen.input.slice(0, 600));
ok('the answer has to fit the form', JSON.stringify(seen.form) === JSON.stringify(ANSWER));
ok("nothing of the server's own settings comes along", !('MADE_UP_KEY' in seen.env) && seen.env.HOME === userInfo().homedir && seen.env.GIT_CONFIG_GLOBAL === '/dev/null', Object.keys(seen.env));

const { args } = seen, settings = args.filter((_, index) => args[index - 1] === '-c');
ok("neither do the owner's Codex settings, hooks, apps and memories", ['--strict-config', '--ephemeral', '--ignore-user-config', '--ignore-rules'].every(word => args.includes(word)) && args.filter((_, index) => args[index - 1] === '--disable').join() === 'hooks,apps,memories', args);
ok('it can ask for nothing, search nothing and take no orders from the project', ['default_permissions="review"', 'approval_policy="never"', 'web_search="disabled"', 'project_doc_max_bytes=0'].every(word => settings.includes(word)), settings);
const files = /^permissions\.review\.filesystem=\{(.*)\}$/.exec(settings.find(word => word.startsWith('permissions.')) ?? '')?.[1]?.split(', ') ?? [];
ok('it may only read', files.length > 0 && files.every(file => file.endsWith('="read"')), files);
ok('and not in the home folder, except for the project', !files.some(file => [homedir(), '/', '/Users'].includes(JSON.parse(file.slice(0, -'="read"'.length)))), files);

ok('its copy is gone afterwards, and so is an old one from a server that was killed', copies().join() === 'second-review-new' && existsSync(join(temp, 'something-else')), readdirSync(temp));

const [limit, silent, unknown, off, late, child, slow] = await Promise.all([
  ask('limit'), ask('says nothing'), ask('unknown', { commit: 'a'.repeat(40) }), ask('off', { enabled: () => false }),
  ask('late', { enabled: (left => () => left-- > 0)(1) }), ask('a child stays'), ask('stubborn, with a child', { longest: 500 }),
].map(async one => ({ ...(await one.result), seen: one.seen() })));
ok('when it stops with an error, that line is told', limit!.error?.message === 'Codex did not finish. ERROR: You have hit your usage limit.', limit!.error?.message);
ok('no answer is an error, not an approval', silent!.error && !silent!.value, silent);
ok('a commit that is not there is an error, and nothing is started', /could not be made/.test(unknown!.error?.message ?? '') && !unknown!.seen, unknown);
ok('switched off: nothing is started', off!.error instanceof ReviewOff && !off!.seen, off);
ok('also when it is switched off while the copy is made', late!.error instanceof ReviewOff && !late!.seen, late);
ok('what it leaves running ends with it', child!.value && child!.seen?.child && (await until(() => !alive(child!.seen!.child!))), child);
ok('when it takes too long, it is stopped, also when it does not listen', /It took longer than/.test(slow!.error?.message ?? '') && slow!.seen && (await until(() => !alive(slow!.seen!.pid) && !alive(slow!.seen!.child!))), slow);
ok('none of them leaves a copy', copies().join() === 'second-review-new', copies());

const leave = spawn(process.execPath, [fileURLToPath(import.meta.url), 'leave', T], { stdio: ['ignore', 'pipe', 'inherit'] });
let text = '';
for await (const part of leave.stdout) text += part;
const left = JSON.parse(text || '{}') as { pids?: number[]; copies?: number };
ok('when the server stops, the command and its copy go too', left.copies === 2 && left.pids?.length === 2 && (await until(() => !left.pids!.some(alive))) && copies().join() === 'second-review-new', { left, copies: copies() });
ok('the repository is as it was', git(repository, 'for-each-ref') === refs && git(repository, 'worktree', 'list').split('\n').length === 1);

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
