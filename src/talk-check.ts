/**
 * Checks what happens to a message that the owner sends while work of Claude Code goes on in the background, such as a long
 * test run: Claude gets it at once, the work goes on, and Stop still ends everything. It uses Mastra's own chat. A small
 * script stands in for `claude`, so no model runs. Everything is made up.
 *
 * Usage: node talk-check.mjs   (it needs hooks/gate.mjs in the current folder, or in one above it)
 */
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';

import { Chats } from './mastra/chats.js';
import { ClaudeCode } from './mastra/claude-code.js';

const T = mkdtempSync(join(tmpdir(), 'talk-check-'));
const PORT = 4431;
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1200));
};
const until = async (what: () => unknown, ms = 10_000) => {
  for (const stop = Date.now() + ms; Date.now() < stop && !what(); ) await sleep(50);
  return Boolean(what());
};

/**
 * It ends its first turn while something of it still runs. As Claude Code does, it takes messages while that goes on, thinks a
 * while before each answer, and says at the end that the work is done. It ends when it can get no more messages. Each answer
 * names the process, to see that it stayed the same.
 */
const claude = join(T, 'claude');
writeFileSync(join(T, 'claude.mjs'), `import { createInterface } from 'node:readline';
const session_id = crypto.randomUUID();
const say = event => console.log(JSON.stringify({ session_id, ...event }));
const part = delta => say({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta } });
const tasks = list => say({ type: 'system', subtype: 'background_tasks_changed', tasks: list });
const answer = text => { part({ type: 'text_delta', text }); say({ type: 'result', is_error: false, result: 'x', usage: {} }); };
let works = false;
for await (const line of createInterface({ input: process.stdin })) {
  const { uuid, message } = JSON.parse(line);
  say({ type: 'user', isReplay: true, uuid, message });
  if (message.content.includes('leave-without-answer')) process.exit(0);
  if (!works) {
    works = true;
    tasks([{ task_id: 'a', task_type: 'local_bash', description: 'Runs the tests' }]);
    answer('STARTED BY' + process.pid + '. ');
    setTimeout(() => { tasks([]); setTimeout(() => answer('TESTS DONE.'), 100); }, 6_000);
    continue;
  }
  part({ type: 'thinking_delta', thinking: 'Hm.' });
  await new Promise(done => setTimeout(done, 600));
  answer('HEARD' + JSON.stringify(message.content.replace(/<[^>]+>/g, '').trim()) + 'BY' + process.pid + '. ');
}
`);
writeFileSync(claude, `#!/bin/sh\nexec '${process.execPath}' '${join(T, 'claude.mjs')}' "$@"\n`, { mode: 0o755 });

const places = new Map<string, string>();
const agent = new Agent({
  id: 'made-up', name: 'made-up', instructions: 'Made up.',
  model: { providerId: 'claude-code', modelId: 'sonnet-my-mac', url: `http://127.0.0.1:${PORT}/v1`, apiKey: createHmac('sha256', 's').update('claude-code').digest('hex') },
});
const storage = new InMemoryStore();
const controller = new AgentController({ id: 'code', storage, memory: new MockMemory({ storage }), agent, modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'claude-code/sonnet-my-mac' }] as never });
const chats = new Chats([controller], async () => ({ orgId: 'o', userId: 'u', title: 'Made up' }));
await new ClaudeCode({ data: mkdtempSync(join(T, 'data-')), secret: 's', port: PORT, projects: async id => [{ name: 'made-up', path: places.get(id)! }], gate: { claude }, chats }).start();
await controller.init();

/** A message that comes while work goes on in the background reaches Claude at once, and the work goes on. */
const talk = async (id = randomUUID()) => {
  places.set(id, mkdtempSync(join(T, 'project-')));
  const chat = await controller.createSession({ id, resourceId: id, threadId: id });
  const seen: any[] = [];
  chat.subscribe(event => void seen.push(event));
  const send = (content: string) => void chat.sendMessage({ content }).catch(error => seen.push({ type: 'failed', error: String(error) }));
  const words = () => seen.map(({ type, event }) => (type === 'message_update' && event.type === 'text-delta' ? event.delta : '')).join('');
  const ends = () => seen.filter(({ type }) => type === 'agent_end');
  send('background talk');
  ok('work goes on in the background after a turn', await until(() => /STARTED/.test(words())), seen.slice(-3));
  const pid = Number(/STARTED BY(\d+)/.exec(words())?.[1]);
  return { chat, seen, send, words, ends, pid, runs: () => { try { return process.kill(pid, 0); } catch { return false; } } };
};
const busyChat = await talk();
await sleep(300);
busyChat.send('hi');
ok('a message reaches Claude while that work goes on', await until(() => /HEARD"hi"/.test(busyChat.words()), 3_000), busyChat.words());
ok('it is the same Claude, and the work and the chat went on', busyChat.words().includes(`HEARD"hi"BY${busyChat.pid}.`) && busyChat.runs() && !/DONE/.test(busyChat.words()) && !busyChat.ends().length, busyChat.words());
busyChat.send('second');
// Claude thinks about the second one now. Mastra then cuts its own request off to add the third.
await sleep(300);
busyChat.send('third');
ok('a message that comes while Claude thinks does not end the work', await until(() => /HEARD"third"/.test(busyChat.words()), 3_000) && busyChat.runs(), busyChat.words());
ok('the end of the work is in the same turn of the chat', await until(() => busyChat.ends().length) && /TESTS DONE/.test(busyChat.words()) && busyChat.ends().length === 1 && busyChat.ends()[0].reason === 'complete', [busyChat.words(), busyChat.ends()]);
ok('each message was given once', ['hi', 'second', 'third'].every(what => busyChat.words().split(`HEARD"${what}"`).length === 2), busyChat.words());
ok('Claude ends when nothing is left to do', await until(() => !busyChat.runs(), 3_000));
const stopped = await talk();
await stopped.chat.abort();
ok('Stop still ends the work', await until(() => !stopped.runs(), 3_000), stopped.words());
const thinking = await talk();
thinking.send('hi');
await until(() => /HEARD"hi"/.test(thinking.words()), 3_000);
thinking.send('more');
await sleep(300);
await thinking.chat.abort();
ok('Stop also ends it while Claude thinks about a message', await until(() => !thinking.runs(), 3_000), thinking.words());

const interrupted = await talk();
interrupted.send('leave-without-answer');
await until(() => interrupted.ends().length || interrupted.seen.some(e => e.type === 'failed'));
const history = JSON.stringify(await interrupted.chat.thread.listActiveMessages());
ok('the unanswered follow-up remains in the chat', history.includes('leave-without-answer'), history);
ok('a clean exit without a new result surfaces a retryable failure',
  /send it again/i.test(JSON.stringify(interrupted.seen)) && !interrupted.ends().some(e => e.reason === 'complete'),
  interrupted.seen.slice(-4));

console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);
