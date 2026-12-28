// All writes here go to check.mjs's disposable copy and a new synthetic database.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,readdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {verify} from './workspace.mjs';

export async function checkInstaller(root) {
  assert.match(realpathSync(root),/^\/private\/tmp\/factory-checks-[a-zA-Z0-9]+\/original$/);
  const data=join(root,'.data'), path=join(data,'factory.db');
  assert(!existsSync(data));
  mkdirSync(data);
  const scratch=join(root,'updater');
  mkdirSync(scratch);
  for(const name of ['workspace.mjs','files.json','changes.patch']) {
    copyFileSync(join(import.meta.dirname,name),join(scratch,name));
  }
  const script=join(scratch,'install.mjs');
  const original=readFileSync(join(import.meta.dirname,'install.mjs'),'utf8');
  writeFileSync(script,original);
  const run=(mode,match,ok=false)=>{
    const result=spawnSync(process.execPath,[script,mode],{cwd:root,encoding:'utf8',timeout:30000});
    const output=result.stdout+result.stderr;
    assert.equal(result.status,ok?0:1,output);
    assert.match(output,match);
  };
  let db=new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE factory_open_runs(ended_at INTEGER,closed_at INTEGER);
    CREATE TABLE factory_pending_starts(status TEXT);
    CREATE TABLE factory_deferred_decisions(status TEXT);
    CREATE TABLE mastra_harness_sessions(closedAt TEXT,deletedAt TEXT,pending TEXT);
    CREATE TABLE mastra_messages(thread_id TEXT,createdAt TEXT,content TEXT);
    INSERT INTO factory_open_runs VALUES(NULL,NULL);
    INSERT INTO factory_pending_starts VALUES('sent');
    INSERT INTO factory_deferred_decisions VALUES('proposed');
    INSERT INTO mastra_harness_sessions VALUES(NULL,NULL,'{"question":true}');`);
  run('--apply',/openRuns: 1/);
  db.exec("UPDATE factory_open_runs SET ended_at=1;UPDATE factory_pending_starts SET status='leased'");
  run('--apply',/starts: 1/);
  db.exec("UPDATE factory_pending_starts SET status='sent'");
  run('--apply',/decisions: 1/);
  db.exec("UPDATE factory_deferred_decisions SET status='succeeded'");
  run('--apply',/pendingSessions: 1/);
  db.exec('UPDATE mastra_harness_sessions SET pending=NULL');
  const agent=join(data,'claude/run-fixture');
  mkdirSync(agent,{recursive:true});
  run('--check',/agentFolders: 1/);
  rmSync(agent,{recursive:true});
  const message=(thread,state,second)=>db.prepare('INSERT INTO mastra_messages VALUES(?,?,?)').run(
    thread,'2026-01-01T00:00:0'+second+'Z',JSON.stringify({
      parts:[{toolInvocation:{toolName:'ask_user',toolCallId:'test-1',state}}],
      metadata:state==='call'?{suspendedTools:{'test-1':{}}}:{},
    }));
  message('a','call',1);
  message('b','result',2);
  run('--apply',/suspendedCalls: 1/);
  message('a','result',3);
  db.close();
  run('--check',/No pending work/,true);
  verify(root,'before');
  assert(!existsSync(join(data,'backups')));
  console.log('PASS installer defers for active agents, runs, starts, decisions, sessions and unanswered tools');

  // Ignore the real service labels in this copy only. Test the busy-port block on an
  // ephemeral listener, then exercise the same stopped-service checks after closing it.
  const socket=createServer();
  await new Promise(ok=>socket.listen(0,'127.0.0.1',ok));
  const fixture=original.replace('local.mastra-factory.', 'local.mastra-factory-test-'+process.pid+'.')
    .replace('4111,4113,4115',String(socket.address().port));
  assert(!fixture.includes('local.mastra-factory.') && !fixture.includes('4111,4113,4115'));
  writeFileSync(script,fixture);
  try { run('--apply',/ports are free/); }
  finally { await new Promise(ok=>socket.close(ok)); }
  verify(root,'before');
  run('--apply',/updated source files/,true);
  verify(root,'after');
  run('--reverse',/updated source files/,true);
  verify(root,'before');
  const backups=join(data,'backups');
  assert.equal(readdirSync(backups).length,2);
  for(const dir of readdirSync(backups)) {
    db=new DatabaseSync(join(backups,dir,'factory.db'),{readOnly:true});
    assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok');
    assert.equal(db.prepare('SELECT count(*) n FROM mastra_messages').get().n,3);
    db.close();
  }
  writeFileSync(script,fixture.replace('written.push(file);',"written.push(file); if(written.length===3) throw Error('test write failure');"));
  run('--apply',/test write failure/);
  verify(root,'before');
  const file=join(root,'src/mastra/publish.ts');
  const prior=readFileSync(file);
  writeFileSync(file,'// a local edit\n');
  run('--apply',/differs/);
  assert.equal(readFileSync(file,'utf8'),'// a local edit\n');
  writeFileSync(file,prior);
  verify(root,'before');
  console.log('PASS installer blocks live ports and drift, applies, verifies snapshots, reverses and recovers mid-write');
}
