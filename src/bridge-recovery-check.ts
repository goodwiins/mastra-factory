/** Restart the real bridge on loopback. Only the CLI is a stand-in, with its own made-up conversations. */
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { ClaudeCode } from './mastra/claude-code.js';

const secret = 'made up state secret';
const key = createHmac('sha256', secret).update('claude-code').digest('hex');
const answer = 'First sentence. ' + 'x'.repeat(201) + ' Done.';
const user = (content: string) => ({ role: 'user', content });
const history = [user('first request'), { role: 'assistant', content: answer }];
const follow = [...history, user('continue')];
type Launch = { id: string; resume?: string; input: string };

async function worker() {
  const data = dirname(process.argv[1]);
  const at = process.argv.indexOf('--resume');
  const resume = at < 0 ? undefined : process.argv[at + 1];
  const id = resume ?? randomUUID();
  const emit = (event: object) => console.log(JSON.stringify({ session_id: id, ...event }));
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    const input = message.message.content;
    appendFileSync(join(data, 'launches'), JSON.stringify({ id, resume, input }) + '\n');
    emit({ type: 'user', uuid: message.uuid, isReplay: true });
    emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: answer } } });
    emit({ type: 'result', is_error: false, usage: {} });
    break;
  }
}

async function serve(data: string) {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const address = free.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  await new ClaudeCode({
    data, port, secret, gate: { claude: join(data, 'worker.mjs') },
    projects: async () => JSON.parse(readFileSync(join(data, 'projects'), 'utf8')),
  }).start();
  process.on('disconnect', () => process.exit(0));
  process.send!(port);
}

async function check() {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'factory-recovery-')));
  writeFileSync(join(data, 'worker.mjs'), `#!${process.execPath}\nimport ${JSON.stringify(import.meta.url)};\n`, { mode: 0o700 });
  const primary = {
    name: 'primary', path: join(data, 'copy'), main: join(data, 'main'), base: 'main',
    identity: { orgId: 'org', userId: 'owner', factoryProjectId: 'project', projectRepositoryId: 'link', branch: 'factory/card' },
  };
  const extra = { name: 'secondary', path: join(data, 'second'), main: join(data, 'other'), base: 'develop' };
  for (const dir of [primary.path, primary.main, extra.path, extra.main]) mkdirSync(dir);
  const folders = [primary, extra];
  const projects = (list: object[]) => writeFileSync(join(data, 'projects'), JSON.stringify(list));
  projects(folders);
  const launches = (): Launch[] => readFileSync(join(data, 'launches'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const latest = () => launches().at(-1)!;
  const saved = join(data, 'claude-resume');
  let server: ChildProcess | undefined, port: number;
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return;
    const exit = once(server, 'exit');
    server.kill('SIGKILL');
    await exit;
  }
  async function restart() {
    await stop();
    server = fork(new URL(import.meta.url), ['serve', data]);
    port = await Promise.race([
      once(server, 'message').then(([value]) => value),
      once(server, 'exit').then(() => assert.fail('bridge exited during startup')),
    ]);
  }
  async function send(thread: string, messages: readonly object[], stream = false, tool = 'list_cards') {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer ' + key, 'x-thread-id': thread },
      body: JSON.stringify({ model: 'sonnet-my-mac', messages, stream, tools: [{ function: { name: tool } }] }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    const events = stream ? body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))) : [JSON.parse(body)];
    const words = events.map(item => (item.choices?.[0]?.delta ?? item.choices?.[0]?.message)?.content).join('');
    return { status: res.status, words, error: events.at(-1)?.error?.message };
  }
  async function begin(thread: string) {
    const first = await send(thread, [user('first request')], true);
    assert.equal(first.words, answer, first.error);
    assert.equal(latest().resume, undefined);
    return latest();
  }
  try {
    await restart();
    for (const [reason, changed] of [
      ['same last 200 characters', [history[0], { role: 'assistant', content: 'Edited. ' + answer }, user('continue')]],
      ['earlier user changed', [user('different'), history[1], user('continue')]],
      ['no new input', history],
    ] as const) {
      const chat = randomUUID();
      await begin(chat);
      await send(chat, changed);
      assert.equal(latest().resume, undefined, reason);
      assert.match(latest().input, /<assistant>/);
    }
    const thread = randomUUID();
    const first = await begin(thread);
    await restart();
    assert.equal((await send(thread, follow)).words, answer);
    const next = latest();
    assert.equal(next.resume, first.id, 'the original CLI conversation survives a bridge restart');
    assert.equal(next.input, 'continue');
    await send(thread, [...follow, { role: 'assistant', content: answer }, user('one'), user('two')]);
    assert.equal(latest().resume, first.id);
    assert.equal(latest().input, 'one\n\ntwo');
    console.log('PASS a completed streamed turn survives restart and only new words reach the CLI');

    const [name] = readdirSync(saved).filter(name => readFileSync(join(saved, name), 'utf8').includes(first.id));
    assert(name);
    const file = join(saved, name);
    assert.equal(statSync(saved).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const record = readFileSync(file, 'utf8');
    for (const privateValue of [thread, primary.path, secret, key, 'first request', answer]) assert(!record.includes(privateValue));
    const longer = [...follow, { role: 'assistant', content: answer }, user('one'), user('two'), { role: 'assistant', content: answer }, user('more')];
    writeFileSync(file, record.replace(first.id, randomUUID()));
    assert.equal((await send(thread, longer)).words, answer);
    assert.equal(latest().resume, undefined, 'a changed conversation ID has no valid signature');
    writeFileSync(file, '{');
    assert.equal((await send(thread, [...longer, { role: 'assistant', content: answer }, user('again')])).words, answer);
    assert.equal(latest().resume, undefined);
    console.log('PASS private records contain no chat text and a damaged record falls back to Factory history');

    const chat = randomUUID(), side = chat + '-side';
    const original = await begin(chat);
    await send(side, follow);
    assert.equal(latest().resume, undefined);
    await send(chat, [{ role: 'system', content: 'fresh instructions' }, { role: 'user', content: [{ type: 'text', text: 'first request' }] }, ...follow.slice(1)]);
    assert.equal(latest().resume, original.id);
    console.log('PASS an edited history or a side thread cannot match by suffix');

    for (const changed of [
      [primary], [extra, primary], [primary, { ...extra, base: 'other' }],
      [primary, { ...extra, path: extra.main }],
      ...[{ userId: 'other' }, { branch: 'factory/other' }, { projectRepositoryId: 'other' }].map(change =>
        [{ ...primary, identity: { ...primary.identity, ...change } }, extra]),
    ]) {
      const chat = randomUUID();
      await begin(chat);
      projects(changed);
      await send(chat, follow);
      assert.equal(latest().resume, undefined, 'session scope changed');
      projects(folders);
    }
    const moved = randomUUID();
    await begin(moved);
    renameSync(extra.path, extra.path + '-old');
    mkdirSync(extra.path);
    await send(moved, follow);
    assert.equal(latest().resume, undefined, 'same folder name, different worktree');
    const phase = randomUUID();
    await begin(phase);
    await send(phase, follow, false, 'submit_plan');
    assert.equal(latest().resume, undefined, 'tool scope changed');
    console.log('PASS recovery binds every worktree, its identity, the owner, branch, repository and tools');
  } finally {
    await stop();
    rmSync(data, { recursive: true, force: true });
  }
}

if (process.argv[2] === 'serve') await serve(process.argv[3]);
else if (process.argv[2] === '-p') await worker();
else await check();
