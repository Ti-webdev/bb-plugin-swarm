import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {z} from 'zod';
import type {ExtensionAPI} from '@oh-my-pi/pi-coding-agent';
import {defaults,type Profile} from './policy';
import {stats,runSchema,type Run} from './swarm';
import swarm from './omp';

const model={key:crypto.randomUUID(),providerId:'acp-omp',model:'fixture/worker',reasoningLevel:'medium'};
const fixed:Profile={...defaults,mode:'fixed',models:[model],fallback:'strict'};
const input={strategy:'parallel',goal:'Two checks',workers:[{name:'Cache',task:'Inspect cache'},{name:'Client',task:'Inspect client'}]};
const task={name:'Cache',task:'Check',solutionSpace:'one check',tools:['read'],outputSchema:{type:'object'},schemaMode:'strict',effort:'lo'};
const fields={properties:{model:{type:'string'}}};
type Handler=(e:unknown,ctx:unknown)=>{block?:boolean;reason?:string;input?:Record<string,unknown>}|undefined;
type Tool={name:string;execute:(id:string,input:unknown,signal:AbortSignal,update:undefined,ctx:unknown)=>Promise<{content:{text:string}[]}>};

function fixture(t:test.TestContext,config?:Profile) {
  const dir=mkdtempSync(join(tmpdir(),'swarm-native-'));
  const storage=process.env.BB_THREAD_STORAGE;
  process.env.BB_THREAD_STORAGE=dir;
  t.after(()=>{if (storage===undefined) delete process.env.BB_THREAD_STORAGE;else process.env.BB_THREAD_STORAGE=storage;});
  const file=join(dir,'swarm-models.json');
  if (config) writeFileSync(file,JSON.stringify(config));
  const tools=new Map<string,Tool>(),hooks=new Map<string,Handler>();
  const entries:Run[]=[],messages:string[]=[],cancelled:string[]=[];
  const current={provider:'fixture',id:'lead'};
  const settings={flag:undefined as string|undefined,schema:fields as unknown,models:[current,{provider:'fixture',id:'worker'}],jobs:[] as {id:string;agentId:string}[]};
  const ctx={agent:{id:'Main',kind:'main'},mode:'json',sessionManager:{getSessionId:()=>dir,getBranch:()=>entries.map(data=>({type:'custom',customType:'swarm-v1',data}))},
    models:{list:()=>settings.models,current:()=>current},modelRegistry:{isBackgroundRefreshPending:()=>false,awaitBackgroundRefresh:async()=>{}},
    getAsyncJobSnapshot:()=>({running:settings.jobs}),cancelAsyncJob:(id:string)=>{cancelled.push(id);return true;},
    ui:{notify:(text:string)=>messages.push(text)},setTimeout,clearTimer:clearTimeout};
  const on=(name:string,fn:Handler)=>{hooks.set(name,fn);return ()=>hooks.delete(name);};
  let command:(args:string,ctx:unknown)=>Promise<void>;
  let complete!:(prefix:string)=>{label:string;value:string;description?:string}[]|null;
  const api={zod:z,pi:{getAgentDir:()=>dir},on,events:{on},registerFlag(){},getFlag:()=>settings.flag,
    getActiveTools:()=>['task'],getAllTools:()=>[{name:'task',parameters:settings.schema}],
    registerCommand:(_:string,c:{handler:typeof command;getArgumentCompletions:typeof complete})=>{command=c.handler;complete=c.getArgumentCompletions;},registerTool:(tool:Tool)=>tools.set(tool.name,tool),
    sendMessage:(m:{content:string})=>messages.push(m.content),sendUserMessage:(m:string)=>messages.push(m),
    appendEntry:(_:string,data:unknown)=>entries.push(runSchema.parse(data))};
  swarm(api as unknown as ExtensionAPI);
  const emit=(kind:string,event:unknown={},context:unknown=ctx)=>hooks.get(kind)!(event,context);
  emit('session_start');
  t.after(()=>{emit('session_shutdown');rmSync(dir,{recursive:true,force:true});});
  const call=async(name:string,args:unknown={},context:unknown=ctx)=>(await tools.get('omp_swarm_'+name)!.execute('t',args,new AbortController().signal,undefined,context)).content[0].text;
  const issue=(id:string,item:unknown=task)=>emit('tool_call',{toolName:'task',toolCallId:id,input:item});
  const spawn=(id:string,index=0,patterns=['fixture/worker:medium'])=>emit('before_subagent_spawn',{parentToolCallId:id,itemIndex:index,agent:'task',patterns});
  const life=(call:string,id:string,status='started',index=0)=>emit('task:subagent:lifecycle',{id,status,index,agent:'task',parentToolCallId:call});
  const progress=(id:string,tokens:number,patch={})=>emit('task:subagent:progress',{progress:{id,tokens,toolCount:1,resolvedModel:'fixture/worker',resolvedModelIdentity:'fixture/worker',...patch}});
  const result=(id:string,results:unknown[],isError=false)=>emit('tool_result',{toolName:'task',toolCallId:id,details:{results},isError});
  const last=()=>entries.at(-1)!;
  const decide=(action='retry',w=last().workers[0])=>call('retry',{name:w.name,runId:last().id,failureId:w.failureId,action});
  return {ctx,settings,entries,file,messages,cancelled,emit,call,issue,spawn,life,progress,result,last,decide,complete,command:(args:string)=>command(args,ctx)};
}

