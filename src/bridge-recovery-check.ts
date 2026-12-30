/** Restart the real bridge on loopback. Only the CLI is a stand-in, with its own made-up conversations. */
import assert from 'node:assert/strict';
import { fork, spawnSync, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { ClaudeCode, CLOSED } from './mastra/claude-code.js';

const secret = 'made up state secret';
const key = createHmac('sha256', secret).update('claude-code').digest('hex');
const answer = 'First sentence. ' + 'x'.repeat(201) + ' Done.';
const user = (content: string) => ({ role: 'user', content });
const history = [user('first request'), { role: 'assistant', content: answer }];
const follow = [...history, user('continue')];
type Launch = { id: string; resume?: string; input: string };

/** Only run the configured approval hook. The proposed push is data and is never executed. */
function askGate(id: string) {
  const settings = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--settings') + 1], 'utf8'));
  const hook = settings.hooks.PreToolUse[0].hooks[0];
  const gate = spawnSync('/bin/sh', ['-c', hook.command], {
    input: JSON.stringify({
      session_id: id, cwd: process.cwd(), hook_event_name: 'PreToolUse', permission_mode: 'acceptEdits',
      tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' }, tool_use_id: 'push',
    }), timeout: 12_000,
  });
  assert(gate.status === 0 || gate.status === 2, String(gate.stderr));
  return gate.status === 0 ? 'allowed' : 'blocked';
}

async function listCards() {
  const config = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config') + 1], 'utf8'));
  const { url, headers } = config.mcpServers.mastra;
  await Promise.all([1, 2].map(async id => {
    const reply = await fetch(url, { method: 'POST', headers,
      body: JSON.stringify({ id, method: 'tools/call', params: { name: 'list_cards', arguments: { id } } }),
    });
    assert(reply.ok);
    await reply.text();
  }));
}

async function worker() {
  const data = dirname(process.argv[1]);
  const at = process.argv.indexOf('--resume');
  const resume = at < 0 ? undefined : process.argv[at + 1];
  const id = resume ?? randomUUID();
  const emit = (event: object) => console.log(JSON.stringify({ session_id: id, ...event }));
  const speak = (text: string) => emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    const input = message.message.content;
    appendFileSync(join(data, 'launches'), JSON.stringify({ id, resume, input }) + '\n');
    if (input === 'error') {
      emit({ type: 'result', is_error: true, result: 'model refused', num_turns: 0 });
      break;
    }
    if (input.startsWith('missing') || input.includes('fail twice')) {
      if (input === 'missing after text') speak('partial');
      if (input === 'missing after gate') askGate(id);
      if (input === 'missing after receipt') emit({ type: 'user', uuid: message.uuid, isReplay: true });
      // The installed CLI reports both this zero-turn result and the same diagnostic on stderr.
      const diagnostic = 'No conversation found with session ID: ' + id;
      console.error(diagnostic);
      if (input !== 'missing stderr only') emit({
        type: 'result', subtype: 'error_during_execution', startup_failure_reason: 'resume_target_not_found',
        is_error: true, num_turns: input === 'missing after work' ? 1 : 0, errors: [diagnostic],
        session_id: input === 'missing other id' ? randomUUID() : id,
      });
      process.exitCode = 1;
      break;
    }
    emit({ type: 'user', uuid: message.uuid, isReplay: true });
    if (input === 'two calls') await listCards();
    if (input === 'partial' || input === 'quiet') {
      emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ description: 'waiting' }] });
      speak('Working');
      emit({ type: 'result', is_error: false, usage: {} });
      emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
      if (input === 'partial') speak('Partial...');
      break;
    }
    speak(input === 'push' ? askGate(id) : answer);
    emit(input === 'unknown outcome' ? { type: 'result' } : { type: 'result', is_error: false, usage: {} });
    if (input === 'crash after result') process.exitCode = 17;
    break;
  }
  process.stdin.destroy();
}

