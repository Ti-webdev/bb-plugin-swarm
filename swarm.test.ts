import assert from 'node:assert/strict';
import test from 'node:test';
import { createFakePluginHost, makeThreadResponse, makePluginAgentConfigurationContext, makeQueueEntry } from '@get-bb/plugin-sdk/testing';
import { activityText, advance, assigned, assignment, boardAction, checkPeer, createRun, note, settle, stats, runSchema, type Plan } from './swarm';
import {z} from 'zod';
import {chooseModels,defaults,profile,profileState,type Profile} from './policy';
import {beginRetry,decideRetry,runStatus,timeline,workerStatus,type Run} from './swarm';
import plugin from './server';
import {catalog,distribute,placement,type Target} from './placement';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {interactionMap,nodeHeight,nodeWidth} from './lib/interaction-map';

const home:Target={kind:'lead',hostId:'h',hostName:'Laptop',path:'/work',environmentId:'env1',providerId:'acp-omp',model:'worker-model',reasoningLevel:'high',serviceTier:'default'};
const remote:Target={kind:'worktree',hostId:'m',hostName:'Mini',path:'/repo',providerId:'codex',model:'other-model',reasoningLevel:'low',serviceTier:'default'};
const options={model:home.model,reasoningLevel:home.reasoningLevel,serviceTier:'default',permissionMode:'accept-edits'};
const localEnv={projectId:'project-1',path:home.path,hostId:home.hostId,status:'ready'};
const inventory={
  subscribe:()=>()=>{},
  system:{config:async()=>({generalSettings:{allowFastServiceTier:false}})},
  hosts:{list:async()=>[home,remote,{hostId:'third',hostName:'Desktop'}].map(t=>({id:t.hostId,name:t.hostName,status:'connected'}))},
  projects:{get:async()=>({sources:[{hostId:remote.hostId,path:remote.path}]})},
  environments:{get:async({environmentId}:{environmentId:string})=>environmentId==='env1'?localEnv:{...localEnv,path:'/tree',hostId:'m'},
    listProviders:async()=>['git-worktree','project-checkout'].map(id=>({id,availability:{status:'available'},machineAvailability:{}}))},
  providers:{list:async()=>['codex','acp-omp','server'].map(id=>({id,available:true,maintenance:{usage:id==='codex'},placement:id==='server'?'server':'host',capabilities:{permissionModes:id==='codex'?['accept-edits','auto','full']:['accept-edits','full']}})),
    models:async({hostId,environmentId,projectId}:{hostId?:string;environmentId?:string;projectId?:string}={})=>{
      const t=hostId==='m'&&projectId==='project-1'?remote:environmentId==='env1'?home:undefined;
      return {permissionCeiling:'full',models:t?[{model:t.model,defaultReasoningEffort:'low',supportedReasoningEfforts:t===home?[]:[{reasoningEffort:t.reasoningLevel}],supportedServiceTiers:t===home?[]:[{id:'fast'}]}]:[]};
    }},
};

const plan:Plan={goal:'Verify two independent sources',strategy:'parallel',workers:[{name:'Cache',task:'Inspect policy'},{name:'Client',task:'Test requests'}]};