test('Tab preserves prior arguments, offers compatible options and stops at the goal',t=>{
  const {complete}=fixture(t);
  const menu=complete('')!;
  for (const label of ['status','history','stop','auto','solo','parallel','handoff','board','debate']) {
    assert.ok(menu.find(item=>item.label===label)?.description);
  }
  assert.equal(complete('sta')?.[0].value,'status');
  assert.equal(complete('par')?.[0].value,'parallel ');
  assert.equal(complete('parallel  +board +')?.[0].value,'parallel  +board +verify ');
  assert.equal(complete('+verify bud')?.[0].value,'+verify budget=50000 ');
  assert.deepEqual(complete('board ')?.map(item=>item.label),['+verify','budget=50000']);
  assert.deepEqual(complete('debate ')?.map(item=>item.label),['budget=50000']);
  for(const prefix of ['status ','solo ','parallel +board +verify budget=1000 ','handoff budget=5','debate +','parallel check +','Fix the bug ']) {
    assert.equal(complete(prefix),null,prefix);
  }
});

test('ordinary task, native defaults, advisors and history do not require model permissions',async t=>{
  const f=fixture(t);f.settings.schema={properties:{}};
  assert.equal(f.issue('normal'),undefined);
  await f.command('parallel +verify Check cache');await f.call('plan',input);
  assert.equal(f.last().workers.at(-1)?.role,'review');
  const flat=f.issue('a')?.input;
  assert.equal(flat?.model,undefined);assert.match(String(flat?.task),/You are Cache/);
  const advisor={...f.ctx,agent:{id:'advisor',kind:'sub'},localProtocolOptions:{getSessionId:f.ctx.sessionManager.getSessionId}};
  assert.ok(f.emit('tool_call',{toolName:'omp_swarm_retry'},advisor)?.block);
  f.emit('message_end',{message:{role:'custom',customType:'advisor',timestamp:Date.now(),details:{notes:[{note:'Check cache',advisor:'Guard',severity:'concern'}]}}});
  assert.equal(stats(f.last()).advice,1);
  f.settings.flag='relative';await f.command('status');assert.match(f.messages.at(-1)!,/Swarm · parallel/);
  await f.command('stop');assert.equal(f.last().stop,'Stopped by user');
  await assert.rejects(f.call('plan',input),/Cannot load Swarm profile/);
  f.settings.flag='';await assert.rejects(f.call('plan',input),/Cannot load Swarm profile/);
  f.settings.flag=f.file;writeFileSync(f.file,'x'.repeat(65537));await assert.rejects(f.call('plan',input),/Cannot load Swarm profile/);
  writeFileSync(f.file,'{"secret":"hidden"}');await assert.rejects(f.call('plan',input),/^Error: Cannot load Swarm profile$/);
});

