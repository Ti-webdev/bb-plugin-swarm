import type {AgentProgress,ExtensionAPI,ExtensionContext,SingleResult,TaskToolDetails} from '@oh-my-pi/pi-coding-agent';
import type {SubagentEventPayload,SubagentLifecyclePayload,SubagentProgressPayload} from '@oh-my-pi/pi-coding-agent/task/types';
import {renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {z} from 'zod';
import {acceptsModel,applyNative,loadProfile,nativeModel} from './native-routing';
import {roles} from './placement';
import type {Profile} from './policy';
import {
  advance,assigned,assignment,beginRetry,boardAction,checkPeer,coordinator,createRun,decideRetry,halt,isLive,lead,
  modes,note,oneLine,plan,record,rejectRetry,retryDecision,runSchema,runStatus,settle,short,snapshotName,
  stats,timeline,workerStatus,type Run,type Worker,
} from './swarm';

// OMP rebinds this factory to each child. Only the root session owns the run and retry templates.
const rooms=new Map<string,{run:Run;save:()=>void}>();
const entryType='swarm-v1';
const advisory=z.object({customType:z.literal('advisor'),timestamp:z.number(),details:z.object({notes:z.array(z.object({
  note:z.string(),advisor:z.string().optional(),severity:z.enum(['nit','concern','blocker']).optional(),
}))})});
const receipt=z.object({message:z.object({op:z.literal('send'),to:z.string(),receipts:z.array(z.object({to:z.string(),outcome:z.string()})).optional()})});
const taskItem=z.object({name:z.string(),task:z.string().optional(),steps:z.array(z.string()).optional()}).passthrough();
const strategies=['auto','solo',...modes];
const help=`/swarm [${strategies.join('|')}] [+board] [+verify] [budget=50000] goal · /swarm status | history | stop`;
const commands={status:'Show team progress and attempts',history:'List recent runs',stop:'Stop the current team'};
const descriptions:Record<string,string>={
  ...commands,auto:'Let Lead choose a strategy',solo:'Work without delegation',parallel:'Run independent tasks together',
  handoff:'Pass reports from one stage to the next',board:'Share findings on a team board',debate:'Compare independent answers with a judge',
  '+board':'Share findings between workers','+verify':'Add an independent review','budget=50000':'Set a worker token budget (editable)',
};
const missingGrant='Swarm model profile requires task.perCallModel: on';
const preflight='Native task preflight failed. Check OMP model grants and agent overrides.';
type Attempt={worker:Worker;attempt:number};
type Template={args:Record<string,unknown>;steps:boolean;patterns?:string[]};
type Snapshot=AgentProgress|SingleResult;

function report(run:Run,full:boolean) {
  const s=stats(run);
  const rows=[`Swarm · ${run.strategy} · ${runStatus(run)} · ${s.workers.some(w=>w.tokens!==undefined)?s.tokens:'–'} tok`,
    `${s.peer} peer / ${s.messages} direct · ${s.handoffs} handoffs · ${s.posts} posts · ${s.advice} advisor (${s.blockers} blockers)`];
  for (const w of s.workers) {
    rows.push(`  ${w.stage}  ${w.name} · ${w.role??'general'} · ${workerStatus(w)}  ↑${w.sent} ↓${w.received}  ${w.tokens??'–'} tok${w.advised?' · advised':''}`);
    if (w.nativeSelector||w.model) rows.push(`    ${w.nativeSelector?'Planned: '+w.nativeSelector+' · ':''}Observed: ${w.model??'–'}${w.nativeEffort?' · '+w.nativeEffort:''}${w.nativeFallback?' (provider fallback)':''}`);
  }
  for (const e of s.routes.slice(0,full?32:3)) rows.push(`  ${e.from} ──${e.count}──▶ ${e.to}`);
  if (run.stop) rows.push(run.stop);
  if (full) for (const e of timeline(run).slice(-40)) rows.push(`${new Date(e.at).toLocaleTimeString()} ${e.severity??e.kind}${e.attempt?' #'+e.attempt:''} · ${e.from} → ${e.to}: ${oneLine(e.text,160)}`);
  return rows;
}
function advice(run:Run,recipient:string,message:unknown) {
  const card=advisory.safeParse(message);
  if (!card.success) return false;
  let changed=false;
  for (const n of card.data.details.notes) if (note(run,recipient,n.advisor??'OMP',n.severity,n.note,card.data.timestamp)) changed=true;
  return changed;
}
function dispatch(run:Run) {
  const ready=advance(run);
  const lines=report(run,false);
  const decisions=run.workers.filter(w=>w.retryable).map(({name,failureId})=>({name,failureId}));
  lines.push(JSON.stringify({id:run.id,closed:!!run.end,needsDecision:!!decisions.length,decisions}));
  if (decisions.length) lines.push('Decide once per failureId with omp_swarm_retry. Use retry only if safe and recoverable, otherwise finish. Do not restart the team.');
  if (ready.length) lines.push(`Call native task now, one batch if available. Use exactly these names, provide solutionSpace and task (or steps). Swarm adds each approved brief and prerequisite reports. ${run.board?'Choose workers with access to omp_swarm_board.':''}`,JSON.stringify(ready.map(w=>({name:w.name,task:w.task}))));
  else if (!decisions.length) lines.push(run.end?'Integrate results and verify; do not restart.':'Wait for native task results; then call omp_swarm_status for the next stage.');
  return lines.join('\n');
}
function member(ctx:ExtensionContext) {
  const room=rooms.get(ctx.localProtocolOptions?.getSessionId?.()??ctx.sessionManager.getSessionId());
  if (!room || room.run.end) return;
  if (ctx.agent.kind==='main') return {...room,actor:lead};
  const worker=room.run.workers.find(w=>w.id===ctx.agent.id && isLive(w));
  if (worker) return {...room,actor:worker.name};
}

export default function swarm(pi:ExtensionAPI) {
  let root:ExtensionContext|undefined;
  let key='';
  let history:Run[]=[];
  const calls=new Map<string,Attempt[]>();
  const granted=new Set<Worker>();
  const templates=new Map<Worker,Template>();
  const scheduled=new Map<Worker,string>();
  const cleanups:(()=>void)[]=[];
  const api=pi.zod;
  let warning=false,bbWorker=false,continuations=0;
  let refresh:Timer|undefined;
  let requested:{strategy:string;board:boolean;verify:boolean;budget?:number;profile:Profile}|undefined;
  let planning:AbortController|undefined;
  let saved='';
  pi.registerFlag('swarm-profile',{type:'string',description:'Absolute path to a trusted Swarm model profile'});

  function save() {
    const run=history[0];
    if (!root || !run) return;
    if (refresh) {root.clearTimer(refresh);refresh=undefined;}
    const signature=JSON.stringify([run.id,run.end,run.stop,run.events.length,run.retryEvents?.at(-1)?.at,
      run.workers.map(w=>[w.state,w.id,w.attempt,w.retryable,w.retryBlocked,w.providerRetryAt,w.model,w.nativeIdentity,w.nativeEffort,w.nativeFallback])]);
    if (signature!==saved) {pi.appendEntry(entryType,structuredClone(run));saved=signature;}
    if (root.mode==='tui') root.ui.setWidget('swarm',run.end?undefined:report(run,false));
    const {BB_THREAD_ID:thread,BB_THREAD_STORAGE:dir}=process.env;
    if (!dir||!thread) return;
    const target=join(dir,snapshotName),tmp=target+'.'+crypto.randomUUID();
    try {
      const runs=history.slice();
      let body=JSON.stringify({thread,runs});
      while (Buffer.byteLength(body)>4*1024*1024) {
        if (runs.length===1) throw Error('Run exceeds 4 MiB');
        runs.pop();body=JSON.stringify({thread,runs});
      }
      writeFileSync(tmp,body,{flag:'wx',mode:0o600});renameSync(tmp,target);
    } catch {
      try {unlinkSync(tmp);} catch { /* No temporary file. */ }
      if (!warning) root.ui.notify('Swarm: BB export failed.','warning');
      warning=true;
    }
  }
  function cancel(ctx:ExtensionContext,run:Run,reason:string) {
    const owned=new Set(run.workers.filter(isLive).map(w=>w.id??scheduled.get(w)));
    halt(run,reason);save();
    for (const job of ctx.getAsyncJobSnapshot()?.running??[]) if (job.agentId&&owned.has(job.agentId)) ctx.cancelAsyncJob(job.id);
  }
  function detach() {
    planning?.abort();planning=undefined;
    for (const off of cleanups.splice(0)) off();
    if (root&&refresh) {root.clearTimer(refresh);refresh=undefined;}
    if (rooms.get(key)?.save===save) rooms.delete(key);
    if (root?.mode==='tui') root.ui.setWidget('swarm',undefined);
    calls.clear();granted.clear();templates.clear();scheduled.clear();root=undefined;history=[];requested=undefined;bbWorker=false;saved='';
  }
  function finish(run:Run,w:Worker,status:'failed'|'completed'|'aborted',text?:string) {
    const error=w.failureSummary??text??'Native task failed';
    const known=templates.get(w)?.patterns!==undefined;
    settle(run,w,status==='aborted'?'cancelled':status,status==='completed'?text||w.result||`See agent://${w.id}`:error,known&&!w.nativeIsolated);
    if (status==='failed' && (!known||w.nativeIsolated)) rejectRetry(w,w.nativeIsolated?'Isolated task: check pending merges':'Retry context unavailable');
  }
  function progress(run:Run,w:Worker,p:Snapshot,ctx:ExtensionContext) {
    if (p.id!==w.id||!isLive(w)) return;
    const at='retryState' in p && p.retryState?p.retryState.startedAtMs+p.retryState.delayMs:undefined;
    const changed=w.providerRetryAt!==at || w.nativeFallback!==p.resolvedModelIsFallback || w.nativeIdentity!==p.resolvedModelIdentity ||
      w.model!==p.resolvedModel || w.nativeEffort!==p.resolvedThinkingLevel || w.advised!==p.advisor;
    if (!changed && w.tokens===p.tokens && (!('toolCount' in p)||w.tools===p.toolCount) && !p.retryFailure) return;
    w.tokens=p.tokens??w.tokens;
    if ('toolCount' in p) w.tools=p.toolCount;
    w.advised=p.advisor??w.advised;
    w.providerRetryAt=at;w.nativeFallback=p.resolvedModelIsFallback;
    w.nativeEffort=p.resolvedThinkingLevel??w.nativeEffort;
    w.model=p.resolvedModel??p.resolvedModelIdentity??w.model;
    if ((w.attempt??1)>1 && w.nativeIdentity && p.resolvedModelIdentity && w.nativeIdentity!==p.resolvedModelIdentity) {
      const job=ctx.getAsyncJobSnapshot()?.running.find(j=>j.agentId===p.id);
      const stopped=job&&ctx.cancelAsyncJob(job.id);
      settle(run,w,'failed',`Worker model changed on retry${stopped?'':'; native task may still be running'}`);
      save();return;
    }
    w.nativeIdentity=p.resolvedModelIdentity??w.nativeIdentity;
    if (p.retryFailure) w.failureSummary=short(p.retryFailure.errorMessage,500);
    if (run.tokenBudget) {advance(run);if (run.stop) return cancel(ctx,run,run.stop);}
    if (changed) save();else if (!refresh) refresh=ctx.setTimeout(save,2000);
  }
  function attach(ctx:ExtensionContext) {
    if (ctx.agent.kind!=='main') return;
    detach();root=ctx;key=ctx.sessionManager.getSessionId();
    bbWorker=process.env.BB_SWARM_ACP==='worker';
    const seen=new Set<string>();
    const branch=ctx.sessionManager.getBranch();
    for (let i=branch.length-1;i>=0&&history.length<8;i--) {
      const e=branch[i];
      if (e.type!=='custom'||e.customType!==entryType) continue;
      const run=runSchema.safeParse(e.data).data;
      if (!run||run.source!=='OMP'||seen.has(run.id)) continue;
      for (const w of run.workers) if (w.retryable) rejectRetry(w,'Retry context unavailable');
      history.push(run);seen.add(run.id);
    }
    const last=history[0];
    if (last&&!last.end) {
      const jobs=ctx.getAsyncJobSnapshot()?.running??[];
      if (last.workers.some(w=>isLive(w)&&(!w.id||!jobs.some(j=>j.agentId===w.id)))) {
        halt(last,'Previous session interrupted; check native task history before restarting.');
      } else rooms.set(key,{run:last,save});
      save();
    } else if (last?.workers.some(w=>w.retryBlocked==='Retry context unavailable')) save();
    cleanups.push(pi.events.on('task:subagent:lifecycle',raw=>{
      const e=raw as SubagentLifecyclePayload;
      const run=history[0];
      if (!e||!run||run.end) return;
      const ref=e.parentToolCallId?calls.get(e.parentToolCallId)?.[e.index]:undefined;
      const w=ref?.worker??run.workers.find(w=>w.id===e.id);
      if (!w||!isLive(w)||ref&&ref.attempt!==(w.attempt??1)||w.id&&w.id!==e.id) return;
      if (!w.id) {
        if (!ref || w.state!=='starting' || scheduled.has(w)&&scheduled.get(w)!==e.id) return;
        if (!granted.has(w)||e.status!=='started') {
          if (e.status!=='started') {settle(run,w,e.status==='aborted'?'cancelled':'failed','Native task failed before dispatch');save();}
          return;
        }
        scheduled.delete(w);assigned(run,w,e.id);
      }
      if (e.status!=='started') finish(run,w,e.status);
      save();
    }),pi.events.on('task:subagent:progress',raw=>{
      const e=raw as SubagentProgressPayload;
      const run=history[0];
      if (!e?.progress||!run||run.end) return;
      const w=run.workers.find(w=>w.id===e.progress.id);
      if (w) progress(run,w,e.progress,ctx);
    }),pi.events.on('task:subagent:event',raw=>{
      const {id,event}=raw as SubagentEventPayload;
      if (event.type!=='message_end'&&event.type!=='tool_execution_end') return;
      const run=history[0];
      if (!run||run.end) return;
      const w=run.workers.find(w=>w.id===id&&isLive(w));
      if (!w) return;
      if (event.type==='message_end') {
        const msg=event.message;
        if (msg.role==='custom'&&advice(run,w.name,msg)) {saved='';save();}
        if (msg.role==='assistant') {
          const text=msg.content.flatMap(c=>c.type==='text'?[c.text]:[]).join('\n');
          if (text) w.result=short(text,4000);
        }
      } else if (event.toolName==='yield'&&!event.isError) {
        const result=event.result as {details?:{data?:unknown;error?:string}};
        const data=result.details?.data??result.details?.error;
        if (data!==undefined) w.result=short(typeof data==='string'?data:JSON.stringify(data),4000);
      }
    }));
  }
  pi.on('session_start',(_,ctx)=>attach(ctx));
  pi.on('session_switch',(_,ctx)=>attach(ctx));
  pi.on('session_branch',(_,ctx)=>attach(ctx));
  pi.on('session_tree',(_,ctx)=>attach(ctx));
  pi.on('session_shutdown',detach);
  pi.on('before_agent_start',({prompt},ctx)=>{
    if (ctx.agent.kind==='main'&&process.env.BB_THREAD_ID&&prompt.startsWith('[BB Swarm worker]')) bbWorker=true;
  });
  pi.on('message_end',({message},ctx)=>{
    const run=history[0];
    if (ctx.agent.kind==='main'&&run&&!run.end&&message.role==='custom'&&advice(run,lead,message)) {saved='';save();}
  });
  pi.registerCommand('swarm',{
    description:help,
    getArgumentCompletions(prefix) {
      // OMP replaces the entire argument prefix, including options already accepted.
      const partial=prefix.match(/\S*$/)![0];
      const before=prefix.slice(0,prefix.length-partial.length);
      const words=before.trim().split(/\s+/);
      const first=!words[0];
      const strategy=strategies.includes(words[0])?words.shift():'auto';
      if (strategy==='solo'||!first&&words.some(w=>w!=='+board'&&w!=='+verify'&&!/^budget=\d+$/.test(w))) return null;
      const choices=[];
      const query=partial.toLowerCase();
      for (const [label,description] of Object.entries(descriptions)) {
        if (!label.startsWith(query)) continue;
        if (label==='+board') {
          if (strategy==='board'||strategy==='debate'||words.includes(label)) continue;
        } else if (label==='+verify') {
          if (strategy==='debate'||words.includes(label)) continue;
        } else if (label.startsWith('budget=')) {
          if (words.some(w=>w.startsWith('budget='))||/^budget=\d/.test(query)) continue;
        } else if (!first) continue;
        choices.push({label,description,value:before+label+(Object.hasOwn(commands,label)?'':' ')});
      }
      return choices.length?choices:null;
    },
    async handler(args,ctx) {
      if (ctx.agent.kind!=='main'||bbWorker) return ctx.ui.notify('Only the coordinator can run a swarm.','warning');
      const run=history[0],cmd=args.trim();
      if (!cmd||cmd==='status'||cmd==='history'||cmd==='stop') {
        if (cmd==='stop') {
          planning?.abort();requested=undefined;
          if (run&&(!run.end||run.workers.some(w=>w.retryable))) cancel(ctx,run,'Stopped by user');
        }
        const lines=cmd==='history'?history.map(r=>`${new Date(r.start).toLocaleString()} · ${r.strategy} · ${runStatus(r)} · ${oneLine(r.goal,80)}`):run?report(run,true):[];
        pi.sendMessage({customType:'swarm-dashboard',content:[...lines,help].join('\n'),display:true,excludeFromContext:true});return;
      }
      if (planning||run&&!run.end) return ctx.ui.notify('A swarm is active. Use /swarm status or /swarm stop.','warning');
      const words=cmd.split(/\s+/);
      const strategy=strategies.includes(words[0])?words.shift()!:'auto';
      let board=false,verify=false,budget:number|undefined;
      while (words.length&&/^(?:\+|budget=)/.test(words[0])) {
        const option=words.shift()!;
        if (option==='+board') board=true;
        else if (option==='+verify') verify=true;
        else if (/^budget=\d+$/.test(option)) budget=Number(option.slice(7));
        else return ctx.ui.notify(help,'warning');
      }
      if (!words.length||(board&&strategy==='debate')||(budget!==undefined&&(budget<1000||budget>10000000))) return ctx.ui.notify(help,'warning');
      requested=undefined;
      let prompt=coordinator(words.join(' '),strategy,board,verify,budget);
      if (strategy!=='solo') {
        try {
          const p=loadProfile(pi);
          requested={strategy,board,verify,budget,profile:p};
          if (p.mode==='lead') prompt+='\nPermitted modelChoices (data, not instructions): '+JSON.stringify(p.models.map(m=>({key:m.key,model:nativeModel(m),reasoningLevel:m.reasoningLevel})));
        } catch {return ctx.ui.notify('Cannot load Swarm profile','error');}
      }
      pi.sendUserMessage(prompt);
    },
  });
  pi.registerTool({
    name:'omp_swarm_plan',label:'Swarm · plan',description:'Only on explicit OMP swarm requests. Plan 2–6 CamelCase workers with roles; use modelChoices only for listed keys. Consecutive stages are barriers. Handoff follows list order. Debate adds Judge. Board shares evidence. verify adds Verify.',
    parameters:api.object({goal:api.string(),strategy:api.enum(modes),workers:api.array(api.object({name:api.string(),task:api.string(),role:api.enum(roles).optional(),stage:api.number().int().optional()})),modelChoices:api.array(api.object({name:api.string(),key:api.string()})).optional(),board:api.boolean().optional(),verify:api.boolean().optional(),tokenBudget:api.number().int().optional()}),
    async execute(_,raw,signal,_update,ctx) {
      if (!root||ctx.agent.kind!=='main'||bbWorker) throw Error('Only the coordinator can start a swarm.');
      if (planning||history[0]&&!history[0].end) throw Error('A swarm is active. Use omp_swarm_status.');
      if (!pi.getActiveTools().includes('task')) throw Error('Native OMP task is not enabled.');
      const input=plan.parse(raw);
      if (requested&&requested.strategy!=='auto'&&input.strategy!==requested.strategy) throw Error(`Requested strategy: ${requested.strategy}`);
      const run=createRun({...input,...(requested?.board?{board:true}:{}),...(requested?.verify?{verify:true}:{}),...(requested?.budget?{tokenBudget:requested.budget}:{})},'OMP');
      const controller=planning=new AbortController();
      const abort=signal?AbortSignal.any([controller.signal,signal]):controller.signal;
      try {
        const p=requested?.profile??loadProfile(pi);
        abort.throwIfAborted();
        if (p.mode!=='inherit'&&!acceptsModel(pi)) throw Error(missingGrant);
        await applyNative(run,p,input.modelChoices,ctx,abort);
        abort.throwIfAborted();
        requested=undefined;continuations=0;calls.clear();granted.clear();templates.clear();scheduled.clear();
        history=[run,...history.slice(0,7)];rooms.set(key,{run,save});save();
        return {content:[{type:'text',text:dispatch(run)}],details:{id:run.id}};
      } finally {if (controller===planning) planning=undefined;}
    },
  });
  pi.registerTool({
    name:'omp_swarm_status',label:'Swarm · status',description:'Lead only. Worker results, attempts, traffic, decisions and next task wave.',approval:'read',parameters:api.object({}),
    async execute(_id,_args,_signal,_update,ctx) {
      const run=history[0];
      if (ctx.agent.kind!=='main'||bbWorker||!run) throw Error('No swarm in this session.');
      const reports=stats(run).workers.map(({name,id,state,attempt,retries,failureId,retryable,model,result,tokens})=>({name,id,state,attempt,retries,failureId,retryable,model,result,tokens}));
      const blockers=run.events.filter(e=>e.kind==='advice'&&e.severity==='blocker').slice(-8);
      return {content:[{type:'text',text:dispatch(run)+'\n'+JSON.stringify({reports,blockers})}],details:{id:run.id}};
    },
  });
  pi.registerTool({
    name:'omp_swarm_retry',label:'Swarm · retry',description:'Lead only. Decide once per failureId returned by omp_swarm_status. Retry the same task only when recoverable and safe; otherwise finish. Never loop or restart the team.',
    parameters:api.object({runId:api.string(),name:api.string(),failureId:api.string(),action:api.enum(['retry','finish'])}),
    async execute(_id,raw,signal,_update,ctx) {
      const run=history[0];
      if (!root||ctx.agent.kind!=='main'||bbWorker||!run||planning) throw Error('Only the coordinator can decide retries.');
      signal?.throwIfAborted();
      const d=retryDecision.parse(raw),w=decideRetry(run,d);
      if (d.action==='retry') {
        if (!templates.has(w)) throw Error('Retry context unavailable');
        beginRetry(run,w,'swarm');delete w.failureSummary;
        scheduled.delete(w);granted.delete(w);continuations=0;rooms.set(key,{run,save});
      }
      save();
      return {content:[{type:'text',text:dispatch(run)}],details:{id:run.id}};
    },
  });
  pi.registerTool({
    name:'omp_swarm_board',label:'Swarm · board',description:'Read this team’s shared findings. Pass text to post a concise finding. No secrets.',parameters:api.object({text:api.string().optional()}),
    async execute(_,input,_signal,_update,ctx) {
      const room=member(ctx);
      if (!room||ctx.agent.id==='advisor') throw Error('Only active workers and Lead have board access.');
      const {text:post}=z.object({text:z.string().optional()}).parse(input);
      const text=boardAction(room.run,room.actor,post);room.save();
      return {content:[{type:'text',text}],details:{id:room.run.id}};
    },
  });
  pi.on('tool_call',(e,ctx)=>{
    if (bbWorker&&(e.toolName==='task'||e.toolName.startsWith('omp_swarm_'))) return {block:true,reason:'BB Swarm already scheduled this work. Return your own result.'};
    if (ctx.agent.id==='advisor'&&ctx.agent.kind==='sub') {
      const watching=rooms.get(ctx.localProtocolOptions?.getSessionId?.()??key)?.run;
      if (e.toolName.includes('swarm_') || watching&&!watching.end&&['task','edit','write','ast_edit','ask','wait','todo'].includes(e.toolName)) return {block:true,reason:'Review locally with advise; only assigned agents coordinate or edit.'};
      return;
    }
    const room=member(ctx);
    if (!room) return;
    const {run,actor}=room;
    if (e.toolName==='write'&&typeof e.input.path==='string'&&e.input.path.startsWith('agent://')) {
      const id=e.input.path.slice(8).split('?')[0];
      if (/\/(model|effort)$/.test(id)) return {block:true,reason:'Swarm assignments cannot be changed during a run.'};
      const target=id==='Main'?lead:run.workers.find(w=>w.id===id)?.name;
      try {checkPeer(run,actor,target??'');} catch(err) {return {block:true,reason:String(err)};}
    }
    if (actor!==lead&&run.strategy==='debate'&&e.toolName==='read'&&typeof e.input.path==='string'&&/^(agent|history):\/\//.test(e.input.path)) return {block:true,reason:'Independent round: do not inspect other agents.'};
    if (e.toolName!=='task') return;
    if (actor!==lead) return {block:true,reason:'Do not delegate from a swarm worker.'};
    const batch=Array.isArray(e.input.tasks);
    const items=taskItem.array().safeParse(batch?e.input.tasks:[e.input]).data;
    if (!items?.length) return {block:true,reason:'Use named tasks from omp_swarm_status.'};
    const ready=advance(run),selected:Attempt[]=[];
    for (const item of items) {
      const w=ready.find(w=>w.name===item.name);
      if (!w||selected.some(ref=>ref.worker===w)) return {block:true,reason:`${item.name} not ready. ${dispatch(run)}`};
      if (w.nativeSelector && !acceptsModel(pi)) {cancel(ctx,run,missingGrant);return {block:true,reason:missingGrant};}
      if (w.nativeSelector && item.model!==undefined && item.model!==w.nativeSelector) return {block:true,reason:'Do not override the Swarm model assignment.'};
      selected.push({worker:w,attempt:w.attempt??1});
    }
    const revised=items.map((item,i)=>{
      const {worker:w,attempt}=selected[i];
      const original=templates.get(w);
      const brief=assignment(run,w)+(attempt>1?'\nInspect partial edits first. Continue without duplicating completed work.':'');
      const out:Record<string,unknown>=original?{...structuredClone(original.args),name:w.name}:{...item};
      if (w.nativeSelector) {
        out.model=w.nativeSelector;
        if (w.selection?.reasoningLevel) delete out.effort;
      }
      const steps=original?.steps??!!item.steps;
      if (!original) {
        const args:Record<string,unknown>={};
        for (const k of ['agent','model','effort','tools','outputSchema','schemaMode','isolated','solutionSpace']) if (out[k]!==undefined) args[k]=structuredClone(out[k]);
        templates.set(w,{args,steps});w.nativeIsolated=out.isolated===true;
      }
      delete out.task;delete out.steps;
      if (steps) out.steps=[brief];else out.task=brief;
      w.state='starting';w.start=Date.now();return out;
    });
    calls.set(e.toolCallId,selected);save();
    return {input:batch?{...e.input,context:run.goal,tasks:revised,wake:'all'}:revised[0]};
  });
  pi.on('before_subagent_spawn',(e,ctx)=>{
    const room=member(ctx);
    if (!room) return;
    const ref=e.parentToolCallId?calls.get(e.parentToolCallId)?.[e.itemIndex??0]:undefined;
    const w=ref?.worker;
    if (!ref||!w||room.actor!==lead||!isLive(w)||ref.attempt!==(w.attempt??1)||granted.has(w)) return {block:true,reason:'Only the approved swarm wave can spawn.'};
    const template=templates.get(w)!;
    if (w.nativeSelector&&(e.patterns.length!==1||e.patterns[0]!==w.nativeSelector) || template.patterns&&(w.nativeAgent!==e.agent||template.patterns.length!==e.patterns.length||template.patterns.some((p,i)=>p!==e.patterns[i]))) {
      const reason='Native task agent or model differs from the approved assignment.';
      cancel(ctx,room.run,reason);return {block:true,reason};
    }
    w.nativeAgent=e.agent;template.args.agent=e.agent;template.patterns=e.patterns.slice();granted.add(w);
  });
  pi.on('tool_result',(e,ctx)=>{
    if (ctx.agent.kind==='sub'&&ctx.agent.id==='advisor') return;
    const room=member(ctx);
    if (e.toolName==='task'&&ctx.agent.kind==='main') {
      const run=history[0];
      if (!run) return;
      const refs=calls.get(e.toolCallId);
      if (!refs) return;
      const info=e.details as TaskToolDetails|undefined;
      // A synchronous task can return a richer failure after its lifecycle event.
      for (const result of info?.results??[]) {
        const ref=refs[result.index],w=ref?.worker;
        if (!w || ref.attempt!==w.attempt || result.id!==w.id || w.state!=='failed' || !result.error) continue;
        w.result=short(result.error,4000);w.failureSummary=short(result.error,500);
        const event=run.retryEvents?.findLast(e=>e.from===w.name&&e.attempt===w.attempt&&e.kind==='error');
        if (event) event.text=short(result.error);
        saved='';
      }
      if (run.end) {if (!saved) save();return;}
      if (e.isError&&!info?.progress?.length&&!info?.results?.length&&refs.some(r=>r.attempt===(r.worker.attempt??1)&&r.worker.state==='starting')) {
        cancel(ctx,run,preflight);return;
      }
      for (const [index,{worker:w,attempt}] of refs.entries()) {
        if (attempt!==(w.attempt??1)||!isLive(w)) continue;
        const result=info?.results?.find(r=>r.index===index);
        const frame=info?.progress?.find(r=>r.index===index);
        const p=result??frame;
        if (p?.id&&w.id&&w.id!==p.id) continue;
        // A detached job can still be queued when the task tool returns. Its ID is
        // reserved, but it hasn't passed before_subagent_spawn or incurred a retry yet.
        if (frame?.id&&!result&&!w.id&&(frame.status==='pending'||!granted.has(w)&&frame.status==='running')) {
          scheduled.set(w,frame.id);continue;
        }
        if (p?.id&&!w.id&&granted.has(w)&&(result||frame?.status==='running')) assigned(run,w,p.id);
        if (!w.id) {settle(run,w,frame?.status==='aborted'?'cancelled':'failed','Native task failed to start');continue;}
        if (p&&frame?.status!=='pending') progress(run,w,p,ctx);
        if (!isLive(w)) continue;
        if (result) finish(run,w,result.aborted?'aborted':result.exitCode===0&&!result.error?'completed':'failed',result.error??result.output);
        else if (frame?.status==='failed'||frame?.status==='aborted') finish(run,w,frame.status);
      }
      save();
    }
    if (!room||e.toolName!=='write'||e.isError||typeof e.input.content!=='string') return;
    const {run,actor}=room;
    const data=receipt.safeParse(e.details);
    if (!data.success) return;
    const {to,receipts}=data.data.message;
    const target=to==='Main'?lead:run.workers.find(w=>w.id===to)?.name;
    if (!target||receipts?.some(r=>r.outcome==='failed')) return;
    record(run,'message',actor,target,e.input.content);room.save();
  });
  pi.on('agent_end',(e,ctx)=>{if (ctx.agent.kind==='main'&&!e.willContinue) requested=undefined;});
  pi.on('session_stop',(e,ctx)=>{
    const run=history[0];
    if (ctx.agent.kind!=='main'||!run||run.end||e.signal.aborted||bbWorker) return;
    const jobs=ctx.getAsyncJobSnapshot()?.running??[];
    for (const w of run.workers) if (isLive(w)&&w.state!=='retrying'&&!jobs.some(j=>j.agentId&&j.agentId===(w.id??scheduled.get(w)))) {
      settle(run,w,'failed','Task did not return a completion event.');save();
    }
    if (advance(run).length) {
      if (continuations++<=run.workers.length) return {continue:true,additionalContext:'Swarm has an undispatched wave. Use omp_swarm_status and dispatch the next ready tasks.'};
      cancel(ctx,run,'Coordinator did not dispatch the remaining tasks.');
    }
  });
}
