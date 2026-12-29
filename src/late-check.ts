/**
 * Checks what happens when the owner does not answer an Allow or Deny question in time: the action is refused
 * with a reason, what Claude says reaches the chat, and the question does not stay open. Everything is made up.
 * A small script stands in for `claude`, so no model runs.
 *
 * The first part plays Mastra. The second part uses Mastra's own chat, to see that it takes the end of a question
 * from this server and shows the words that follow.
 *
 * Usage: node late-check.mjs   (it needs hooks/gate.mjs in the current folder, or in one above it)
 */
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { MockMemory } from '@mastra/core/memory';
import { InMemoryStore } from '@mastra/core/storage';

import { Chats } from './mastra/chats.js';
import { ClaudeCode } from './mastra/claude-code.js';

const T = mkdtempSync(join(tmpdir(), 'late-check-'));
const KEY = createHmac('sha256', 's').update('claude-code').digest('hex');
const WAIT = 3_000, HOLD = 6_000;
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1200));
};
/** Fails instead of hanging when something never comes. */
const soon = <Value>(what: Promise<Value>, ms = 15_000) => Promise.race([what, sleep(ms).then(() => undefined)]);

/**
 * It "calls" `rm dummy.txt`, runs the gate for it as Claude Code does, and says what the gate said. With `slow` it then works on.
 * With `background` it first ends a turn while something of it still runs, as Claude Code does with its agents. With `quiet`
 * nothing comes after that turn, with `short` the work is over just before that turn is, and with `ambient` what runs is not
 * part of the work.
 */
const claude = join(T, 'claude');
writeFileSync(join(T, 'claude.mjs'), `import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const [{ hooks: [hook] }] = JSON.parse(readFileSync(arg('--settings'), 'utf8')).hooks.PreToolUse;
const session_id = crypto.randomUUID();
const say = event => console.log(JSON.stringify({ session_id, ...event }));
const speak = text => say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
for await (const line of createInterface({ input: process.stdin })) {
  const { uuid, message } = JSON.parse(line);
  say({ type: 'user', isReplay: true, uuid, message });
  if (message.content.includes('background')) {
    const ambient = message.content.includes('ambient');
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a', task_type: 'local_agent', description: 'Reads the code', ambient }] });
    speak('STARTED.');
    if (message.content.includes('short')) say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    say({ type: 'result', is_error: false, result: 'x', usage: {} });
    if (message.content.includes('crash')) process.exit(17);
    if (message.content.includes('signal')) process.kill(process.pid, 'SIGTERM');
    await new Promise(done => setTimeout(done, ambient ? 60_000 : 1_000));
    if (message.content.includes('quiet')) process.exit(0);
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
  }
  const child = spawn('/bin/sh', ['-c', hook.command]);
  let why = '';
  child.stderr.on('data', data => (why += data));
  const code = await new Promise(done => {
    child.on('close', done);
    child.stdin.end(JSON.stringify({ session_id, cwd: process.cwd(), hook_event_name: 'PreToolUse', permission_mode: 'acceptEdits', tool_name: 'Bash', tool_input: { command: 'rm dummy.txt' }, tool_use_id: 'toolu_1' }));
  });
  if (code === 0) rmSync('dummy.txt');
  speak(code === 0 ? 'KUMQUAT it ran.' : 'KUMQUAT it was blocked: ' + why);
  if (message.content.includes('slow')) await new Promise(done => setTimeout(done, 60_000));
  say({ type: 'result', is_error: false, result: 'x', usage: {} });
}
`);
writeFileSync(claude, `#!${process.execPath}\nimport('${join(T, 'claude.mjs')}');\n`, { mode: 0o755 });

const project = () => {
  const path = mkdtempSync(join(T, 'project-'));
  writeFileSync(join(path, 'dummy.txt'), 'x');
  return { path, there: () => existsSync(join(path, 'dummy.txt')) };
};
/** The project of each session. */
const places = new Map<string, string>();
type Side = NonNullable<ConstructorParameters<typeof ClaudeCode>[0]['chats']>;
async function connector(port: number, chats: Side) {
  const data = mkdtempSync(join(T, 'data-'));
  await new ClaudeCode({
    data, secret: 's', port, chats,
    projects: async session => (places.has(session) ? [{ name: 'made', path: places.get(session)! }] : []),
    gate: { claude, wait: WAIT, hold: HOLD, mode: 'acceptEdits' },
  }).start();
  return data;
}

