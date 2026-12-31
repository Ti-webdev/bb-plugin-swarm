import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext, makeQueueEntry } from '@get-bb/plugin-sdk/testing';
import { activityText, advance, assigned, assignment, boardAction, checkPeer, createRun, note, settle, stats, runSchema, type Plan } from './swarm';
import {z} from 'zod';
import plugin from './server';
import {catalog,distribute,placement,type Target} from './placement';
import {setImmediate as nextTurn} from 'node:timers/promises';

const home:Target={kind:'lead',hostId:'h',hostName:'Laptop',path:'/work',environmentId:'env1',providerId:'acp-omp',model:'worker-model',reasoningLevel:'high',serviceTier:'default'};
const remote:Target={kind:'worktree',hostId:'m',hostName:'Mini',path:'/repo',providerId:'codex',model:'other-model',reasoningLevel:'low',serviceTier:'default'};
const options={model:home.model,reasoningLevel:home.reasoningLevel,serviceTier:'default',permissionMode:'accept-edits'};
const localEnv={projectId:'project-1',path:home.path,hostId:home.hostId,status:'ready'};
const inventory={
  system:{config:async()=>({generalSettings:{allowFastServiceTier:false}})},
  hosts:{list:async()=>[home,remote,{hostId:'third',hostName:'Desktop'}].map(t=>({id:t.hostId,name:t.hostName,status:'connected'}))},
  projects:{get:async()=>({sources:[{hostId:remote.hostId,path:remote.path}]})},
  environments:{get:async({environmentId}:{environmentId:string})=>environmentId==='env1'?localEnv:{...localEnv,path:'/tree',hostId:'m'},
    listProviders:async()=>['git-worktree','project-checkout'].map(id=>({id,availability:{status:'available'},machineAvailability:{}}))},
  providers:{list:async()=>['codex','acp-omp','server'].map(id=>({id,available:true,placement:id==='server'?'server':'host',capabilities:{permissionModes:id==='codex'?['accept-edits','auto','full']:['accept-edits','full']}})),
    models:async({hostId,environmentId,projectId}:{hostId?:string;environmentId?:string;projectId?:string}={})=>{
      const t=hostId==='m'&&projectId==='project-1'?remote:environmentId==='env1'?home:undefined;
      return {permissionCeiling:'full',models:t?[{model:t.model,defaultReasoningEffort:'low',supportedReasoningEfforts:t===home?[]:[{reasoningEffort:t.reasoningLevel}],supportedServiceTiers:t===home?[]:[{id:'fast'}]}]:[]};
    }},
};

const plan:Plan={goal:'Verify two independent sources',strategy:'parallel',workers:[{name:'Cache',task:'Inspect policy'},{name:'Client',task:'Test requests'}]};

test('activity restores saved Markdown across excerpt boundaries without rewriting other events',()=>{
  const details='| Check | Result |\n|---|---|\n'+'| `policy` | **pass** |\n'.repeat(60);
  const task='Inspect the following checks:\n\n'+details.trimEnd();
  const result=details+'\n[Evidence](tests/cache.ts)';
  const run=createRun({...plan,strategy:'handoff',workers:[{...plan.workers[0],task},plan.workers[1]]},'BB');
  const [a,b]=run.workers;
  assigned(run,a,'one');
  settle(run,a,'completed',result);
  assigned(run,b,'two');
  const saved=runSchema.parse(JSON.parse(JSON.stringify(run)));
  assert.deepEqual(saved.events.map(e=>activityText(e,saved.workers)),[task,result,b.task,result]);
  const other={...saved.events[1],text:'Earlier report…'};
  assert.equal(activityText(other,saved.workers),other.text);
  const message={...saved.events[1],kind:'message' as const};
  assert.equal(activityText(message,saved.workers),message.text);
});