test('map separates counts on crossing curves from cards and arrowheads',()=>{
  const workers=['Api','Account','Search','Suggest','Prompt','Review'].map(name=>({name,task:'Check'}));
  const run=createRun({...plan,workers,board:true},'BB');
  for (const [from,to,kind] of [['Lead','Board','post'],['Board','Lead','read'],['Advisor','Suggest','advice'],['Prompt','Lead','message']] as const) {
    for (let i=0;i<10;i++) run.events.push({from,to,kind,at:i,text:'Evidence'});
  }
  const {counts,points,arrows}=interactionMap(run,'');
  assert.equal(counts.length,4);
  for (const [i,{x,y}] of counts.entries()) {
    for (const n of points.values()) assert.ok(Math.abs(n.x-x)>nodeWidth/2+10||Math.abs(n.y-y)>nodeHeight/2+8);
    for (const a of arrows) assert.ok(Math.hypot(a.tipX-x,a.tipY-y)>13);
    for (const c of counts.slice(0,i)) assert.ok(Math.abs(c.x-x)>=20||Math.abs(c.y-y)>=18);
  }
  assert.deepEqual(interactionMap(run,'Board').counts.map(c=>c.key),['Lead:Board:post','Board:Lead:read']);
});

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
  assert.equal(runStatus(run),'Running');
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
    assigned(run,b,'B');b.tokens=90;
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
  let noteTime=0;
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
      output:async({threadId})=>({output:threadId+' result'}),
      events:{list:async({types})=>types?.includes('client/turn/requested')?[{type:'client/turn/requested',seq:1,data:{requestId:'request',execution:options}}]:
        types?.includes('turn/completed')?[{type:'turn/completed',seq:3,data:{status:'completed'}}]:[{type:'thread/tokenUsage/updated',seq:2,data:{tokenUsage:{total:{totalTokens:250}}}}]},
      storageLocation:async()=>({hostId:'h',storageRootPath:'/storage/root'}),
    },
    files:{read:async()=>{throw Error('ENOENT');}},
    plugins:{callRpc:async ({pluginId,input})=>{
      assert.equal(pluginId,'omp-notes');
      return {byMessage:z.object({threadId:z.string()}).parse(input).threadId==='Cache'?{m:[{advisor:'Guard',text:'Recheck stale content',time:noteTime,severity:'blocker'}]}:{}};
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
  noteTime=Date.now();
  await Promise.all(['Cache','Client','Client'].map(async (id)=>{
    children.get(id)!.status='idle';
    const {errors}=await h.emitThreadEvent('thread.idle',{thread:children.get(id)!,lastAssistantText:id+' result'});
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
      events:{list:async()=>[]},interactions:{list:async()=>[]},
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
      output:async({threadId})=>({output:threadId+' evidence'}),
      events:{list:async({threadId,types})=>types?.includes('client/turn/requested')?[{type:'client/turn/requested',seq:1,data:{requestId:'request',execution:threadId==='Client'?{...options,model:remote.model,reasoningLevel:'low',permissionMode:'auto'}:options}}]:
        types?.includes('turn/completed')?[{type:'turn/completed',seq:3,data:{status:'completed'}}]:[]},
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
  // A one-time review must use only submitted targets, not apply the saved strict policy.
  await h.callRpc('profileSet',{revision:null,profile:{...defaults,mode:'fixed',fallback:'strict',retryLimit:2,
    models:[{key:crypto.randomUUID(),model:'missing',providerId:'acp-omp',reasoningLevel:'low'}]}});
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
  assert.deepEqual(await h.callRpc('view',{threadId}),{canStart:true,reviewing:false,runs:[],policy:{scope:'global',mode:'fixed',order:'roundRobin',retryLimit:2}});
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
  for(const id of ['Client','Cache']) {
    children.get(id)!.status='idle';
    await h.emitThreadEvent('thread.idle',{thread:children.get(id)!,lastAssistantText:id+' evidence'});
  }
  assert.equal(spawned[2],'Judge:acp-omp:worker-model:high');
  assert.ok(!noteCalls.includes('Client'));
  const status=JSON.parse(String(await h.callAgentTool('swarm_status',{},{threadId})));
  assert.equal(status.workers[1].actual.path,'/tree');
  assert.equal(status.workers[1].actual.providerId,'codex');
  assert.equal(status.workers[1].model,remote.model);
  assert.equal(status.workers[1].actual.permission,'auto');
  const first=z.object({runs:z.array(runSchema)}).parse(await h.callRpc('view',{threadId})).runs[0];
  assert.equal(first.selection?.scope,'manual');assert.equal(first.retryLimit,2);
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
  harness.sdk.stub('providers.list',async()=> (await inventory.providers.list()).map(p=>({...p,reasoningLevels:[{id:'medium'}]})));
  await assert.rejects(preflight(home),/supported reasoning/);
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

const models=['A','B','C'].map(id=>({providerId:'acp-omp',model:'fixture/'+id,reasoningLevel:'high',key:crypto.randomUUID()}));
const [A,B,C]=models.map(m=>m.key);
const pool:Profile={...defaults,models,mode:'pool'};
test('selection: role bindings do not advance rotation; quota, exhaustion, strict and stale choices',()=>{
  const run=createRun({...plan,verify:true,workers:[...plan.workers,{name:'Tests',task:'Test'}]},'BB');
  const choose=(p:Profile,values:(number|null)[]=[],picks:Plan['modelChoices']=[])=>chooseModels(p,run.workers,picks,
    [A,B,C,'inherit'].map((key,i)=>({key,available:values[i]!==-1,remaining:values[i]??null}))).map(d=>d.key);
  assert.deepEqual(choose(pool),[A,B,C,A]);
  assert.deepEqual(choose({...pool,mode:'fixed'}),[A,A,A,A]);
  const hybrid:Profile={...pool,models:[models[0],models[2],models[1]],mode:'roles',roles:{...pool.roles,review:B,general:'pool'}};
  assert.deepEqual(choose(hybrid),[A,C,B,B]);
  assert.deepEqual(choose({...hybrid,roles:{...hybrid.roles,general:'inherit'}}),['inherit','inherit','inherit',B]);
  assert.equal(createRun({...plan,strategy:'debate'},'BB').workers.at(-1)?.role,'review');
  const p:Profile={...pool,order:'quota'};
  assert.deepEqual(choose(p,[20,70,null]),[B,B,B,B]);
  assert.deepEqual(choose(p,[70,70,null]),[A,B,A,B]);
  assert.equal(choose(p,[0,null,0])[0],B);
  assert.deepEqual(choose(p),[A,B,C,A]);
  assert.equal(choose(p,[0,0,0,15])[0],'inherit');
  assert.throws(()=>choose(p,[0,0,0,0]),/No eligible/);
  assert.throws(()=>choose({...p,fallback:'strict'},[0,0,0,15]),/No eligible/);
  assert.equal(choose({...p,mode:'fixed'},[-1,2,3])[0],C);
  const lead:Profile={...pool,mode:'lead'};
  assert.deepEqual(choose(lead,[],[{name:'Cache',key:B},{name:'Verify',key:crypto.randomUUID()}]),[B,A,B,C]);
  assert.throws(()=>choose({...lead,fallback:'strict'},[],[{name:'Client',key:crypto.randomUUID()}]),/Client/);
  for (const names of [['Cache','Cache'],['Intruder']]) assert.throws(()=>createRun({...plan,modelChoices:names.map(name=>({name,key:A}))},'BB'));
  for(const bad of [{models:[models[0],{...models[0],key:B,serviceTier:'default'}]},{models:[{...models[0],ompModel:'a/*'}]},
    {models:[{...models[0],model:' '} ]},{models:[]},{roles:{...defaults.roles,review:crypto.randomUUID()}},{apiKey:'secret'},{retryLimit:-1}]) {
    assert.equal(profile.safeParse({...pool,...bad}).success,false);
  }
});

test('BB profiles: scoped revisions, reset, stale writes, invalid JSON, authorised menu and one host lookup',async t=>{
  const starts:string[]=[];
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],experimental_callHostRpc:call=>{
    assert.equal(call.hostId,'h'); assert.equal(call.method,'ompQuota');
    return (call.input as string[]).map(m=>m==='fixture/B'?80:10);
  },sdk:{...inventory,
    projects:{get:async({projectId})=>{if(projectId==='missing')throw Error('unknown');return {id:projectId,sources:[]};}},
    providers:{...inventory.providers,models:async({selectedModel}={})=>({permissionCeiling:'full',models:[{model:selectedModel,supportedReasoningEfforts:[]} ]})},
    threads:{get:async({threadId})=>makeThreadResponse({id:threadId,projectId:threadId.split('.')[0],originPluginId:threadId.includes('.')?'swarm':null,parentThreadId:threadId.includes('.')?threadId.split('.')[0]:null,status:'active',environmentId:'env1',providerId:'acp-omp'}),
      defaultExecutionOptions:async()=>options,events:{list:async()=>[]},
      spawn:async args=>{
        starts.push(args.parentThreadId+':'+args.model);
        return makeThreadResponse({id:`${args.parentThreadId}.${args.pluginMetadata?.member}`,providerId:'acp-omp',status:'active'});
      }},
    environments:{get:async()=>({...localEnv,projectId:'project-1'})},files:{read:async()=>{throw Error('ENOENT');}},
  }});
  t.after(()=>harness.lifecycle.dispose()); plugin(bb);
  const h=harness.behavior;
  const get=async(projectId?:string)=>profileState.parse(await h.callRpc('profileGet',projectId?{projectId}:{}));
  const save=async(value:Profile|null,revision:string|null=null,projectId?:string)=>profileState.parse(await h.callRpc('profileSet',{profile:value,revision,...(projectId?{projectId}:{})}));
  assert.equal((await get()).scope,'default');
  const global=await save({...pool,mode:'lead',order:'quota',ompUsage:true});
  const menu=await h.resolveAgentConfiguration(makePluginAgentConfigurationContext());
  assert.match(JSON.stringify(menu.instructions),new RegExp(A));
  assert.equal((await get('project-1')).revision,null);
  const project=await save(defaults,null,'project-1');
  assert.equal((await get('project-1')).scope,'project');
  assert.equal((await get('project-2')).profile.mode,'lead');
  await assert.rejects(save(pool,null,'project-1'),/changed/);
  await assert.rejects(save(pool,null,'missing'));
  await assert.rejects(h.callRpc('profileSet',{projectId:'',profile:pool,revision:global.revision}));
  await assert.rejects(save({...pool,models:[models[0],models[0]]},global.revision));
  await assert.rejects(h.callRpc('profileSet',{profile:{...pool,secret:'not allowed'},revision:global.revision}));
  assert.deepEqual(await get(),global);
  assert.equal((await save(null,project.revision,'project-1')).scope,'global');
  const launch=async(threadId:string)=>String(await h.callAgentTool('swarm_run',{...plan,modelChoices:[{name:'Cache',key:C}]},{threadId}));
  const first=await launch('project-1');
  assert.doesNotMatch(first,/remaining/);
  assert.deepEqual(starts,['project-1:fixture/C','project-1:fixture/B']);
  assert.equal(harness.inspection.experimental_hostRpcCalls.length,1);
  assert.deepEqual(harness.inspection.pendingInteractions,[]);
  const own=await save({...pool,order:'quota'},null,'other');
  bb.storage.database().prepare('UPDATE swarm_profiles SET data=? WHERE scope=?').run('{','project:other');
  assert.equal((await get('other')).invalid,true);
  await assert.rejects(launch('other'),/Invalid Swarm profile/);
  await assert.rejects(h.callAgentTool('swarm_run',{...plan,reviewPlacement:true},{threadId:'other'}),/Invalid Swarm profile/);
  assert.equal((await save(null,own.revision,'other')).profile.mode,'lead');
  assert.equal((await save(null,global.revision)).scope,'default');
});

test('bounded attempt history preserves successful handoffs, token totals and old snapshots',()=>{
  const run=createRun({...plan,verify:true},'OMP');
  const [a,b,c]=run.workers;
  assigned(run,a,'A');assigned(run,b,'B');settle(run,b,'completed','Client done');
  for (let i=0;i<42;i++) {
    a.tokens=10;settle(run,a,'failed','Temporary error',true);
    const d={runId:run.id,failureId:a.failureId!,name:a.name,action:'retry' as const};
    beginRetry(run,decideRetry(run,d),'swarm');
    assert.throws(()=>decideRetry(run,d),/stale/);
    assert.deepEqual(advance(run),[a]);assigned(run,a,'attempt'+i);
  }
  a.tokens=50;settle(run,a,'completed','Corrected');
  assert.equal(stats(run).tokens,470);assert.equal(a.retries,42);
  assert.equal(run.retryEvents?.length,32);
  assert.deepEqual(advance(run),[c]); assigned(run,c,'C');settle(run,c,'completed','ok');
  assert.equal(stats(run).handoffs,2);assert.equal(stats(run).messages,0);
  assert.equal(timeline(run).filter(e=>e.kind==='assign').length,3);
  assert.equal(runStatus(runSchema.parse(run)),'Completed');
  const old=runSchema.parse({...run,retryEvents:undefined,workers:[a,b].map(({name,state,task,stage})=>({name,state,task,stage}))});
  assert.equal(old.workers.some(w=>w.retryable),false);
});

test('closed legacy runs recover a verified BB Retry, not a follow-up, without reopening skipped stages',async t=>{
  for (const scenario of ['retry','other','moved','late','failed'] as const) {
    const run=createRun({...plan,verify:true},'BB');
    const [a,b,c]=run.workers;
    Object.assign(a,{state:'failed',id:'child',start:run.start,end:run.start+100,result:'503',tokens:90,actual:{providerId:'acp-omp'}});
    b.state='completed';c.state='skipped';run.end=run.start+200;
    run.events.push({at:a.end!+1,kind:'error',from:a.name,to:'Lead',text:'503'});
    const saved=structuredClone(run);
    let sends=0;
    const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{...inventory,
      threads:{get:async({threadId})=>makeThreadResponse({id:threadId,providerId:'acp-omp',status:'idle',
        parentThreadId:threadId==='child'?(scenario==='moved'?'other':'root'):null,originPluginId:threadId==='child'?'swarm':null}),
        events:{list:async({types,limit})=>{
          if(types?.includes('thread/tokenUsage/updated')) return [{type:'thread/tokenUsage/updated',seq:4,data:{tokenUsage:{total:{totalTokens:180}}}}];
          if(limit===1&&scenario==='late')return [{type:'client/turn/requested',seq:6,createdAt:run.start+301,data:{requestId:'other'}}];
          return [{type:'turn/completed',seq:5,createdAt:run.start+300,data:{status:scenario==='failed'?'failed':'completed'}},
            {type:'client/turn/requested',seq:3,createdAt:run.start+250,data:{requestId:'second',retryOfRequestId:scenario==='other'?'different':'first',retryAttempt:2}},
            {type:'turn/completed',seq:2,createdAt:run.start+99,data:{status:'failed'}},
            {type:'client/turn/requested',seq:1,createdAt:run.start+1,data:{requestId:'first'}}];
        }},output:async()=>({output:'Recovered report'}),spawn:async()=>{sends++;throw Error('Unexpected spawn');},retry:async()=>{sends++;throw Error('Unexpected retry');}},
      files:{read:async()=>{throw Error('ENOENT');}},
    }});
    t.after(()=>harness.lifecycle.dispose());plugin(bb);
    bb.storage.database().prepare('INSERT INTO runs VALUES (?,?,?,0,?)').run(run.id,'root',run.start,JSON.stringify(run));
    const h=harness.behavior;
    for (let pass=0;pass<2;pass++) {
      const service=h.runService('reconcile');await nextTurn();service.controller.abort();await service.done;
      const root=z.object({runs:runSchema.array()}).parse(await h.callRpc('view',{threadId:'root'})).runs[0];
      if(scenario!=='retry') assert.deepEqual(root,saved,scenario);
      else {
        const child=z.object({runs:runSchema.array()}).parse(await h.callRpc('view',{threadId:'child'})).runs[0];
        assert.deepEqual(child,root);
        assert.deepEqual(root.workers.map(w=>w.state),['completed','completed','skipped']);
        assert.equal(workerStatus(root.workers[0]),'Completed · Attempt 2');
        assert.equal(runStatus(root),'Incomplete');
        assert.equal(root.workers[0].result,'Recovered report');assert.equal(stats(root).tokens,180);
        assert.equal(root.end,run.start+300);assert.deepEqual(timeline(root).map(e=>e.kind),['error','retry','result']);
      }
    }
    assert.equal(sends,0);
  }
});

