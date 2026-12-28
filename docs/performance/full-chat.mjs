// Exercise the full-access bridge with two linked fixture folders and no live user.
// This model can reply without opening a locked checkout. Simulate only its CLI
// and tool choice. Factory resolves the folders and reads a board from local LibSQL.
import assert from 'node:assert/strict';
import {scratchBridge} from './stream.mjs';
import {execFileSync} from 'node:child_process';
import {createHmac,randomUUID} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {LibSQLFactoryStorage} from '@mastra/libsql';
import {FactoryProjectsStorage} from '@mastra/factory/storage/domains/projects/base';
import {SourceControlStorage} from '@mastra/factory/storage/domains/source-control/base';
import {WorkItemsStorage} from '@mastra/factory/storage/domains/work-items/base';

async function standIn() {
  const {readFileSync}=await import('node:fs');
  const {basename}=await import('node:path');
  const {createInterface}=await import('node:readline');
  const arg=name=>process.argv.includes(name)?process.argv[process.argv.indexOf(name)+1]:undefined;
  const say=event=>console.log(JSON.stringify(event));
  if (basename(process.cwd())!=='first' || basename(arg('--add-dir'))!=='second') throw Error('Wrong folders');
  for await(const line of createInterface({input:process.stdin})) {
    const input=JSON.parse(line);
    say({...input,isReplay:true});
    const [action,kind,id]=input.message.content.split(' ');
    if(!['new','resume'].includes(action) || !['text','board'].includes(kind) ||
       arg('--resume')!==(action==='new'?undefined:id)) throw Error('Unexpected conversation');
    let text='Ready';
    if(kind==='board') {
      const mcp=JSON.parse(readFileSync(arg('--mcp-config'))).mcpServers.mastra;
      const result=await fetch(mcp.url,{method:'POST',headers:mcp.headers,signal:AbortSignal.timeout(5000),
        body:JSON.stringify({id:1,method:'tools/call',params:{name:'list_cards',arguments:{}}})});
      const event=(await result.text()).split('\n').find(l=>l.startsWith('data: '));
      text=JSON.parse(event.slice(6)).result.content[0].text;
      if(text!=='32 cards') throw Error('Unexpected board result');
    }
    say({type:'stream_event',session_id:id,event:{type:'content_block_delta',delta:{type:'text_delta',text}}});
    say({type:'result',session_id:id,is_error:false,usage:{}});
  }
}

