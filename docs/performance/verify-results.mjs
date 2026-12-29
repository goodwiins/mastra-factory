// Verify the stored observations, with no dependency on a service, local Git sources or a database.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

const exportCsv=process.argv[2]==='--csv';
const log=exportCsv ? console.error : console.log;
const raw = {};
const bundles = new Map();
for (const name of ['sessions','chat','upgrade','operations','tools','quiet','full','jobs','visible']) {
  const path=join(import.meta.dirname,'measurements',name+'.json');
  const {meta,measurements,summary}=raw[name]=JSON.parse(readFileSync(path,'utf8'));
  assert.equal(meta.samples,['tools','quiet','full','jobs','visible'].includes(name)?100:25);
  for(const [entry,sha] of Object.entries(meta.bundles)) {
    if(bundles.has(entry)) assert.equal(sha,bundles.get(entry),entry);
    bundles.set(entry,sha);
  }
  assert.deepEqual(Object.keys(measurements).sort(),Object.keys(summary).sort());
  for(const [key,pair] of Object.entries(measurements)) {
    const row=summary[key];
    for(const side of ['before','after']) {
      const ms=pair[side].toSorted((a,b)=>a-b);
      assert.equal(ms.length,meta.samples,key);
      assert(ms.every(n=>Number.isFinite(n)&&n>=0),key);
      assert.equal(row[side].p50,ms[Math.ceil(.50*ms.length)-1],key);
      assert.equal(row[side].p95,ms[Math.ceil(.95*ms.length)-1],key);
    }
    assert.equal(row.meets,row.before.p50>=2*row.after.p50 && row.after.p95<=row.before.p95,key);
    // Raw samples and ratio are independently rounded to four decimals.
    const ratio=row.speedup;
    assert(Math.abs(row.before.p50-ratio*row.after.p50) <= .00006*(1+ratio+row.after.p50),key);
  }
  log('PASS',name,meta.samples,'samples per version in',Object.keys(summary).length,'metrics');
}
for(const [suite, groups] of [
  ['sessions', ['nous','swe','cold-nous','cold-swe']],
  ['chat', ['chat-nous','chat-swe','cold-chat-nous','cold-chat-swe']],
  ['upgrade', ['upgrade-chat-nous','upgrade-chat-swe']],
]) {
  const run=raw[suite];
  const expected=groups.flatMap(group=>{
    const actions=group.startsWith('cold-') ? ['new'] : suite==='upgrade' ? ['first','new','resume'] : ['new','resume'];
    return actions.flatMap(action=>['ready','output','firstProbe','timer'].map(k=>[group,action,k].join('.')));
  });
  assert.deepEqual(Object.keys(run.measurements).sort(),expected.sort());
  for(const group of groups) assert(run.meta[group].resumeClones);

  assert.deepEqual(run.meta.repos,raw.sessions.meta.repos);
  for(const [tag,extra] of Object.entries(run.meta)) {
    if(!extra?.resumeClones || tag.startsWith('cold-')) continue;
    assert.equal(extra.resumeClones.after,0);
    assert.equal(extra.resumeClones.before,run.meta.samples*(tag.endsWith('swe')?2:1));
  }
}
const {handoffs,recovery,publish}=raw.operations.meta;
assert.deepEqual(raw.visible.meta.visible.received,{before:100,after:100});
assert.equal(handoffs.checks.before.lookups,75);
assert.equal(handoffs.checks.after.lookups,50);
for(const side of ['before','after']) {
  for(const key of ['queued','received','immediateReceived']) assert.equal(handoffs.checks[side][key],25);
  assert.equal(recovery.reads[side].length,25);
  assert(recovery.reads[side].every(value=>value===(side==='before'?12:6)));
}
assert.deepEqual(recovery.approved,{before:25,after:0});
assert.equal(publish.publishedAndCheckedPerArm,26);
assert.equal(publish.remoteDelayMs,250);
assert.equal(handoffs.interval,120000);
assert.equal(handoffs.latency,40);
assert.equal(handoffs.visibleAfter,1000);
assert.deepEqual(Object.keys(raw.full.measurements).sort(),
  ['full.board.new','full.board.resume','full.text.new','full.text.resume']);
for(const side of ['before','after']) {
  assert.deepEqual(raw.full.meta.direct[side],{
    launches:404,resumes:202,reads:202,projectLookups:side==='before'?606:404,
  });
}
assert.equal(raw.quiet.meta.idleBeforeSampleMs,180);
for(const {meta} of [raw.tools,raw.quiet]) {
  const {beforeBridge:a,afterBridge:b}=meta;
  assert.equal(a.questions,101);
  assert.equal(a.calls,707);
  assert.equal(a.questions,b.questions);
  assert.equal(a.calls,b.calls);
  assert.equal(b.folders,1);
  assert.equal(b.turns,4*101);
  assert(b.turns<=a.turns);
}
log('PASS source revisions, bundle consistency, clone counts, handoffs, recoveries, draft count, full-access resumes and tool calls');

const {stats,durations}=JSON.parse(readFileSync(join(import.meta.dirname,'measurements','stress.json'),'utf8'));
assert.deepEqual(stats,{calls:2807,questions:401,turns:1604,folders:1});
for (const run of Object.values(durations)) assert.equal(run.length,400);
assert.deepEqual(raw.jobs.meta.filter,{sizes:[208,32],matched:26,modified:0});
log('PASS 400-sample bridge stress test and old-job filter result counts');

// Retain every timed component, including controls and results below the goal.
const lines=['suite,metric,samples_per_version,before_p50_ms,before_p95_ms,after_p50_ms,after_p95_ms,median_speedup,meets_2x'];
for(const [name,{meta,summary}] of Object.entries(raw)) {
  for(const [key,value] of Object.entries(summary)) {
    assert.match(key,/^[a-zA-Z][a-zA-Z0-9.-]*$/);
    const {before,after,speedup,meets}=value;
    lines.push([name,key,meta.samples,before.p50,before.p95,after.p50,after.p95,speedup,meets].join(','));
  }
}
const csv=lines.join('\n')+'\n';
if(exportCsv) process.stdout.write(csv);
else {
  assert.equal(readFileSync(join(import.meta.dirname,'measurements','summary.csv'),'utf8'),csv);
  log('PASS all',lines.length-1,'reported CSV rows');
}