// Host state is independent of emitted events: a late notification must not roll the board back.
async function retryFixture(t:test.TestContext,limit:number|null=null,budget?:number) {
  const state={attempt:1,original:'r1',current:'r1',model:home.model,usage:100 as number|undefined,pending:false,
    delivery:'sent',calls:[] as string[],removed:[] as string[],spawns:[] as string[],queue:[] as typeof entry[],unreadable:false};
  const entry=makeQueueEntry({id:'q2',threadId:'Cache',payload:{kind:'retry',retryOfTurnRequestId:'r1',attempt:2,reason:'test'},sendAt:9000});
  let notify:((id:string)=>void)|undefined;
  const root=makeThreadResponse({id:'root',providerId:'acp-omp',environmentId:'env1'});
  const children=new Map<string,typeof root>();
  const gate=Promise.withResolvers<void>(),sent=Promise.withResolvers<void>();
  let host=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{...inventory,
    subscribe:args=>{
      if (args.event==='thread:changed') notify=id=>args.callback({type:'changed',entity:'thread',id,changes:['interactions-changed']});
      return ()=>{notify=undefined;};
    },
    threads:{get:async({threadId})=>{
      if (threadId==='Cache'&&state.unreadable) throw Error('disconnected');
      return children.get(threadId)??root;
    },defaultExecutionOptions:async()=>options,
    spawn:async args=>{
      const id=String(args.pluginMetadata?.member);
      const thread=makeThreadResponse({id,providerId:args.providerId,environmentId:'env1',parentThreadId:'root',originPluginId:'swarm',status:'active'});
      state.spawns.push(id+':'+args.model+':'+args.prompt);children.set(id,thread);return thread;
    },
    events:{list:async({threadId,types})=>{
      const cache=threadId==='Cache', seq=10*(cache?state.attempt:1);
      if (types?.includes('client/turn/requested')) return [{type:'client/turn/requested',seq,data:{requestId:cache?state.current:threadId,
        ...(cache&&state.attempt>1?{retryOfRequestId:state.original,retryAttempt:state.attempt}:{}),execution:{...options,model:cache?state.model:home.model}}}];
      if (types?.includes('turn/completed')) return [{type:'turn/completed',seq:seq+2,data:{status:children.get(threadId)?.status==='error'?'failed':'completed'}}];
      const tokens=cache?state.usage:50;
      return tokens===undefined?[]:[{type:'thread/tokenUsage/updated',seq:seq+1,data:{tokenUsage:{total:{totalTokens:tokens}}}}];
    }},
    interactions:{list:async()=>state.pending?[{id:'pending'}]:[]},
    output:async({threadId})=>({output:threadId+' corrected'}),
    queuedMessages:{list:async()=>state.queue,delete:async({queuedMessageId})=>{state.removed.push(queuedMessageId);state.queue=[];}},
    retry:async ({turnRequestId})=>{
      state.calls.push(turnRequestId!);sent.resolve();
      if (state.delivery==='blocked') await gate.promise;
      if (state.delivery==='lost') throw Error('409');
      const answer={ok:true,turnRequestId:'r1',attempt:state.attempt+1};
      if (state.delivery==='sent') return {...answer,delivery:'sent'};
      state.queue=[entry];children.get('Cache')!.failedTurn!.retryQueued=true;
      if (state.delivery==='conflict') throw Error('409');
      return {...answer,delivery:'queued',queuedMessageId:entry.id,sendAt:entry.sendAt};
    },
    stop:async()=>{},storageLocation:async()=>({hostId:'h',storageRootPath:'/storage'}),
    },plugins:{callRpc:async()=>({byMessage:{}})},files:{read:async()=>{throw Error('ENOENT');}},
  }});
  t.after(()=>host.harness.lifecycle.dispose());plugin(host.bb);
  const tool=(name:string,args:unknown={},threadId='root')=>host.harness.behavior.callAgentTool('swarm_'+name,args,{threadId});
  const b=host.harness.behavior;
  await b.callRpc('profileSet',{revision:null,profile:{...defaults,retryLimit:limit}});
  await tool('run',{...plan,verify:true,...(budget?{tokenBudget:budget}:{})});
  const cache=children.get('Cache')!,client=children.get('Client')!;
  const emit=async (kind:'failed'|'idle'|'active',thread=cache)=>{
    const h=host.harness.behavior;
    const event=kind==='active'?await h.emitThreadEvent('thread.active',{thread}):kind==='failed'?await h.emitThreadEvent('thread.failed',{thread,error:'Timeout'}):await h.emitThreadEvent('thread.idle',{thread,lastAssistantText:'obsolete'});
    assert.deepEqual(event.errors,[]);
  };
  async function fail(worker=cache) {
    worker.status='error';worker.failedTurn={turnRequestId:worker===cache?state.current:worker.id,inputAccepted:true,retryQueued:false};
    await emit('failed',worker);
  }
  async function complete(worker=cache) {
    worker.status='idle';worker.failedTurn=null;await emit('idle',worker);
  }
  function next() {
    state.queue=[];cache.status='active';cache.failedTurn=null;state.usage=160;state.current='r'+(++state.attempt);
  }
  async function reload() {
    host=await host.harness.lifecycle.reload(plugin);
    const job=host.harness.behavior.runService('reconcile');await nextTurn();job.controller.abort();await job.done;
  }
  const view=async(threadId='root'):Promise<Run>=>z.object({runs:runSchema.array()}).parse(await host.harness.behavior.callRpc('view',{threadId})).runs[0];
  const decision=async(name='Cache')=>{
    const s=JSON.parse(String(await tool('status')));
    return {name,runId:s.id,failureId:s.workers.find((w:{name:string})=>w.name===name).failureId,action:'retry'};
  };
  const message=async(kind:'message.queued'|'message.dispatched'|'message.cancelled')=>{
    const result=await host.harness.behavior.emitThreadEvent(kind,{entry});assert.deepEqual(result.errors,[]);
  };
  return {state,cache,client,fail,complete,next,emit,tool,view,decision,message,entry,reload,sent,gate,children,b,notify:()=>notify?.('Cache')};
}

