import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { materializeRepo, checkoutSessionBranch, syncEnvironmentRepository } from '@mastra/factory/integrations/github/sandbox';

const git = (cwd,...args) => execFileSync('/usr/bin/git', ['-C',cwd,'--no-optional-locks','-c','core.hooksPath=/dev/null',...args],
  {encoding:'utf8',stdio:'pipe',timeout:30000,maxBuffer:16*1024**2}).trim();

export async function measureSessions({root, modules, folder, samples, sides, order, record, hash, bundle, note, load}, cold, peers, upgrade=false) {
  const {createEnvironmentSetupHook} = await load(join(modules,'@mastra/factory/dist/sandbox/session-sandbox.js'));
  const all = ['RAG_system','swe-factory','swe-factory-app'].map((dir,i) => ({
    path:resolve(root,'..',dir), name:i ? dir : 'nous', base:i ? 'main' : 'develop',
  }));
  const fingerprint = () => all.map(({path,name,base}) => {
    const refs = git(path, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes/origin/');
    return { name, base, refs:hash(refs), count:refs.split('\n').length, head:git(path,'rev-parse','refs/remotes/origin/'+base) };
  });
  const revisions = fingerprint();
  note('repos',revisions);
  note('git',git(root,'--version'));
  const code = {};
  for (const side of sides) code[side] = await load(bundle(side,'mastra/locked-sandbox.ts'));
  for (const [group,projects] of [['nous',all.slice(0,1)],['swe',all.slice(1)]]) {
    const tag = (upgrade ? 'upgrade-' : cold ? 'cold-' : '') + (peers ? 'chat-' : '') + group;
    const clones = {before:0,after:0}, first = {};
    if (upgrade) {
      // Simulate the user's already-populated mirrors, without using the live data folder.
      // Preserve the original ref backend on both sides. Pay the one-time cost of creating
      // the new template on every trial, then verify reuse and resume on the same sources.
      for (const side of sides) for (const project of all) {
        const dir = await code.before.mirror(folder(side,tag),project);
        assert.equal(git(dir,'rev-parse','--show-ref-format'),'files');
      }
    }
    for (let i = 0; i <= samples; i++) {
      for (const side of order(i)) {
        const {LockedSandbox,localCloneUrl} = code[side];
        const data = folder(side, tag);
        const provider = new LockedSandbox({data, projects:()=>all});
        let sessionId = 'session-'+i;
        const branch = 'factory/check-'+i;
        if (upgrade) for (const {name} of projects) {
          rmSync(join(data,'mirrors',name+'.git','factory-template'),{recursive:true,force:true});
        }
        const repos = projects.map(({name,base})=>({
          name, slug:'this-mac/'+name, defaultBranch:base, cloneUrl:localCloneUrl(name),
          getRepositoryAccess:async()=>({cloneUrl:localCloneUrl(name), authorization:{scheme:'bearer', token:'local'}}),
        }));
        const repoFullName = repos[0].slug;
        for (const action of upgrade ? ['first','new','resume'] : cold ? ['new'] : ['new','resume']) {
          if (upgrade && action === 'new') sessionId += '-second';
          const prefix = tag+'.'+action;
          const start = performance.now();
          let firstCommand, cloneCount = 0;
          const pulse = new Promise(resolve => setTimeout(()=>resolve(performance.now()-start),0));
          const box = provider.create({sessionId,repoFullName,repos,getRepositoryAccess:undefined});
          const execute = box.executeCommand.bind(box);
          box.executeCommand = async (command, args, options) => {
            if (command === 'git' && args?.[0] === 'clone') cloneCount++;
            const value = await execute(command,args,options);
            firstCommand ??= performance.now()-start;
            return value;
          };
          // Use Factory's environment hook, primary materialization + branch checkout and
          // secondary materialization + conservative sync. No project setup commands.
          const setup = createEnvironmentSetupHook(async (sandbox,gate)=>{
            for (const [index,{dir,slug}] of gate.repos.entries()) {
              const {cloneUrl, defaultBranch} = repos[index];
              const repoInfo = {repoFullName:slug, cloneUrl, defaultBranch};
              await materializeRepo({
                row:{id:sessionId,sandboxWorkdir:dir,materializedAt:action==='resume'?new Date():null},
                sandbox, token:'local', repoInfo, storage:{markMaterialized: async()=>{}},
              });
              const input = {...repoInfo, branch, baseBranch:defaultBranch, token:'local'};
              if (!index) await checkoutSessionBranch(sandbox,dir,input);
              else await syncEnvironmentRepository(sandbox,dir,input);
            }
          },sessionId,repoFullName,{repos});
          box.setOnStart(previous=>async args=>{
            await setup(args);
            await previous?.(args);
          });
          await box.start();
          const ready = performance.now()-start;
          const readHead = () => box.executeCommand('git',['-C',join(box.workingDirectory,projects[0].name),'rev-parse','HEAD']);
          const {result,at} = peers ? await peers[side](readHead) : {result:await readHead(),at:performance.now()};
          const output = at-start;
          assert.equal(result.exitCode,0,result.stderr);
          assert.equal(result.stdout.trim(),revisions.find(r=>r.name===projects[0].name).head);
          const timer = await pulse;
          if (i === 0) first[side+'.'+action] = output;
          else {
            record(prefix+'.output',side,output);
            record(prefix+'.ready',side,ready);
            record(prefix+'.firstProbe',side,firstCommand);
            record(prefix+'.timer',side,timer);
            if (action === 'resume') clones[side] += cloneCount;
          }
          for (const {name} of projects) {
            const dir = join(box.workingDirectory,name);
            assert.equal(git(dir,'branch','--show-current'),branch);
            assert.equal(git(dir,'rev-parse','HEAD'),revisions.find(r=>r.name===name).head);
            assert.equal(git(dir,'status','--porcelain'),'');
            assert(!existsSync(join(dir,'.git','objects','info','alternates')));
            if (!i || i === samples) git(dir,'fsck','--connectivity-only');
          }
          await box.stop();
        }
        if (cold) rmSync(data,{recursive:true,force:true});
        else for(const sub of ['sandboxes','outbox']) {
          rmSync(join(data,sub,sessionId),{recursive:true,force:true});
          if(upgrade) rmSync(join(data,sub,'session-'+i),{recursive:true,force:true});
        }
      }
      if (i % 5 === 0 || i===samples) console.error(tag,i,'/',samples);
    }
    if (!cold) assert.equal(clones.after,0);
    note(tag,{first, resumeClones:clones});
    assert.deepEqual(fingerprint(),revisions,'The source refs changed during the run. Repeat on stable revisions.');
  }
}
