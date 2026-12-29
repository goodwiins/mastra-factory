// Run the locked chat path with a deterministic executable inside the test home.
// It asks for the current commit via the normal MCP bridge and streams the answer.
// No real agent is invoked. The fixture accepts only the single fixed Git read.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomUUID, createHmac} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {measureSessions} from './sessions.mjs';

async function standIn() {
  const {readFileSync}=await import('node:fs');
  const config = process.argv[process.argv.indexOf('--mcp-config')+1];
  const mcp=JSON.parse(readFileSync(config)).mcpServers.mastra;
  for await (const _ of process.stdin) { /* read the prompt */ }
  const response=await fetch(mcp.url,{
    method:'POST',headers:mcp.headers,signal:AbortSignal.timeout(10000),
    body:JSON.stringify({id:1,method:'tools/call',params:{name:'execute_command',arguments:{command:'git rev-parse HEAD'}}}),
  });
  const event=(await response.text()).split('\n').find(l=>l.startsWith('data: '));
  const text=JSON.parse(event.slice(6)).result.content[0].text;
  if(!/^[0-9a-f]{40}$/.test(text)) throw Error('Missing revision');
  console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text}}}));
  console.log(JSON.stringify({type:'result',is_error:false,usage:{}}));
}

async function serve(module,data) {
  process.once('disconnect',()=>process.exit(0));
  const {ClaudeCode}=await import(pathToFileURL(module).href);
  const listener=createServer();
  await new Promise(ok=>listener.listen(0,'127.0.0.1',ok));
  const {port}=listener.address();
  await new Promise(ok=>listener.close(ok));
  const secret=randomUUID();
  const auth=createHmac('sha256',secret).update('claude-code').digest('hex');
  const provider=new ClaudeCode({data,secret,port,projects:async()=>{throw Error('Only the locked provider can run here.')}});
  await provider.start();
  process.send({port,auth});
}

async function client({port,auth},execute) {
  const messages=[{role:'user',content:'What is the current commit?'}];
  const headers={'x-thread-id':randomUUID(),authorization:'Bearer '+auth,'content-type':'application/json'};
  const post=async stream=>{
    const response=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{
      method:'POST',headers,signal:AbortSignal.timeout(15000),
      body:JSON.stringify({model:'opus',stream,messages,tools:[{function:{name:'execute_command'}}]}),
    });
    if(!response.ok) throw Error('Loopback chat returned HTTP '+response.status+' '+await response.text());
    return response;
  };
  const message=(await (await post(false)).json()).choices[0].message;
  assert.equal(message.tool_calls?.length,1);
  const [call]=message.tool_calls;
  assert.equal(call.function.name,'execute_command');
  assert.deepEqual(JSON.parse(call.function.arguments),{command:'git rev-parse HEAD'});
  const result=await execute();
  assert.equal(result.exitCode,0,result.stderr);
  const content=result.stdout.trim();
  messages.push(message,{role:'tool',tool_call_id:call.id,content});
  const answer=await post(true);
  let text='',at;
  for await(const part of answer.body) {
    text+=Buffer.from(part).toString();
    if(!at && text.includes('"content":"'+content+'"')) at=performance.now();
  }
  assert(at && text.includes('[DONE]'),'The streamed reply did not contain the requested Git revision.');
  return {result,at};
}

export function scratchBridge(ctx,side) {
  // Inject only the scratch home. Both CLI paths use it and the worker inherits
  // only the local PATH, HOME and TMPDIR. A changed provider stops this test.
  const file='mastra/claude-code.ts';
  const original=readFileSync(join(ctx.dirs[side],'src',file),'utf8');
  const code=original.replace("import { userInfo } from 'node:os';",
    "const userInfo = () => ({homedir:process.env.HOME,username:'fixture'});");
  assert(code!==original && !code.includes("from 'node:os'"));
  assert.equal(code.split("join(home, '.local/bin/claude')").length,3);
  return ctx.bundle(side,file,code);
}

export async function measureChat(ctx,cold=false,upgrade=false) {
  const workers=[], peers={};
  const bin=ctx.folder('home','.local','bin');
  mkdirSync(bin,{recursive:true});
  writeFileSync(join(bin,'claude'),'#!'+process.execPath+'\n('+standIn.toString()+')();\n',{mode:0o700});
  try {
    for(const side of ctx.sides) {
      const data=ctx.folder(side,'stream'+(upgrade?'-upgrade':cold?'-cold':''));
      mkdirSync(data);
      const child=fork(import.meta.filename,['--serve',scratchBridge(ctx,side),data],{
        env:{PATH:process.env.PATH,HOME:ctx.folder('home'),TMPDIR:ctx.folder('tmp')},
        cwd:data,stdio:['ignore','ignore','inherit','ipc'],
      });
      workers.push(child);
      const [details]=await once(child,'message',{signal:AbortSignal.timeout(15000)});
      peers[side]=execute=>client(details,execute);
    }
    await measureSessions(ctx,cold,peers,upgrade);
  } finally {
    await Promise.all(workers.map(async child=>{
      if(child.exitCode!==null || child.signalCode) return;
      const exited=once(child,'exit');
      if(child.connected) child.disconnect();
      await exited;
    }));
  }
}

if(process.argv[2]==='--serve') await serve(process.argv[3],process.argv[4]);