test('independent positions, no leaked board, judge sees both reports but no private advice',()=>{
  const run=createRun({...plan,strategy:'debate',verify:true},'OMP');
  const [a,b,judge]=run.workers;
  assigned(run,a,'A'); assigned(run,b,'B');
  assert.throws(()=>boardAction(run,a.name,'biased'));
  assert.throws(()=>checkPeer(run,a.name,b.name));
  assert.throws(()=>checkPeer(run,'Lead',a.name));
  note(run,a.name,'Reviewer','nit','private',Date.now());
  note(run,a.name,'Reviewer','blocker','private',Date.now());
  note(run,a.name,'Reviewer','concern','private',Date.now());
  settle(run,a,'completed','hypothesis A');
  assert.deepEqual(advance(run),[]);
  settle(run,b,'completed','counterexample B');
  assert.deepEqual(advance(run),[judge]);
  assert.match(assignment(run,judge),/hypothesis A.*counterexample B/);
  assert.doesNotMatch(assignment(run,judge),/private/);
  assigned(run,judge,'C');
  const s=stats(run);
  assert.deepEqual([s.handoffs,s.peer,s.advice,s.blockers],[2,0,1,1]);
  assert.throws(()=>createRun({...plan,strategy:'debate',board:true},'OMP'));
  assert.throws(()=>createRun({...plan,workers:[plan.workers[0],plan.workers[0]]},'BB'),/duplicate/);
});

test('ordered handoff + board + verify: failed or over-budget prerequisites do not dispatch',()=>{
  for (const reason of ['failed','budget','success']) {
    const run=createRun({...plan,strategy:'handoff',board:true,verify:true,tokenBudget:2000},'OMP');
    const [a,b,c]=run.workers;
    assert.deepEqual(advance(run),[a]);
    assigned(run,a,'A'); a.tokens=reason==='budget'?2000:100;
    boardAction(run,a.name,'cached');
    settle(run,a,reason==='failed'?'failed':'completed','report A');
    if (reason!=='success') {
      assert.ok(run.end); assert.deepEqual([b.state,c.state],['skipped','skipped']); continue;
    }
    assert.deepEqual(advance(run),[b]);
    assert.match(assignment(run,b),/report A/);
    assigned(run,b,'B');
    assert.match(boardAction(run,b.name),/cached/); boardAction(run,b.name);
    settle(run,b,'completed','report B');
    assert.deepEqual(advance(run),[c]);
    assert.match(assignment(run,c),/report A.*report B/);
    assert.equal(stats(run).reads,1);
  }
});

