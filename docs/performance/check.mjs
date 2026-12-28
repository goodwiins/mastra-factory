// Rebuild and run the offline test set in a scratch copy. Never run gate-check with
// no arguments. Its default includes scenarios that launch the owner's real Claude.
import {execFileSync} from 'node:child_process';
import {cpSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {copies} from './workspace.mjs';
import {checkInstaller} from './install-check.mjs';

const root=process.cwd();
// The macOS risk fixture climbs six parent directories to reach /usr/local.
const scratch=realpathSync(mkdtempSync('/private/tmp/factory-checks-'));
try {
  const {before,after}=copies(root,scratch);
  await checkInstaller(before);
  const temp=join(scratch,'scratch'), out=join(after,'out');
  mkdirSync(temp);
  mkdirSync(out);
  cpSync(join(after,'hooks'),join(out,'hooks'),{recursive:true});
  const env={
    ...process.env, TMPDIR:temp, GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    GIT_ALLOW_PROTOCOL:'file', GIT_TERMINAL_PROMPT:'0', GIT_NO_LAZY_FETCH:'1', MASTRA_TELEMETRY_DISABLED:'1',
  };
  const command=(file,args,stdio='pipe')=>execFileSync(file,args,{cwd:after,env,stdio,encoding:'utf8',timeout:120_000});
  command('pnpm',['run','check'],'inherit');
  const providers=[before,after].map((dir,i)=>{
    const file=join(out,'sandbox-'+i+'.mjs');
    command(join(root,'node_modules/.bin/esbuild'),[
      join(dir,'src/mastra/locked-sandbox.ts'),'--bundle','--platform=node','--format=esm',
      '--packages=external','--log-level=error','--outfile='+file,
    ]);
    return file;
  });
  console.log(command(process.execPath,[join(import.meta.dirname,'resume-check.mjs'),...providers]).trim());
  const fake=['moved','noAnswer','newMessage','onlyOnce','cannotAsk','always','alwaysKey','alwaysForged','alwaysOff'];
  for(const test of ['sandbox-start','review','review-git','merge','old-jobs','publish','bridge-batch','github-app','risk','outgoing','always','gate']) {
    const dest=join(out,test+'.mjs');
    command(join(root,'node_modules/.bin/esbuild'),[
      'src/'+test+'-check.ts','--bundle','--platform=node','--format=esm','--packages=external','--log-level=error','--outfile='+dest,
    ]);
    // Older fixtures name a temporary workspace from the machine where they were written.
    const js=readFileSync(dest,'utf8').replaceAll(/\/private\/tmp\/claude-501\/s\/\d+\/scratchpad/g,temp);
    writeFileSync(dest,js);
    try {
      const log=command(process.execPath,[dest,...(test==='gate'?fake:[])]);
      const count=log.match(/^(PASS|ok\s)/gm)?.length;
      console.log('PASS',test,count??log.trim().split('\n').at(-1));
    } catch (error) {
      console.error(test, error.stdout?.slice(-2000), error.stderr?.slice(-1500));
      throw error;
    }
  }
  const mixed=join(after,'mixed-check');
  mkdirSync(mixed);
  const bridge=join(mixed,'bridge.mjs');
  command(join(root,'node_modules/.bin/esbuild'),[
    'src/mastra/claude-code.ts','--bundle','--platform=node','--format=esm','--packages=external',
    '--log-level=error','--outfile='+bridge,
  ]);
  command(process.execPath,[join(import.meta.dirname,'tools.mjs'),'--mixed',bridge,mixed,'25',after],'inherit');
} finally {
  rmSync(scratch,{recursive:true,force:true});
}
