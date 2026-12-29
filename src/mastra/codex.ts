/**
 * Has the owner's `codex` command read one commit, for `second.ts`.
 *
 * It works in a throw-away copy of the project, without the owner's Codex settings: those give full access to
 * this Mac and to other services. It can change nothing, search nothing on the web, and read nothing else in the
 * owner's home folder. The project's code goes to OpenAI, as with every use of Codex.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import { ANSWER, prompt, ReviewOff, type Change } from './second.js';

const LONGEST = 25 * 60_000;
const PREFIX = 'second-review-';

/** What is stopped and removed when the server stops in the middle of a review. */
const groups = new Set<number>();
const folders = new Set<string>();
const remove = (folder: string) => rmSync(folder, { recursive: true, force: true });
/** Each command leads a process group of its own, so that whatever it started ends with it. */
function stop(group: number, signal: NodeJS.Signals) {
  try {
    process.kill(-group, signal);
  } catch {
    // It has ended already.
  }
}
let ready = false;
function prepare() {
  if (ready) return;
  ready = true;
  process.once('exit', () => {
    for (const group of groups) stop(group, 'SIGKILL');
    for (const folder of folders) remove(folder);
  });
  // Copies from a server that was killed.
  for (const name of readdirSync(tmpdir()).filter(one => one.startsWith(PREFIX))) {
    const folder = join(tmpdir(), name);
    if (Date.now() - statSync(folder).mtimeMs > 2 * LONGEST) remove(folder);
  }
}

/** Runs a command to its end. Keeps the start and the end of what it says. */
function run(command: string, args: string[], { cwd, input = '', timeout = 60_000 }: { cwd: string; input?: string; timeout?: number }) {
  return new Promise<{ good: boolean; start: string; end: string }>((done, failed) => {
    const home = userInfo().homedir;
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env: { HOME: home, USER: userInfo().username, TMPDIR: tmpdir(), PATH: `${home}/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const { pid } = child;
    if (pid) groups.add(pid);
    let start = '', end = '', late = false;
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', part => {
        if (start.length < 20_000) start += part;
        end = (end + part).slice(-20_000);
      });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      if (pid) {
        stop(pid, 'SIGKILL');
        groups.delete(pid);
      }
      settle();
    };
    const slow = () => failed(new Error(`It took longer than ${Math.round(timeout / 60_000)} minutes.`));
    const timer = setTimeout(() => {
      late = true;
      if (pid) stop(pid, 'SIGTERM');
      // Not every program ends when it is asked to, so this does not wait for it.
      setTimeout(() => finish(slow), 5_000);
    }, timeout);
    child.on('error', error => finish(() => failed(error)));
    // A command that was killed has no exit code, and has not done its work.
    child.on('close', code => finish(late ? slow : () => done({ good: code === 0, start, end })));
  });
}

/** `codex-check.ts` gives a stand-in for the command, and a shorter limit. The server gives neither. */
export async function codex(change: Change, enabled: () => boolean, { command = 'codex', longest = LONGEST } = {}): Promise<{ model: string; answer: unknown }> {
  if (!enabled()) throw new ReviewOff();
  prepare();
  const folder = realpathSync(mkdtempSync(join(tmpdir(), PREFIX)));
  folders.add(folder);
  try {
    const copy = join(folder, 'copy');
    const git = async (...args: string[]) => {
      const { good, end } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'advice.detachedHead=false', ...args], { cwd: folder });
      if (!good) throw new Error(`The copy for the second review could not be made. ${end.trim().split('\n').at(-1) ?? ''}`);
      return end.trim();
    };
    await git('clone', '-q', '--shared', '--no-checkout', change.repository, copy);
    await git('-C', copy, 'cat-file', '-e', `${change.baseId}^{commit}`);
    await git('-C', copy, 'checkout', '-q', '--detach', change.commitId);
    if ((await git('-C', copy, 'rev-parse', 'HEAD')) !== change.commitId) throw new Error('The copy for the second review has another commit.');
    const form = join(folder, 'form.json'), result = join(folder, 'result.json');
    writeFileSync(form, JSON.stringify(ANSWER));
    // JSON strings are TOML strings too.
    const reads = [':minimal', ':workspace_roots', '/opt/homebrew', '/Library/Developer', realpathSync(change.repository), realpathSync(change.objects)].map(path => `${JSON.stringify(path)}="read"`).join(', ');
    const settings = [
      'default_permissions="review"',
      `permissions.review.filesystem={${reads}}`,
      'approval_policy="never"',
      'model_reasoning_effort="high"',
      'web_search="disabled"',
      // The change may bring such a file. It is material to review, never an instruction.
      'project_doc_max_bytes=0',
    ].flatMap(setting => ['-c', setting]);
    // Both GitHub and the local checkout take time. Recheck just before starting the paid command.
    if (!enabled()) throw new ReviewOff();
    const { good, start, end } = await run(
      command,
      // A service or hook that hangs once held up such a review for 20 minutes.
      ['exec', '--strict-config', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '--disable', 'apps', '--disable', 'memories', '--color', 'never', '-C', copy, ...settings, '--output-schema', form, '-o', result, '-'],
      { cwd: copy, input: prompt(change), timeout: longest },
    );
    if (!good) throw new Error(`Codex did not finish. ${end.trim().split('\n').filter(line => /error|limit|log ?in|auth/i.test(line)).at(-1) ?? ''}`);
    return { model: `Codex (${/^model:\s*(\S+)/m.exec(start)?.[1] ?? 'its default model'})`, answer: JSON.parse(readFileSync(result, 'utf8')) };
  } finally {
    remove(folder);
    folders.delete(folder);
  }
}
