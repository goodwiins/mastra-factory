import assert from 'node:assert/strict';
import {dispatchReviews} from './dispatch.mjs';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

// Reuse one copy of the real LibSQL/Factory fixture on both sides. Only the remote
// answer is simulated. All phase, revision, binding and queue writes use Mastra.
function reviewFixture(dirs) {
  const file = readFileSync(join(dirs.after,'src/review-check.ts'),'utf8');
  const start = file.indexOf('const data = mkdtempSync');
  const end = file.indexOf('// What went wrong before:');
  assert(start > 0 && end > start);
  const header = file.slice(0,start);
  const setup = file.slice(start,end).replace('find, wait: 1','find')
    .replace('const [first, second, third]', 'const [_, second, third]')
    .replace('{ lend, ', '{ lend: local.lend, ')
    // Both revisions use this fixture. Older engines ask for a single project.
    .replace('lend: local.lend, projectsOf:', `lend: local.lend,
      projectOf: async id => integration.reviewProject ? integration.reviewProject(id) : (await integration.projectsOf(id))[0],
      projectsOf:`);
  assert(setup.includes('lend: local.lend') && !setup.includes('wait: 1') && setup.includes('await duringLookup?.(branch)'));
  return header + 'export async function fixture(local, first){\n' + setup + `
    return {
      checkGit:local.checkGit, start, boards, cards, userId,
      finishReview: async (id, binding) => {
        const item=await at(id), board=boards.get('work'), stage='pr-review';
        const outcome=board.phases[stage].outcomes.find(o=>o.key==='approve');
        await recordPhaseOutcome({storage:cards,binding,item,board,stage,outcome,reason:'Synthetic reviewer finished.',headSha:first});
      },
      newCard, report, engine, plain, at, row, first, lookups, review, BRANCH, reviewRows: value => { rows = value },
      onLookup: fn => { duringLookup = fn },
      decisions: async () => (await cards.listDeferredDecisions(orgId, factoryProjectId))
        .filter(r=>r.decision.skillName==='factory-review'),
      close: () => storage.close(),
    };
  }`;
}
const git=(cwd,...args)=>execFileSync('/usr/bin/git',['-C',cwd,'-c','core.hooksPath=/dev/null',
  '-c','user.name=Fixture','-c','user.email=local@example.invalid',...args],{
  encoding:'utf8',stdio:'pipe',env:{...process.env,GIT_AUTHOR_DATE:'2026-01-01T00:00:00Z',GIT_COMMITTER_DATE:'2026-01-01T00:00:00Z'},
}).trim();

const make = async ctx => {
  const path=ctx.folder('review-source');
  if(!existsSync(path)) {
    mkdirSync(path);
    git(path,'init','-q','--template=','-b','main');
    writeFileSync(join(path,'file'),'base');
    git(path,'add','file');
    git(path,'commit','-qm','base');
    git(path,'checkout','-qb','fixture');
    writeFileSync(join(path,'file'),'change');
    git(path,'commit','-qam','change');
  }
  const first=git(path,'rev-parse','HEAD');
  const project={name:'sample',path,base:'main',github:'made-up/sample'};
  const fixtures = {};
  for (const side of ctx.sides) {
    const {mirror,lendCommit}=await ctx.load(ctx.bundle(side,'mastra/locked-sandbox.ts'));
    const {SweFactory}=await ctx.load(ctx.bundle(side,'mastra/swe-factory.ts'));
    const {fixture}=await ctx.load(ctx.bundle(side,'review-bench.ts',reviewFixture(ctx.dirs)));
    fixtures[side] = async ()=>{
      const data=mkdtempSync(ctx.folder(side,'review-'));
      const folder=await mirror(data,project);
      const factory=new SweFactory({data,folders:[project]});
      return fixture({
        lend:async (name,{number,headSha})=>side==='before'
          ? lendCommit(data,name,number,headSha)
          : factory.lendForReview(name,number,headSha),
        checkGit:number=>assert.equal(git(folder,'rev-parse','refs/pull/'+number+'/head'),first),
      },first);
    };
  }
  return fixtures;
};

