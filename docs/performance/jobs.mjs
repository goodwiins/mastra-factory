// Measure the 15-second old-job poll itself, with a warm LibSQL list cache.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {LibSQLFactoryStorage} from '@mastra/libsql';
import {WorkItemsStorage} from '@mastra/factory/storage/domains/work-items/base';
import {FactoryProjectsStorage} from '@mastra/factory/storage/domains/projects/base';

export async function measureJobs(ctx) {
  const storage=new LibSQLFactoryStorage({id:'fixtures',url:'file:'+ctx.folder('synthetic-jobs.db')});
  const cards=storage.registerDomain(new WorkItemsStorage());
  const projects=storage.registerDomain(new FactoryProjectsStorage());
  const places=[], expected=[], sizes=[208,32], engines={};
  const orgId='fixture', userId='test';
  await storage.init();
  try {
    for(const size of sizes) {
      const {id:factoryProjectId}=await projects.create({orgId,userId,input:{name:'Fixture '+size}});
      places.push({orgId,factoryProjectId});
      for(let n=0;n<size;n++) {
        const issue='TEST-'+size+'-'+n;
        const integrationId=n<20?'swe-factory':'linear';
        const board=n<13 || n>=20?'work':'jobs';
        if(n<13) expected.push(issue);
        await cards.upsert({orgId,userId,factoryProjectId,input:{
          board,title:'Synthetic '+issue,stages:['execute'],metadata:{issue},
          externalSource:{integrationId,type:'issue',externalId:issue,url:null},
        }});
      }
    }
    const snapshot=async()=>Promise.all(places.map(async place=>{
      const all=await cards.listShared(place);
      return {size:all.length,hash:ctx.hash(JSON.stringify(all))};
    }));
    const original=await snapshot();
    assert.deepEqual(original.map(s=>s.size),sizes);
    for(const side of ctx.sides) {
      const file='mastra/swe-factory.ts';
      const input=readFileSync(join(ctx.dirs[side],'src',file),'utf8');
      assert(input.includes('async #readOldJobs('));
      // Only expose the private method in the test bundle. No scheduler or owner lookup.
      const {SweFactory}=await ctx.load(ctx.bundle(side,'mastra/jobs-filter.ts',input.replaceAll('#readOldJobs','readOldJobs')));
      const engine=engines[side]=new SweFactory({data:ctx.folder(side)});
      engine.routes({runtime:{workItems:cards}});
    }
    expected.sort();
    for(let i=0;i<=ctx.samples;i++) for(const side of ctx.order(i)) {
      const engine=engines[side];
      const start=performance.now();
      await engine.readOldJobs(places);
      const duration=performance.now()-start;
      assert.deepEqual([...engine.issues()].sort(),expected);
      if(i) ctx.record('jobs.filter',side,duration);
    }
    assert.deepEqual(await snapshot(),original);
    ctx.note('filter',{sizes,matched:expected.length,modified:0});
  } finally {await storage.close();}
}
