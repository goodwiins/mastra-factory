/** Real claude, made-up tools. */
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { ClaudeCode } from './mastra/claude-code.js';
const data = mkdtempSync(join(realpathSync(tmpdir()), 'claude-data-'));
await new ClaudeCode({ data, secret: 's', port: 4199, projects: async () => [] }).start();
const key = createHmac('sha256', 's').update('claude-code').digest('hex');
const post = (body: object, auth = key) => fetch('http://127.0.0.1:4199/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify({ model: 'sonnet', stream: true, ...body }) });
const read = async (res: Response) => {
  let words = ''; const calls: any[] = []; let end = '';
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const c = JSON.parse(line.slice(6)); if (c.error) return { error: c.error.message, words, calls, end };
    const { delta, finish_reason } = c.choices[0]; words += delta.content ?? ''; calls.push(...(delta.tool_calls ?? [])); end = finish_reason ?? end;
  }
  return { words, calls, end };
};
console.log('wrong key', (await post({ messages: [] }, 'x'.repeat(64))).status);
const tools = [{ type: 'function', function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } }];
const messages: any[] = [{ role: 'system', content: 'You are a coding agent. Use tools to read files.' }, { role: 'user', content: 'Read a.txt and b.txt and tell me both words. Then list every tool you have.' }];
for (let step = 0; step < 6; step++) {
  const r = await read(await post({ messages, tools }));
  console.log(step, r.end, JSON.stringify(r.words), r.calls.map(c => `${c.function.name}${c.function.arguments}`), r.error ?? '');
  if (r.end !== 'tool_calls') break;
  messages.push({ role: 'assistant', content: r.words, tool_calls: r.calls });
  for (const c of r.calls) messages.push({ role: 'tool', tool_call_id: c.id, content: c.function.arguments.includes('a.txt') ? 'PLUM' : 'KIWI' });
}
const first = await read(await post({ tools, messages: messages.slice(0, 2) }));
const steered = await read(await post({ tools, messages: [...messages.slice(0, 2), { role: 'assistant', content: '', tool_calls: first.calls }, ...first.calls.map(c => ({ role: 'tool', tool_call_id: c.id, content: 'PLUM' })), { role: 'user', content: 'Stop. Do not read any more files. Reply with only the word MANGO.' }] }));
console.log('message while working', steered);
const later = await read(await post({ tools, messages: [...messages, { role: 'assistant', content: 'PLUM, KIWI' }, { role: 'user', content: 'Which word came from b.txt? One word, no tools.' }] }));
console.log('later turn', later);
process.exit();