export async function measureRecovery(ctx) {
  const {samples, sides, order, record, note} = ctx;
  const create = await make(ctx);
  const duration = 40, count = 6;
  const reads = {before:[],after:[]}, approved = {};
  for (let i=0;i<=samples;i++) {
    for (const side of order(i)) {
      const f = await create[side]();
      try {
        const cards = [];
        for (let j=0;j<count;j++) {
          const branch = 'factory/recover-'+j;
          cards.push({...await f.newCard('Recovery '+j,branch),branch});
        }
        await wait(3); // keep the equality edge case in its own regression test
        for (const c of cards) await f.report(c.id,c,'review',{reason:'Done.'},f.plain);
        f.reviewRows(cards.map(({branch},j)=>f.row(20+j,branch,f.first)));
        f.onLookup(()=>wait(duration));
        const start = performance.now();
        await f.engine.retry();
        const elapsed = performance.now()-start;
        const decisions = await f.decisions();
        assert.equal(decisions.length,count);
        for(let j=0;j<count;j++) f.checkGit(20+j);
        assert.deepEqual(decisions.map(d=>d.workItemId).sort(),cards.map(c=>c.id).sort());
        for (const c of cards) assert.equal((await f.at(c.id)).metadata.pullRequestHeadSha,f.first);
        if (i) {
          reads[side].push(f.lookups.length);
          record('review.sixRecoveries',side,elapsed);
        }
      } finally { await f.close(); }
    }
  }
  for(const side of sides) {
    const f = await create[side]();
    try {
      const card = await f.newCard('Approved',f.BRANCH);
      f.reviewRows([f.row(7,f.BRANCH,f.first)]);
      assert.equal(await f.report(card.id,card,'review',{reason:'Done.'}),'moved');
      await wait(4);
      await f.review(card.id,'approve','Reviewed and approved.');
      assert.equal((await f.at(card.id)).metadata.outcomeRecords['pr-review'].outcome,'approve');
      f.lookups.length = 0;
      f.onLookup(()=>wait(duration));
      for(let i=0;i<samples;i++){
        const start=performance.now();
        await f.engine.retry();
        record('review.approvedSweep',side,performance.now()-start);
      }
      approved[side]=f.lookups.length;
      assert.equal((await f.decisions()).length,1);
    } finally {await f.close();}
  }
  assert(reads.after.every(n=>n===count));
  assert.equal(approved.after,0);
  note('recovery',{duration,count,reads,approved});
}