test('same BB turn only once: failure → sent → waiting → corrected result → Verify; stale failure and participant rejected',async t=>{
  const f=await retryFixture(t,1);
  await f.fail();await f.complete(f.client);
  const d=await f.decision();
  const first=await f.view('Cache');
  assert.ok(first.end);assert.match(workerStatus(first.workers[0]),/Lead decision/);
  assert.equal(first.workers[2].state,'skipped');
  await assert.rejects(f.tool('retry',d,'Cache'));
  const both=await Promise.allSettled([f.tool('retry',d),f.tool('retry',d)]);
  assert.equal(both.filter(r=>r.status==='fulfilled').length,1);assert.deepEqual(f.state.calls,['r1']);
  assert.equal((await f.view()).workers[0].state,'retrying');
  await f.emit('failed');await assert.rejects(f.tool('retry',d));
  f.next();await f.emit('active');f.state.pending=true;
  await f.b.emitThreadEvent('experimental_thread.events',{thread:f.cache,sequence:23});
  await f.b.emitThreadEvent('interaction.pending',{thread:f.cache,interaction:{id:'pending',threadId:'Cache',turnId:null,createdAt:1,resolution:null,resolvedAt:null,status:'pending',statusReason:null,origin:{kind:'plugin',pluginId:'test',rendererId:'form'},payload:{kind:'plugin',title:'Review',data:null}}});
  assert.equal((await f.view('Cache')).workers[0].state,'waiting');
  f.state.pending=false;
  assert.equal((await f.view()).workers[0].state,'running');
  await Promise.all([f.complete(),f.emit('idle')]);await f.emit('failed');
  const r=await f.view();
  assert.deepEqual(r.workers.map(w=>w.state),['completed','completed','running']);
  assert.deepEqual([r.workers[0].attempt,r.workers[0].tokens,r.workers[0].retries],[2,160,1]);
  assert.equal(f.state.spawns.length,3);assert.match(f.state.spawns[2],/Cache corrected.*Client corrected/);
  await f.complete(f.children.get('Verify')!);assert.equal(runStatus(await f.view('Cache')),'Completed');
});

