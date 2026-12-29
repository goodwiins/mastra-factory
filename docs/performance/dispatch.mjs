// The installed decision dispatcher claims the stored decision, checks its binding,
// resolves the review skill and sends its kickoff. The reviewer is a local test double.
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';

export async function dispatchReviews(ctx, f) {
  const {FactoryDecisionDispatcher} = await ctx.load(join(ctx.modules,'@mastra/factory/dist/rules/dispatcher.js'));
  const sessions = new Map(), received = [];
  const dispatcher = new FactoryDecisionDispatcher({
    storage:f.cards, boards:f.boards, boardEngine:f.engine,
    controller:{listActiveThreadRuns:()=>[], getSession:async id=>sessions.get(id)},
    skillCompletionObservationTimeoutMs:5000,
    prepareBinding:async ({item,role})=>{
      assert.equal(role,'review');
      const {sessionId,binding}=await f.start(item.id,role,'factory/pr-'+item.metadata.openPullRequestNumber);
      const listeners = new Set(), inbox = [];
      sessions.set(sessionId, {
        subscribe:fn=>{listeners.add(fn);return ()=>listeners.delete(fn)},
        thread:{requireId:()=>binding.threadId,listActiveMessages:async()=>inbox},
        identity:{getId:()=>sessionId,getOwnerId:()=>f.userId},
        model:{get:()=> 'offline'},state:{get:()=>({})},stream:{isActive:()=>false},
        getWorkspace:()=>({skills:{maybeRefresh:async()=>{},get:async name=>({name,instructions:'Review this local fixture.'})}}),
        sendSignal:signal=>{
          const at=Date.now();
          assert.equal(signal.attributes.name,'factory-review');
          assert(signal.contents.includes('Review this local fixture.'));
          inbox.push(signal);
          received.push({at,card:item.id,id:signal.id});
          return {accepted:(async()=>{
            await f.finishReview(item.id,binding);
            for (const listen of listeners) listen({type:'agent_end',reason:'complete'});
            return {action:'wake'};
          })()};
        },
      });
    },
  });
  dispatcher.start();
  return {
    received, stop:()=>dispatcher.stop(),
    async settled(count) {
      const until=Date.now()+12000;
      while(Date.now()<until) {
        const decisions=await f.decisions();
        if(decisions.length===count && decisions.every(d=>d.status==='succeeded')) {
          assert.equal(received.length,count);
          assert.equal(sessions.size,count);
          return;
        }
        if(decisions.some(d=>d.lastError || d.status==='failed')) break;
        await wait(25);
      }
      const failed=(await f.decisions()).filter(d=>d.status!=='succeeded');
      throw Error('Expected '+count+' review starts. Received '+received.length+'. '+JSON.stringify(failed.slice(0,1)));
    },
  };
}
