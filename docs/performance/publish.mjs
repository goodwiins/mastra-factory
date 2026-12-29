import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);
const git = (cwd,...args)=>execFileSync('/usr/bin/git',[
  '-C',cwd,'-c','user.name=Local test','-c','user.email=test@example.invalid','-c','core.hooksPath=/dev/null',...args,
],{encoding:'utf8',stdio:'pipe'}).trim();

export async function measurePublish({samples,sides,order,folder,record,note,bundle,load}) {
  const project = folder('source');
  mkdirSync(project);
  git(project,'init','-q','--template=','-b','main');
  writeFileSync(join(project,'readme'),'unchanged base\n');
  git(project,'add','-A');
  git(project,'commit','-qm','base');
  const github='local/fixture', sessionId='bench', name='local', base='main', title='Benchmark';
  const options = {name, path:project, base, github};
  const workers = {};
  const server = createServer((_req,res)=>{res.writeHead(204);res.end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+server.address().port+'/ping';
  try {
    for(const side of sides) {
      const {Publisher,ALLOW} = await load(bundle(side,'mastra/publish.ts'));
      const data=folder(side,'publish-bench');
      const remote=join(data,'server.git'), gh=join(data,'gh'), marker=join(data,'receiving');
      const mirror=join(data,'mirrors',name+'.git'), outbox=join(data,'outbox',sessionId,name+'.git');
      mkdirSync(data);
      git(data,'clone','-q','--bare','--no-hardlinks',project,mirror);
      git(data,'clone','-q','--bare','--no-hardlinks',project,remote);
      git(data,'init','--bare','-q','--template=',outbox);
      mkdirSync(join(outbox,'objects/info'),{recursive:true});
      writeFileSync(join(outbox,'objects/info/alternates'),join(mirror,'objects')+'\n');
      mkdirSync(join(remote,'hooks'),{recursive:true});
      writeFileSync(join(remote,'hooks','pre-receive'),`#!/bin/sh
cat >/dev/null
touch "${marker}"
sleep 0.25
`,{mode:0o700});
      writeFileSync(gh,`#!/bin/sh
case "$1 $2 $3" in
  "repo view local/fixture") echo '{"visibility":"PRIVATE","defaultBranchRef":{"name":"main"}}' ;;
  "api --method GET") echo '[]' ;;
  "api --method POST") echo '{"number":1,"draft":true}' ;;
  *) exit 1;;
esac
`,{mode:0o700});
      workers[side]={publisher:new Publisher({data,gh,remote:()=>remote}),ALLOW,marker,remote,outbox};
    }
    for(let i=0;i<=samples;i++) {
      const branch='factory/test-'+i;
      git(project,'checkout','-qb',branch,base);
      writeFileSync(join(project,'change'),('ordinary change '+i+'\n').repeat(200));
      git(project,'add','-A');
      git(project,'commit','-qm','one change');
      const tip=git(project,'rev-parse',branch);
      for(const side of order(i)) {
        const {publisher,ALLOW,marker,remote,outbox} = workers[side];
        git(project,'push','-q',outbox,branch);
        const question = async key=>{
          const input={key, sessionId, project:options, branch, title};
          let shown;
          await publisher.ask({...input,suspend:async payload=>{shown=payload;}});
          assert(shown.question.includes(tip.slice(0,12)));
          return resume=>publisher.ask({...input,resume});
        };
        const start=performance.now();
        const deny=await question('deny-'+i);
        const shown=performance.now();
        assert.equal((await deny('Deny')).allowed,false);
        const denied=performance.now();
        const approve=await question('approve-'+i);
        const begin=performance.now();
        assert.equal((await approve(ALLOW)).commit,tip);
        const allowed=performance.now();
        rmSync(marker,{force:true});
        // A separate client starts a request when the remote has begun processing
        // the push, even if the Node thread hosting both publisher and server blocks.
        const ping=run('/bin/sh',['-c',`
          while ! test -f "$1"; do sleep 0.005; done
          exec /usr/bin/curl -q --noproxy '*' -sSf -m 3 -o /dev/null -w '%{http_code} %{time_total}' "$2"
        `,'client',marker,url],{timeout:6000});
        const [draft,{stdout}] = await Promise.all([
          publisher.publish({github,branch,base,title}).then(result=>({result,end:performance.now()})),ping,
        ]);
        assert.equal(draft.result.draft,true);
        const [code,time]=stdout.split(' ');
        assert.equal(code,'204');
        assert.equal(git(remote,'rev-parse',branch),tip);
        await assert.rejects(publisher.publish({github,branch,base,title}),/owner has not allowed/);
        if(i) {
          record('publisher.question',side,shown-start);
          record('publisher.deny',side,denied-shown);
          record('publisher.allow',side,allowed-begin);
          record('publisher.allowToDraft',side,draft.end-begin);
          record('publisher.pingDuringPush',side,Number(time)*1000);
        }
      }
    }
    note('publish',{remoteDelayMs:250, request:'loopback HTTP 204 during pre-receive', publishedAndCheckedPerArm:samples+1});
  } finally { await new Promise(resolve=>server.close(resolve)); }
}