test('BB handles own queue, lost responses, dispatch and cancellation without duplicate retry',async t=>{
  for(const mode of ['queued','lost','conflict','blocked']) {
    const f=await retryFixture(t);f.state.delivery=mode;
    await f.fail();await f.complete(f.client);
    const pending=f.tool('retry',await f.decision());await f.sent.promise;
    if (mode==='blocked') {await f.tool('stop');f.gate.resolve();await pending;assert.deepEqual(f.state.removed,['q2']);continue;}
    await pending;
    const run=await f.view();
    if(mode==='lost') {assert.equal(run.workers[0].retryBlocked,'Retry not confirmed');assert.equal(run.workers[0].retries,0);continue;}
    assert.equal(run.workers[0].retryAt,9000);
    await f.message('message.queued');await f.reload();
    assert.equal((await f.view()).workers[0].attempt,2);
    if (mode==='conflict') {
      await f.tool('stop');assert.deepEqual(f.state.removed,[]);
    } else {
      f.state.queue=[];f.cache.failedTurn!.retryQueued=false;await f.message('message.cancelled');
      assert.equal((await f.view()).workers[0].state,'cancelled');
    }
    assert.deepEqual(f.state.calls,['r1']);
  }
});

test('BB preserves the queued receipt until a visible row explicitly clears its scheduled time',async t=>{
  const f=await retryFixture(t);
  f.state.delivery='blocked';
  await f.fail();await f.complete(f.client);
  const pending=f.tool('retry',await f.decision());await f.sent.promise;
  await f.message('message.queued');
  f.gate.resolve();await pending;
  f.state.queue=[];
  const queued=(await f.view()).workers[0];
  assert.equal(queued.retryAt,9000);assert.equal(queued.retries,1);
  f.entry.sendAt=null;f.state.queue=[f.entry];await f.message('message.queued');
  const updated=(await f.view()).workers[0];
  assert.equal(updated.state,'queued');assert.equal(updated.retryAt,undefined);assert.equal(updated.attempt,2);
  assert.deepEqual(f.state.calls,['r1']);
});

