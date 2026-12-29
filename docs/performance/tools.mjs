import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHmac, randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

export function measureTools({sides, samples, folder, bundle, record, note, root}, interval=0) {
  if (interval) note("idleBeforeSampleMs", interval);
  for(const side of sides) {
    const module = bundle(side,'mastra/claude-code.ts');
    const data = folder(side,interval?'quiet-bridge':'bridge');
    mkdirSync(data);
    execFileSync(process.execPath,[import.meta.filename,'--worker',module,data,String(samples),root,String(interval)],
      {stdio:'inherit', timeout:30000 + samples*2500});
    const {durations,stats} = JSON.parse(readFileSync(join(data,'measurements.json')));
    for (const [name,values] of Object.entries(durations)) for (const ms of values) record('bridge.'+name,side,ms);
    assert.equal(stats.questions,samples+1);
    assert.equal(stats.calls,7*(samples+1));
    if (side==='after') {
      assert.equal(stats.folders,1);
      assert.equal(stats.turns,4*(samples+1));
    }
    note(side+'Bridge',stats);
  }
}

// A stand-in executable exercises the actual HTTP chat, MCP and permission handler.
// Timings use Deny. The separate mixed regression sends both choices to a fake CLI.
// No command, real model or system hook is invoked.
async function offline(samples, interval, mixed) {
  const {readFileSync,writeFileSync} = await import('node:fs');
  const {dirname,join} = await import('node:path');
  const {createInterface} = await import('node:readline');
  const {setTimeout:pause} = await import('node:timers/promises');
  const config=process.argv[process.argv.indexOf('--mcp-config')+1];
  const mcp=JSON.parse(readFileSync(config)).mcpServers.mastra;
  const gate=JSON.parse(readFileSync(join(dirname(config),'gate.json')));
  const say=event=>console.log(JSON.stringify(event));
  const post=(url,headers,body)=>fetch(url,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
  async function call(id) {
    const request={id,method:'tools/call',params:{name:'list_cards',arguments:{id}}};
    const text=await (await post(mcp.url,mcp.headers,request)).text();
    if(!text.includes('"text":"answer-'+id+'"')) throw Error('wrong tool result');
  }
  const timed={single:[],question:[],burst:[],spaced:[]};
  for await (const line of createInterface({input:process.stdin})) {
    const message=JSON.parse(line);
    say({...message,isReplay:true});
    if(message.message.content==='launch') {
      say({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'ready'}}});
    } else if (mixed) {
      // These are questions only. The stand-in has no code that executes the named operation.
      const permission=async (i,expect)=>{
        const label=(expect?'yes-':'no-')+i;
        const response=await post(gate.url,{authorization:'Bearer '+gate.secret},{
          tool_name:'Bash',tool_input:{command:'rm fixture-'+label+'.txt'},tool_use_id:label,
          hook_event_name:'PreToolUse',permission_mode:'default',
        });
        if((await response.json()).allow!==expect) throw Error('Mismatched owner choice for '+label);
      };
      for(let i=0;i<samples;i++) {
        const choices=i%2===0?[true,false]:[false,true];
        await Promise.all([call(i*2),permission(i,choices[0]),call(i*2+1),permission(i,choices[1])]);
      }
      writeFileSync(join(process.cwd(),'mixed-done'),'all answers matched');
    } else {
      for (const kind of Object.keys(timed)) for (let i=0;i<=samples;i++) {
        // Optional control. Let every 150 ms timer left by the old bridge expire
        // before sending another group. The quiet time is outside the measurement.
        if (interval) await pause(interval);
        const id=i*3;
        const t=performance.now();
        if(kind==='single') await call(id);
        if(kind==='burst') await Promise.all([call(id),pause(5).then(()=>call(id+1)),pause(12).then(()=>call(id+2))]);
        if(kind==='spaced') await Promise.all([call(id),pause(10).then(()=>call(id+1)),pause(25).then(()=>call(id+2))]);
        if(kind==='question') {
          const res=await post(gate.url,{authorization:'Bearer '+gate.secret},
            {tool_name:'Bash',tool_input:{command:'rm made-up.txt'},tool_use_id:'test-'+i,hook_event_name:'PreToolUse',permission_mode:'default'});
          if((await res.json()).allow!==false) throw Error('missing Deny');
        }
        if(i) timed[kind].push(performance.now()-t);
      }
      writeFileSync(join(process.cwd(),'times.json'),JSON.stringify(timed));
    }
    say({type:'result',is_error:false,usage:{}});
  }
}

