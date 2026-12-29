// Manual installer for this Mac. It never stops or starts a service. The default
// --check only reads local state. Apply after following the shutdown procedure.
import {spawnSync} from 'node:child_process';
import {copyFileSync,cpSync,existsSync,lstatSync,mkdirSync,mkdtempSync,readdirSync,renameSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync,backup as saveDatabase} from 'node:sqlite';
import {changed,copies,files,verify} from './workspace.mjs';

const root=process.cwd();
const action=process.argv[2] ?? '--check';
if(!['--check','--apply','--reverse'].includes(action) || process.argv.length>3) throw Error('Choose --check, --apply or --reverse.');
const from=existsSync('src/mastra/clone-template.ts')?'after':'before';
const to=from==='after'?'before':'after';
const data='.data/factory.db';

function activity() {
  const db=new DatabaseSync(data,{readOnly:true});
  try {
    const count=sql=>db.prepare(sql).get().n;
    return {
      agentFolders:existsSync('.data/claude') ? readdirSync('.data/claude').filter(name=>name.startsWith('run-')).length : 0,
      openRuns:count('SELECT count(*) n FROM factory_open_runs WHERE ended_at IS NULL AND closed_at IS NULL'),
      starts:count("SELECT count(*) n FROM factory_pending_starts WHERE status IN ('pending','leased','retry','running')"),
      decisions:count("SELECT count(*) n FROM factory_deferred_decisions WHERE status IN ('pending','leased','retry','proposed')"),
      pendingSessions:count(`SELECT count(*) n FROM mastra_harness_sessions WHERE closedAt IS NULL AND deletedAt IS NULL
        AND pending IS NOT NULL AND pending NOT IN ('null','{}','[]','')`),
      suspendedCalls:count(`SELECT count(*) n FROM mastra_messages m,json_tree(m.content,'$.parts') p
        WHERE p.key='toolInvocation' AND json_extract(p.value,'$.state')='call'
          AND json_type(m.content,'$.metadata.suspendedTools')='object'
          AND NOT EXISTS (SELECT 1 FROM mastra_messages r, json_tree(r.content,'$.parts') a
            WHERE r.thread_id=m.thread_id AND r.createdAt>=m.createdAt AND a.key='toolInvocation'
              AND json_extract(a.value,'$.toolCallId')=json_extract(p.value,'$.toolCallId')
              AND json_extract(a.value,'$.state') IN ('result','output-error'))`),
    };
  } finally { db.close(); }
}

function idle() {
  const live=activity();
  console.log(live);
  if(Object.values(live).some(n=>n!==0)) throw Error('Update deferred. Review pending work in Factory. The counts can overlap.');
}
function stopped() {
  for(const name of ['server','phone']) {
    const result=spawnSync('/bin/launchctl',['print','gui/'+process.getuid()+'/local.mastra-factory.'+name],{stdio:'ignore'});
    if(result.error || result.status!==113) throw Error('Cannot confirm the '+name+' login item is stopped.');
  }
  const ports=spawnSync('/usr/sbin/lsof',['-nP','-iTCP:4111,4113,4115','-sTCP:LISTEN'],{encoding:'utf8'});
  if(ports.error || ports.status!==1 || ports.stderr) throw Error('Cannot confirm that the local Factory ports are free.');
}

async function apply() {
  if((action==='--apply') !== (to==='after')) throw Error('The requested version is already present.');
  stopped();
  process.umask(0o077);
  const scratch=mkdtempSync(join(tmpdir(),'factory-install-'));
  try {
    const dirs=copies(root,scratch);
    mkdirSync('.data/backups',{recursive:true});
    const backup=mkdtempSync('.data/backups/performance-');
    cpSync('src',join(backup,'src'),{recursive:true});
    verify(backup,from);
    const snapshot=join(backup,'factory.db');
    const source=new DatabaseSync(data,{readOnly:true});
    try { await saveDatabase(source,snapshot); } finally { source.close(); }
    const copy=new DatabaseSync(snapshot,{readOnly:true});
    try {
      if(copy.prepare('PRAGMA quick_check').get().quick_check!=='ok') throw Error('Database backup failed verification.');
    } finally { copy.close(); }
    console.log('Private backup at',backup);
    const next=join(backup,'staging');
    for(const file of changed) {
      if(!files[file][to]) continue;
      mkdirSync(dirname(join(next,file)),{recursive:true});
      copyFileSync(join(dirs[to],file),join(next,file));
    }
    verify(next,to);
    verify(root,from);
    idle();
    stopped();
    const written=[];
    try {
      for(const file of changed) {
        if(files[file][to]) renameSync(join(next,file),file);
        else rmSync(file);
        written.push(file);
      }
      verify(root,to);
    } catch(error) {
      for(const file of written.reverse()) {
        if(files[file][from]) copyFileSync(join(backup,file),file);
        else rmSync(file,{force:true});
      }
      verify(root,from);
      throw error;
    }
    console.log('Verified',changed.length,'updated source files. The services remain stopped.');
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}
try {
  for(const dir of ['src','src/mastra','.data']) if(!lstatSync(dir).isDirectory()) throw Error('Unexpected folder '+dir);
  verify(root,from);
  console.log('Source matches the',from,'version.');
  idle();
  if(action==='--check') console.log('No pending work detected. No changes made.');
  else await apply();
} catch(error) {
  console.error(error.message);
  process.exitCode=1;
}