test('external Retry with null plugin ID before or after failure; reload, late events, changed settings',async t=>{
  for(const mode of ['before','after','offline','finish','stopped','newer','foreign','moved','different']) {
    const f=await retryFixture(t,mode==='finish'?null:0);
    await f.complete(f.client);
    if(mode==='before') {
      f.cache.status='error';f.cache.failedTurn={turnRequestId:'r1',retryQueued:true,inputAccepted:true};
    } else {
      await f.fail();const d=await f.decision();
      if(mode==='finish') {await f.tool('retry',{...d,action:'finish'});assert.equal((await f.view()).workers[0].retryBlocked,'Lead stopped retries');}
      await assert.rejects(f.tool('retry',d));
    }
    if (mode==='newer') {
      await f.tool('run',{...plan,goal:'Replacement team'});
      assert.equal((await f.view()).goal,'Replacement team');continue;
    }
    if (mode==='stopped') await f.tool('stop');
    if(mode==='before'||mode==='after') {
      f.state.queue=[f.entry];f.cache.failedTurn!.retryQueued=true;
      await f.message('message.queued');await f.emit('failed');
      assert.equal((await f.view()).workers[0].state,'queued');
      f.state.queue=[];f.cache.failedTurn!.retryQueued=false;
      await f.message('message.dispatched');
      assert.equal((await f.view()).workers[0].state,'retrying');
    }
    if (mode==='offline') {
      const {revision}=profileState.parse(await f.b.callRpc('profileGet',{}));
      await f.b.callRpc('profileSet',{revision,profile:{...pool,mode:'fixed',fallback:'strict'}});
    }
    f.next();
    if (mode==='foreign') f.state.original='new-input';
    if (mode==='different') f.state.model='replacement';
    if (mode==='moved') f.cache.parentThreadId='other';
    if (mode==='offline') {f.cache.status='idle';await f.reload();}
    else {await f.emit('active');await f.complete();}
    const r=await f.view();
    if(['foreign','different','moved','stopped'].includes(mode)) {
      assert.equal(f.state.spawns.length,2);assert.equal(r.workers[0].state,'failed');
    } else {
      assert.equal(r.workers[0].attempt,2,mode);assert.equal(r.workers[0].retries,0);
      assert.equal(f.state.spawns.length,3,mode);assert.match(f.state.spawns[2],/^Verify:worker-model:/);
    }
    assert.deepEqual(f.state.calls,[]);
  }
});