async function worker(module,data,samples,root,interval,mixed) {
  const {ClaudeCode} = await import(pathToFileURL(module).href);
  const listener=createServer();
  await new Promise(resolve=>listener.listen(0,'127.0.0.1',resolve));
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));
  const secret=randomUUID(), session=randomUUID();
  const auth=createHmac('sha256',secret).update('claude-code').digest('hex');
  const executable=join(data,'offline.mjs');
  writeFileSync(executable,'#!'+process.execPath+'\nawait ('+offline.toString()+')('+samples+','+interval+','+mixed+');\n',{mode:0o700});
  const stats={calls:0,questions:0,turns:0,folders:0};
  const server=new ClaudeCode({
    data,port,secret,gate:{claude:executable,script:join(root,'hooks/gate.mjs')},
    projects:async()=>{ stats.folders++; return [{name:'example',path:data}]; },
  });
  await server.start();
  const post=async (messages,stream,thread)=> {
    const response=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{
      method:'POST',headers:{authorization:'Bearer '+auth,'x-thread-id':thread},
      body:JSON.stringify({model:'opus-my-mac',stream,messages,tools:['list_cards','ask_user'].map(name=>({function:{name}}))}),
      signal:AbortSignal.timeout(10000),
    });
    assert(response.ok);
    return response;
  };
  const messages=[{role:'user',content:'tools'}];
  for (;;) {
    const answer=await (await post(messages,false,session)).json();
    const message=answer.choices[0].message;
    if(!message.tool_calls) break;
    stats.turns++;
    assert(stats.turns<=8*(samples+1));
    messages.push(message);
    for(const tool of message.tool_calls) {
      const question=tool.function.name==='ask_user';
      if(question) {
        assert.equal(message.tool_calls.length,1);
        stats.questions++;
      } else stats.calls++;
      const params=JSON.parse(tool.function.arguments);
      if(question && mixed) assert.match(params.question,/fixture-(yes|no)-[0-9]+[.]txt/);
      const decision=mixed && question && params.question.includes('fixture-yes-') ? 'Allow once' : 'Deny';
      const value=question ? 'User answered: '+decision : 'answer-'+params.id;
      messages.push({role:'tool',tool_call_id:tool.id,content:value});
    }
  }
  if (mixed) {
    assert.equal(readFileSync(join(data,'mixed-done'),'utf8'),'all answers matched');
    assert.equal(stats.calls,2*samples);
    assert.equal(stats.questions,2*samples);
    assert.equal(stats.folders,1);
    console.log('PASS mixed bridge',stats.calls,'tool results and',stats.questions,'isolated owner choices');
    return;
  }
  const durations=JSON.parse(readFileSync(join(data,'times.json')));
  durations.launch=[];
  const folders=stats.folders;
  for(let i=0;i<=samples;i++){
    const start=performance.now();
    const response=await post([{role:'user',content:'launch'}],true,randomUUID());
    let t=0, text='';
    for await(const part of response.body) {
      text+=Buffer.from(part).toString();
      if(!t && text.includes('"content":"ready"')) t=performance.now()-start;
    }
    assert(t>0);
    if(i) durations.launch.push(t);
  }
  writeFileSync(join(data,'measurements.json'),JSON.stringify({stats:{...stats,folders},durations}));
}

if(['--worker','--mixed'].includes(process.argv[2])) {
  try { await worker(process.argv[3],process.argv[4],Number(process.argv[5]),process.argv[6],Number(process.argv[7] ?? 0),process.argv[2]==='--mixed'); process.exit(0); }
  catch(error) { console.error(error); process.exit(1); }
}
