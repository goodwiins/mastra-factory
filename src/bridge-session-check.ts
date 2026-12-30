/** Exercise the Claude Code bridge on loopback with a local stand-in. No model or project credentials. */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeCode } from './mastra/claude-code.js';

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
import { readFileSync } from 'node:fs';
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

async function send(thread: string, content: string, model = 'sonnet-my-mac', stream = false) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'x-thread-id': thread },
    body: JSON.stringify({ model, stream, messages: [{ role: 'user', content }], tools: [{ function: { name: 'list_cards' } }] }),
    signal: AbortSignal.timeout(10_000),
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
try {
  await new ClaudeCode({
    data, port, secret, gate: { claude },
    projects: async id => folders.get(id)!.map(name => ({ name, path: join(data, name), main: join(data, 'main', name) })),
    chats: {
      status: async () => [], close: async () => false, runs: () => true,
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