type Turn = { words: string; calls: any[]; error: string };
const tools = [{ type: 'function', function: { name: 'ask_user', description: 'Asks.', parameters: { type: 'object', properties: {} } } }];
async function post(port: number, session: string, messages: any[]): Promise<Turn> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'x-thread-id': session }, body: JSON.stringify({ model: 'sonnet-my-mac', stream: true, messages, tools }) });
  const turn: Turn = { words: '', calls: [], error: '' };
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const chunk = JSON.parse(line.slice(6));
    if (chunk.error) turn.error = chunk.error.message;
    else (turn.words += chunk.choices[0].delta.content ?? ''), turn.calls.push(...(chunk.choices[0].delta.tool_calls ?? []));
  }
  return turn;
}
/** Starts a chat up to its question. `answer` then sends what Mastra would send for an answer. */
async function ask(port: number, order = 'go') {
  const session = randomUUID(), made = project();
  places.set(session, made.path);
  const messages: any[] = [{ role: 'user', content: order }];
  const first = await post(port, session, messages), { calls } = first;
  const answer = (said: string) =>
    post(port, session, [...messages, { role: 'assistant', content: '', tool_calls: calls }, { role: 'tool', tool_call_id: calls[0]?.id, content: JSON.stringify({ content: `User answered: ${said}`, isError: false }) }]);
  return { session, call: calls[0]?.id as string, name: calls[0]?.function.name, first, answer, ...made };
}

/** Part one: this file plays Mastra. */
const closed: { session: string; call: string; words: string }[] = [];
let closes: boolean | 'gone' = true;
const data = await connector(4413, {
  close: async (session, call, words) => (closed.push({ session, call, words }), closes),
  status: async () => [{ kind: 'question', since: 1_000_000, title: 'A card\n\u001b[31mwith tricks', session: 'x' }],
});

const inTime = await ask(4413);
const allowed = await inTime.answer('Allow once');
ok('an answer in time still counts', inTime.name === 'ask_user' && !inTime.there() && /KUMQUAT it ran/.test(allowed.words) && !allowed.error, allowed);

const one = await ask(4413);
await sleep(WAIT + 1_500);
ok('at the limit the action is refused, and the question is closed once', one.there() && closed.length === 1 && closed[0]!.call === one.call && closed[0]!.session === one.session, closed);
const shown = closed[0]?.words ?? '';
ok('what the closed question says is not an Allow', !!shown && !/^(Allow|Always)/.test(shown), shown);
// Mastra answers a closed question with its next request.
const end = await soon(one.answer(shown || 'none'));
ok('what Claude said after the limit reaches the chat', /KUMQUAT it was blocked/.test(end?.words ?? '') && !end?.error, end);
ok('Claude was told that nobody answered, and to stop', /did not answer/.test(end?.words ?? '') && /Stop here/.test(end?.words ?? '') && /Do not try it again/.test(end?.words ?? ''), end);
ok('nothing is said about a late answer, because there was none', !/after the time limit/.test(end?.words ?? ''), end);

closes = false;
const two = await ask(4413);
await sleep(WAIT + 1_500);
const late = await soon(two.answer('Allow once'));
ok('a late Allow does not run the action', two.there(), late);
ok('a late Allow gets a clear result, with what Claude said', /after the time limit/.test(late?.words ?? '') && /KUMQUAT it was blocked/.test(late?.words ?? '') && !late?.calls.length && !late?.error, late);

const three = await ask(4413, 'slow');
await sleep(HOLD + 2_000);
const last = await soon(three.answer('Allow once'));
ok('what Claude said is kept when the run is stopped at the last limit', /KUMQUAT it was blocked/.test(last?.words ?? '') && /was stopped here/.test(last?.words ?? '') && three.there() && !last?.error, last);
ok('no run is left', !readdirSync(join(data, 'claude')).some(name => name.startsWith('run-')));

/** The status route. */
const look = existsSync(join(data, 'claude/status.curl')) ? (/Bearer ([0-9a-f]{64})/.exec(readFileSync(join(data, 'claude/status.curl'), 'utf8'))?.[1] ?? '') : '';
const status = (key: string, method = 'GET', path = '/status') => fetch(`http://127.0.0.1:4413${path}`, { method, headers: { authorization: `Bearer ${key}` } });
ok('the status needs its own key', (await status('x')).status === 401 && (await status(KEY)).status === 401 && look.length === 64);
ok('and that key opens nothing else', (await status(look, 'GET', '/v1/models')).status === 401 && (await status(look, 'POST', '/v1/chat/completions')).status === 401 && (await status(look, 'POST')).status === 405);
const four = await ask(4413);
const text = await (await status(look)).text();
ok('the status names titles, on one line each and without control characters', /^factory\t1\t1\n/.test(text) && text.includes('question\t1000\tA card [31mwith tricks\n') && /\nagent\t\d+\t/.test(text) && !text.includes('\u001b'), text);
await four.answer('Deny');

