/**
 * Checks what `claude-log.mjs` reads from Claude Code's session logs. All logs here are made up, in the
 * temporary folder. The owner's real logs are never read.
 *
 * Usage: node claude-log-check.js   (from the folder with `claude-log.mjs`)
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { claudeTools, place } = await import(pathToFileURL(join(process.cwd(), 'claude-log.mjs')).href);

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 800));
};

const CHAT = '11111111-2222-4333-8444-555555555555', OTHER = '99999999-2222-4333-8444-555555555555';
const projects = mkdtempSync(join(tmpdir(), 'claude-log-check-'));
const folder = join(projects, `-Users-made-up-project--claude-worktrees-factory-${CHAT}`);
mkdirSync(join(folder, 'aaaa', 'subagents'), { recursive: true });
mkdirSync(join(projects, `-Users-made-up-project--claude-worktrees-factory-${OTHER}`));

const T = Date.parse('2026-01-01T10:00:00.000Z');
const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();
const use = (seconds: number, id: string, name: string) => JSON.stringify({ type: 'assistant', timestamp: at(seconds), message: { content: [{ type: 'text', text: 'made up' }, { type: 'tool_use', id, name, input: { command: 'made up' } }] } });
const done = (seconds: number, id: string, failed = false) => JSON.stringify({ type: 'user', timestamp: at(seconds), message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: failed, content: 'made up' }] } });

writeFileSync(join(folder, 'aaaa.jsonl'), [
  use(-5, 'early', 'Bash'), done(-4, 'early'),
  use(1, 'one', 'Bash'), done(3, 'one'),
  'this line is not JSON',
  JSON.stringify({ type: 'curious-sprout', timestamp: at(4), message: { content: [{ type: 'tool_use', id: 'odd', name: 'Bash' }] } }),
  JSON.stringify({ type: 'assistant', timestamp: at(4), message: { content: 'only text' } }),
  use(5, 'two', 'Read'), done(6, 'two', true),
  use(7, 'ours', 'mcp__mastra__ask_user'), done(8, 'ours'),
  use(9, 'open', 'Edit'),
  use(10, 'strange', 'Ba\u001b[31msh'), done(11, 'strange'),
  use(60, 'late', 'Bash'), done(61, 'late'),
  '',
].join('\n'));
// A second log of the same chat. It repeats a call of the first, as a resumed session does, and one of its own calls
// began before the last ones of the first.
writeFileSync(join(folder, 'bbbb.jsonl'), [use(1, 'one', 'Bash'), done(3, 'one'), use(2, 'between', 'Write'), done(3, 'between'), use(12, 'three', 'Grep'), done(13, 'three')].join('\n'));
writeFileSync(join(folder, 'aaaa', 'subagents', 'agent-1.jsonl'), [use(14, 'sub', 'Glob'), done(15, 'sub')].join('\n'));
writeFileSync(join(folder, 'aaaa', 'subagents', 'agent-1.meta.json'), '{}');
// Two folders that no chat may reach: one without a chat id, and one with the chat id in the middle of its name.
for (const name of ['-x-factory-', `-Users-made-up-project--claude-worktrees-factory-${CHAT}-old`]) {
  mkdirSync(join(projects, name));
  writeFileSync(join(projects, name, 'cccc.jsonl'), [use(2, 'elsewhere', 'Elsewhere'), done(3, 'elsewhere')].join('\n'));
}

const got = claudeTools({ chat: CHAT, from: T, to: T + 30_000, projects });
const names = got.calls.map((call: { name: string }) => call.name);
ok('a log in the span of time is found', got.found === true, got);
ok('the calls in the span of time, in the order of their start', names.join() === 'Bash,Write,Read,Edit,Ba??31msh,Grep,Glob', names);
ok('a call before or after the span is left out', !got.calls.some((call: { id: string }) => ['early', 'late'].includes(call.id)));
ok('a call that Mastra ran is left out', !names.some((name: string) => name.startsWith('mcp__mastra__')));
ok('a record of an unknown type is left out', !got.calls.some((call: { id: string }) => call.id === 'odd'));
ok('a repeated call counts once', got.calls.filter((call: { id: string }) => call.id === 'one').length === 1);
const by = Object.fromEntries(got.calls.map((call: { id: string }) => [call.id, call]));
ok('start and end are times in milliseconds', by.one.started === T + 1000 && by.one.ended === T + 3000, by.one);
ok('a failed call is marked', by.two.failed === true && by.one.failed === false, by.two);
ok('a call without an answer has no end', by.open.ended === null && by.open.failed === false, by.open);
ok('a call of a subagent is marked', by.sub.agent === true && by.one.agent === false, by.sub);
ok('a name cannot carry control characters', !/[\u0000-\u001f]/.test(names.join()), names);

const none = claudeTools({ chat: CHAT, from: T + 3_600_000, to: T + 3_700_000, projects });
ok('no record in the span of time: not found', none.found === false && none.calls.length === 0, none);
const empty = claudeTools({ chat: OTHER, from: T, to: T + 30_000, projects });
ok('a folder without logs: not found', empty.found === false && empty.calls.length === 0, empty);
const absent = claudeTools({ chat: '00000000-2222-4333-8444-555555555555', from: T, to: T + 30_000, projects });
ok('no folder for the chat: not found', absent.found === false && absent.calls.length === 0, absent);
for (const chat of [undefined, '', '../..', `${CHAT}/..`, 'x'.repeat(36)]) {
  const odd = claudeTools({ chat, from: T, to: T + 30_000, projects });
  ok(`a chat id that is none (${String(chat).slice(0, 12)}): not found`, odd.found === false && odd.calls.length === 0, odd);
}
ok('a projects folder that does not exist: not found', claudeTools({ chat: CHAT, from: T, to: T + 30_000, projects: join(projects, 'gone') }).found === false);

// One more chat for each case below, with the logs `aaaa.jsonl`, `bbbb.jsonl` and so on. An error becomes a FAIL line.
let chats = 0;
const read = (...files: string[][]) => {
  const chat = `22222222-2222-4333-8444-${String(++chats).padStart(12, '0')}`, path = join(projects, `-x-factory-${chat}`);
  mkdirSync(path);
  files.forEach((lines, at) => writeFileSync(join(path, `${'abcd'[at]!.repeat(4)}.jsonl`), lines.join('\n')));
  try {
    return claudeTools({ chat, from: T, to: T + 30_000, projects });
  } catch (error) {
    return { found: String(error), calls: [] };
  }
};
const odd = {
  'a time that is not text': '{"type":"assistant","timestamp":{"toString":null,"valueOf":null},"message":{"content":[]}}',
  'a line that is only null': 'null',
  'a record without a message': JSON.stringify({ type: 'assistant', timestamp: at(2) }),
  'a null among the parts': JSON.stringify({ type: 'assistant', timestamp: at(2), message: { content: [null] } }),
};
for (const [name, line] of Object.entries(odd)) {
  const { found, calls } = read([use(1, 'before', 'Bash'), line, use(3, 'after', 'Read')]);
  ok(`${name} is skipped, and the calls around it stay`, found === true && calls.map((call: { id: string }) => call.id).join() === 'before,after', { found, calls });
}
const twice = read(
  [use(5, 'later-first', 'Bash'), done(6, 'later-first'), use(7, 'later-second', 'Read'), done(8, 'later-second')],
  [use(2, 'later-first', 'Bash'), done(3, 'later-first'), use(9, 'later-second', 'Read'), done(10, 'later-second')],
).calls;
ok('a repeated call keeps its earliest start and end, in any order of the files', twice.map((call: { started: number; ended: number }) => [call.started - T, call.ended - T]).join() === '2000,3000,7000,8000', twice);
const ids = read([use(1, 'bad \u001b[31mid', 'Bash'), done(2, 'bad \u001b[31mid'), use(3, 'toolu_01-Good', 'Read')]).calls;
ok('a call with an odd id is left out', ids.map((call: { id: string }) => call.id).join() === 'toolu_01-Good', ids);
const long = read([use(1, 'long', 'L'.repeat(100))]).calls;
ok('a long name is cut to 80 characters', long[0]?.name === 'L'.repeat(80), long);
const side = read([JSON.stringify({ ...JSON.parse(use(1, 'side', 'Bash')), isSidechain: true }), JSON.stringify({ ...JSON.parse(use(2, 'main', 'Bash')), isSidechain: false })]).calls;
ok('a call of a side chain in a main log is marked', side[0]?.agent === true && side[1]?.agent === false, side);

// Where the calls go among the steps of a trace.
const steps = [
  { id: 'run', parent: null, type: 'agent_run', name: "agent run: 'code-agent'", model: null, started: T, seen: T + 30_000, ended: true },
  { id: 'first', parent: 'run', type: 'model_generation', name: "llm: 'opus-my-mac'", model: 'opus-my-mac', started: T, seen: T + 8_000, ended: true },
  { id: 'watcher', parent: 'run', type: 'model_generation', name: "llm: 'opus'", model: 'opus', started: T, seen: T + 30_000, ended: true },
  { id: 'second', parent: 'run', type: 'model_generation', name: "llm: 'opus-my-mac'", model: 'opus-my-mac', started: T + 11_500, seen: T + 13_500, ended: true },
];
const placed = place(got.calls, steps);
const where = Object.fromEntries(placed.map((step: { id: string; parent: string | null }) => [step.id, step.parent]));
ok('a call goes under the -my-mac model step that was running', where['claude:one'] === 'first' && where['claude:three'] === 'second', where);
ok('a call outside every such step stands at the top', where['claude:open'] === null && where['claude:sub'] === null, where);
const shown = Object.fromEntries(placed.map((step: { id: string }) => [step.id, step]));
ok('the name says where the call comes from', shown['claude:one'].name === "claude code: 'Bash'" && shown['claude:sub'].name === "claude code agent: 'Glob'", [shown['claude:one'].name, shown['claude:sub'].name]);
ok('a call without an answer is not ended', shown['claude:open'].ended === false && shown['claude:open'].seen === shown['claude:open'].started, shown['claude:open']);
ok('a failed call stays failed', shown['claude:two'].failed === true && shown['claude:two'].ended === true, shown['claude:two']);
ok('no calls, no steps', place([], steps).length === 0);
const under = (seconds: number, ...among: object[]) => place([{ id: 'x', name: 'Bash', started: T + seconds * 1000, ended: null, failed: false, agent: false }], among)[0].parent;
const model = { id: 'model', parent: null, type: 'model_generation', name: "llm: 'opus-my-mac'", model: 'opus-my-mac', started: T, seen: T + 8_000, ended: true };
ok('a model step that has not ended is still open', under(20, { ...model, ended: false }) === 'model' && under(20, model) === null);
const abandoned = [{ ...model, id: 'abandoned', seen: T + 1_000, ended: false }, { ...model, id: 'next', started: T + 10_000, seen: T + 20_000 }];
ok('a model step that was cut off takes no calls of a later one, or after it', under(25, ...abandoned) === null && under(15, ...abandoned) === 'next', [under(25, ...abandoned), under(15, ...abandoned)]);
ok('of two model steps that overlap, the later one gets the call', under(5, model, { ...model, id: 'later', started: T + 4_000 }) === 'later');
ok('a step counts by its model alone', under(5, { ...model, name: 'llm' }) === 'model');
ok('a step counts by its name alone', under(5, { ...model, model: null }) === 'model');
ok('a step of another type takes no calls', under(5, { ...model, type: 'agent_run' }) === null);

console.log(bad ? `${bad} failed` : 'All passed');
process.exit(bad ? 1 : 0);