test('BB: parallel workers, scoped delivery, cancelled queues, advisor dedup, join once, stop and late events',async t=>{
  const root=makeThreadResponse({id:'root',providerId:'acp-omp',canSpawnChild:true,environmentId:'env1'});
  const children=new Map<string,typeof root>();
  const prompts:string[]=[];
  const stopped:string[]=[];
  let sent=0;
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    ...inventory,
    threads:{
      get:async ({threadId})=>children.get(threadId)??root,
      defaultExecutionOptions:async()=>options,
      spawn:async arg=>{
        assert.deepEqual(arg.environment,{type:'reuse',environmentId:'env1'});
        assert.equal(arg.parentThreadId,'root'); assert.equal(arg.permissionMode,'accept-edits');
        prompts.push(arg.prompt!);
        const id=String(arg.pluginMetadata?.member);
        const child=makeThreadResponse({id,originPluginId:'swarm',parentThreadId:'root',providerId:'acp-omp',environmentId:'env1',status:'active'});
        children.set(id,child);return child;
      },
      send:async args=>{
        assert.equal(args.threadId,'Client'); assert.equal(args.senderThreadId,'Cache');
        return sent++?{delivery:'queued',queuedMessage:{id:'queue-id'}}:{delivery:'sent',messageSequence:5};
      },
      stop:async ({threadId})=>{stopped.push(threadId);},
      events:{list:async()=>[{type:'thread/tokenUsage/updated',data:{tokenUsage:{total:{totalTokens:250}}}}]},
      storageLocation:async()=>({hostId:'h',storageRootPath:'/storage/root'}),
    },
    files:{read:async()=>{throw Error('ENOENT');}},
    plugins:{callRpc:async ({pluginId,input})=>{
      assert.equal(pluginId,'omp-notes');
      return {byMessage:z.object({threadId:z.string()}).parse(input).threadId==='Cache'?{m:[{advisor:'Guard',text:'Recheck stale content',time:Date.now(),severity:'blocker'}]}:{}};
    }},
  }});
  t.after(()=>harness.lifecycle.dispose());
  plugin(bb);
  const h=harness.behavior;
  const call=(name:string,args:unknown,threadId='root')=>h.callAgentTool('swarm_'+name,args,{threadId});
  const view=async()=>z.object({runs:z.array(runSchema)}).parse(await h.callRpc('view',{threadId:'root'})).runs[0];
  const config=await h.resolveAgentConfiguration(makePluginAgentConfigurationContext({origin:{pluginId:'swarm'},thread:{parentThreadId:'root'}}));
  assert.ok(!config.tools.some(tool=>tool.name==='swarm_run'));
  const pending=call('run',{...plan,board:true,verify:true});
  await assert.rejects(call('run',plan),/already active/);
  await nextTurn();
  assert.deepEqual(harness.inspection.pendingInteractions,[]);
  await pending;
  assert.equal(prompts.length,2);
  assert.deepEqual((await view()).placement,{mode:'inherit',lead:home,permission:'accept-edits',targets:[]});
  await assert.rejects(call('run',plan));
  await assert.rejects(call('run',plan,'Client'));
  await assert.rejects(call('message',{to:'Client',text:'alien'},'Outside'));
  await assert.rejects(call('message',{to:'Outside',text:'secret'},'Cache'));
  await call('board',{text:'expires in 5m'},'Cache');
  assert.match(String(await call('board',{},'Client')),/expires in 5m/);
  await call('message',{to:'Client',text:'Check TTL'},'Cache');
  await call('message',{to:'Client',text:'Check retries'},'Cache');
  const running=await view();
  assert.deepEqual(await h.callRpc('view',{threadId:'Cache'}),{
    runs:[running],member:{root:'root',name:'Cache'},canStart:false,reviewing:false,
  });
  assert.equal(await h.callRpc('stop',{threadId:'Cache',id:running.id}),false);
  const before=stats(running);
  assert.deepEqual([before.messages,before.peer,before.queued,before.posts,before.reads],[1,1,1,1,1]);
  await h.emitThreadEvent('message.cancelled',{entry:makeQueueEntry({threadId:'Client',id:'queue-id',originPluginId:'swarm'})});
  assert.equal(stats(await view()).queued,0);
  await Promise.all(['Cache','Client','Client'].map(async (id)=>{
    const {errors}=await h.emitThreadEvent('thread.idle',{thread:{...children.get(id)!,status:'idle'},lastAssistantText:id+' result'});
    assert.deepEqual(errors,[]);
  }));
  const joined=await view();
  assert.equal(prompts.length,3);
  assert.match(prompts[2],/Cache result.*Client result/);
  assert.deepEqual([stats(joined).tokens,stats(joined).blockers],[500,1]);
  assert.equal(await h.callRpc('stop',{threadId:'root',id:joined.id}),true);
  assert.deepEqual(stopped,['Verify']);
  await h.emitThreadEvent('thread.idle',{thread:children.get('Verify')!,lastAssistantText:'late success'});
  assert.equal((await view()).workers[2].state,'cancelled');
  assert.equal(await h.callRpc('stop',{threadId:'root',id:joined.id}),false);
});