/** Runs that nobody comes back for. */
const listed = async () => Number((await (await status(look)).text()).split('\t')[1]);
closes = 'gone';
await ask(4413);
await sleep(WAIT + 1_500);
ok('a run whose chat was deleted is not listed after the limit', (await listed()) === 0, await listed());
closes = false;
await ask(4413);
await sleep(WAIT + 1_500);
ok('a run that waits for a late answer is listed', (await listed()) === 1, await listed());
await sleep(HOLD + 1_000);
ok('but not for ever', (await listed()) === 0, await listed());

/** Work that goes on in the background after a turn of Claude Code. */
const five = await ask(4413, 'background');
ok('a question that comes after a turn, from background work, is asked in the chat', five.name === 'ask_user' && /STARTED/.test(five.first.words) && !five.first.error, five.first);
const go = await soon(five.answer('Allow once'));
ok('its answer counts, and what Claude says then reaches the chat', !five.there() && /KUMQUAT it ran/.test(go?.words ?? '') && !go?.error, go);
const short = await ask(4413, 'background short');
ok('also when that work was over just before the turn was', short.name === 'ask_user' && /STARTED/.test(short.first.words) && !short.first.error, short.first);
await soon(short.answer('Deny'));
const six = await ask(4413, 'background quiet');
ok('background work that ends without a word ends the turn too', /STARTED/.test(six.first.words) && !six.first.calls.length && !six.first.error, six.first);
for (const [how, reason] of [['crash', '17'], ['signal', 'SIGTERM']]) {
  const { first } = await ask(4413, `background ${how}`);
  ok(`an intermediate success does not hide a background ${how}`, first.error.includes(reason) && first.words.includes('STARTED.'), first);
}
const seven = await soon(ask(4413, 'background ambient'), 5_000);
ok('what is not part of the work does not hold the turn', /STARTED/.test(seven?.first.words ?? '') && !seven?.first.calls.length && !seven?.first.error, seven?.first);

/** Part two: Mastra's own chat, with this connector as its model. */
const session = randomUUID(), real = project();
places.set(session, real.path);
const agent = new Agent({
  id: 'made-up', name: 'made-up', instructions: 'Made up.',
  model: { providerId: 'claude-code', modelId: 'sonnet-my-mac', url: 'http://127.0.0.1:4411/v1', apiKey: KEY, headers: { 'x-thread-id': session } },
});
const storage = new InMemoryStore();
const controller = new AgentController({ id: 'code', storage, memory: new MockMemory({ storage }), agent, modes: [{ id: 'build', name: 'Build', default: true, defaultModelId: 'claude-code/sonnet-my-mac' }] as never });
const chats = new Chats([controller], async id => ({ orgId: 'o', userId: 'u', title: `Card ${id.slice(0, 4)}` }));
await connector(4411, chats);
await controller.init();
const chat = await controller.createSession({ id: session, resourceId: session, threadId: session });
// The factory lets this tool run without Mastra's own approval. The question itself is what waits.
await chat.permissions.setForTool({ toolName: 'ask_user', policy: 'allow' });
const events: any[] = [];
chat.subscribe(event => void events.push(event));
void chat.sendMessage({ content: 'go' }).catch(error => events.push({ type: 'failed', error: String(error) }));
const until = async (what: () => unknown, ms = 10_000) => {
  for (const stop = Date.now() + ms; Date.now() < stop && !what(); ) await sleep(50);
  return Boolean(what());
};
const waiting = () => [...chat.displayState.get().pendingSuspensions.values()];
ok('Mastra: the question is shown', await until(() => waiting().length === 1), events.slice(-3));
const busy = await chats.status();
ok('Mastra: the status lists it as one question', busy.length === 1 && busy[0]!.kind === 'question' && /^Card .*a question$/.test(busy[0]!.title), busy);
ok('Mastra: after the limit it is not shown any more', await until(() => !waiting().length, WAIT + 5_000), waiting());
ok('Mastra: the chat goes on to its end', await until(() => events.some(({ type, reason }) => type === 'agent_end' && reason !== 'suspended')), events.slice(-3));
const kept = JSON.stringify(await chat.thread.listActiveMessages());
ok('Mastra: what Claude said is in the chat, and the question has its result', /KUMQUAT it was blocked/.test(kept) && /Nobody answered in time/.test(kept), kept);
ok('Mastra: the action did not run, and nothing works or waits', real.there() && !(await chats.status()).length, await chats.status());

console.log(bad ? `${bad} FAILED` : 'all passed');
process.exit(bad ? 1 : 0);