test('an explicit profile overrides the default; session stop keeps a running job with a different job ID',async t=>{
  const f=fixture(t);
  f.settings.flag=f.file+'.custom';
  writeFileSync(f.settings.flag,JSON.stringify(fixed));
  await f.call('plan',input);
  assert.equal(f.issue('a')?.input?.model,'fixture/worker:medium');
  f.spawn('a');f.life('a','Cache');
  f.settings.jobs=[{id:'job-42',agentId:'Cache'}];
  f.emit('session_stop',{signal:new AbortController().signal});
  assert.equal(f.last().workers[0].state,'running');
  await assert.rejects(f.call('status',{}, {...f.ctx,agent:{kind:'sub',id:'Cache'}}),/No swarm/);
});

test('profile captured by command, exact batch and steps, no spawn-hook model substitution',async t=>{
  const f=fixture(t,{...fixed,mode:'lead'});
  f.settings.schema={in:{toJsonSchema:()=>({properties:{tasks:{items:fields}}})}};
  await f.command('parallel Check two parts');assert.ok(f.messages[0].includes(model.key));
  writeFileSync(f.file,'{}');await f.call('plan',{...input,modelChoices:[{name:'Cache',key:model.key}]});
  assert.equal(f.last().workers[0].selection?.reason,'lead');
  assert.ok(f.issue('wrong',{...task,model:'notallowed'})?.block);
  const batch=f.issue('batch',{tasks:[task,{name:'Client',steps:['read'],solutionSpace:'one task'}]})?.input;
  const [a,b]=z.array(z.record(z.string(),z.unknown())).parse(batch?.tasks);
  assert.equal(a.model,'fixture/worker:medium');assert.equal(a.effort,undefined);assert.deepEqual(a.tools,['read']);
  assert.match(String(b.steps),/You are Client/);assert.equal(b.task,undefined);
  assert.equal(f.spawn('batch'),undefined);
  assert.equal(f.spawn('batch',1,['unapproved'])?.block,true);assert.ok(f.last().stop);
});

test('disabled model fields, unavailable models and native grant refusals stop before execution',async t=>{
  const f=fixture(t,fixed);f.settings.schema={properties:{}};
  await assert.rejects(f.call('plan',input),/task.perCallModel/);assert.equal(f.entries.length,0);
  f.settings.schema=fields;f.settings.models.pop();await assert.rejects(f.call('plan',input),/No eligible/);
  f.settings.models.push({provider:'fixture',id:'worker'});await f.call('plan',input);
  f.issue('call');f.result('call',[],true);
  assert.match(f.last().stop!,/agent overrides/);assert.equal(f.last().workers.some(w=>w.retryable||w.state==='starting'),false);
});

test('a session switch invalidates an in-flight model selection',async t=>{
  const f=fixture(t,fixed),gate=Promise.withResolvers<void>();
  f.ctx.modelRegistry.isBackgroundRefreshPending=()=>true;
  f.ctx.modelRegistry.awaitBackgroundRefresh=()=>gate.promise;
  const pending=f.call('plan',input);f.emit('session_switch');gate.resolve();await assert.rejects(pending,{name:'AbortError'});
  assert.equal(f.entries.length,0);
});