test('a finished member sees only its own run, never a newer team or an unrelated parent',async t=>{
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    threads:{get:async({threadId})=>makeThreadResponse({id:threadId,originPluginId:'swarm',parentThreadId:threadId==='moved'?'elsewhere':'root',canSpawnChild:false})},
  }});
  t.after(()=>harness.lifecycle.dispose());
  plugin(bb);
  const store=bb.storage.database().prepare('INSERT INTO runs VALUES (?,?,?,0,?)');
  const original=createRun(plan,'BB');
  for (const [i,id] of ['member','moved'].entries()) {
    assigned(original,original.workers[i],id);
    settle(original,original.workers[i],'completed','Ready');
  }
  store.run(original.id,'root',original.start,JSON.stringify(original));
  const newer=createRun({...plan,goal:'Unrelated work'},'BB');
  store.run(newer.id,'root',original.start+1,JSON.stringify(newer));
  const h=harness.behavior;
  assert.deepEqual(await h.callRpc('view',{threadId:'member'}),{
    runs:[original],member:{root:'root',name:'Cache'},canStart:false,reviewing:false,
  });
  for (const threadId of ['moved','unlisted']) {
    const panel=z.object({runs:z.array(runSchema),canStart:z.boolean()}).parse(await h.callRpc('view',{threadId}));
    assert.deepEqual(panel,{runs:[],canStart:false});
  }
});

test('two concurrent BB swarms inherit their own thread settings without prompts or remote discovery',async t=>{
  const starts:string[]=[];
  const children=new Map<string,string>();
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    ...inventory,
    projects:{get:async()=>{throw Error('No remote catalog available');}},
    threads:{
      get:async({threadId})=>makeThreadResponse({id:threadId,parentThreadId:children.get(threadId)??null,originPluginId:children.has(threadId)?'swarm':null,environmentId:'env1',providerId:home.providerId,status:'active'}),
      defaultExecutionOptions:async({threadId})=>({...options,permissionMode:threadId==='qa'?'full':'accept-edits'}),
      events:{list:async()=>[]},
      spawn:async arg=>{
        assert.deepEqual(arg.environment,{type:'reuse',environmentId:'env1'});
        assert.equal(arg.providerId,home.providerId);
        assert.equal(arg.model,home.model);
        assert.equal(arg.reasoningLevel,home.reasoningLevel);
        const saved=bb.storage.database().prepare<[string],{data:string}>('SELECT data FROM runs WHERE root=? AND active=1').get(arg.parentThreadId!);
        assert.equal(JSON.parse(saved!.data).placement.lead.environmentId,'env1');
        starts.push(`${arg.parentThreadId}:${arg.permissionMode}`);
        const id=`child-${starts.length}`;
        children.set(id,arg.parentThreadId!);
        return makeThreadResponse({id,parentThreadId:arg.parentThreadId,originPluginId:'swarm',providerId:home.providerId,environmentId:'env1',status:'active'});
      },
    },
  }});
  t.after(()=>harness.lifecycle.dispose());
  plugin(bb);
  const h=harness.behavior;
  const workers=Array.from({length:6},(_,i)=>({name:`Part${i}`,task:'Review part '+i}));
  const launches=Promise.all([
    h.callAgentTool('swarm_run',{...plan,strategy:'board',workers},{threadId:'qa'}),
    h.callAgentTool('swarm_run',{...plan,workers:workers.slice(0,3),reviewPlacement:false},{threadId:'hooks'}),
  ]);
  await nextTurn();
  assert.deepEqual(harness.inspection.pendingInteractions,[]);
  await launches;
  assert.deepEqual(starts.sort(),[...Array(3).fill('hooks:accept-edits'),...Array(6).fill('qa:full')]);
  const resumed=await harness.lifecycle.reload(plugin);
  t.after(()=>resumed.harness.lifecycle.dispose());
  const service=resumed.harness.behavior.runService('reconcile');
  await nextTurn();
  service.controller.abort(); await service.done;
  for (const [threadId,count] of [['qa',6],['hooks',3]] as const) {
    const status=JSON.parse(String(await resumed.harness.behavior.callAgentTool('swarm_status',{},{threadId})));
    assert.equal(status.workers.filter((w:{state:string})=>w.state==='running').length,count);
  }
  assert.equal(starts.length,9);
});