test('BB decisions are per failure and per worker, gated by usage and retry limit',async t=>{
  for (const limit of [1,null]) {
    const f=await retryFixture(t,limit);await f.fail();await f.fail(f.client);
    const d=await f.decision();await f.tool('retry',d);f.next();await f.fail();
    const next=await f.decision();assert.notEqual(d.failureId,next.failureId);
    await assert.rejects(f.tool('retry',d));
    if(limit) {
      await assert.rejects(f.tool('retry',next));assert.equal((await f.view()).workers[0].retryBlocked,'Retry limit reached');
    } else {
      await f.tool('retry',next);assert.deepEqual(f.state.calls,['r1','r2']);f.next();await f.complete();
      assert.equal(f.state.spawns.length,2);
    }
    await f.tool('retry',{...await f.decision('Client'),action:'finish'});
    assert.equal((await f.view()).workers[1].retryable,false);
  }
  for (const amount of [undefined,1000]) {
    const f=await retryFixture(t,null,1000);f.state.usage=amount;await f.fail();
    const r=await f.view();assert.match(r.stop!,/usage|budget/);assert.equal(r.workers[0].retryable,false);
    await assert.rejects(f.tool('retry',await f.decision()));
  }
});

test('BB: on reload a reserved retry is reconciled, never sent twice',async t=>{
  const f=await retryFixture(t);await f.fail();await f.complete(f.client);
  f.state.delivery='blocked';
  const pending=f.tool('retry',await f.decision());await f.sent.promise;
  f.next();await f.reload();f.gate.resolve();await pending;
  assert.deepEqual(f.state.calls,['r1']);
  assert.equal((await f.view()).workers[0].state,'running');
  await f.complete();assert.equal(f.state.spawns.length,3);
});

test('BB: simultaneous decisions preserve both failures and the same team; watch detaches',async t=>{
  const f=await retryFixture(t);
  const service=f.b.runService('reconcile');await nextTurn();
  f.state.pending=true;f.notify();await nextTurn();
  assert.equal((await f.view()).workers[0].state,'waiting');
  f.state.pending=false;f.notify();await nextTurn();
  assert.equal((await f.view()).workers[0].state,'running');
  service.controller.abort();await service.done;
  await f.fail();await f.fail(f.client);
  const decisions=await Promise.all([f.decision(),f.decision('Client')]);
  await Promise.all(decisions.map(d=>f.tool('retry',{...d,action:'finish'})));
  assert.deepEqual((await f.view()).workers.slice(0,2).map(w=>w.retryBlocked),['Lead stopped retries','Lead stopped retries']);
});

