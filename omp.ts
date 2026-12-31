import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import type { SubagentEventPayload, SubagentLifecyclePayload, SubagentProgressPayload } from '@oh-my-pi/pi-coding-agent/task/types';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { advance, assigned, assignment, boardAction, checkPeer, coordinator, createRun, halt, isLive, lead, modes, note, oneLine, plan, record, runSchema, settle, short, snapshotName, stats, type Run, type Worker } from './swarm';

// OMP rebinds the same extension factory to each child. The local:// root is
// shared by that session tree, not by other conversations in the same host.
const rooms = new Map<string, {run:Run; save:()=>void}>();
const entryType = 'swarm-v1';
const advisory = z.object({customType:z.literal('advisor'),timestamp:z.number(),details:z.object({notes:z.array(z.object({
  note:z.string(),advisor:z.string().optional(),severity:z.enum(['nit','concern','blocker']).optional(),
}))})});
const receipt = z.object({message:z.object({op:z.literal('send'),to:z.string(),receipts:z.array(z.object({to:z.string(),outcome:z.string()})).optional()})});
const taskItem = z.object({name:z.string(),task:z.string().optional(),steps:z.array(z.string()).optional()}).passthrough();
const help = '/swarm [auto|solo|parallel|handoff|board|debate] [+board] [+verify] [budget=50000] goal · /swarm status | history | stop';

function report(run:Run,full:boolean) {
  const s=stats(run);
  const rows=[`Swarm · ${run.strategy} · ${run.end ? 'closed' : 'active'} · ${s.tokens} tok`,
    `${s.peer} peer / ${s.messages} direct · ${s.handoffs} handoffs · ${s.posts} posts · ${s.advice} advisor (${s.blockers} blockers)`];
  for (const w of s.workers) rows.push(`  ${w.stage}  ${w.name}  ${w.state}  ↑${w.sent} ↓${w.received}  ${w.tokens ?? '–'} tok${w.advised?' · advised':''}`);
  for (const e of s.routes.slice(0,full?32:3)) rows.push(`  ${e.from} ──${e.count}──▶ ${e.to}`);
  if (run.stop) rows.push(run.stop);
  if (full) for (const e of run.events.slice(-40)) rows.push(`${new Date(e.at).toLocaleTimeString()} ${e.severity ?? e.kind} · ${e.from} → ${e.to}: ${oneLine(e.text,160)}`);
  return rows;
}

function advice(run:Run,recipient:string,message:unknown) {
  const card=advisory.safeParse(message);
  if (!card.success) return false;
  for (const n of card.data.details.notes) note(run,recipient,n.advisor ?? 'OMP',n.severity,n.note,card.data.timestamp);
  return true;
}

function dispatch(run:Run) {
  const ready=advance(run);
  const lines=[...report(run,false)];
  if (ready.length) lines.push(`Call native task now, one batch if available. Use exactly these names, provide solutionSpace and task (or steps). Swarm adds each approved brief and prerequisite reports. ${run.board?'Choose workers with access to omp_swarm_board.':''}`,JSON.stringify(ready.map(w=>({name:w.name,task:w.task}))));
  else lines.push(run.end?'Integrate results and verify; do not restart.':'Wait for native task results; then call omp_swarm_status for the next stage.');
  return lines.join('\n');
}

function member(ctx:ExtensionContext) {
  const room=rooms.get(ctx.localProtocolOptions?.getSessionId?.() ?? ctx.sessionManager.getSessionId());
  if (!room || room.run.end) return;
  if (ctx.agent.kind==='main') return { ...room, actor:lead };
  const worker=room.run.workers.find(w=>w.id===ctx.agent.id && isLive(w));
  if (worker) return {...room,actor:worker.name};
}

