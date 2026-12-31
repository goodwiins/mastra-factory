/** Exercise the Claude Code bridge on loopback with a local stand-in. No model or project credentials. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeCode } from './mastra/claude-code.js';
import { CopyUse } from './mastra/copy-use.js';
import { copiesFor } from './mastra/worktree.js';

const data = mkdtempSync(join(tmpdir(), 'factory-session-'));
const claude = join(data, 'worker.mjs'), secret = randomUUID();
const key = createHmac('sha256', secret).update('claude-code').digest('hex');
const free = createServer();
await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
const address = free.address();
assert(address && typeof address === 'object');
await new Promise<void>(resolve => free.close(() => resolve()));
const port = address.port;

writeFileSync(claude, `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const model = process.argv[process.argv.indexOf('--model') + 1];
const emit = event => console.log(JSON.stringify(event));
const text = (text, parent_tool_use_id = null) => emit({ type: 'stream_event', parent_tool_use_id,
  event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
const result = () => emit({ type: 'result', is_error: false, usage: {} });
const tasks = tasks => emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line), value = message.message.content;
  if (value === 'unread') break;
  emit({ ...message, isReplay: true });
  if (value === 'unfinished') break;
  if (value === 'old-writer') {
    process.on('SIGTERM', () => {
      writeFileSync('signalled', '');
      setTimeout(() => { writeFileSync('artifact', 'old'); process.exit(0); }, 300);
    });
    writeFileSync('ready', String(process.pid));
    setTimeout(() => process.exit(1), 15_000);
    continue;
  }
  if (value === 'replacement') writeFileSync('artifact', 'replacement');
  if (value === 'finishing') {
    // EOF proves the bridge received the result. Hold the process open until the test releases it.
    process.on('SIGTERM', () => writeFileSync('signalled', ''));
    writeFileSync('ready', String(process.pid));
    process.stdin.once('end', () => writeFileSync('finishing', ''));
    setTimeout(() => process.exit(1), 15_000);
    setInterval(() => { if (existsSync('exit-now')) process.exit(0); }, 10);
    text('complete');
    emit({ type: 'result', is_error: false, session_id: message.uuid, usage: {} });
    continue;
  }
  if (value === 'stopping' || value === 'stubborn' || value === 'background-error') {
    process.on('SIGTERM', () => {
      if (value === 'stopping') result();
      writeFileSync('signalled', '');
    });
    writeFileSync('ready', String(process.pid));
    setTimeout(() => process.exit(1), 15_000);
    setInterval(() => { if (existsSync('exit-now')) process.exit(0); }, 10);
    if (value === 'background-error') {
      tasks([{ description: 'still writing' }]);
      emit({ type: 'result', is_error: true, result: 'failed turn' });
    }
    continue;
  }
  if (value === 'begin' || value === 'quiet') {
    tasks([{ description: 'tests' }]);
    text('started on ' + model);
    result();
    if (value === 'quiet') break;
    continue;
  }
  if (value === 'scope') {
    const prompt = readFileSync(process.argv[process.argv.indexOf('--append-system-prompt-file') + 1], 'utf8');
    const others = process.argv.flatMap((key, i) => key === '--add-dir' ? [process.argv[i + 1]] : []);
    text(JSON.stringify(others.filter(path => prompt.includes(path))));
  } else if (value === 'nested') {
    text('child start', 'child');
    text('parent answer');
    text('child end', 'child');
  } else text('answered on ' + model);
  tasks([]);
  result();
  break;
}
process.stdin.destroy();
`, { mode: 0o700 });

const listeners = new Map<string, () => void>();
const folders = new Map<string, string[]>();
function session(...names: string[]) {
  const id = randomUUID();
  folders.set(id, names);
  for (const name of names) mkdirSync(join(data, name), { recursive: true });
  return id;
}

async function send(thread: string, content: string, model = 'sonnet-my-mac', stream = false, signal = AbortSignal.timeout(10_000)) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'x-thread-id': thread },
    body: JSON.stringify({ model, stream, messages: [{ role: 'user', content }], tools: [{ function: { name: 'list_cards' } }] }),
    signal,
  });
  const body = await res.text();
  const events = stream ? body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))) : [JSON.parse(body)];
  const last = events.at(-1);
  return {
    status: res.status, error: last?.error?.message, finish: last?.choices?.[0]?.finish_reason,
    models: [...new Set(events.map(item => item.model))],
    words: events.map(item => (item.choices?.[0]?.delta ?? item.choices?.[0]?.message)?.content).join(''),
    activity: events.map(item => item.choices?.[0]?.delta?.reasoning_content).join(''),
  };
}

// End the first HTTP response as the real chat does when a new owner message arrives.
async function begin(id: string, model = 'sonnet-my-mac') {
  const initial = send(id, 'begin', model);
  for (let i = 0; !listeners.has(id) && i < 300; i++) await delay(10);
  assert(listeners.has(id));
  listeners.get(id)!();
  assert.equal((await initial).words, 'started on ' + model.split('-')[0]);
}

let bad = 0;
function check(name: string, passed: boolean, detail: unknown) {
  if (!passed) bad++;
  console.log(passed ? 'PASS' : 'FAIL', name, passed ? '' : detail);
}
const git = (path: string, ...args: string[]) => execFileSync('/usr/bin/git', ['-C', path, '-c', 'user.name=Fixture',
  '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const skill = '.claude/skills/demo/SKILL.md';
let beforeLaunch: (() => Promise<void>) | undefined;
const cancelled = new Set<string>();
async function waitFor(ready: () => boolean) {
  for (let i = 0; !ready() && i < 600; i++) await delay(10);
  assert(ready(), String(ready));
}
try {
  await new ClaudeCode({
    data, port, secret, gate: { claude },
    projects: async (id, use) => {
      const names = folders.get(id)!;
      if (!names[0].startsWith('repo-')) return names.map(name => ({ name, path: join(data, name), main: join(data, 'main', name) }));
      const projects = names.map(name => ({ name, path: join(data, name), base: 'main' }));
      const paths = await copiesFor(projects, { id, branch: 'factory/shared' }, data, use);
      await beforeLaunch?.();
      return projects.map(({ name, path }, index) => ({ name, main: path, path: paths[index] }));
    },
    chats: {
      status: async () => [], close: async () => false, runs: id => !cancelled.has(id),
      listen: (id, _thread, came) => { listeners.set(id, came); return () => { listeners.delete(id); }; },
    },
  }).start();
  const scope = await send(session('primary', 'app', 'source'), 'scope');
  check('the worker sees both additional worktrees in its instructions and command',
    scope.words === JSON.stringify([join(data, 'app'), join(data, 'source')]), scope);
  const first = session('one', 'two', 'three'), other = session('three', 'two', 'one');
  await begin(first);
  for (const [kind, id] of [['primary', session('one')], ['reversed', other], ['secondary', session('four', 'two')]]) {
    const result = await send(id, 'hello');
    check(`reject another session sharing a ${kind} copy`, result.status === 502 && /Another session/.test(result.error), result);
  }
  const separate = await send(session('four', 'five'), 'hello');
  check('independent copies still run', separate.words === 'answered on sonnet', separate);
  const finished = await send(first, 'finish');
  check('same model continues without a notice', finished.words === 'answered on sonnet', finished);
  const released = await send(other, 'hello');
  check('completed worker releases the copies', released.words === 'answered on sonnet', released);

  for (const mode of ['clean', 'stop', 'linger']) {
    const folder = join(data, mode), reserved = join(data, 'during-exit');
    const id = session(mode, 'during-exit'), contender = session('during-exit');
    const controller = new AbortController();
    const ending = send(id, 'finishing', undefined, false, controller.signal);
    try {
      await waitFor(() => existsSync(join(folder, 'finishing')));
      assert(CopyUse.busy([reserved]));
      if (mode === 'stop') {
        cancelled.add(id);
        controller.abort();
        await assert.rejects(ending, { name: 'AbortError' });
        await waitFor(() => existsSync(join(folder, 'signalled')));
        await delay(1_150); // beyond the checkpoint grace, before forced termination
      }
      if (mode === 'linger') assert.equal((await ending).words, 'complete', 'a slow exit still delivers the answer');
      if (mode !== 'clean') {
        const denied = await send(contender, 'hello');
        process.kill(Number(readFileSync(join(folder, 'ready'), 'utf8')), 0);
        check(`keep the checkout until the worker exits after ${mode}`, denied.status === 502 && CopyUse.busy([reserved]), denied);
      }
    } finally {
      writeFileSync(join(folder, 'exit-now'), '');
    }
    if (mode === 'clean') assert.equal((await ending).words, 'complete');
    await waitFor(() => !CopyUse.busy([reserved]));
  }

  // Close the HTTP request as Stop does. Even a result during shutdown cannot
  // let another worker into either folder before the first one has exited.
  for (const name of ['stopping', 'stubborn']) {
    const folder = join(data, name), id = session(name, 'shared'), contender = session('shared');
    const controller = new AbortController();
    const request = send(id, name, undefined, false, controller.signal).catch(error => error.name);
    try {
      await waitFor(() => existsSync(join(folder, 'ready')));
      cancelled.add(id);
      controller.abort();
      assert.equal(await request, 'AbortError');
      await waitFor(() => existsSync(join(folder, 'signalled')));
      const pid = Number(readFileSync(join(folder, 'ready'), 'utf8'));
      const denied = await send(contender, 'hello');
      check(`a ${name} worker keeps both copies until exit`, denied.status === 502 && /Another session/.test(denied.error)
        && CopyUse.busy([folder]), denied);
      if (name === 'stopping') writeFileSync(join(folder, 'exit-now'), '');
      await waitFor(() => !CopyUse.busy([folder, join(data, 'shared')]));
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal((await send(contender, 'retry')).finish, 'stop');
    } finally {
      controller.abort();
      writeFileSync(join(folder, 'exit-now'), '');
    }
  }

  const failedWorker = session('background-error', 'shared'), retry = session('shared');
  const replacing = session('same-session'), replacingFolder = join(data, 'same-session');
  const oldController = new AbortController();
  const oldWriter = send(replacing, 'old-writer', undefined, false, oldController.signal).catch(error => error.name);
  await waitFor(() => existsSync(join(replacingFolder, 'ready')));
  cancelled.add(replacing);
  oldController.abort();
  assert.equal(await oldWriter, 'AbortError');
  await waitFor(() => existsSync(join(replacingFolder, 'signalled')));
  cancelled.delete(replacing);
  const replacement = await send(replacing, 'replacement');
  await delay(400);
  check('a stopped worker cannot overwrite its same-session replacement', replacement.finish === 'stop' &&
    readFileSync(join(replacingFolder, 'artifact'), 'utf8') === 'replacement', replacement);

  const failure = await send(failedWorker, 'background-error');
  try {
    assert.match(failure.error, /failed turn/);
    const denied = await send(retry, 'hello');
    check('a failed turn keeps its copies while background tasks run',
      denied.status === 502 && /Another session/.test(denied.error), denied);
  } finally {
    writeFileSync(join(data, 'background-error', 'exit-now'), '');
  }
  await waitFor(() => !CopyUse.busy([join(data, 'shared')]));
  assert.equal((await send(retry, 'hello')).finish, 'stop');

  // An invalid folder throws synchronously in spawn. A missing folder
  // returns a child which then emits error and close.
  const invalid = session('shared'), missing = session('missing', 'shared');
  folders.set(invalid, ['bad\0path', 'shared']);
  rmSync(join(data, 'missing'), { recursive: true });
  assert.equal((await send(invalid, 'hello')).status, 400);
  assert(!CopyUse.busy([join(data, 'shared')]));
  assert.match((await send(missing, 'hello')).error, /did not start/);
  await waitFor(() => !CopyUse.busy([join(data, 'shared')]));
  assert.equal((await send(session('shared'), 'retry')).finish, 'stop');
  console.log('PASS launch errors with and without a child release the copies');

  // A rejected start used to refresh files and append its id to the active
  // worker's Git records before the bridge noticed that it was busy.
  const active = session('repo-a', 'repo-b'), reversed = session('repo-b', 'repo-a'), partial = session('repo-c', 'repo-b');
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    const path = join(data, name);
    git(path, 'init', '-q', '-b', 'main');
    writeFileSync(join(path, '.gitignore'), '.claude/skills/\n.claude/worktrees/\n');
    git(path, 'add', '.gitignore');
    git(path, 'commit', '-qm', 'initial');
    mkdirSync(join(path, '.claude/skills/demo'), { recursive: true });
    writeFileSync(join(path, skill), 'v1');
  }
  await begin(active);
  const shared = join(data, 'repo-b/.claude/worktrees/factory-' + active);
  const users = join(git(shared, 'rev-parse', '--absolute-git-dir'), 'used-by-sessions');
  const carried = join(shared, skill);
  assert.equal(readFileSync(carried, 'utf8'), 'v1');
  rmSync(join(data, 'repo-b', skill));
  for (const id of [session('repo-a', 'repo-b'), reversed, partial]) {
    const denied = await send(id, 'hello');
    check('the busy worker keeps its skill and session record', denied.status === 502 && /Another session/.test(denied.error) &&
      existsSync(carried) && readFileSync(carried, 'utf8') === 'v1' && readFileSync(users, 'utf8') === active + '\n', denied);
  }
  check('a partial conflict creates no other worktree', !existsSync(join(data, 'repo-c/.claude/worktrees')), partial);
  assert.equal((await send(active, 'finish')).finish, 'stop');
  const resumed = await send(reversed, 'hello');
  check('after release the next session can refresh the shared copy',
    resumed.finish === 'stop' && !existsSync(carried) && readFileSync(users, 'utf8') === active + '\n' + reversed + '\n', resumed);

  // Force a second start between reserving the worktrees and registering the worker.
  const racing = session('repo-b', 'repo-a');
  beforeLaunch = async () => {
    beforeLaunch = undefined;
    writeFileSync(join(data, 'repo-b', skill), 'v2');
    const denied = await send(racing, 'hello', 'sonnet-my-mac', true);
    check('a simultaneous start cannot enter while the first worker is being prepared',
      /Another session/.test(denied.error) && !existsSync(carried) && !readFileSync(users, 'utf8').includes(racing), denied);
    throw new Error('Simulated launch failure');
  };
  const failed = await send(session('repo-a', 'repo-b'), 'hello');
  const retried = await send(racing, 'hello');
  check('a failed start releases both reservations', /Simulated launch failure/.test(failed.error) &&
    retried.finish === 'stop' && readFileSync(carried, 'utf8') === 'v2', { failed, retried });

  for (const stream of [false, true]) {
    const nested = await send(session('nested'), 'nested', 'sonnet-my-mac', stream);
    check(`nested text stays out of the answer (stream=${stream})`,
      nested.words === 'parent answer' && (!stream || nested.activity.includes('child end')), nested);
    const original = stream ? 'opus-my-mac' : 'sonnet-my-mac', requested = stream ? 'sonnet-my-mac' : 'opus-my-mac';
    const id = session('switch');
    await begin(id, original);
    const result = await send(id, 'follow', requested, stream);
    check(`defer a switch from ${original} to ${requested} visibly`, result.models.join() === original &&
      result.words.includes(requested) && result.words.includes(original) && result.words.endsWith('answered on ' + original.split('-')[0]), result);
    const fresh = await send(id, 'hello', requested);
    check('the next run uses the new model', fresh.models.join() === requested && fresh.words === 'answered on ' + requested.split('-')[0], fresh);
    const next = session('exit');
    await begin(next);
    const stopped = await send(next, stream ? 'unread' : 'unfinished', original, stream);
    check(`clean exit cannot answer a later message (stream=${stream})`,
      !stopped.finish && /send.*again/i.test(stopped.error) && (stream || stopped.status === 502), stopped);
    const retry = await send(next, 'retry');
    check('the chat accepts a retry after a missing result', retry.words === 'answered on sonnet', retry);
  }
  const quiet = await send(session('quiet'), 'quiet');
  check('a quiet exit without any new message still succeeds', quiet.finish === 'stop' && quiet.words === 'started on sonnet', quiet);
} catch (error) {
  console.error(error);
  bad++;
} finally {
  rmSync(data, { recursive: true, force: true });
  process.exit(bad ? 1 : 0);
}
