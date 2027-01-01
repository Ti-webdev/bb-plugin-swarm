import { defineRpcContract, experimental_PluginRpcRefusal, type BbPluginApi, type PluginThreadEventPayloads } from '@get-bb/plugin-sdk';
import {profile,profileState} from './policy';
import {routing} from './routing';
import {beginRetry,canResume,confirmRetry,decideRetry,recordAttempt,rejectRetry,retryDecision,workerStatus,type Plan,type RetryDecision} from './swarm';
import { z } from 'zod';
import { posix, win32 } from 'node:path';
import {catalog, destinations, distribute, placement, PlacementError, review, validatePlacement} from './placement';
import { adviceRule, advance, assigned, assignment, boardAction, checkPeer, createRun, halt, isLive, lead, name, note, plan, record, runSchema, settle, short, snapshot, snapshotName, stats, type Run, type Worker } from './swarm';

const request=z.strictObject({threadId:z.string().min(1).max(200)});
const notes=z.object({byMessage:z.record(z.string(),z.array(z.object({advisor:z.string(),time:z.number(),text:z.string(),severity:z.string()})))});
const panelData=z.object({
  runs:z.array(runSchema),canStart:z.boolean(),reviewing:z.boolean(),warning:z.string().optional(),
  member:z.object({root:request.shape.threadId,name}).optional(),
  policy:z.object({scope:profileState.shape.scope,mode:profile.shape.mode,order:profile.shape.order,retryLimit:profile.shape.retryLimit}).optional(),
});
export type PanelData=z.infer<typeof panelData>;
const scope=z.strictObject({projectId:z.string().trim().min(1).max(200).optional()});
export const rpcContract=defineRpcContract({
  profileGet:{input:scope,output:profileState},
  profileSet:{input:scope.extend({revision:z.uuid().nullable(),profile:profile.nullable()}),output:profileState},
  view:{input:request,output:panelData},
  destinations:{input:request,output:catalog},
  preflight:{input:request.extend({choice:placement,count:z.int().min(2).max(7)}),output:z.boolean()},
  stop:{input:request.extend({id:z.uuid()}),output:z.boolean()},
});