test('BB user placement: cancel, reject stale selections and dispatch only approved machine/model pairs including Judge',async t=>{
  const root=makeThreadResponse({id:'root',providerId:'acp-omp',environmentId:'env1'});
  const spawned:string[]=[];
  const children=new Map<string,typeof root>();
  const noteCalls:string[]=[];
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    ...inventory,
    threads:{
      get:async({threadId})=>children.get(threadId)??root,
      storageLocation:async()=>({hostId:'h',storageRootPath:'/storage/root'}),
      defaultExecutionOptions:async()=>({...options,permissionMode:'full'}),
      events:{list:async({threadId,types})=>types?.includes('client/turn/requested')?[{type:'client/turn/requested',data:{execution:threadId==='Client'?{...options,model:remote.model,reasoningLevel:'low',permissionMode:'auto'}:options}}]:[]},
      spawn:async args=>{
        const id=String(args.pluginMetadata?.member);
        const other=id==='Client';
        assert.deepEqual(args.environment,other?{type:'host',hostId:'m',workspace:{type:'managed-worktree',baseBranch:{kind:'default'}}}:{type:'reuse',environmentId:'env1'});
        assert.equal(args.parentThreadId,'root');
        assert.equal(args.executionInputSources?.providerId,'explicit');
        assert.equal(args.permissionMode,other?'auto':'accept-edits');
        assert.doesNotMatch(args.prompt!,/Shared checkout/);
        spawned.push(`${id}:${args.providerId}:${args.model}:${args.reasoningLevel}`);
        const child=makeThreadResponse({id,originPluginId:'swarm',parentThreadId:'root',providerId:args.providerId,environmentId:other?'tree':'env1',status:'active'});
        children.set(id,child); return child;
      },
    },
    files:{read:async()=>{throw Error('ENOENT');}},
    plugins:{callRpc:async({input})=>{noteCalls.push(z.object({threadId:z.string()}).parse(input).threadId);return {byMessage:{}};}},
  }});
  t.after(()=>harness.lifecycle.dispose());
  plugin(bb);
  const h=harness.behavior,threadId='root';
  const {lead,warnings}=catalog.parse(await h.callRpc('destinations',{threadId}));
  assert.match(warnings.join(' '),/Desktop.*no folder/);
  const client={...remote,access:'auto' as const};
  const choice=placement.parse({mode:'auto',permission:'accept-edits',lead,targets:[lead,client]});
  const manual={...choice,mode:'manual' as const,targets:[lead,client,lead]};
  assert.deepEqual(distribute(choice,3),distribute(manual,3));
  assert.deepEqual(distribute({...choice,targets:[remote]},3),[remote,remote,remote]);
  assert.throws(()=>distribute({...choice,mode:'manual'},3));
  const reviewed={...plan,reviewPlacement:true};
  const cancelled=h.callAgentTool('swarm_run',reviewed,{threadId});
  await nextTurn();
  h.cancelInteraction(harness.inspection.pendingInteractions[0].id);
  assert.match(String(await cancelled),/cancelled/);
  for(const bad of [{path:'/wrong'},{hostId:'offline'},{model:lead.model},{providerId:'server'},{reasoningLevel:'max'},{serviceTier:'fast'}]) {
    await assert.rejects(h.callRpc('preflight',{threadId,count:3,choice:{...choice,targets:[lead,{...remote,...bad}]}}));
  }
  await assert.rejects(h.callRpc('preflight',{threadId,count:3,choice:{...choice,permission:'auto'}}),/auto is unavailable/);
  await assert.rejects(h.callRpc('preflight',{threadId,count:3,choice:{...choice,targets:[{...remote,serviceTier:'fast'}]}}),/Fast service is disabled/);
  const incomplete=h.callAgentTool('swarm_run',{...reviewed,verify:true},{threadId});
  await nextTurn();
  h.submitInteraction(harness.inspection.pendingInteractions[0].id,{...manual,targets:[lead,client]});
  await assert.rejects(incomplete,/every worker/);
  const retry=h.callAgentTool('swarm_run',reviewed,{threadId});
  await nextTurn();
  await h.callAgentTool('swarm_stop',{},{threadId});
  assert.match(String(await retry),/cancelled/);
  assert.deepEqual(await h.callRpc('view',{threadId}),{canStart:true,reviewing:false,runs:[]});
  const forged=h.callAgentTool('swarm_run',reviewed,{threadId});
  await nextTurn();
  h.submitInteraction(harness.inspection.pendingInteractions[0].id,{...choice,targets:[lead,{...remote,path:'/wrong'}]});
  await assert.rejects(forged,/workspace changed/);
  const pending=h.callAgentTool('swarm_run',{...reviewed,strategy:'debate'},{threadId});
  await nextTurn();
  await assert.rejects(h.callAgentTool('swarm_run',plan,{threadId}),/awaiting review/);
  assert.deepEqual(spawned,[]);
  h.submitInteraction(harness.inspection.pendingInteractions[0].id,manual);
  await pending;
  assert.deepEqual(spawned,['Cache:acp-omp:worker-model:high','Client:codex:other-model:low']);
  for(const id of ['Client','Cache']) await h.emitThreadEvent('thread.idle',{thread:{...children.get(id)!,status:'idle'},lastAssistantText:id+' evidence'});
  assert.equal(spawned[2],'Judge:acp-omp:worker-model:high');
  assert.ok(!noteCalls.includes('Client'));
  const status=JSON.parse(String(await h.callAgentTool('swarm_status',{},{threadId})));
  assert.equal(status.workers[1].actual.path,'/tree');
  assert.equal(status.workers[1].actual.providerId,'codex');
  assert.equal(status.workers[1].model,remote.model);
  assert.equal(status.workers[1].actual.permission,'auto');
});