export default function swarm(pi:ExtensionAPI) {
  let root:ExtensionContext|undefined;
  let key='';
  let history:Run[]=[];
  const calls=new Map<string,Worker[]>();
  const granted=new Set<Worker>();
  const cleanups: (()=>void)[]=[];
  const api=pi.zod;
  let warning=false;
  let refresh:Timer|undefined;
  let bbWorker=false;
  let requested: {strategy:string; board:boolean; verify:boolean; budget?:number}|undefined;
  let continuations=0;
  let savedEvents=-1;

  function save() {
    const run=history[0];
    if (!root || !run) return;
    if (refresh) {root.clearTimer(refresh); refresh=undefined;}
    // Do not append a copy of the full conversation on each streamed progress tick.
    if (run.end || run.events.length!==savedEvents) {
      pi.appendEntry(entryType,structuredClone(run));
      savedEvents=run.events.length;
    }
    if (root.mode==='tui') root.ui.setWidget('swarm',run.end ? undefined : report(run,false));
    const {BB_THREAD_ID:thread,BB_THREAD_STORAGE:dir}=process.env;
    if (!dir || !thread) return;
    const target=join(dir,snapshotName), tmp=target+'.'+crypto.randomUUID();
    try {
      writeFileSync(tmp,JSON.stringify({thread,runs:history}),{flag:'wx',mode:0o600});
      renameSync(tmp,target);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* open may itself have failed */ }
      if (!warning) root.ui.notify(`Swarm: BB export failed: ${String(err)}`,'warning');
      warning=true;
    }
  }
  function cancel(ctx:ExtensionContext,run:Run,reason:string) {
    const owned=new Set(run.workers.filter(isLive).map(w=>w.id));
    halt(run,reason);
    save();
    for(const job of ctx.getAsyncJobSnapshot()?.running ?? []) {
      if (job.agentId && owned.has(job.agentId)) ctx.cancelAsyncJob(job.id);
    }
  }
  function detach() {
    for (const off of cleanups.splice(0)) off();
    if (root && refresh) {root.clearTimer(refresh); refresh=undefined;}
    if (rooms.get(key)?.save===save) rooms.delete(key);
    if (root?.mode==='tui') root.ui.setWidget('swarm',undefined);
    calls.clear(); granted.clear(); root=undefined; history=[]; requested=undefined; bbWorker=false;
  }
  function attach(ctx:ExtensionContext) {
    if (ctx.agent.kind!=='main') return;
    detach(); root=ctx; key=ctx.sessionManager.getSessionId(); savedEvents=-1;
    bbWorker=process.env.BB_SWARM_ACP==='worker';
    const seen=new Set<string>();
    const branch=ctx.sessionManager.getBranch();
    for (let i=branch.length-1;i>=0 && history.length<8;i--) {
      const e=branch[i];
      if (e.type!=='custom'||e.customType!==entryType) continue;
      const saved=runSchema.safeParse(e.data);
      if (!saved.success || saved.data.source!=='OMP' || seen.has(saved.data.id)) continue;
      history.push(saved.data); seen.add(saved.data.id);
    }
    const last=history[0];
    if (last&&!last.end) {
      const jobs=ctx.getAsyncJobSnapshot()?.running ?? [];
      if (last.workers.some(w=>isLive(w)&&(!w.id || !jobs.some(j=>j.agentId===w.id)))) {
        halt(last,'Previous session interrupted; check native task history before restarting.');
        save();
      } else rooms.set(key,{run:last,save});
    }
    cleanups.push(pi.events.on('task:subagent:lifecycle',raw=>{
      const event=raw as SubagentLifecyclePayload;
      const run=history[0];
      if (!event || !run || run.end) return;
      const w=run.workers.find(w=>w.id===event.id) ?? (event.parentToolCallId && calls.get(event.parentToolCallId)?.[event.index]);
      if (!w || !isLive(w) || (w.id && w.id!==event.id)) return;
      if (!w.id) assigned(run,w,event.id);
      if (event.status!=='started') {
        settle(run,w,event.status==='aborted'?'cancelled':event.status,w.result || `See agent://${event.id}`);
      }
      save();
    }),pi.events.on('task:subagent:progress',raw=>{
      const p=(raw as SubagentProgressPayload)?.progress;
      const run=history[0];
      if (!p || !run || run.end) return;
      const w=run.workers.find(w=>w.id===p.id);
      if (!w || !isLive(w)) return;
      const changed=w.tokens!==p.tokens || w.tools!==p.toolCount || w.advised!==p.advisor;
      w.tokens=p.tokens; w.tools=p.toolCount; w.model=p.resolvedModel; w.advised=p.advisor;
      if (!changed) return;
      if (run.tokenBudget) {
        advance(run);
        if (run.stop) return cancel(ctx,run,run.stop);
      }
      if (!refresh) refresh=ctx.setTimeout(save,2000);
    }),pi.events.on('task:subagent:event',raw=>{
      const {id,event}=raw as SubagentEventPayload;
      if (event.type!=='message_end' && event.type!=='tool_execution_end') return;
      const run=history[0];
      if (!run || run.end) return;
      const w=run.workers.find(w=>w.id===id && isLive(w));
      if (!w) return;
      if (event.type==='message_end') {
        const msg=event.message;
        if (msg.role==='custom' && advice(run,w.name,msg)) save();
        if (msg.role==='assistant') {
          const text=msg.content.flatMap(c=>c.type==='text'?[c.text]:[]).join('\n');
          if (text) w.result=short(text,4000);
        }
      } else if (event.toolName==='yield' && !event.isError) {
        const result=event.result as {details?:{data?:unknown;error?:string}};
        const data=result.details?.data ?? result.details?.error;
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
    if (ctx.agent.kind==='main' && process.env.BB_THREAD_ID && prompt.startsWith('[BB Swarm worker]')) bbWorker=true;
  });
  pi.on('message_end',({message},ctx)=>{
    const run=history[0];
    if (ctx.agent.kind==='main' && run && !run.end && message.role==='custom' && advice(run,lead,message)) save();
  });
  pi.registerCommand('swarm',{
    description:help,
    async handler(args,ctx) {
      if (ctx.agent.kind!=='main' || bbWorker) return ctx.ui.notify('Only the coordinator can run a swarm.','warning');
      const run=history[0], cmd=args.trim();
      if (!cmd || cmd==='status' || cmd==='history' || cmd==='stop') {
        if (cmd==='stop' && run && !run.end) cancel(ctx,run,'Stopped by user');
        const lines=cmd==='history'?history.map(r=>`${new Date(r.start).toLocaleString()} · ${r.strategy} · ${r.end?'closed':'active'} · ${oneLine(r.goal,80)}`):run?report(run,true):[];
        pi.sendMessage({customType:'swarm-dashboard',content:[...lines,help].join('\n'),display:true,excludeFromContext:true});
        return;
      }
      if (run&&!run.end) return ctx.ui.notify('A swarm is active. Use /swarm status or /swarm stop.','warning');
      const words=cmd.split(/\s+/);
      const strategy=['auto','solo',...modes].includes(words[0])?words.shift()!:'auto';
      let board=false,verify=false,budget:number|undefined;
      while (words.length && /^(?:\+|budget=)/.test(words[0])) {
        const option=words.shift()!;
        if (option==='+board') board=true;
        else if (option==='+verify') verify=true;
        else if (/^budget=\d+$/.test(option)) budget=Number(option.slice(7));
        else return ctx.ui.notify(help,'warning');
      }
      if (!words.length || (board&&strategy==='debate') || (budget!==undefined&&(budget<1000||budget>10000000))) return ctx.ui.notify(help,'warning');
      requested=strategy==='solo'?undefined:{strategy,board,verify,budget};
      pi.sendUserMessage(coordinator(words.join(' '),strategy,board,verify,budget));
    },
  });
  pi.registerTool({
    name:'omp_swarm_plan',label:'Swarm · plan',description:'Only on explicit OMP swarm request. Plan 2–6 named workers (CamelCase), then dispatch with native task. Consecutive stages are barriers. Handoff = list order. Debate = blind independent analyses + automatic Judge. Board = shared evidence. verify adds a final independent check.',
    parameters:api.object({goal:api.string(),strategy:api.enum(modes),workers:api.array(api.object({name:api.string(),task:api.string(),stage:api.number().int().optional()})),board:api.boolean().optional(),verify:api.boolean().optional(),tokenBudget:api.number().int().optional()}),
    async execute(_,raw,_signal,_update,ctx) {
      if (!root || ctx.agent.kind!=='main' || bbWorker) throw Error('Only the coordinator can start a swarm.');
      const input=plan.parse(raw);
      if (history[0] && !history[0].end) throw Error('A swarm is active. Use omp_swarm_status.');
      if (!pi.getActiveTools().includes('task')) throw Error('Native OMP task is not enabled.');
      if (requested && requested.strategy!=='auto' && input.strategy!==requested.strategy) throw Error(`Requested strategy: ${requested.strategy}`);
      const run=createRun({...input,...(requested?.board?{board:true}:{}),...(requested?.verify?{verify:true}:{}),...(requested?.budget?{tokenBudget:requested.budget}:{})},'OMP');
      requested=undefined; continuations=0; savedEvents=-1; calls.clear(); granted.clear();
      history=[run,...history.slice(0,7)]; rooms.set(key,{run,save}); save();
      return {content:[{type:'text',text:dispatch(run)}],details:{id:run.id}};
    },
  });
  pi.registerTool({
    name:'omp_swarm_status',label:'Swarm · status',description:'Lead only. Current worker results, traffic, and the next ready native task wave.',approval:'read',parameters:api.object({}),
    async execute(_id,_args,_signal,_update,ctx) {
      const run=history[0];
      if (ctx.agent.kind!=='main'||!run) throw Error('No swarm in this session.');
      const reports=run.workers.map(w=>[w.name,w.id,w.result]);
      const blockers=run.events.filter(e=>e.kind==='advice'&&e.severity==='blocker').slice(-8);
      return {content:[{type:'text',text:dispatch(run)+'\n'+JSON.stringify({reports,blockers})}],details:{id:run.id}};
    },
  });
  pi.registerTool({
    name:'omp_swarm_board',label:'Swarm · board',description:'Read this team’s shared findings. Pass text to post a concise finding. No secrets.',parameters:api.object({text:api.string().optional()}),
    async execute(_,input,_signal,_update,ctx) {
      const room=member(ctx);
      if (!room || ctx.agent.id==='advisor') throw Error('Only active workers and Lead have board access.');
      const {text:post}=z.object({text:z.string().optional()}).parse(input);
      const text=boardAction(room.run,room.actor,post); room.save();
      return {content:[{type:'text',text}],details:{id:room.run.id}};
    },
  });
  pi.on('tool_call',(e,ctx)=>{
    if (bbWorker && (e.toolName==='task' || e.toolName==='omp_swarm_plan')) return {block:true,reason:'BB Swarm already scheduled this work. Return your own result.'};
    if (ctx.agent.id==='advisor' && ctx.agent.kind==='sub') {
      const watching=rooms.get(ctx.localProtocolOptions?.getSessionId?.() ?? key)?.run;
      if ((bbWorker || watching && !watching.end) &&
          (['task','edit','write','ast_edit','ask','wait','todo'].includes(e.toolName) || e.toolName.includes('swarm_'))) return {block:true,reason:'Review locally with advise; only assigned agents coordinate or edit.'};
      return;
    }
    const room=member(ctx);
    if (!room) return;
    const {run,actor}=room;
    if (e.toolName==='write' && typeof e.input.path==='string' && e.input.path.startsWith('agent://')) {
      const id=e.input.path.slice(8).split('?')[0];
      if (/\/(model|effort)$/.test(id)) return;
      const target=id==='Main'?lead:run.workers.find(w=>w.id===id)?.name;
      try { checkPeer(run,actor,target ?? ''); } catch (err) { return {block:true,reason:String(err)}; }
    }
    if (actor!==lead && run.strategy==='debate' && e.toolName==='read' && typeof e.input.path==='string' && /^(agent|history):\/\//.test(e.input.path)) {
      return {block:true,reason:'Independent round: do not inspect other agents.'};
    }
    if (e.toolName!=='task') return;
    if (actor!==lead) return {block:true,reason:'Do not delegate from a swarm worker.'};
    const batch=Array.isArray(e.input.tasks);
    const items=taskItem.array().safeParse(batch?e.input.tasks:[e.input]);
    const ready=advance(run);
    const selected:Worker[]=[];
    if (!items.success || !items.data.length) return {block:true,reason:'Use named tasks from omp_swarm_status.'};
    for (const item of items.data) {
      const w=ready.find(w=>w.name===item.name);
      if (!w || selected.includes(w)) return {block:true,reason:`${item.name} not ready. ${dispatch(run)}`};
      selected.push(w);
    }
    const revised=items.data.map((item,i)=>{
      const w=selected[i]; w.state='starting'; w.start=Date.now();
      const brief=assignment(run,w);
      return item.steps ? {...item,steps:[brief]} : {...item,task:brief};
    });
    calls.set(e.toolCallId,selected); savedEvents=-1; save();
    return {input:batch?{...e.input,context:run.goal,tasks:revised,wake:'all'}:revised[0]};
  });
  pi.on('before_subagent_spawn',(e,ctx)=>{
    const room=member(ctx);
    if (!room) return;
    const w=e.parentToolCallId && calls.get(e.parentToolCallId)?.[e.itemIndex ?? 0];
    if (!w || !isLive(w) || granted.has(w)) return {block:true,reason:'Only the approved swarm wave can spawn.'};
    granted.add(w);
  });
  pi.on('tool_result',(e,ctx)=>{
    if (ctx.agent.kind==='sub'&&ctx.agent.id==='advisor') return;
    const room=member(ctx);
    if (!room) return;
    const {run,actor}=room;
    if (e.toolName==='task' && actor===lead) {
      const tasks=calls.get(e.toolCallId);
      if (!tasks) return;
      const info=e.details as {progress?:{id:string;index:number;status:string}[];results?:{id:string;index:number;output:string;exitCode:number}[]}|undefined;
      for (const p of info?.progress ?? []) {
        const w=tasks[p.index];
        if (w?.state==='starting') assigned(run,w,p.id);
        if (w && p.status==='failed') settle(run,w,'failed','Native task failed to start');
      }
      for (const p of info?.results ?? []) {
        const w=tasks[p.index];
        if (!w || !isLive(w)) continue;
        if (!w.id) assigned(run,w,p.id);
        settle(run,w,p.exitCode===0?'completed':'failed',p.output);
      }
      for(const w of tasks) if (!w.id) settle(run,w,'failed','Native task failed to start');
      save();
    }
    if (e.toolName!=='write' || e.isError || typeof e.input.content!=='string') return;
    const data=receipt.safeParse(e.details);
    if (!data.success) return;
    const {to,receipts}=data.data.message;
    const target=to==='Main'?lead:run.workers.find(w=>w.id===to)?.name;
    if (!target || receipts?.some(r=>r.outcome==='failed')) return;
    record(run,'message',actor,target,e.input.content);
    room.save();
  });
  pi.on('agent_end',(e,ctx)=>{
    if (ctx.agent.kind==='main' && !e.willContinue) requested=undefined;
  });
  pi.on('session_stop',(e,ctx)=>{
    const run=history[0];
    if (ctx.agent.kind!=='main'||!run||run.end||e.signal.aborted) return;
    const jobs=ctx.getAsyncJobSnapshot()?.running ?? [];
    for (const w of run.workers) if (isLive(w) && (!w.id || !jobs.some(j=>j.agentId===w.id))) {
      settle(run,w,'failed','Task did not return a completion event.'); save();
    }
    if (advance(run).length) {
      if (continuations++<=run.workers.length) return {continue:true,additionalContext:'Swarm has an undispatched wave. Use omp_swarm_status and dispatch the next ready tasks.'};
      cancel(ctx,run,'Coordinator did not dispatch the remaining tasks.');
    }
  });
}