test('retry preserves the original template, ignores stale IDs, and releases one verification wave',async t=>{
  const f=fixture(t,fixed);await f.call('plan',{...input,verify:true});
  f.issue('a');f.spawn('a');f.life('a','Cache');
  f.progress('Cache',100,{retryState:{startedAtMs:50,delayMs:500}});
  assert.match(await f.call('status'),/Provider retry/);assert.equal(f.last().workers[0].attempt,1);
  f.progress('Cache',100,{retryFailure:{errorMessage:'Timeout'}});f.life('a','Cache','failed');
  const failed=f.last().workers[0];assert.equal(failed.result,'Timeout');assert.ok(failed.failureId);
  assert.match(await f.call('status'),/Failed · Lead decision/);
  await f.decide();await assert.rejects(f.decide('retry',failed));
  assert.equal(f.last().workers[0].previousTokens,100);assert.equal(f.last().workers[0].retries,0);
  f.emit('session_stop',{signal:new AbortController().signal});
  const retry=f.issue('b',{...task,agent:'reviewer',tools:['write'],schemaMode:'permissive'})!.input!;
  assert.deepEqual(retry.tools,['read']);assert.equal(retry.schemaMode,'strict');assert.equal(retry.agent,'task');
  assert.equal(retry.model,'fixture/worker:medium');assert.match(String(retry.task),/partial edits/);
  f.life('a','Cache','failed');f.spawn('b');f.life('b','Cache-2');
  f.result('a',[{index:0,id:'Cache',exitCode:1,error:'stale'}]);f.life('a','Cache','failed');f.progress('Cache',900);
  f.progress('Cache-2',60);f.result('b',[{index:0,id:'Cache-2',exitCode:0,output:'recovered'}]);
  assert.deepEqual(f.last().workers.map(w=>w.state),['completed','pending','pending']);
  assert.equal(stats(f.last()).tokens,160);assert.equal(f.last().workers[0].retries,1);
  assert.ok(f.issue('early',{...task,name:'Verify'})?.block);
  f.issue('c',{...task,name:'Client'});f.spawn('c');f.life('c','Client');f.life('c','Client','completed');
  assert.match(String(f.issue('v',{...task,name:'Verify'})?.input?.task),/recovered/);f.spawn('v');f.life('v','Verify');f.life('v','Verify','completed');
  assert.equal(stats(f.last()).handoffs,2);assert.equal(f.last().events.filter(e=>e.kind==='assign').length,3);
});

test('independent failures, finish, retry cap and cold restart',async t=>{
  const f=fixture(t,{...fixed,retryLimit:1});await f.call('plan',input);f.issue('a',{tasks:[task,{...task,name:'Client'}]});
  f.spawn('a');f.spawn('a',1);f.life('a','Cache');f.life('a','Client','started',1);
  f.life('a','Cache','failed');f.life('a','Client','failed',1);
  const [a,b]=f.last().workers;await f.decide('finish',b);await assert.rejects(f.decide('retry',b));await f.decide('retry',a);
  f.issue('b');f.spawn('b');f.life('b','Cache-2');f.life('b','Cache-2','failed');
  assert.deepEqual(f.last().workers.map(w=>w.retryBlocked),['Retry limit reached','Lead stopped retries']);
  await f.call('plan',input);f.issue('new');f.spawn('new');f.life('new','Cache-3');f.life('new','Cache-3','failed');
  f.emit('session_switch');assert.equal(f.last().workers[0].retryBlocked,'Retry context unavailable');
});

test('no retry for isolated work or cancelled workers; identity drift cancels only the new job',async t=>{
  const f=fixture(t);await f.call('plan',input);f.issue('one',{...task,isolated:true});f.spawn('one');f.life('one','first');f.life('one','first','failed');
  assert.equal(f.last().workers[0].retryable,false);
  await f.call('plan',input);f.issue('c');f.spawn('c');f.life('c','cancel');f.life('c','cancel','aborted');
  assert.equal(f.last().workers[0].state,'cancelled');
  await f.call('plan',input);f.issue('a');f.spawn('a');f.life('a','Cache');f.progress('Cache',2);f.life('a','Cache','failed');
  await f.decide();f.issue('b');f.spawn('b');f.life('b','Cache-2');
  f.settings.jobs=[{id:'new',agentId:'Cache-2'},{id:'other',agentId:'Cache'}];
  f.progress('Cache-2',2,{resolvedModelIdentity:'fixture/other'});f.life('b','Cache-2','completed');
  assert.deepEqual(f.cancelled,['new']);assert.match(f.last().workers[0].result!,/model changed/);
});