test('BB permits supported fast service only on the selected destination and caps access at Lead',async t=>{
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    ...inventory,system:{config:async()=>({generalSettings:{allowFastServiceTier:true}})},
    threads:{get:async()=>makeThreadResponse({providerId:home.providerId,environmentId:'env1'}),defaultExecutionOptions:async()=>options},
  }});
  t.after(()=>harness.lifecycle.dispose());
  plugin(bb);
  const preflight=(dest:Target)=>harness.behavior.callRpc('preflight',{threadId:'root',count:2,choice:{mode:'auto',lead:home,targets:[dest],permission:'accept-edits'}});
  assert.equal(await preflight({...remote,serviceTier:'fast'}),true);
  await assert.rejects(preflight({...home,serviceTier:'fast'}),/unsupported service tier/);
  await assert.rejects(preflight({...remote,access:'full'}),/cannot exceed/);
});
test('recovery isolates a stale placement from a second team after reload',async t=>{
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{
    ...inventory,
    threads:{get:async({threadId})=>makeThreadResponse({id:threadId,providerId:home.providerId,environmentId:'env1'}),defaultExecutionOptions:async()=>options},
  }});
  plugin(bb);
  const db=bb.storage.database();
  for (const root of ['stale','next']) {
    const run=createRun({...plan,strategy:'handoff'},'BB');
    run.placement={mode:'inherit',lead:root==='stale'?{...home,path:'/moved'}:home,permission:'accept-edits',targets:[]};
    if (root==='next') run.workers[0].state='starting';
    db.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run(run.id,root,run.start,1,JSON.stringify(run));
  }
  const next=await harness.lifecycle.reload(plugin);
  t.after(()=>next.harness.lifecycle.dispose());
  const service=next.harness.behavior.runService('reconcile');
  await nextTurn();
  service.controller.abort(); await service.done;
  const rows=next.bb.storage.database().prepare<[],{data:string}>('SELECT data FROM runs ORDER BY root DESC').all();
  const [stale,other]=rows.map(row=>runSchema.parse(JSON.parse(row.data)));
  assert.match(stale.stop??'',/settings changed/);
  assert.match(other.workers[0].result??'',/Interrupted during launch/);
  assert.ok(other.end);
});