test('BB: read failures remain unverified and cannot initiate dispatch; matching event atomically releases Verify',async t=>{
  const f=await retryFixture(t);await f.fail();await f.complete(f.client);
  const d=await f.decision();f.state.unreadable=true;
  await assert.rejects(f.tool('retry',d));assert.equal((await f.view()).workers[0].statusUnverified,true);
  f.state.unreadable=false;f.next();f.cache.status='idle';
  const r=await f.view();assert.equal(r.workers[0].state,'completed');assert.equal(f.state.spawns.length,2);
  await f.emit('idle');assert.equal(f.state.spawns.length,3);assert.deepEqual(f.state.calls,[]);
});

test('BB routes two simultaneous projects independently, caching discovery and never querying opted-out usage',async t=>{
  const calls:string[]=[],starts:string[]=[];
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],sdk:{...inventory,
    projects:{get:async({projectId})=>({id:projectId,sources:[]})},
    environments:{get:async({environmentId})=>({...localEnv,projectId:environmentId})},
    providers:{...inventory.providers,models:async({environmentId,selectedModel}={})=>{
      calls.push(`${environmentId}:${selectedModel}`);
      return {models:selectedModel==='fixture/A'?[]:[{model:selectedModel,supportedReasoningEfforts:[]}],permissionCeiling:'accept-edits'};
    }},
    threads:{get:async({threadId})=>{
      const [root,member]=threadId.split(':');
      return makeThreadResponse({id:threadId,environmentId:root,projectId:root,providerId:'acp-omp',status:'active',parentThreadId:member?root:null,originPluginId:member?'swarm':null});
    },defaultExecutionOptions:async()=>options,events:{list:async()=>[]},
    spawn:async a=>{
      starts.push(`${a.projectId}:${a.model}`);
      return makeThreadResponse({id:a.projectId+':'+a.pluginMetadata?.member,providerId:a.providerId,environmentId:a.projectId});
    }},
  }});
  t.after(()=>harness.lifecycle.dispose());plugin(bb);
  const h=harness.behavior;
  await h.callRpc('profileSet',{revision:null,profile:{...pool,mode:'fixed',order:'quota'}});
  await h.callRpc('profileSet',{revision:null,projectId:'other',profile:{...pool,mode:'fixed',models:[models[2]]}});
  await h.callRpc('profileSet',{revision:null,projectId:'strict',profile:{...pool,mode:'fixed',fallback:'strict'}});
  await Promise.all(['main','other'].map(threadId=>h.callAgentTool('swarm_run',plan,{threadId})));
  assert.equal(new Set(calls).size,calls.length);
  assert.deepEqual(starts.sort(),['main:fixture/B','main:fixture/C','other:fixture/C','other:fixture/C']);
  assert.deepEqual(harness.inspection.experimental_hostRpcCalls,[]);
  await assert.rejects(h.callAgentTool('swarm_run',plan,{threadId:'strict'}),/No eligible model/);
  assert.equal(starts.length,4);
});

test('BB blocks missing quotas only when exhausted, not when unknown, and never switches access or launches on cancellation',async t=>{
  const calls:string[]=[];
  const first=Promise.withResolvers<void>(),hold=Promise.withResolvers<void>();
  const host=createFakePluginHost({pluginId:'swarm',agentSkillIds:['swarm'],experimental_callHostRpc:async({input})=>{
    first.resolve();await hold.promise;
    return (input as string[]).map(()=>0);
  },sdk:{...inventory,
    providers:{...inventory.providers,models:async({selectedModel}={})=>({permissionCeiling:'full',models:[{model:selectedModel,supportedReasoningEfforts:[]}]})},
    threads:{get:async({threadId})=>makeThreadResponse({id:threadId,environmentId:'env1',providerId:home.providerId}),
      defaultExecutionOptions:async()=>({...options,model:'fixture/A'}),spawn:async args=>{calls.push(args.model!);throw Error('unexpected worker');}},
  }});
  t.after(()=>host.harness.lifecycle.dispose());plugin(host.bb);
  const h=host.harness.behavior;
  await h.callRpc('profileSet',{revision:null,profile:{...pool,order:'quota',ompUsage:true}});
  const signal=new AbortController();
  const launch=h.callAgentTool('swarm_run',plan,{threadId:'root',signal:signal.signal});
  await first.promise;signal.abort();hold.resolve();await assert.rejects(launch,{name:'AbortError'});
  await assert.rejects(h.callAgentTool('swarm_run',plan,{threadId:'root'}),/No eligible model/);
  assert.deepEqual(calls,[]);
});

test('BB: a failed queue, an archived worker or missing dispatch evidence cannot arm Lead decisions',async t=>{
  for(const reason of ['queue','archived','setup']) {
    const f=await retryFixture(t);await f.complete(f.client);
    if(reason==='archived') {f.cache.archivedAt=Date.now();await f.b.emitThreadEvent('thread.archived',{thread:f.cache});}
    else if(reason==='setup') {f.cache.runtime.failure='provisioning';await f.fail();}
    else {
      await f.fail();f.entry.state='failed_exhausted';f.state.queue=[f.entry];f.cache.failedTurn!.retryQueued=true;
      await f.message('message.queued');
    }
    const r=await f.view();assert.ok(r.end);assert.ok(!r.workers[0].retryable);assert.equal(r.workers[2].state,'skipped');
    assert.deepEqual(f.state.calls,[]);
  }
});
