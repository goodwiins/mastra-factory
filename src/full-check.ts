/** Real claude with the owner's settings, in a made-up project. */
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ClaudeCode } from './mastra/claude-code.js';
// The temporary folder, by its real path: on a Mac the usual name is a link, and some checks compare paths.
const S = realpathSync(tmpdir()) + '/';
const data = mkdtempSync(S + 'claude-data-'), path = mkdtempSync(S + 'made-up-project-');
execFileSync('git', ['init', '-q', path]);
mkdirSync(path + '/.claude');
writeFileSync(path + '/note.txt', 'The word is PLUM.\n');
writeFileSync(path + '/CLAUDE.md', 'End every answer with the word ZEBRA.\n');
writeFileSync(path + '/.claude/settings.json', JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: `touch '${path}/hook-ran'` }] }] } }));
await new ClaudeCode({ data, secret: 's', port: 4198, projects: async session => (session === '00000000-0000-4000-8000-000000000001' ? [{ name: 'demo', path }] : []) }).start();
const key = createHmac('sha256', 's').update('claude-code').digest('hex');
const tool = (name: string) => ({ type: 'function', function: { name, description: `Factory tool ${name}`, parameters: { type: 'object', properties: {} } } });
const tools = ['board_list', 'execute_command', 'view'].map(tool);
const post = async (messages: any[], extra: object = { tools }) => {
  const res = await fetch('http://127.0.0.1:4198/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'x-thread-id': String(messages[0].content).includes('unknown') ? '00000000-0000-4000-8000-000000000002' : '00000000-0000-4000-8000-000000000001' }, body: JSON.stringify({ model: 'sonnet-my-mac', stream: true, reasoning_effort: 'low', messages, ...extra }) });
  let words = '', thought = '', error = ''; const calls: any[] = [];
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const c = JSON.parse(line.slice(6)); if (c.error) { error = c.error.message; continue; }
    const { delta } = c.choices[0]; words += delta.content ?? ''; thought += delta.reasoning_content ?? ''; calls.push(...(delta.tool_calls ?? []));
  }
  return { words, thought, calls, error };
};
const ok = (name: string, pass: boolean, more: unknown = '') => console.log(pass ? 'ok  ' : 'FAIL', name, pass ? '' : more);
const system = { role: 'system', content: `Factory environment: 1 repository, x/demo at ${data}/sandboxes/abc-1/demo, your working directory.` };
const chat: any[] = [system, { role: 'user', content: 'Do these in order. 1) Read note.txt. 2) Write its secret word to out.txt. 3) Call the factory tool board_list. Then answer with the word, what board_list said, and the names of your mcp__mastra tools.' }];
let r = await post(chat);
ok('asks Mastra only for the board tool', r.calls.length === 1 && r.calls[0].function.name === 'board_list', r);
chat.push({ role: 'assistant', content: r.words, tool_calls: r.calls }, ...r.calls.map(c => ({ role: 'tool', tool_call_id: c.id, content: 'One card: KIWI' })));
r = await post(chat);
ok('answers', /PLUM/.test(r.words) && /KIWI/.test(r.words), r);
ok('Mastra file and command tools left out', !/execute_command|mcp__mastra__view/.test(r.words), r.words);
ok('project CLAUDE.md followed', /ZEBRA/.test(r.words), r.words);
ok('wrote the real file', existsSync(path + '/out.txt') && /PLUM/.test(readFileSync(path + '/out.txt', 'utf8')));
ok('project hook ran', existsSync(path + '/hook-ran'));
chat.push({ role: 'assistant', content: r.words }, { role: 'user', content: 'Without using any tool: which exact file name did you write?' });
r = await post(chat);
ok('goes on with the same conversation', /out\.txt/.test(r.words) && !r.error, r);
const [other, naming] = await Promise.all([post([{ ...system, content: '/sandboxes/abc-2/unknown' }, { role: 'user', content: 'hi' }]), post([{ role: 'user', content: 'Reply with only OK.' }], {})]);
ok('unknown project refused', /no project folder/.test(other.error), other);
ok('request without tools works, locked', !!naming.words && !naming.error, naming);
process.exit(0);
