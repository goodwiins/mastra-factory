/** An offline Claude stand-in exercises the real chat and MCP endpoints on loopback. */
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeCode } from './mastra/claude-code.js';

const data = mkdtempSync(join(tmpdir(), 'factory-dispatch-'));
const script = join(data, 'offline.mjs');
const secret = randomUUID();
const auth = createHmac('sha256', secret).update('claude-code').digest('hex');
const free = createServer();
await new Promise<void>(resolve => free.listen(0, '127.0.0.1', resolve));
const address = free.address();
assert(address && typeof address === 'object');
const port = address.port;
await new Promise<void>(resolve => free.close(() => resolve()));
const session = randomUUID();
const rounds = 6;
writeFileSync(script, `#!${process.execPath}
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
const server = JSON.parse(readFileSync(process.argv[process.argv.indexOf('--mcp-config')+1])).mcpServers.mastra;
const say = event => console.log(JSON.stringify(event));
const call = async id => {
  const response = await fetch(server.url, {method: 'POST', headers: server.headers, body: JSON.stringify({
    id, method: 'tools/call', params: {name:'list_cards', arguments: {id}}
  })});
  const text = await response.text();
  if (!text.includes('"text":"card-' + id + '"')) throw new Error('mismatched answer');
};
for await (const line of createInterface({input:process.stdin})) {
  say({...JSON.parse(line), isReplay:true});
  for(let i=0;i<${rounds};i++){
    const n = i * 3;
    if (i % 2) await call(n);
    else if (i === 2) await Promise.all([call(n),wait(10).then(()=>call(n+1)),wait(25).then(()=>call(n+2))]);
    else await Promise.all([call(n),wait(5).then(()=>call(n+1)),wait(12).then(()=>call(n+2))]);
  }
  say({type:'result',is_error:false,usage:{}});
}
`, { mode: 0o700 });
let lookups = 0;
let exit = 1;
try {
  const provider = new ClaudeCode({
    data, port, secret, gate: {claude: script, script: join(process.cwd(), 'hooks/gate.mjs')},
    projects: async () => { lookups++; return [{name:'sample', path:data}]; },
  });
  await provider.start();
  const messages: object[] = [{role:'user',content:'check lists'}];
  const batches: number[] = [];
  for (let i = 0; i < 20; i++) {
    const response = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
      method:'POST', headers:{authorization:'Bearer ' + auth, 'x-thread-id':session},
      body: JSON.stringify({model:'opus-my-mac', messages, tools:[{function:{name:'list_cards'}}]}),
      signal: AbortSignal.timeout(10000),
    });
    const payload: any = await response.json();
    assert(response.ok, JSON.stringify(payload));
    const message = payload.choices[0].message;
    if (!message.tool_calls) break;
    batches.push(message.tool_calls.length);
    messages.push(message);
    for(const tool of message.tool_calls) {
      messages.push({role:'tool', tool_call_id:tool.id, content:'card-' + JSON.parse(tool.function.arguments).id});
    }
  }
  assert.deepEqual(batches, [3,1,3,1,3,1]);
  console.log('PASS single calls, tight and spaced bursts, no extra round trips, each answer reaches its own call');
  assert.equal(lookups, 1);
  console.log('PASS project resolution happens once per process, not once per batch');
  exit = 0;
} catch (error) {
  console.error(error);
} finally {
  rmSync(data, {recursive:true, force:true});
  process.exit(exit);
}
