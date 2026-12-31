import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { posix, win32 } from 'node:path';
import {catalog, destinations, distribute, placement, PlacementError, review, validatePlacement} from './placement';
import { adviceRule, advance, assigned, assignment, boardAction, checkPeer, createRun, halt, isLive, lead, name, note, plan, record, runSchema, settle, short, snapshot, snapshotName, stats, type Run, type Worker } from './swarm';

const request=z.strictObject({threadId:z.string().min(1).max(200)});
const notes=z.object({byMessage:z.record(z.string(),z.array(z.object({advisor:z.string(),time:z.number(),text:z.string(),severity:z.string()})))});
const panelData=z.object({
  runs:z.array(runSchema),canStart:z.boolean(),reviewing:z.boolean(),warning:z.string().optional(),
  member:z.object({root:request.shape.threadId,name}).optional(),
});
export type PanelData=z.infer<typeof panelData>;
export const rpcContract=defineRpcContract({
  view:{input:request,output:panelData},
  destinations:{input:request,output:catalog},
  preflight:{input:request.extend({choice:placement,count:z.int().min(2).max(7)}),output:z.boolean()},
  stop:{input:request.extend({id:z.uuid()}),output:z.boolean()},
});

type Team={root:string;run:Run};
export default function plugin(bb:BbPluginApi) {
  const db=bb.storage.database();
  bb.storage.migrate(db,[
    'CREATE TABLE runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, started INTEGER NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL)',
    'CREATE INDEX by_root ON runs(root,started DESC)',
    'CREATE UNIQUE INDEX one_team ON runs(root) WHERE active=1',
  ]);
  const history=db.prepare<[string],{data:string}>('SELECT data FROM runs WHERE root=? ORDER BY started DESC,rowid DESC LIMIT 8');
  const save=db.prepare('INSERT INTO runs VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,active=excluded.active');
  const prune=db.prepare('DELETE FROM runs WHERE root=? AND rowid NOT IN (SELECT rowid FROM runs WHERE root=? ORDER BY started DESC,rowid DESC LIMIT 8)');
  const active=new Map<string,Team>();
  const reviewing=new Map<string,AbortController>();
  const owners=new Map<string,Team>();
  const threads=bb.sdk.threads;
  let disposed=false;
  bb.onDispose(()=>{disposed=true;});
  function persist(team:Team) {
    const {root,run}=team;
    if (disposed || active.get(root)!==team) return;
    save.run(run.id,root,run.start,run.end?0:1,JSON.stringify(run));
    if (run.end) {
      active.delete(root);
      for (const w of run.workers) if (w.id) owners.delete(w.id);
    }
    bb.realtime.publish('changed',root);
  }
  for (const row of db.prepare<[],{root:string;data:string}>('SELECT root,data FROM runs WHERE active=1').all()) {
    const team={root:row.root,run:runSchema.parse(JSON.parse(row.data))};
    active.set(team.root,team);
    for (const w of team.run.workers) if (w.id && isLive(w)) owners.set(w.id,team);
  }

  async function membership(threadId:string) {
    const team=active.get(threadId) ?? owners.get(threadId);
    if (!team) throw Error('No active BB swarm for this thread.');
    if (team.run.stop) throw Error('Swarm is closing.');
    const actor=team.root===threadId?lead:team.run.workers.find(w=>w.id===threadId&&isLive(w))?.name;
    if (!actor) throw Error('Worker is no longer active.');
    if (actor!==lead) {
      const child=await threads.get({threadId});
      if (child.parentThreadId!==team.root || child.originPluginId!==bb.pluginId || child.archivedAt || child.deletedAt) throw Error('Thread has left the swarm.');
    }
    if (team.run.end) throw Error('Swarm closed.');
    return {team,actor};
  }
  async function stop(team:Team,reason:string) {
    const ids=team.run.workers.flatMap(w=>w.id && isLive(w)?[w.id]:[]);
    halt(team.run,reason); persist(team);
    const results=await Promise.allSettled(ids.map(async threadId=>{
      const child=await threads.get({threadId});
      if (child.originPluginId===bb.pluginId && child.parentThreadId===team.root && !child.deletedAt) await threads.stop({threadId});
    }));
    const failed=ids.filter((_,i)=>results[i].status==='rejected');
    if (failed.length) throw Error(`Swarm closed. Check workers that could not be stopped: ${failed.join(', ')}`);
  }
  async function observe(team:Team,w:Worker) {
    if (!w.id || !isLive(w)) return;
    const threadId=w.id;
    // Defaults can describe a prospective turn, especially while a child is provisioning.
    const [turn,child]=await Promise.all([
      threads.events.list({threadId,types:['client/turn/requested'],order:'desc',limit:1}).then(rows=>rows[0]).catch(()=>null),
      threads.get({threadId}).catch(()=>null),
    ]);
    const options=turn?.type==='client/turn/requested'?turn.data.execution:undefined;
    if (!child || !isLive(w)) return;
    const env=child.environmentId?await bb.sdk.environments.get({environmentId:child.environmentId}).catch(()=>null):null;
    if (!isLive(w) || disposed) return;
    const {run}=team;
    const planned=run.placement && distribute(run.placement,run.workers.length)[run.workers.indexOf(w)];
    const actual=w.actual??={providerId:child.providerId};
    if (env) {
      actual.hostId=env.hostId;
      if (env.hostId===planned?.hostId) actual.hostName=planned.hostName;
      else delete actual.hostName;
      if (env.path) actual.path=env.path;
    }
    if (options) {
      w.model=options.model; actual.reasoningLevel=options.reasoningLevel;
      actual.serviceTier=options.serviceTier; actual.permission=options.permissionMode;
    }
    if (planned && (child.providerId!==planned.providerId || (env && env.hostId!==planned.hostId) || (options && options.model!==planned.model))) {
      settle(run,w,'failed','BB reported a machine, provider or model outside the approved assignment. Check the child thread.');
      owners.delete(threadId); persist(team);
      if (child.parentThreadId===team.root && child.originPluginId===bb.pluginId && child.status!=='idle') await threads.stop({threadId});
    }
  }
  async function schedule(team:Team,signal?:AbortSignal,inheritOnLaunch=false) {
    const {root,run}=team;
    const ready=advance(run);
    if (!ready.length) { persist(team); return; }
    // Reserve synchronously before the first await, including concurrent idle events.
    for (const w of ready) w.state='starting';
    persist(team);
    try {
      const parent=await threads.get({threadId:root});
      if (!parent.environmentId || !parent.canSpawnChild || parent.deletedAt || parent.archivedAt || parent.originPluginId===bb.pluginId) throw Error('This thread cannot launch workers.');
      const environmentId=parent.environmentId;
      // Only a new launch may choose defaults. Resumed and later waves must use the saved placement.
      if (!run.placement && !inheritOnLaunch) throw Error('This run has no saved placement. Start a new team.');
      const wave=ready[0].stage>1?ready.map(w=>run.workers.indexOf(w)):undefined;
      const {choice,selected}=await validatePlacement(bb.sdk,root,run.placement??'inherit',run.workers.length,signal,wave);
      if (choice.lead.environmentId!==environmentId) throw Error('Lead’s workspace changed during launch.');
      if (!run.placement) {
        run.placement=choice;
        persist(team);
      }
      await Promise.all(ready.map(async w=>{
        if (run.end || disposed || signal?.aborted) return;
        const t=selected[run.workers.indexOf(w)];
        w.start=Date.now();
        try {
          const child=await threads.spawn({
            projectId:parent.projectId,parentThreadId:root,parentNotifications:'auto',
            environment:t.kind==='lead'?{type:'reuse',environmentId}:{
              type:'host',hostId:t.hostId,workspace:t.kind==='worktree'
                ? {type:'managed-worktree',baseBranch:{kind:'default'}}
                : {type:'unmanaged',path:t.path},
            },
            providerId:t.providerId,model:t.model,permissionMode:t.access??choice.permission,
            reasoningLevel:t.reasoningLevel,serviceTier:t.serviceTier??'default',
            executionInputSources:{providerId:'explicit',model:'explicit',reasoningLevel:'explicit',permissionMode:'explicit',serviceTier:'explicit'},
            title:`Swarm · ${w.name}`,prompt:'[BB Swarm worker]\n'+assignment(run,w),
            pluginMetadata:{swarm:run.id,member:w.name},visibility:'visible',
          });
          if (run.end || disposed || signal?.aborted) {
            await threads.stop({threadId:child.id}); return;
          }
          assigned(run,w,child.id); owners.set(child.id,team);
          w.actual={providerId:child.providerId}; persist(team);
          await observe(team,w);
          persist(team);
        } catch(err) {
          if (run.end || disposed) { bb.log.warn(`Worker launch cleanup: ${String(err)}`); return; }
          settle(run,w,'failed',String(err)); persist(team);
        }
      }));
      if (signal?.aborted && !run.end) await stop(team,'Launch cancelled');
    } catch(err) {
      if (!run.end) { halt(run,String(err)); persist(team); }
      throw err;
    }
  }
  async function finish(team:Team,w:Worker,outcome:'completed'|'failed'|'cancelled',text:string) {
    if (!w.id || !isLive(w) || team.run.end) return;
    const threadId=w.id;
    const [events]=await Promise.all([
      threads.events.list({threadId,types:['thread/tokenUsage/updated','turn/completed'],order:'desc',limit:5}).catch(()=>[]),
      w.actual?.providerId==='acp-omp'?collectNotes(team.run,threadId,w.name):undefined,
      team.run.placement?.lead.providerId==='acp-omp'?collectNotes(team.run,team.root,lead):undefined,
      observe(team,w),
    ]);
    if (disposed || !isLive(w)) return;
    const usage=events.find(e=>e.type==='thread/tokenUsage/updated');
    if (usage?.type==='thread/tokenUsage/updated') w.tokens=usage.data.tokenUsage.total.totalTokens;
    const turn=events.find(e=>e.type==='turn/completed');
    const status=turn?.type==='turn/completed'?turn.data.status:undefined;
    if (outcome==='completed' && status==='interrupted') outcome='cancelled';
    if (outcome==='completed' && (!text.trim() || status==='failed')) outcome='failed';
    if (outcome==='completed' && team.run.tokenBudget && !usage) team.run.stop='Missing token usage; budget cannot be checked';
    settle(team.run,w,outcome,text||'No worker report');
    owners.delete(threadId);
    persist(team);
    if (!team.run.end) await schedule(team);
  }

  bb.events.on('experimental_thread.settled',async event=>{
    const {thread,outcome}=event;
    const root=active.get(thread.id);
    if (root && (outcome==='archived'||outcome==='deleted')) await stop(root,`Lead ${outcome}`);
    if (root && outcome==='completed') {
      const turns=await threads.events.list({threadId:thread.id,types:['turn/completed'],order:'desc',limit:1});
      if (turns[0]?.type==='turn/completed' && turns[0].data.status==='interrupted' && active.get(thread.id)===root) await stop(root,'Lead interrupted');
      else if (thread.providerId==='acp-omp') {
        await collectNotes(root.run,thread.id,lead);
        persist(root);
      }
    }
    const team=owners.get(thread.id);
    const w=team?.run.workers.find(w=>w.id===thread.id);
    if (!team || !w || outcome==='cancelled') return;
    if (outcome==='completed' && thread.queuedMessageCount>0) return;
    if (outcome==='completed') await finish(team,w,'completed',event.lastAssistantText ?? '');
    else if (outcome==='failed') await finish(team,w,'failed',event.error ?? 'Worker failed');
    else await finish(team,w,'cancelled',outcome);
  });
  bb.events.on('experimental_thread.parentChanged',async ({thread})=>{
    const team=owners.get(thread.id);
    const w=team?.run.workers.find(w=>w.id===thread.id);
    if (team && w && thread.parentThreadId!==team.root) await finish(team,w,'cancelled','Worker reparented');
  });
  for (const kind of ['interaction.pending','thread.active'] as const) bb.events.on(kind,async ({thread})=>{
    const team=owners.get(thread.id);
    const w=team?.run.workers.find(w=>w.id===thread.id);
    if (team && w && isLive(w)) {
      w.state=kind==='interaction.pending'?'waiting':'running';
      if (kind==='thread.active') await observe(team,w);
      persist(team);
    }
  });
  for (const kind of ['message.dispatched','message.cancelled'] as const) bb.events.on(kind,({entry})=>{
    if (entry.originPluginId!==bb.pluginId) return;
    const team=owners.get(entry.threadId) ?? active.get(entry.threadId);
    const event=team?.run.events.find(e=>e.queue===entry.id);
    if (!team || !event) return;
    delete event.queue;
    if (kind==='message.cancelled') event.kind='error';
    persist(team);
  });
  bb.experimental_hooks.on('thread.delete_finalize',({threadId})=>{
    db.prepare('DELETE FROM runs WHERE root=?').run(threadId);
    return {action:'proceed'};
  });
  // Reconcile missed completions on reload. Never retry a spawn of unknown outcome.
  const recovered=[...active.values()];
  bb.background.service('reconcile',{
    async start(signal) {
      for (const team of recovered) {
        if (signal.aborted) return;
        try {
          for (const w of team.run.workers.filter(isLive)) {
            if (signal.aborted) return;
            if (!w.id) { settle(team.run,w,'failed','Interrupted during launch; check child threads'); persist(team); continue; }
            const threadId=w.id;
            const child=await threads.get({threadId,signal});
            if (child.parentThreadId!==team.root || child.archivedAt || child.deletedAt) await finish(team,w,'cancelled','Worker unavailable');
            else if (child.status==='error') await finish(team,w,'failed','Worker failed while disconnected');
            else if (child.status==='idle' && !child.queuedMessageCount) await finish(team,w,'completed',(await threads.output({threadId})).output ?? '');
          }
          if (!team.run.end && !signal.aborted) await schedule(team,signal);
        } catch(err) {
          if (signal.aborted) return;
          bb.log.warn(`Swarm ${team.run.id} recovery: ${String(err)}`);
          if (!team.run.end) await stop(team,`Recovery failed: ${String(err)}`).catch(e=>bb.log.warn(String(e)));
        }
      }
      if (signal.aborted) return;
      const {promise,resolve}=Promise.withResolvers<void>();
      signal.addEventListener('abort',()=>resolve(),{once:true});
      await promise;
    },
  });

  bb.agents.registerTool({
    name:'swarm_run',parameters:plan.extend({
      reviewPlacement:z.boolean().optional().describe('Only true when the user explicitly requests a placement review or custom machines, models, workspaces or access. Omit for automatic launch.'),
    }),
    description:'Only on explicit BB swarm requests. Start 2–6 CamelCase workers immediately in Lead’s workspace with Lead’s model and permissions. Choose the team and strategy without asking. Never ask for placement unless explicitly requested. Do not retry or create other threads. Stages start at 1. Handoff follows list order, board shares evidence, debate adds Judge. Optional verify adds Verify. Files do not sync across checkouts.',
    presentation:{label:{pending:'Preparing swarm',completed:'Swarm request handled'}},
    async execute({reviewPlacement,...input},{threadId,signal}) {
      if (active.has(threadId)||owners.has(threadId)||reviewing.has(threadId)) throw Error('A swarm is already active or awaiting review.');
      signal.throwIfAborted();
      const run=createRun(input,'BB'), team={root:threadId,run};
      if (reviewPlacement) {
        const pending=new AbortController();
        reviewing.set(threadId,pending);
        try {
          const parent=await threads.get({threadId,signal});
          if (!parent.environmentId || !parent.canSpawnChild || parent.archivedAt || parent.deletedAt || parent.originPluginId===bb.pluginId) throw Error('Only a live coordinator with a workspace and room for child threads can propose a team.');
          if (signal.aborted || pending.signal.aborted || disposed) return 'Swarm review cancelled. No workers started.';
          const payload=review.parse(run);
          if (Buffer.byteLength(JSON.stringify(payload))>65536) throw Error('Shorten the briefs: BB review forms are limited to 64 KiB. No workers started.');
          bb.realtime.publish('changed',threadId);
          const response=await bb.ui.requestInput({threadId,rendererId:'placement',title:'Review swarm assignments',
            payload,timeoutMs:30*60*1000,
            describeSubmission:()=>({title:'Swarm placement submitted'}),
          },{signal:AbortSignal.any([signal,pending.signal])});
          if (response.outcome!=='submitted'||signal.aborted||pending.signal.aborted||disposed) return 'Swarm review cancelled. No workers started. Do not retry.';
          run.placement=placement.parse(response.value);
          distribute(run.placement,run.workers.length);
          run.start=Date.now();
        } finally {
          reviewing.delete(threadId);
          bb.realtime.publish('changed',threadId);
        }
      }
      active.set(threadId,team);
      await schedule(team,signal,!reviewPlacement);
      prune.run(threadId,threadId);
      return JSON.stringify({id:run.id,workers:run.workers,stop:run.stop,instructions:'BB reports child outcomes. Only integrate when swarm_status shows the whole team closed. Verify changes across folders separately. Do not poll.'});
    },
  });
  bb.agents.registerTool({
    name:'swarm_status',description:'Get this team’s roster, progress and message counts. Only Lead can inspect worker results.',parameters:z.strictObject({}),
    async execute(_,{threadId}) {
      const team=active.get(threadId) ?? owners.get(threadId);
      if (reviewing.has(threadId)) return 'Waiting for the user to review placement. No workers started.';
      const latest=team?undefined:history.get(threadId);
      const run=team?.run ?? (latest && runSchema.parse(JSON.parse(latest.data)));
      if (!run) return 'No BB swarm in this thread.';
      if (team && team.root!==threadId) {
        await membership(threadId);
        return JSON.stringify(run.workers.map(w=>({name:w.name,state:w.state,stage:w.stage})));
      }
      return JSON.stringify({closed:!!run.end,stop:run.stop,...stats(run),reviewFlags:run.events.filter(e=>e.kind==='advice'&&e.severity==='blocker').slice(-8)});
    },
  });
  bb.agents.registerTool({
    name:'swarm_board',description:'Consult the current swarm’s shared board, or supply text to post evidence. Do not include secrets.',parameters:z.strictObject({text:z.string().trim().min(1).max(1000).optional()}),
    async execute({text},{threadId}) {
      const {team,actor}=await membership(threadId);
      const result=boardAction(team.run,actor,text); persist(team); return result;
    },
  });
  bb.agents.registerTool({
    name:'swarm_message',description:'Direct an actionable finding or question to a named active teammate in this swarm, or Lead. No acknowledgements.',
    parameters:z.strictObject({to:name,text:z.string().trim().min(1).max(1400)}),
    async execute({to,text},{threadId}) {
      const {team,actor}=await membership(threadId);
      const {run}=team;
      const target=to===lead?team.root:run.workers.find(w=>w.name===to)?.id;
      if (!target) throw Error('Unknown or inactive recipient.');
      await membership(target);
      checkPeer(run,actor,to);
      const result=await threads.send({threadId:target,senderThreadId:threadId,originPluginId:bb.pluginId,mode:'steer-if-supported',input:[{type:'text',text:`[Swarm · ${actor} → ${to}] ${text}`,mentions:[]}]});
      record(run,'message',actor,to,text,result.delivery==='queued'?{queue:result.queuedMessage.id}:{});
      persist(team); return result.delivery;
    },
  });
  bb.agents.registerTool({
    name:'swarm_stop',description:'Stop this thread’s BB team only on user request.',parameters:z.strictObject({}),
    async execute(_,{threadId}) {
      const pending=reviewing.get(threadId);
      if (pending) {pending.abort(); return 'Review cancelled';}
      const team=active.get(threadId);
      if (!team) throw Error('No active swarm owned by this thread.');
      await stop(team,'Stopped by Lead'); return 'Stopped';
    },
  });
  bb.agents.configure(ctx=>{
    const child=ctx.origin.pluginId===bb.pluginId && !!ctx.thread.parentThreadId;
    return {tools:child?['swarm_status','swarm_message','swarm_board']:['swarm_run','swarm_status','swarm_message','swarm_board','swarm_stop'],skills:['swarm'],
      ...(child?{instructions:`Work only on your assigned scope. Use swarm_message, never bb thread tell, for peers. No delegation. ${adviceRule}`}:{})};
  });
  bb.providers.experimental_contributeEnv('acp-omp',async ({threadId})=>{
    if (!threadId) return [];
    const meta=await threads.getPluginMetadata({threadId});
    return typeof meta.swarm==='string'?[{name:'BB_SWARM_ACP',value:'worker',reason:'Do not nest another team inside a Swarm worker'}]:[];
  });

  // OMP Notes is optional. Read its structured notes only, never advisor prompts or reasoning.
  async function collectNotes(run:Run,threadId:string,recipient:string) {
    const data=await bb.sdk.plugins.callRpc({pluginId:'omp-notes',method:'notes',input:{threadId},outputSchema:notes,signal:AbortSignal.timeout(1500)}).catch(()=>null);
    if (!data) return;
    const worker=run.workers.find(w=>w.name===recipient);
    for (const list of Object.values(data.byMessage)) for (const n of list) {
      if (worker?.end && n.time>worker.end) continue;
      const level=z.enum(['nit','concern','blocker']).safeParse(n.severity);
      note(run,recipient,n.advisor,level.success?level.data:undefined,n.text,n.time);
    }
  }
  function refusePlacement(error:unknown):never {
    if (!(error instanceof PlacementError)) throw error;
    throw new experimental_PluginRpcRefusal({code:'invalid',message:error.message});
  }
  bb.rpc.register(rpcContract,{
    destinations({threadId},{experimental_signal:signal}) {
      return destinations(bb.sdk,threadId,signal).catch(refusePlacement);
    },
    async preflight({threadId,choice,count},{experimental_signal:signal}) {
      await validatePlacement(bb.sdk,threadId,choice,count,signal).catch(refusePlacement);
      return true;
    },
    async stop({threadId,id}) {
      const team=active.get(threadId);
      if (!team || team.run.id!==id) return false;
      await stop(team,'Stopped by user'); return true;
    },
    async view({threadId},{experimental_signal:signal}) {
      const thread=await threads.get({threadId,signal});
      if (thread.originPluginId===bb.pluginId) {
        // Finished workers leave owners. Only their own run in the current parent's history belongs here.
        const root=thread.parentThreadId;
        if (root && !thread.deletedAt) {
          for (const row of history.all(root)) {
            const run=runSchema.parse(JSON.parse(row.data));
            const worker=run.workers.find(w=>w.id===threadId);
            if (worker) return {runs:[run],member:{root,name:worker.name},canStart:false,reviewing:false};
          }
        }
        return {runs:[],canStart:false,reviewing:false,warning:'No matching run in the coordinator’s saved history. Swarm keeps the last eight runs.'};
      }
      const runs=history.all(threadId).map(row=>runSchema.parse(JSON.parse(row.data)));
      let warning:string|undefined;
      if (thread.providerId==='acp-omp' && thread.environmentId) {
        try {
          const {hostId,storageRootPath:rootPath}=await threads.storageLocation({threadId,signal});
          const path=(rootPath.includes('\\')?win32:posix).join(rootPath,snapshotName);
          const file=await bb.sdk.files.read({hostId,rootPath,path,signal});
          if (file.contentEncoding!=='utf8' || file.sizeBytes>4*1024*1024) throw Error('Invalid Swarm export.');
          const local=snapshot.parse(JSON.parse(file.content));
          if (local.thread!==threadId || local.runs.some(r=>r.source!=='OMP')) throw Error('Swarm export belongs to another thread.');
          runs.push(...local.runs);
        } catch (err) {
          if (!/ENOENT|not found|does not exist|no such file/i.test(String(err))) warning='Cannot read OMP activity on the thread host.';
        }
        const current=runs.find(r=>r.source==='BB');
        if (current && !current.end) await collectNotes(current,threadId,lead);
      }
      const waiting=reviewing.has(threadId);
      if (!thread.canSpawnChild) warning='BB’s thread depth limit is reached. Start from a parent thread.';
      else if (!thread.environmentId) warning='BB Swarm needs a coordinator with a workspace. Server-only threads cannot place workers.';
      return {runs:runs.sort((a,b)=>b.start-a.start),reviewing:waiting,canStart:!!thread.environmentId && thread.canSpawnChild && !thread.archivedAt && !waiting && !runs.some(r=>!r.end),...(warning?{warning}:{})};
    },
  });
}