type Team={root:string;run:Run};
type Entry=PluginThreadEventPayloads['message.queued']['entry'];
type Trigger={kind:'message.queued'|'message.dispatched'|'message.cancelled';entry:Entry}|{kind:'status'|'recovery'|'read'|'lost'|'pending'|'interactions';error?:string};
const stale='Retry decision is stale. Read swarm_status.';
function clearDecisions(run:Run) {
  for (const w of run.workers) if (w.failureId) {delete w.failureId; delete w.retryable;}
}
function summary(run:Run) {
  const s=stats(run);
  return JSON.stringify({id:run.id,closed:!!run.end,needsDecision:run.workers.some(w=>w.retryable),stop:run.stop,...s,
    workers:s.workers.map(w=>({...w,status:workerStatus(w)})),
    reviewFlags:run.events.filter(e=>e.kind==='advice'&&e.severity==='blocker').slice(-8),
    instructions:'BB reports outcomes. Check swarm_status after failure. For each retryable failureId decide retry or finish once via swarm_retry, considering cost and partial side effects. Only integrate when closed with no decisions left. Do not poll.'},
    (key,value)=>key==='remaining'?undefined:value);
}
export default function plugin(bb:BbPluginApi) {
  const db=bb.storage.database();
  bb.storage.migrate(db,[
    'CREATE TABLE runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, started INTEGER NOT NULL, active INTEGER NOT NULL, data TEXT NOT NULL)',
    'CREATE INDEX by_root ON runs(root,started DESC)',
    'CREATE UNIQUE INDEX one_team ON runs(root) WHERE active=1',
    'CREATE TABLE swarm_profiles (scope TEXT PRIMARY KEY, revision TEXT NOT NULL, data TEXT NOT NULL)',
  ]);
  const policies=routing(bb);
  const history=db.prepare<[string],{data:string}>('SELECT data FROM runs WHERE root=? ORDER BY started DESC,rowid DESC LIMIT 8');
  const save=db.prepare('INSERT INTO runs VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data,active=excluded.active');
  const prune=db.prepare('DELETE FROM runs WHERE root=? AND rowid NOT IN (SELECT rowid FROM runs WHERE root=? ORDER BY started DESC,rowid DESC LIMIT 8)');
  const active=new Map<string,Team>();
  const reviewing=new Map<string,AbortController>();
  const owners=new Map<string,Team>();
  const threads=bb.sdk.threads;
  const lifetime=new AbortController();
  let disposed=false;
  bb.onDispose(()=>{disposed=true;lifetime.abort();});
  // One canonical object per root. A closed failure is watched, but does not own a launch slot.
  const closed=new Map<string,Team>();
  const failures=new Map<string,string>();
  const recovering=new Map<string,Set<string>>();
  const submitting=new Map<string,Trigger[]>();
  const refreshes=new Map<string,Promise<void>>();
  function forget(team:Team) {
    closed.delete(team.root);
    for (const w of team.run.workers) if (w.id) { owners.delete(w.id); failures.delete(w.id); }
  }
  function current(team:Team) {
    return !disposed && (active.get(team.root)??closed.get(team.root))===team;
  }
  function index(team:Team) {
    const {root,run}=team;
    if (run.end) active.delete(root);
    else active.set(root,team);
    let watch=false;
    for (const w of run.workers) if (w.id) {
      if (isLive(w)) owners.set(w.id,team); else owners.delete(w.id);
      if (w.state==='completed' && !run.end && run.workers.some(p=>p.state==='pending')) {
        // A status read may observe completion before the host's matching settled event.
        failures.set(w.id,root);
      } else if (w.state==='failed' && w.failureId && canResume(run)) {
        failures.set(w.id,root); watch=true;
      } else failures.delete(w.id);
    }
    if (watch && run.end) closed.set(root,team); else closed.delete(root);
  }
  function persist(team:Team) {
    if (!current(team)) return;
    const {root,run}=team;
    save.run(run.id,root,run.start,run.end?0:1,JSON.stringify(run));
    index(team);
    bb.realtime.publish('changed',root);
  }
  const latest=db.prepare<[],{root:string;data:string}>(`SELECT root,data FROM runs r WHERE active=1 OR
    (data LIKE '%"failureId"%' AND rowid=(SELECT rowid FROM runs WHERE root=r.root ORDER BY started DESC,rowid DESC LIMIT 1))`);
  for (const row of latest.all()) {
    try { index({root:row.root,run:runSchema.parse(JSON.parse(row.data))}); }
    catch {bb.log.warn('Unreadable Swarm history; recovery skipped.');}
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
  async function stopChild(team:Team,threadId:string,queueId?:string,original?:string) {
    const child=await threads.get({threadId});
    if (child.originPluginId!==bb.pluginId || child.parentThreadId!==team.root || child.deletedAt) return;
    if (queueId && original) {
      const rows=await threads.queuedMessages.list({threadId});
      if (rows.some(q=>q.id===queueId && q.payload.kind==='retry' && q.payload.retryOfTurnRequestId===original)) {
        await threads.queuedMessages.delete({threadId,queuedMessageId:queueId});
        return;
      }
    }
    if (child.status!=='idle' && child.status!=='error') await threads.stop({threadId});
  }
  async function stop(team:Team,reason:string) {
    const jobs=team.run.workers.flatMap(w=>w.id && isLive(w) && !(w.state==='queued' && w.retryOrigin==='external')?
      [{id:w.id,queue:w.retryOrigin==='swarm'&&!w.retryPending?w.retryQueueId:undefined,original:w.originalRequestId}]:[]);
    halt(team.run,reason); persist(team);
    const results=await Promise.allSettled(jobs.map(j=>stopChild(team,j.id,j.queue,j.original)));
    const failed=jobs.filter((_,i)=>results[i].status==='rejected');
    if (failed.length) throw Error(`Swarm closed. Check workers that could not be stopped: ${failed.map(j=>j.id).join(', ')}`);
  }
  async function schedule(team:Team,signal:AbortSignal=lifetime.signal,inheritOnLaunch=false,picks:Plan['modelChoices']=[]) {
    const {root,run}=team;
    if (!current(team) || run.end || signal.aborted) return;
    const ready=advance(run);
    if (!ready.length) { if (run.end) persist(team); return; }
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
      const {choice,selected}=run.placement?await validatePlacement(bb.sdk,root,run.placement,run.workers.length,signal,wave):
        await policies.autoPlacement(root,parent.projectId,run,picks,signal);
      if (!current(team)||run.end||run.stop) return;
      signal.throwIfAborted();
      if (choice.lead.environmentId!==environmentId) throw Error('Lead’s workspace changed during launch.');
      if (!run.placement) {
        run.placement=choice;
        persist(team);
      }
      await Promise.all(ready.map(async w=>{
        if (run.end || run.stop || disposed || signal.aborted) return;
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
          if (run.end || run.stop || disposed || signal.aborted) {
            await stopChild(team,child.id); return;
          }
          assigned(run,w,child.id);
          w.actual={providerId:child.providerId}; persist(team);
          await syncWorker(child.id,{kind:'status'});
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
  // Events are hints. A confirmed request, not the last assistant message, identifies an attempt.
  async function observe(team:Team,w:Worker,trigger:Trigger) {
    const {root,run}=team;
    const threadId=w.id!;
    const attempt=w.attempt, failureId=w.failureId;
    const same=()=>current(team)&&w.attempt===attempt&&w.failureId===failureId&&w.id===threadId&&!submitting.has(threadId);
    const [child,rows]=await Promise.all([
      threads.get({threadId}),threads.events.list({threadId,types:['client/turn/requested'],order:'desc',limit:1}),
    ]);
    if (!same()) return;
    if (child.parentThreadId!==root || child.originPluginId!==bb.pluginId || child.archivedAt || child.deletedAt) {
      if (isLive(w)) settle(run,w,'cancelled','Worker no longer belongs to this swarm');
      else unavailable(team,w,'Worker no longer belongs to this swarm');
      return;
    }
    const row=rows[0]?.type==='client/turn/requested'?rows[0]:undefined;
    const req=row?.data;
    const failed=child.status==='error';
    const idle=child.status==='idle'&&!child.queuedMessageCount;
    const blocked=child.runtime?.failure==='provisioning';
    const entry='entry' in trigger?trigger.entry:undefined;
    const recoveringTurn=w.state==='failed'||w.state==='retrying'||w.state==='queued';
    const fresh=!!row&&row.seq>(w.requestSeq??-1)&&req?.requestId!==w.requestId;
    const chain=fresh && !!req?.retryOfRequestId && req.retryOfRequestId===w.originalRequestId && (req.retryAttempt??1)>(w.bbAttempt??1);
    if (recoveringTurn && ((fresh && !chain) || row && row.seq===w.requestSeq && req?.requestId!==w.requestId)) {
      unavailable(team,w,'A different turn replaced the failed request');return;
    }
    if (w.requestSeq!==undefined && row && row.seq<w.requestSeq) {w.statusUnverified=true;return;}
    if (blocked || failed && !child.failedTurn && !req) {
      unavailable(team,w,'Worker failed before a turn was dispatched');return;
    }
    const checkQueue=child.failedTurn?.retryQueued || w.state==='queued' || trigger.kind==='lost' || (trigger.kind==='recovery'&&recoveringTurn);
    const [env,parent,queue,interactions,final,output,usage]=await Promise.all([
      child.environmentId?bb.sdk.environments.get({environmentId:child.environmentId}):null,
      failed||recoveringTurn||chain?threads.get({threadId:root}):null,
      checkQueue?threads.queuedMessages.list({threadId}):[],
      child.status==='active' && (w.state==='waiting'||trigger.kind==='recovery'||trigger.kind==='pending'||trigger.kind==='interactions')?threads.interactions.list({threadId}):null,
      idle||failed?threads.events.list({threadId,types:['turn/completed'],order:'desc',limit:1}):[],
      idle?threads.output({threadId}):null,
      idle||failed?threads.events.list({threadId,types:['thread/tokenUsage/updated'],order:'desc',limit:1}):[],
    ]);
    if (!same()) return;
    const planned=run.placement&&distribute(run.placement,run.workers.length)[run.workers.indexOf(w)];
    const opts=req?.execution;
    if (parent && (!parent.environmentId || parent.archivedAt || parent.deletedAt || parent.originPluginId===bb.pluginId || parent.environmentId!==run.placement?.lead.environmentId || parent.projectId!==child.projectId)) {
      unavailable(team,w,'Coordinator unavailable');return;
    }
    const mismatch=!planned || child.providerId!==planned.providerId || env && (env.hostId!==planned.hostId ||
      planned.kind==='lead' && child.environmentId!==planned.environmentId || planned.kind!=='worktree' && env.path!==planned.path ||
      w.actual?.path && env.path!==w.actual.path) || opts && (opts.model!==planned.model || opts.reasoningLevel!==planned.reasoningLevel ||
      opts.serviceTier!==(planned.serviceTier??'default') || opts.permissionMode!==(planned.access??run.placement?.permission));
    if (mismatch) {
      const stopOwned=!recoveringTurn && isLive(w) && child.status==='active';
      unavailable(team,w,'Worker execution differs from its approved assignment');
      if (stopOwned) await stopChild(team,threadId);
      return;
    }
    if (!env || env.status!=='ready' || !env.path || !planned || (recoveringTurn&&(!req||!opts))) {
      if (failed&&!child.failedTurn) unavailable(team,w,'Worker failed before a turn was dispatched');
      else w.statusUnverified=true;
      return;
    }
    const turn=final[0]?.type==='turn/completed'&&(!row||final[0].seq>row.seq)?final[0].data:undefined;
    // BB can commit the replacement request while we are reading the previous turn's output.
    if ((idle||failed)&&req) {
      const latest=(await threads.events.list({threadId,types:['client/turn/requested'],order:'desc',limit:1}))[0];
      if (!same()) return;
      if (latest?.type!=='client/turn/requested'||latest.seq!==row?.seq) {w.statusUnverified=true;return;}
    }
    delete w.statusUnverified;
    w.actual={providerId:child.providerId,hostId:env.hostId,hostName:planned.hostName,path:env.path};
    if (opts) {
      w.model=opts.model; w.actual.reasoningLevel=opts.reasoningLevel;
      w.actual.serviceTier=opts.serviceTier; w.actual.permission=opts.permissionMode;
    }
    const tokens=usage[0]?.type==='thread/tokenUsage/updated'?usage[0].data.tokenUsage.total.totalTokens:undefined;
    if (tokens!==undefined) w.tokens=Math.max(w.tokens??0,tokens);
    if (run.tokenBudget && (idle||failed) && (!recoveringTurn || chain) && (tokens===undefined || row&&usage[0]?.seq<=row.seq)) {
      run.stop='Missing token usage; budget cannot be checked';
    }
    if (chain) {
      if (w.state==='failed') {
        if (!canResume(run)||!w.failureId||reviewing.has(root)) return;
        beginRetry(run,w,'external');confirmRetry(run,w,'BB retry observed');
      } else if (w.retryPending) {
        if (trigger.kind==='lost') {w.retryOrigin='external';delete w.retryPending;}
        confirmRetry(run,w,'Retry confirmed by BB');
      }
      else if (!recoveringTurn) {
        // The host can retry before delivering the failure callback.
        w.attempt=(w.attempt??1)+1; w.retryOrigin='external';
        recordAttempt(run,w,'retry','BB retried the previous turn');
      }
      w.state='running'; delete w.retryQueueId;delete w.retryAt;
    }
    if (row && req && (fresh||w.requestId===undefined)) {
      w.requestSeq=row.seq;w.requestId=req.requestId;
      w.originalRequestId=req.retryOfRequestId??req.requestId;w.bbAttempt=req.retryAttempt??1;
    }
    const matches=(q:Entry)=>q.threadId===threadId && q.payload.kind==='retry' && q.payload.retryOfTurnRequestId===w.originalRequestId &&
      q.payload.attempt===(w.bbAttempt??1)+1 && (!w.retryQueueId||w.retryQueueId===q.id);
    const incoming=entry&&matches(entry)?entry:undefined;
    const queued=queue.find(matches)??incoming;
    const verifiedFailure=failed && !!req && !!opts && req.requestId===child.failedTurn?.turnRequestId;
    if (failed && !verifiedFailure && recoveringTurn && !chain) {
      if (!child.failedTurn) unavailable(team,w,'No failed turn available for retry');
      else w.statusUnverified=true;
      return;
    }
    if (verifiedFailure && (queued||child.failedTurn?.retryQueued)) {
      if (w.state!=='queued' && w.state!=='retrying') {
        if (w.state!=='failed') settle(run,w,'failed',turn?.error?.message??'Worker failed',true);
        if (!canResume(run)||reviewing.has(root)) return;
        beginRetry(run,w,'external');confirmRetry(run,w,'BB retry queued');
      } else if (w.retryPending) {
        if (trigger.kind==='lost'||trigger.kind==='recovery') {w.retryOrigin='external';delete w.retryPending;}
        confirmRetry(run,w,'Retry confirmed in queue');
      }
      if (incoming && trigger.kind==='message.cancelled') {
        settle(run,w,'cancelled','Retry cancelled');return;
      }
      if (queued?.state==='failed_exhausted' || incoming?.state==='failed_exhausted') {settle(run,w,'failed','Retry queue exhausted');return;}
      if (incoming && trigger.kind==='message.dispatched') {
        w.state='retrying'; delete w.retryAt; return;
      }
      w.state='queued';
      // The retry receipt can arrive before the queue row is visible. Only a row can clear its time.
      if (queued) {w.retryQueueId=queued.id; w.retryAt=queued.sendAt??undefined;}
      return;
    }
    if (recoveringTurn && !chain) {
      if (w.state==='failed' && !verifiedFailure) w.statusUnverified=true;
      else if (w.retryPending && (trigger.kind==='recovery'||trigger.kind==='lost')) {
        w.attempt=Math.max(1,(w.attempt??2)-1);w.state='failed';w.end=Date.now();
        w.result=w.failureSummary;delete w.retryPending;
        rejectRetry(w,'Retry not confirmed'); recordAttempt(run,w,'error','Retry not confirmed'); advance(run);
      } else if (w.state==='queued' && trigger.kind==='recovery') {
        settle(run,w,'failed','Retry queue no longer available');
      }
      // sent/dispatched is not a new turn. Ignore a late failure for the old request.
      return;
    }
    if (failed) {
      const message=turn?.error?.message??('error' in trigger?trigger.error:undefined)??'Worker failed';
      settle(run,w,'failed',message,verifiedFailure);return;
    }
    if (idle) {
      if (!turn || !req || !opts) {w.statusUnverified=true;return;}
      const text=output?.output??'';
      settle(run,w,turn.status==='interrupted'?'cancelled':turn.status==='completed'&&text.trim()?'completed':'failed',turn.error?.message??(text||'No worker report'));
    } else if (child.status==='active') w.state=interactions?.length?'waiting':'running';
    else if (child.status==='pending'||child.status==='starting') w.state='starting';
  }

  function unavailable(team:Team,w:Worker,message:string) {
    if (isLive(w)) settle(team.run,w,'failed',message);
    else {rejectRetry(w,message);delete w.failureId;}
  }
  function syncWorker(threadId:string,trigger:Trigger) {
    const root=owners.get(threadId)?.root??failures.get(threadId);
    const team=root&&(active.get(root)??closed.get(root));
    if (!team) return Promise.resolve();
    const w=team.run.workers.find(w=>w.id===threadId);
    if (!w) return Promise.resolve();
    // Queue notifications may precede the HTTP receipt. Keep them until ownership is known.
    const inflight=submitting.get(threadId);
    if (inflight) {
      if ('entry' in trigger) inflight.push(trigger);
      return Promise.resolve();
    }
    // Serialize observations per child, not across roots. Never hold this chain during retry/spawn.
    const task=(refreshes.get(threadId)??Promise.resolve()).then(async()=>{
      if (!current(team) || !isLive(w)&&!w.failureId) return;
      const sending=submitting.get(threadId);
      if (sending) {if ('entry' in trigger) sending.push(trigger);return;}
      const before=JSON.stringify(w);
      try {await observe(team,w,trigger);} catch {if (current(team)) w.statusUnverified=true;}
      if (!current(team)) return;
      const changed=before!==JSON.stringify(w);
      if (changed) persist(team);
      if (changed && !isLive(w) && w.end && trigger.kind!=='read') {
        const added=await Promise.all([
          w.actual?.providerId==='acp-omp'&&collectNotes(team.run,threadId,w.name),
          team.run.placement?.lead.providerId==='acp-omp'&&collectNotes(team.run,team.root,lead),
        ]);
        if (added.some(Boolean)) persist(team);
      }
    });
    refreshes.set(threadId,task);
    return task.finally(()=>{if (refreshes.get(threadId)===task) refreshes.delete(threadId);}).then(async()=>{
      if (trigger.kind!=='read' && current(team) && !team.run.end && team.run.workers.some(w=>w.state==='pending') && !team.run.workers.some(isLive)) await schedule(team);
    });
  }
  async function refreshStatus(root:string,member?:string) {
    const team=active.get(root)??closed.get(root);
    if (!team || member&&!team.run.workers.some(w=>w.id===member)) return;
    await Promise.all(team.run.workers.flatMap(w=>w.id && (w.statusUnverified || w.state==='waiting'||w.state==='failed'&&w.failureId||w.state==='queued'||w.state==='retrying')?
      [syncWorker(w.id,{kind:'read'})]:[]));
  }
  async function retryWorker(root:string,d:RetryDecision,signal:AbortSignal) {
    const team=active.get(root)??closed.get(root);
    if (!team || reviewing.has(root) || recovering.get(root)?.has(d.failureId) || owners.has(root)) throw Error(stale);
    const {run}=team;
    const w=run.workers.find(w=>w.name===d.name);
    if (!w?.id || run.id!==d.runId || !w.retryable || w.failureId!==d.failureId) throw Error(stale);
    const threadId=w.id;
    const notifications:Trigger[]=[];
    const reservations=recovering.get(root)??new Set<string>();
    reservations.add(d.failureId);recovering.set(root,reservations);
    try {
      await syncWorker(threadId,{kind:'read'});
      signal.throwIfAborted();
      if (!current(team)||w.statusUnverified||!w.requestId||!w.originalRequestId||w.requestSeq===undefined) throw Error(stale);
      if (w.failureId===d.failureId && w.state==='queued') return summary(run);
      decideRetry(run,d);
      if (d.action==='finish') { persist(team);return summary(run); }
      beginRetry(run,w,'swarm');persist(team);
      submitting.set(threadId,notifications);
    } finally {
      reservations.delete(d.failureId);
      if (!reservations.size) recovering.delete(root);
    }
    let lost=false;
    try {
      const answer=await threads.retry({threadId,turnRequestId:w.requestId,reason:'Swarm: retry failed worker'});
      if (!current(team)||run.stop) {
        if (!disposed) await stopChild(team,threadId,answer.delivery==='queued'?answer.queuedMessageId:undefined,w.originalRequestId);
        return 'Swarm stopped.';
      }
      if (answer.turnRequestId!==w.originalRequestId || answer.attempt!==(w.bbAttempt??1)+1) lost=true;
      else {
        confirmRetry(run,w,answer.delivery==='sent'?'Retry sent':'Retry queued');
        if (answer.delivery==='queued') {
          w.state='queued';w.retryQueueId=answer.queuedMessageId;w.retryAt=answer.sendAt??undefined;
        }
        persist(team);
      }
    } catch {lost=true;}
    finally {submitting.delete(threadId);}
    if (current(team)) {
      await syncWorker(threadId,{kind:lost?'lost':'status'});
      for (const trigger of notifications) await syncWorker(threadId,trigger);
    }
    return summary(run);
  }

  bb.events.on('experimental_thread.settled',async event=>{
    const {thread,outcome}=event;
    const root=active.get(thread.id)??closed.get(thread.id);
    if (root && (outcome==='archived'||outcome==='deleted')) await stop(root,`Lead ${outcome}`);
    if (root && outcome==='completed' && !root.run.end) {
      const turns=await threads.events.list({threadId:thread.id,types:['turn/completed'],order:'desc',limit:1});
      if (turns[0]?.type==='turn/completed' && turns[0].data.status==='interrupted' && active.get(thread.id)===root) await stop(root,'Lead interrupted');
      else if (thread.providerId==='acp-omp') {
        if (await collectNotes(root.run,thread.id,lead)) persist(root);
      }
    }
    if (outcome!=='cancelled') await syncWorker(thread.id,{kind:'status',error:outcome==='failed'?event.error??undefined:undefined});
  });
  bb.events.on('experimental_thread.parentChanged',async ({thread})=>syncWorker(thread.id,{kind:'status'}));
  bb.events.on('interaction.pending',async ({thread})=>syncWorker(thread.id,{kind:'pending'}));
  bb.events.on('thread.active',async ({thread})=>syncWorker(thread.id,{kind:'status'}));
  bb.events.on('experimental_thread.events',async ({thread})=>{
    const worker=owners.get(thread.id)?.run.workers.find(w=>w.id===thread.id);
    if (failures.has(thread.id)||worker?.state==='waiting'||worker?.state==='queued'||worker?.state==='retrying'||worker?.statusUnverified) await syncWorker(thread.id,{kind:'interactions'});
  });
  for (const kind of ['message.queued','message.dispatched','message.cancelled'] as const) bb.events.on(kind,async({entry})=>{
    if (entry.payload.kind==='retry') return syncWorker(entry.threadId,{kind,entry});
    if (kind==='message.queued'||entry.originPluginId!==bb.pluginId) return;
    const team=owners.get(entry.threadId) ?? active.get(entry.threadId);
    const event=team?.run.events.find(e=>e.queue===entry.id);
    if (!team || !event) return;
    delete event.queue;
    if (kind==='message.cancelled') event.kind='error';
    persist(team);
  });
  bb.experimental_hooks.on('thread.delete_finalize',({threadId})=>{
    const team=active.get(threadId)??closed.get(threadId);
    if (team) {forget(team);active.delete(threadId);}
    db.prepare('DELETE FROM runs WHERE root=?').run(threadId);
    return {action:'proceed'};
  });
  // Before retry tracking, a terminal error detached the child and left no request ID.
  // Repair only proven BB retries. Never reopen a historical run or dispatch its skipped stages.
  async function restoreCompletedRetries(signal:AbortSignal) {
    const rows=db.prepare<[],{root:string;data:string}>(`SELECT root,data FROM runs WHERE active=0 AND data LIKE '%"state":"failed"%'`).all();
    const update=db.prepare('UPDATE runs SET data=? WHERE root=? AND id=? AND active=0 AND data=?');
    for (const {root,data} of rows) {
      if (signal.aborted || disposed) return;
      try {
        const run=runSchema.parse(JSON.parse(data));
        if (run.source!=='BB' || !run.end || run.stop || closed.get(root)?.run.id===run.id) continue;
        let changed=false;
        for (const w of run.workers) {
          if (w.state!=='failed' || !w.id || !w.end || w.attempt || w.requestId || w.failureId) continue;
          const ended=w.end;
          if (!run.events.some(e=>e.kind==='error' && e.from===w.name && e.to===lead && e.at>=ended)) continue;
          const threadId=w.id;
          const child=await threads.get({threadId,signal});
          if (child.parentThreadId!==root || child.originPluginId!==bb.pluginId || child.deletedAt || child.archivedAt ||
              child.status!=='idle' || child.queuedMessageCount || child.providerId!==w.actual?.providerId) continue;
          const log=await threads.events.list({threadId,types:['client/turn/requested','turn/completed'],order:'desc',limit:100,signal});
          const [done,retry]=log;
          if (done?.type!=='turn/completed' || done.data.status!=='completed' || retry?.type!=='client/turn/requested' ||
              !retry.data.retryOfRequestId || !retry.data.retryAttempt || retry.data.retryAttempt<2 || retry.createdAt<=w.end) continue;
          const failure=log.find(e=>e.createdAt<=ended);
          const original=log.find(e=>e.type==='client/turn/requested' && e.createdAt<=ended);
          if (failure?.type!=='turn/completed' || failure.data.status!=='failed' || original?.type!=='client/turn/requested' ||
              original.createdAt<(w.start??run.start) || (original.data.retryOfRequestId??original.data.requestId)!==retry.data.retryOfRequestId ||
              log.some(e=>e.type==='client/turn/requested' && e.seq>original.seq && e.data.retryOfRequestId!==retry.data.retryOfRequestId)) continue;
          const [report,usage]=await Promise.all([
            threads.output({threadId,signal}),
            threads.events.list({threadId,types:['thread/tokenUsage/updated'],order:'desc',limit:1,signal}),
          ]);
          const latest=(await threads.events.list({threadId,types:['client/turn/requested','turn/completed'],order:'desc',limit:1,signal}))[0];
          if (!report.output?.trim() || latest?.seq!==done.seq) continue;
          w.state='completed'; w.end=done.createdAt; w.attempt=retry.data.retryAttempt; w.retryOrigin='external';
          w.result=short(report.output,4000);
          const total=usage[0];
          if (total?.type==='thread/tokenUsage/updated' && total.seq>retry.seq && total.seq<=done.seq) w.tokens=total.data.tokenUsage.total.totalTokens;
          run.end=Math.max(run.end,w.end);
          const attempts=run.retryEvents??=[];
          attempts.push({kind:'retry',from:lead,to:w.name,at:retry.createdAt,attempt:w.attempt,text:'BB retry observed'},
            {kind:'result',from:w.name,to:lead,at:w.end,attempt:w.attempt,text:short(w.result)});
          changed=true;
        }
        if (changed && !disposed && !signal.aborted && update.run(JSON.stringify(runSchema.parse(run)),root,run.id,data).changes) {
          bb.realtime.publish('changed',root);
        }
      } catch {
        if (!signal.aborted) bb.log.warn(`Could not verify historical Swarm retries for ${root}; keeping the saved status.`);
      }
    }
  }
  const recovered=[...active.values(),...closed.values()];
  bb.background.service('reconcile',{
    async start(signal) {
      if (signal.aborted) return;
      const off=bb.sdk.subscribe({event:'thread:changed',callback:({id,changes})=>{
        if (!id || !changes.some(c=>c==='interactions-changed'||c==='queue-changed'||c==='status-changed')) return;
        void syncWorker(id,{kind:'interactions'}).catch(()=>bb.log.warn('Swarm status reconciliation failed.'));
      }});
      signal.addEventListener('abort',off,{once:true});
      for (const team of recovered) {
        if (signal.aborted) return;
        try {
          for (const w of team.run.workers.filter(w=>isLive(w)||w.state==='failed'&&w.failureId)) {
            if (signal.aborted || !current(team)) break;
            if (!w.id) {settle(team.run,w,'failed','Interrupted during launch; check child threads');persist(team);continue;}
            await syncWorker(w.id,{kind:'recovery'});
          }
          if (current(team)&&!team.run.end&&!signal.aborted) await schedule(team,signal);
        } catch(err) {
          if (!signal.aborted) bb.log.warn(`Swarm ${team.run.id} recovery: ${String(err)}`);
        }
      }
      if (signal.aborted) return;
      await restoreCompletedRetries(signal);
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
    description:'Only on explicit BB swarm requests. Start 2–6 CamelCase workers immediately with saved model rules and Lead permissions. Assign roles research, implementation, review or general. Optional modelChoices: [{name,key}] only from Lead menu. No placement questions unless requested. Stages start at 1; handoff follows list order, board shares evidence, debate adds Judge, verify adds Verify. No file sync. For recovery use swarm_retry, not a new team.',
    presentation:{label:{pending:'Preparing swarm',completed:'Swarm request handled'}},
    async execute({reviewPlacement,...input},{threadId,signal}) {
      if (active.has(threadId)||owners.has(threadId)||reviewing.has(threadId)||recovering.has(threadId)) throw Error('A swarm is already active or awaiting review.');
      signal.throwIfAborted();
      const run=createRun(input,'BB'), team={root:threadId,run};
      if (reviewPlacement) {
        const pending=new AbortController();
        reviewing.set(threadId,pending);
        try {
          const parent=await threads.get({threadId,signal});
          if (!parent.environmentId || !parent.canSpawnChild || parent.archivedAt || parent.deletedAt || parent.originPluginId===bb.pluginId) throw Error('Only a live coordinator with a workspace and room for child threads can propose a team.');
          if (signal.aborted || pending.signal.aborted || disposed) return 'Swarm review cancelled. No workers started.';
          policies.startPolicy(parent.projectId,run,true);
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
      signal.throwIfAborted();
      const previous=closed.get(threadId);
      if (previous) forget(previous);
      active.set(threadId,team);
      try {await schedule(team,AbortSignal.any([signal,lifetime.signal]),!reviewPlacement,input.modelChoices);}
      finally {if (!disposed) prune.run(threadId,threadId);}
      return summary(run);
    },
  });
  bb.agents.registerTool({
    name:'swarm_status',description:'Get this team’s roster, progress and message counts. Only Lead can inspect worker results.',parameters:z.strictObject({}),
    async execute(_,{threadId}) {
      const team=active.get(threadId) ?? owners.get(threadId);
      if (reviewing.has(threadId)) return 'Waiting for the user to review placement. No workers started.';
      if (team && team.root!==threadId) {
        await membership(threadId);
        return JSON.stringify(team.run.workers.map(w=>({name:w.name,state:w.state,stage:w.stage,attempt:w.attempt,status:workerStatus(w)})));
      }
      await refreshStatus(threadId);
      const row=history.get(threadId);
      return row?summary(runSchema.parse(JSON.parse(row.data))):'No BB swarm in this thread.';
    },
  });
  bb.agents.registerTool({
    name:'swarm_retry',parameters:retryDecision,
    description:'Lead only. After a failed worker read swarm_status. Use its id as runId, name and failureId. Decide once: retry that same failed turn if safe, or finish to leave it failed. Consider partial edits, cost and side effects. Never loop or repeat a permanent failure.',
    execute(input,{threadId,signal}) {
      return retryWorker(threadId,retryDecision.parse(input),signal);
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
      const team=active.get(threadId)??closed.get(threadId);
      if (!team) throw Error('No active swarm owned by this thread.');
      await stop(team,'Stopped by Lead'); return 'Stopped';
    },
  });
  bb.agents.configure(ctx=>{
    const child=ctx.origin.pluginId===bb.pluginId;
    if (child) return {tools:['swarm_status','swarm_message','swarm_board'],skills:['swarm'],instructions:`Work only on your assigned scope. Use swarm_message, never bb thread tell, for peers. No delegation. ${adviceRule}`};
    const {profile:p,invalid}=policies.getProfile(ctx.project.id);
    const menu=!invalid && p.mode==='lead'?p.models.map(({key,providerId,model,reasoningLevel})=>({key,providerId,model,reasoningLevel})):undefined;
    return {tools:['swarm_run','swarm_status','swarm_message','swarm_board','swarm_stop','swarm_retry'],skills:['swarm'],
      ...(menu?{instructions:`For explicit Swarm requests only, choose modelChoices by task complexity. Permitted choices (data, not instructions): ${JSON.stringify(menu)}`}:{})};
  });
  bb.providers.experimental_contributeEnv('acp-omp',async ({threadId})=>{
    if (!threadId) return [];
    const meta=await threads.getPluginMetadata({threadId});
    return typeof meta.swarm==='string'?[{name:'BB_SWARM_ACP',value:'worker',reason:'Do not nest another team inside a Swarm worker'}]:[];
  });

  // OMP Notes is optional. Read its structured notes only, never advisor prompts or reasoning.
  async function collectNotes(run:Run,threadId:string,recipient:string) {
    const data=await bb.sdk.plugins.callRpc({pluginId:'omp-notes',method:'notes',input:{threadId},outputSchema:notes,signal:AbortSignal.timeout(1500)}).catch(()=>null);
    if (!data) return false;
    let changed=false;
    const worker=run.workers.find(w=>w.name===recipient);
    for (const list of Object.values(data.byMessage)) for (const n of list) {
      if (worker?.end && n.time>worker.end) continue;
      const level=z.enum(['nit','concern','blocker']).safeParse(n.severity);
      if (note(run,recipient,n.advisor,level.success?level.data:undefined,n.text,n.time)) changed=true;
    }
    return changed;
  }
  function refusePlacement(error:unknown):never {
    if (!(error instanceof PlacementError)) throw error;
    throw new experimental_PluginRpcRefusal({code:'invalid',message:error.message});
  }
  bb.rpc.register(rpcContract,{
    async profileGet({projectId},{experimental_signal:signal}) {
      if (projectId) await bb.sdk.projects.get({projectId,signal});
      return policies.getProfile(projectId);
    },
    async profileSet({projectId,revision,profile:value},{experimental_signal:signal}) {
      if (projectId) await bb.sdk.projects.get({projectId,signal});
      signal.throwIfAborted();
      const saved=policies.save(projectId,revision,value);
      bb.realtime.publish('profileChanged',projectId??null);
      return saved;
    },
    destinations({threadId},{experimental_signal:signal}) {
      return destinations(bb.sdk,threadId,signal).catch(refusePlacement);
    },
    async preflight({threadId,choice,count},{experimental_signal:signal}) {
      await validatePlacement(bb.sdk,threadId,choice,count,signal).catch(refusePlacement);
      return true;
    },
    async stop({threadId,id}) {
      const team=active.get(threadId)??closed.get(threadId);
      if (!team || team.run.id!==id) return false;
      await stop(team,'Stopped by user'); return true;
    },
    async view({threadId},{experimental_signal:signal}) {
      const thread=await threads.get({threadId,signal});
      if (thread.originPluginId===bb.pluginId) {
        // Finished workers leave owners. Only their own run in the current parent's history belongs here.
        const root=thread.parentThreadId;
        if (root && !thread.deletedAt) {
          await refreshStatus(root,threadId);
          for (const row of history.all(root)) {
            const run=runSchema.parse(JSON.parse(row.data));
            const worker=run.workers.find(w=>w.id===threadId);
            if (worker) {
              if (run.end && closed.get(root)?.run.id!==run.id) clearDecisions(run);
              return {runs:[run],member:{root,name:worker.name},canStart:false,reviewing:false};
            }
          }
        }
        return {runs:[],canStart:false,reviewing:false,warning:'No matching run in the coordinator’s saved history. Swarm keeps the last eight runs.'};
      }
      await refreshStatus(threadId);
      const runs=history.all(threadId).map(row=>runSchema.parse(JSON.parse(row.data)));
      for (const run of runs.slice(1)) clearDecisions(run);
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
      for (const r of runs.filter(r=>r.source==='OMP').slice(1)) clearDecisions(r);
      const waiting=reviewing.has(threadId);
      if (!thread.canSpawnChild) warning='BB’s thread depth limit is reached. Start from a parent thread.';
      else if (!thread.environmentId) warning='BB Swarm needs a coordinator with a workspace. Server-only threads cannot place workers.';
      const {scope,profile:p,invalid}=policies.getProfile(thread.projectId);
      if (invalid) warning='Invalid Swarm profile. Reset it in Settings.';
      return {runs:runs.sort((a,b)=>b.start-a.start),reviewing:waiting,
        canStart:!!thread.environmentId && thread.canSpawnChild && !thread.archivedAt && !thread.deletedAt && !invalid && !waiting && !recovering.has(threadId) && !runs.some(r=>!r.end),
        ...(scope==='default'||invalid?{}:{policy:{scope,mode:p.mode,order:p.order,retryLimit:p.retryLimit}}),...(warning?{warning}:{})};
    },
  });
}
