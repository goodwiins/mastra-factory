// Start two throwaway, two-repo sessions on the original provider. Resume one
// on each provider. Only locally created fixture repositories are passed to Git.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {materializeRepo,checkoutSessionBranch,syncEnvironmentRepository} from '@mastra/factory/integrations/github/sandbox';
import {requireExec} from '@mastra/factory/sandbox/materialization';

const git=(dir,...args)=>execFileSync('/usr/bin/git',['-C',dir,'-c','core.hooksPath=/dev/null',
  '-c','user.name=Fixture','-c','user.email=t@example.invalid',...args],{encoding:'utf8',stdio:'pipe'}).trim();
const scratch=realpathSync(mkdtempSync(join(tmpdir(),'factory-resume-check-')));
try {
  const [original,updated]=await Promise.all(process.argv.slice(2).map(file=>import(pathToFileURL(file).href)));
  const projects=['service','client'].map(name=>{
    const path=join(scratch,name);
    mkdirSync(path);
    git(path,'init','-q','--template=','-b','main');
    writeFileSync(join(path,'file'),name);
    git(path,'add','file');
    git(path,'commit','-qm','base');
    return {name,path,base:'main'};
  });
  const repos=projects.map(({name})=>({name,slug:'this-mac/'+name,defaultBranch:'main',
    getRepositoryAccess:async()=>({cloneUrl:original.localCloneUrl(name)})}));
  const sessionId='old-session',branch='factory/fixture';
  const context={sessionId,repos,repoFullName:repos[0].slug};
  const setup=async(box,resuming)=>{
    await box.start();
    const sandbox=requireExec(box);
    for(const [index,repo] of repos.entries()) {
      const dir=join(box.workingDirectory,repo.name);
      const repoInfo={repoFullName:repo.slug,cloneUrl:original.localCloneUrl(repo.name),defaultBranch:'main'};
      await materializeRepo({sandbox,repoInfo,token:'local',storage:{markMaterialized:async()=>{}},
        row:{id:sessionId,sandboxWorkdir:dir,materializedAt:resuming?new Date():null}});
      await (index?syncEnvironmentRepository:checkoutSessionBranch)(sandbox,dir,{...repoInfo,branch,baseBranch:'main',token:'local'});
    }
  };
  const snapshot=dir=>[git(dir,'rev-parse','HEAD'),git(dir,'branch','--show-current'),git(dir,'diff','--cached'),
    git(dir,'diff'),readFileSync(join(dir,'draft'),'utf8')];
  for(const [side,provider] of [['original',original],['updated',updated]]) {
    const opts={data:join(scratch,side),projects:()=>projects};
    const first=new original.LockedSandbox(opts).create(context);
    await setup(first,false);
    const existing=repos.map(({name},i)=>{
      const dir=join(first.workingDirectory,name);
      assert.equal(git(dir,'branch','--show-current'),branch);
      if(i) git(dir,'checkout','-qb','private-work');
      writeFileSync(join(dir,'file'),name+' unpublished revision');
      git(dir,'commit','-qam','unpublished');
      writeFileSync(join(dir,'file'),name+' staged');
      git(dir,'add','file');
      writeFileSync(join(dir,'file'),name+' unstaged');
      writeFileSync(join(dir,'draft'),name+' untracked');
      return {dir,before:snapshot(dir)};
    });
    await first.stop();
    const next=new provider.LockedSandbox(opts).create(context);
    await setup(next,true);
    for(const {dir,before} of existing) {
      if(side==='original') {
        assert(!existsSync(join(dir,'draft')),'Expected the original resume regression in the disposable control.');
        assert.notEqual(git(dir,'rev-parse','HEAD'),before[0]);
      } else {
        assert.deepEqual(snapshot(dir),before);
        git(dir,'fsck','--connectivity-only');
      }
    }
    await next.stop();
  }
  console.log('PASS two original checkouts replaced in disposable control. Updated resume kept both heads, branches, staged and unstaged edits, and drafts.');
} finally { rmSync(scratch,{recursive:true,force:true}); }