async function fixture({data,script,engine,bridge}) {
  const {SweFactory}=await import(pathToFileURL(engine).href);
  const {ClaudeCode}=await import(pathToFileURL(bridge).href);
  mkdirSync(data);
  const storage=new LibSQLFactoryStorage({id:'test',url:'file:'+join(data,'test.db')});
  const sources=storage.registerDomain(new SourceControlStorage());
  const projects=storage.registerDomain(new FactoryProjectsStorage());
  const cards=storage.registerDomain(new WorkItemsStorage());
  await storage.init();
  const orgId='fake',userId='test';
  const {id:factoryProjectId}=await projects.create({orgId,userId,input:{name:'Pair'}});
  const control=sources.forIntegration('swe-factory');
  const {id:installationId}=await control.installations.upsert({orgId,connectedByUserId:userId,externalId:'this-mac',accountName:'This Mac'});
  const {id:connectionId}=await control.connections.create({orgId,factoryProjectId,installationId,createdByUserId:userId});
  const folders=[];
  for (const name of ['first','second']) {
    const {id:repositoryId}=await control.repositories.upsert({orgId,input:{installationId,externalId:name,slug:'this-mac/'+name,defaultBranch:'main'}});
    const {id}=await control.projectRepositories.link({orgId,connectionId,repositoryId});
    const path=join(data,name);
    mkdirSync(path);
    folders.push({name,path,id,base:'main'});
  }
  for(let n=0;n<32;n++) await cards.upsert({orgId,userId,factoryProjectId,input:{
    board:'work',title:'Test '+n,stages:['execute'],
    externalSource:{integrationId:'swe-factory',type:'issue',externalId:'TEST-'+n,url:null},
  }});
  const swe=new SweFactory({data,folders});
  swe.routes({storage:{sourceControl:control}});
  const listener=createServer();
  await new Promise(ok=>listener.listen(0,'127.0.0.1',ok));
  const {port}=listener.address();
  await new Promise(ok=>listener.close(ok));
  const secret=randomUUID(), auth=createHmac('sha256',secret).update('claude-code').digest('hex');
  const exe=join(data,'stand-in.mjs');
  writeFileSync(exe,'#!'+process.execPath+'\nawait ('+standIn.toString()+')();\n',{mode:0o700});
  const stats={launches:0,resumes:0,reads:0,projectLookups:0};
  const provider=new ClaudeCode({data,secret,port,gate:{claude:exe,script},
    projects:async id=>{stats.projectLookups++;return swe.projectsOf(id);}});
  await provider.start();
  return {stats,close:()=>storage.close(),async begin(sessionId,kind){
    await control.sessions.create({sessionId,projectRepositoryId:folders[0].id,factoryProjectId,orgId,userId,
      branch:'fixture/'+sessionId,baseBranch:'main'});
    const messages=[],id=randomUUID();
    const post=async stream=>{
      const result=await fetch('http://127.0.0.1:'+port+'/v1/chat/completions',{
        method:'POST',headers:{'x-thread-id':sessionId,authorization:'Bearer '+auth,'content-type':'application/json'},
        body:JSON.stringify({model:'opus-my-mac',stream,messages,tools:[{function:{name:'list_cards'}}]}),
        signal:AbortSignal.timeout(12000),
      });
      assert.equal(result.status,200);
      return result;
    };
    return async action=>{
      const expected=kind==='board'?'32 cards':'Ready';
      messages.push({role:'user',content:[action,kind,id].join(' ')});
      const start=performance.now();
      if(kind==='board') {
        const message=(await (await post(false)).json()).choices[0].message;
        assert.equal(message.tool_calls?.length,1);
        const [call]=message.tool_calls;
        assert.equal(call.function.name,'list_cards');
        assert.deepEqual(JSON.parse(call.function.arguments),{});
        const board=await cards.list({orgId,factoryProjectId});
        assert.equal(board.length,32);
        messages.push(message,{role:'tool',tool_call_id:call.id,content:board.length+' cards'});
        stats.reads++;
      }
      let at,text='';
      for await(const chunk of (await post(true)).body) {
        text+=Buffer.from(chunk).toString();
        if(!at && text.includes('"content":"'+expected+'"')) at=performance.now();
      }
      assert(at && text.includes('[DONE]'),text.slice(-300));
      messages.push({role:'assistant',content:expected});
      stats.launches++;
      if(action==='resume') stats.resumes++;
      return at-start;
    };
  }};
}

async function run({arms,samples,out}) {
  const sides=['before','after'],servers={},times={},stats={};
  try {
    for(const side of sides) servers[side]=await fixture(arms[side]);
    for(let i=0;i<=samples;i++) for(const kind of ['text','board']) {
      const session=randomUUID();
      for(const side of (i%2===0?sides:['after','before'])) {
        const send=await servers[side].begin(session,kind);
        for(const action of ['new','resume']) {
          const time=await send(action);
          if(i) (times[kind+'.'+action]??={before:[],after:[]})[side].push(time);
        }
      }
    }
    for(const side of sides) stats[side]=servers[side].stats;
    writeFileSync(out,JSON.stringify({stats,times}));
  } finally {for(const server of Object.values(servers)) await server.close();}
}

export function measureFull(ctx) {
  const arms={},out=ctx.folder('full.json');
  for(const side of ctx.sides) {
    arms[side]={bridge:scratchBridge(ctx,side),engine:ctx.bundle(side,'mastra/swe-factory.ts'),
      data:ctx.folder(side,'direct'),script:join(ctx.root,'hooks/gate.mjs')};
  }
  execFileSync(process.execPath,[import.meta.filename,'--worker',JSON.stringify({arms,out,samples:ctx.samples})],{
    stdio:'inherit',timeout:60000+ctx.samples*3000,
    env:{HOME:ctx.folder('home'),TMPDIR:ctx.folder('tmp'),PATH:process.env.PATH,MASTRA_TELEMETRY_DISABLED:'1',GIT_ALLOW_PROTOCOL:'file'},
  });
  const {stats,times}=JSON.parse(readFileSync(out));
  for(const side of ctx.sides) {
    assert.deepEqual(stats[side],{launches:4*(ctx.samples+1),resumes:2*(ctx.samples+1),
      reads:2*(ctx.samples+1),projectLookups:(side==='before'?6:4)*(ctx.samples+1)});
    for(const [key,values] of Object.entries(times)) for(const value of values[side]) ctx.record('full.'+key,side,value);
  }
  ctx.note('direct',stats);
}
if(process.argv[2]==='--worker') {
  try {await run(JSON.parse(process.argv[3]));process.exit(0);}
  catch(error){console.error(error);process.exit(1);}
}