export async function measureHandoff(ctx) {
  const {samples,sides,order,record,note} = ctx;
  const create = await make(ctx);
  assert(samples <= 50, 'Use at most 50 handoffs to keep their visibility delay within one sweep.');
  const interval = 120_000, visibleAfter = 1000, latency = 40;
  const data = {}, checks = {};
  for(const side of sides) {
    const f = await create[side]();
    const jobs = [];
    for(let i=0;i<samples;i++){
      const branch='factory/report-'+i;
      jobs.push({...await f.newCard('Report '+i,branch),branch,number:100+i});
    }
    f.onLookup(async () => {
      await wait(latency);
      f.reviewRows(jobs.filter(j=>Date.now()>=j.reportedAt+visibleAfter).map(j=>f.row(j.number,j.branch,f.first)));
    });
    data[side] = {f,jobs,dispatcher:await dispatchReviews(ctx,f)};
  }
  await wait(5);
  const origin = performance.now();
  try {
    // One board per side. Spread reports evenly within a real two-minute interval.
    // Each pair starts together. No time scaling or forced early sweep.
    const reports = Array.from({length:samples},async (_,i)=>{
      await wait(Math.max(0,origin+interval*(i+0.5)/samples-performance.now()));
      await Promise.all(order(i).map(async side=>{
        const {f,jobs}=data[side], j=jobs[i];
        j.reportedAt=Date.now();
        await f.report(j.id,j,'review',{reason:'PR opened.'});
      }));
    });
    const sweep = (async()=>{
      await wait(Math.max(0,origin+interval-performance.now()));
      await Promise.all(sides.map(side=>data[side].f.engine.retry()));
    })();
    await Promise.all([...reports,sweep]);
    await Promise.all(sides.map(side=>data[side].dispatcher.settled(samples)));
    for(const side of sides) {
      const {f,jobs,dispatcher}=data[side];
      const decisions = await f.decisions();
      assert.equal(decisions.length,samples);
      for(const j of jobs) {
        const match = decisions.filter(d=>d.workItemId===j.id);
        assert.equal(match.length,1);
        const item=await f.at(j.id);
        assert.equal(item.stages[0],'pr-review');
        assert.equal(item.metadata.openPullRequestNumber,j.number);
        f.checkGit(j.number);
        assert.equal(item.metadata.pullRequestHeadSha,f.first);
        const signals=dispatcher.received.filter(e=>e.card===j.id);
        assert.equal(signals.length,1);
        assert.equal(signals[0].id,match[0].id);
        assert.equal(item.metadata.outcomeRecords['pr-review'].outcome,'approve');
        record('review.reportToQueued',side,+match[0].createdAt-j.reportedAt);
        record('review.reportToKickoff',side,signals[0].at-j.reportedAt);
      }
      checks[side]={queued:decisions.length, received:dispatcher.received.length, lookups:f.lookups.length};
    }
    // Check the common case separately on the same boards. The PR is visible
    // immediately, so each side should need exactly one authoritative lookup.
    for(const side of sides) {
      const {f,dispatcher}=data[side];
      const previous=f.lookups.length;
      f.onLookup(()=>wait(latency));
      for(let i=0;i<samples;i++) {
        const number=500+i, branch='factory/visible-'+i;
        const card=await f.newCard('Visible '+i,branch);
        f.reviewRows([f.row(number,branch,f.first)]);
        const at=Date.now();
        assert.equal(await f.report(card.id,card,'review',{reason:'PR opened.'}),'moved');
        await dispatcher.settled(samples+i+1);
        const signals=dispatcher.received.filter(signal=>signal.card===card.id);
        assert.equal(signals.length,1);
        f.checkGit(number);
        record('review.visibleToKickoff',side,signals[0].at-at);
      }
      assert.equal(f.lookups.length-previous,samples);
      checks[side].immediateReceived=dispatcher.received.length-samples;
    }
    note('handoffs',{interval,visibleAfter,latency,checks});
  } finally { await Promise.all(sides.map(async side=>{ await data[side].dispatcher.stop();await data[side].f.close(); })); }
}

// A longer control for PRs visible on the first lookup. Alternate the order in
// each pair, with independent boards and equal card counts in the two arms.
export async function measureVisible(ctx) {
  const create=await make(ctx), latency=40;
  const totals={before:0,after:0};
  for(let offset=0;offset<ctx.samples;offset+=25) {
    const size=Math.min(25,ctx.samples-offset);
    const data={};
    for(const side of ctx.sides) {
      const f=await create[side]();
      f.onLookup(()=>wait(latency));
      data[side]={f,dispatcher:await dispatchReviews(ctx,f)};
    }
    try {
      for(let i=0;i<size;i++) for(const side of ctx.order(i+offset)) {
        const {f,dispatcher}=data[side];
        const number=1000+i+offset,branch='factory/ready-'+number;
        const card=await f.newCard('Ready '+number,branch);
        f.reviewRows([f.row(number,branch,f.first)]);
        const at=Date.now();
        assert.equal(await f.report(card.id,card,'review',{reason:'PR opened.'}),'moved');
        await dispatcher.settled(i+1);
        const signals=dispatcher.received.filter(signal=>signal.card===card.id);
        assert.equal(signals.length,1);
        f.checkGit(number);
        const item=await f.at(card.id);
        assert.equal(item.metadata.openPullRequestNumber,number);
        assert.equal(item.metadata.pullRequestHeadSha,f.first);
        ctx.record('review.visibleToKickoff',side,signals[0].at-at);
        totals[side]++;
      }
      for(const side of ctx.sides) assert.equal(data[side].f.lookups.length,size);
    } finally {
      for(const {f,dispatcher} of Object.values(data)) {
        await dispatcher.stop();
        await f.close();
      }
    }
  }
  ctx.note('visible',{latency,received:totals});
}