async function serve(data: string) {
  const free = createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const address = free.address();
  assert(address && typeof address === 'object');
  const port = address.port;
  await new Promise<void>(resolve => free.close(() => resolve()));
  await new ClaudeCode({
    data, port, secret, gate: { claude: join(data, 'worker.mjs'), sending: { gh: '/usr/bin/false' } },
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
      body: JSON.stringify({ model: 'sonnet-my-mac', messages, stream, tools: [tool, 'ask_user'].map(name => ({ function: { name } })) }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await res.text();
    const events = stream ? body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))) : [JSON.parse(body)];
    const words = events.map(item => (item.choices?.[0]?.delta ?? item.choices?.[0]?.message)?.content).join('');
    const calls = events.flatMap(item => (item.choices?.[0]?.delta ?? item.choices?.[0]?.message)?.tool_calls ?? []);
    return { status: res.status, words, calls, error: events.at(-1)?.error?.message };
  }
  async function begin(thread: string) {
    const first = await send(thread, [user('first request')], true);
    assert.equal(first.words, answer, first.error);
    assert.equal(latest().resume, undefined);
    return latest();
  }
  async function ask(thread: string, prior: object[], choice: 'Allow once' | 'Deny', input = 'push') {
    const sent = [...prior, user(input)];
    const { calls, words } = await send(thread, sent, true);
    assert.equal(calls.length, 1, 'the gate must still ask on a resumed session');
    assert.equal(calls[0].function.name, 'ask_user');
    // Mastra returns null for empty content and reorders JSON keys, including nested options.
    const { question, options } = JSON.parse(calls[0].function.arguments);
    calls[0].function.arguments = JSON.stringify({
      options: options.map(({ description, label }: { description: string; label: string }) => ({ description, label })), question,
    });
    return [...sent, { role: 'assistant', content: words || null, tool_calls: calls },
      { role: 'tool', tool_call_id: calls[0].id, content: 'User answered: ' + choice }];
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

    const lost = randomUUID();
    const stale = await begin(lost);
    const start = launches().length;
    const recovered = await send(lost, [...history, user('missing')], true);
    assert.equal(recovered.words, answer, 'a missing CLI transcript gets one fresh launch');
    assert(!recovered.error);
    const attempts = launches().slice(start);
    assert.deepEqual(attempts.map(a => a.resume), [stale.id, undefined]);
    assert.equal(attempts[0].input, 'missing');
    assert.match(attempts[1].input, /<user>\nfirst request\n<\/user>/);
    assert(attempts[1].input.includes(answer) && attempts[1].input.endsWith('<user>\nmissing\n</user>'));
    await restart();
    await send(lost, [...history, user('missing'), { role: 'assistant', content: answer }, user('next')]);
    assert.equal(latest().resume, attempts[1].id, 'the new conversation replaces the stale one');
    const older = randomUUID();
    await begin(older);
    assert.equal((await send(older, [...history, user('missing stderr only')])).words, answer);
    assert.equal(latest().resume, undefined);
    const twice = randomUUID();
    await begin(twice);
    const before = launches().length;
    assert.equal((await send(twice, [...history, user('fail twice')])).status, 502);
    assert.equal(launches().length, before + 2, 'a failed fresh launch cannot loop');
    console.log('PASS only a missing transcript gets one fresh attempt, with full history and a new checkpoint');

    for (const reason of ['error', 'missing after text', 'missing after receipt', 'missing after work', 'missing other id', 'missing after gate']) {
      const thread = randomUUID();
      const old = await begin(thread);
      const start = launches().length;
      const input = reason === 'missing after gate' ? await ask(thread, history, 'Deny', reason) : [...history, user(reason)];
      assert.equal((await send(thread, input)).status, 502, reason);
      assert.deepEqual(launches().slice(start).map(a => a.resume), [old.id], reason);
      await send(thread, follow);
      assert.equal(latest().resume, undefined, 'the failed resume is spent');
    }
    console.log('PASS output, receipt, tool activity, other errors and mismatched IDs rule out automatic retries');

    const gated = randomUUID();
    const checkpoint = await begin(gated);
    await restart();
    const granted = await ask(gated, history, 'Allow once');
    assert.equal(latest().resume, checkpoint.id);
    assert.equal((await send(gated, granted, true)).words, 'allowed');
    await restart();
    const denied = await ask(gated, [...granted, { role: 'assistant', content: 'allowed' }], 'Deny');
    assert.equal(latest().resume, checkpoint.id, 'the checkpoint covers the final request with tool results');
    assert.equal((await send(gated, denied)).words, 'blocked');
    console.log('PASS a resumed push asks again after Allow once and respects Deny');

    const interrupted = randomUUID();
    await begin(interrupted);
    const pending = await ask(interrupted, history, 'Allow once');
    await restart();
    const count = launches().length;
    const orphan = await send(interrupted, pending);
    assert.equal(orphan.status, 502, 'an answer for a dead worker cannot launch a new one');
    assert.equal(launches().length, count);
    assert.equal((await send(interrupted, follow)).words, answer);
    assert.equal(latest().resume, undefined, 'a mid-turn restart cannot reuse the prior checkpoint');
    console.log('PASS killing the bridge during approval loses the pending action and retires the old checkpoint');

    const problems: string[] = [];
    const newDirection = [...pending, user('new direction'), user('and a follow-up')];
    const queued = await send(interrupted, newDirection);
    assert.equal(queued.words, answer);
    assert.match(latest().input, /new direction[\s\S]*and a follow-up/);
    if (latest().input.includes('User answered: Allow once')) problems.push('orphaned approval forwarded with queued messages');
    const continued = [...newDirection, { role: 'assistant', content: queued.words }];
    const beforeRetry = launches().length;
    assert.equal((await send(interrupted, [...continued, user('missing')], true)).words, answer);
    assert.equal(launches().length, beforeRetry + 2, 'exercise the full-history retry after a later missing transcript');
    assert.match(latest().input, /new direction/);
    if (latest().input.includes('User answered: Allow once')) problems.push('approval reappeared on the missing transcript retry');
    await send(interrupted, [...continued, user('next phase')], false, 'submit_plan');
    if (latest().input.includes('User answered: Allow once')) problems.push('approval reappeared after a phase change');

    // A phase change starts a new worker while the previous one still waits for ordinary MCP results.
    const cards = randomUUID();
    const pair = await send(cards, [user('two calls')]);
    assert.equal(pair.calls.length, 2);
    const plan = await send(cards, [
      user('two calls'), { role: 'assistant', content: '', tool_calls: pair.calls },
      ...pair.calls.map((call, i) => ({ role: 'tool', tool_call_id: call.id, content: 'Card title ' + i })),
      user('plan for both cards'),
    ], true, 'submit_plan');
    assert.equal(plan.words, answer);
    assert.match(latest().input, /plan for both cards/);
    if (![0, 1].every(i => latest().input.includes('Card title ' + i))) problems.push('ordinary tool results lost on phase change');

    // Older chats used the same ID format for gate questions and ordinary ask_user calls.
    const oldQuestion = (args: object, choice: string) => {
      const id = 'call_' + randomUUID();
      const tool_calls = [{ id, function: { name: 'ask_user', arguments: JSON.stringify(args) } }];
      return [user('choose'), { role: 'assistant', content: null, tool_calls },
        { role: 'tool', tool_call_id: id, content: JSON.stringify({ content: 'User answered: ' + choice, isError: false }) }];
    };
    const ordinary = oldQuestion({ question: 'Which base branch?' }, 'Use develop');
    assert.equal((await send(randomUUID(), [...ordinary, user('plan with my answer')])).words, answer);
    if (!latest().input.includes('Use develop')) problems.push('ordinary owner answer lost');
    const oldGate = oldQuestion({
      question: 'Claude Code wants to run a command in ~/repo. Asked because it pushes to a remote.',
      options: ['Allow once', 'Always allow', 'Deny'].map(label => ({ label })),
    }, 'Always allow');
    assert.equal((await send(randomUUID(), oldGate)).status, 502);
    await send(randomUUID(), [...oldGate, history[1], ...ordinary, user('continue')]);
    if (latest().input.includes('User answered: Always allow') || !latest().input.includes('Use develop'))
      problems.push('historical gate and ordinary question confused');

    for (const input of ['crash after result', 'partial', 'quiet']) {
      const thread = randomUUID();
      const reply = await send(thread, [user(input)], true);
      const id = latest().id;
      if (input === 'partial' && !reply.error) problems.push('earlier result certified partial output');
      if (input === 'quiet') assert.equal(reply.words, 'Working');
      await send(thread, [user(input), { role: 'assistant', content: reply.words }, user('next')]);
      if (latest().resume !== (input === 'quiet' ? id : undefined)) problems.push('wrong checkpoint after ' + input);
    }

    for (const change of ['complete', 'one result', 'edited prefix', 'edited call']) {
      const thread = randomUUID();
      const { calls } = await send(thread, [user('two calls')]);
      assert.equal(calls.length, 2);
      const id = latest().id;
      if (change === 'edited call') calls[0].function.arguments = '{"id":42}';
      const batch = [
        user(change === 'edited prefix' ? 'changed' : 'two calls'),
        { role: 'assistant', content: '', tool_calls: calls },
        ...calls.slice(0, change === 'one result' ? 1 : 2).map(call => ({ role: 'tool', tool_call_id: call.id, content: 'a card' })),
      ];
      assert.equal((await send(thread, batch, true)).words, answer, 'live tool routing stays intact');
      await send(thread, [...batch, history[1], user('continue')]);
      if (latest().resume !== (change === 'complete' ? id : undefined)) problems.push('wrong checkpoint for batch with ' + change);
    }
    assert.deepEqual(problems, []);
    console.log('PASS queued words survive a lost approval and only clean, complete, unedited turns resume');

    for (const id of ['call_from_another_provider', 'call_gate_status', 'call_' + randomUUID()]) {
      const other = await send(randomUUID(), [user('question'), { role: 'tool', tool_call_id: id, content: 'ordinary result' }]);
      assert.equal(other.words, answer, 'ordinary results can start a new worker');
      assert.match(latest().input, /ordinary result/);
    }
    const trimmed = ['Deny', CLOSED].flatMap(label => {
      const content = 'User answered: ' + label;
      return [content, JSON.stringify({ content, isError: false })].map(content =>
        ({ role: 'tool', tool_call_id: 'call_' + randomUUID(), content }));
    });
    for (const receipt of [pending.at(-1)!, oldGate.at(-1)!, ...trimmed]) {
      const count = launches().length;
      assert.equal((await send(randomUUID(), [receipt])).status, 502, 'a gate receipt alone must not start work');
      assert.equal(launches().length, count);
      const shortened = await send(randomUUID(), [receipt, user('new direction')]);
      assert.equal(shortened.words, answer);
      assert.match(latest().input, /new direction/);
      assert.doesNotMatch(latest().input, /User answered:/, 'a shortened history must still withhold the gate decision');
    }
    const uncertain = randomUUID();
    await send(uncertain, [user('unknown outcome')]);
    await send(uncertain, [user('unknown outcome'), history[1], user('next')]);
    assert.equal(latest().resume, undefined, 'a result without success confirmation cannot publish a checkpoint');
    renameSync(saved, saved + '-off');
    writeFileSync(saved, 'storage unavailable');
    const fresh = randomUUID();
    await begin(fresh);
    assert.equal((await send(fresh, follow)).words, answer);
    assert.equal(latest().resume, undefined);
    assert.match(latest().input, /first request/);
    console.log('PASS unrelated tool results, incomplete result events and unavailable storage fall back safely');
  } finally {
    await stop();
    rmSync(data, { recursive: true, force: true });
  }
}

if (process.argv[2] === 'serve') await serve(process.argv[3]);
else if (process.argv[2] === '-p') await worker();
else await check();
