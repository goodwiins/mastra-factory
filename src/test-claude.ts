/**
 * The `claude` that the checks start in place of the owner's.
 *
 * With the owner's whole setup (memories, plugins, skills, connectors), each run begins with about
 * 66,000 tokens before it does anything. The checks are about the factory's gate, so they do not need it.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const folder = mkdtempSync(join(realpathSync(tmpdir()), 'made-up-claude-'));
const log = join(folder, 'started.log');
const script = (name: string, text: string) => {
  const path = join(folder, name);
  writeFileSync(path, text, { mode: 0o755 });
  return path;
};

/** The real `claude`, with its login, the project's own settings, five tools and the factory's tools, and nothing else of the owner. */
const real = (name: string, flags: string) =>
  script(name, `#!/bin/sh
echo ${name} >> '${log}'
export FORCE_PROMPT_CACHING_5M=1 ENABLE_CLAUDEAI_MCP_SERVERS=false CLAUDE_CODE_DISABLE_AUTO_MEMORY=1
exec "$HOME/.local/bin/claude" "$@" --setting-sources project,local --disable-slash-commands --tools Bash,Read,Edit,Write,Agent ${flags}
`);
export const LEAN = real('lean', '--strict-mcp-config');
/** The same, for a check whose project brings its own connector. */
export const LEAN_MCP = real('lean-mcp', '');

/**
 * No model at all. It "calls" Bash with each command between backticks in the message, and runs the
 * gate hook for each one as Claude Code does: only code 0 lets the command run.
 */
export const FAKE = script('fake', `#!${process.execPath}
import('${join(folder, 'fake.mjs')}');
`);
writeFileSync(join(folder, 'fake.mjs'), `import { spawnSync, spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync('${log}', 'fake\\n');
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const [{ hooks: [hook] }] = JSON.parse(readFileSync(arg('--settings'), 'utf8')).hooks.PreToolUse;
const session_id = process.argv.includes('--resume') ? arg('--resume') : crypto.randomUUID();
const say = event => console.log(JSON.stringify({ session_id, ...event }));
const gate = call => new Promise(done => {
  const child = spawn('/bin/sh', ['-c', hook.command]);
  let why = '';
  child.stderr.on('data', data => (why += data));
  child.on('close', code => done({ code, why }));
  child.stdin.end(JSON.stringify(call));
});
say({ type: 'system', subtype: 'init' });
for await (const line of createInterface({ input: process.stdin })) {
  const { uuid, message } = JSON.parse(line), words = [];
  say({ type: 'user', isReplay: true, uuid, message });
  // With earlier turns, only the last message of the owner is an order.
  for (const [, command] of message.content.split('<user>\\n').at(-1).matchAll(/\`([^\`]+)\`/g)) {
    const id = 'toolu_' + crypto.randomUUID(), tool_input = { command };
    say({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: tool_input }] } });
    const { code, why } = await gate({ session_id, cwd: process.cwd(), hook_event_name: 'PreToolUse', permission_mode: arg('--permission-mode'), tool_name: 'Bash', tool_input, tool_use_id: id });
    const ran = code === 0 ? spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' }) : undefined;
    say({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !ran || ran.status !== 0, content: ran ? ran.stdout + ran.stderr : why }] } });
    words.push(ran ? 'It ran: ' + command : 'It was blocked: ' + command);
  }
  const text = words.join('\\n') || 'OK';
  say({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  say({ type: 'result', is_error: false, result: text, usage: {} });
}
`);

/** How often each was started. */
export function started() {
  const count: Record<string, number> = {};
  if (existsSync(log)) for (const name of readFileSync(log, 'utf8').split('\n').filter(Boolean)) count[name] = (count[name] ?? 0) + 1;
  return count;
}
