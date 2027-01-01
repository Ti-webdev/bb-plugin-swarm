import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {definePluginApp, experimental_useThread, Markdown, useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc, useSdk} from '@get-bb/plugin-sdk/app';
import type {PanelData,rpcContract} from './server';
import {PlacementForm} from './PlacementForm';
import {ModelSettings} from './ModelSettings';
import {modeLabels} from './policy';
import {distribute,PlacementError,type Target} from './placement';
import {Button} from './components/ui/button';
import {Input} from './components/ui/input';
import {interactionMap,mapViewBox,nodeHeight,nodeWidth} from './lib/interaction-map';
import {activityText,coordinator,isLive,lead,modes,oneLine,stats,runStatus,workerStatus,timeline,type Run,type Activity} from './swarm';

const strategyHelp={
  auto:'Lead chooses the smallest useful team, or works alone for tightly coupled tasks.',
  solo:'Keep all work in this thread. No extra workers.',
  parallel:'Split independent scopes. Lead integrates once the workers return.',
  handoff:'One worker at a time. Each receives the previous report.',
  board:'Share findings asynchronously. Only actual reads count as interactions.',
  debate:'Independent read-only positions. A separate Judge tests the claims without a majority vote.',
};
// The thread panel doesn't provide the --chart-* tokens used by inline visualizations.
const edges:Record<string,{stroke:string;strokeDasharray?:string}>={
  assign:{stroke:'var(--muted-foreground, currentColor)',strokeDasharray:'3 4'},
  message:{stroke:'var(--timeline-accent, light-dark(#1769aa, #76bdff))'},
  handoff:{stroke:'var(--pr-merged, light-dark(#7642be, #c3a2ff))',strokeDasharray:'8 4'},
  board:{stroke:'var(--success-foreground, light-dark(#157449, #57d99b))',strokeDasharray:'9 3 1 3'},
  advice:{stroke:'var(--warning-text, light-dark(#a94a0b, #ffac61))'},
};
const colors:Record<string,string>={running:edges.message.stroke,completed:'var(--success)',failed:'var(--destructive-text)',waiting:edges.advice.stroke,starting:edges.handoff.stroke,retrying:edges.handoff.stroke,queued:edges.advice.stroke};
const clock=(at:number)=>new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const fmt=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});

function Launch({threadId,onStart,policy}:{threadId:string;onStart:()=>void;policy?:PanelData['policy']}) {
  const sdk=useSdk();
  const navigate=useBbNavigate();
  const [mode,setMode]=useState<keyof typeof strategyHelp>('auto');
  const [goal,setGoal]=useState('');
  const [board,setBoard]=useState(false);
  const [verify,setVerify]=useState(false);
  const [reviewPlacement,setReviewPlacement]=useState(false);
  const [budget,setBudget]=useState('');
  const [pending,setPending]=useState(false);
  const [notice,setNotice]=useState('');
  return <form className="grid min-w-0 gap-3" onSubmit={async e=>{
    e.preventDefault();
    if (!goal.trim()||pending) return;
    setPending(true); setNotice('');
    try {
      const team=mode!=='debate'&&mode!=='solo';
      const prompt=coordinator(goal.trim(),mode,team&&(mode==='board'||board),team&&verify,mode!=='solo'&&budget?Number(budget):undefined,'BB',reviewPlacement);
      const result=await sdk.threads.send({threadId,mode:'queue-if-active',input:[{type:'text',text:prompt,mentions:[]}]});
      setGoal(''); setReviewPlacement(false); setNotice(result.delivery==='queued'?'Queued in this thread.':'Brief sent to Lead.'); onStart();
    } catch(err) { setNotice(String(err)); } finally { setPending(false); }
  }}>
    <label className="grid gap-1.5 font-medium">What should this team deliver?
      <textarea className="min-h-24 w-full resize-y rounded-md border border-input bg-background p-3 text-sm font-normal" maxLength={3000} required value={goal} onChange={e=>setGoal(e.target.value)} placeholder="Describe the outcome, boundaries and how to verify it…" />
    </label>
    <div className="flex flex-wrap gap-1" role="group" aria-label="Strategy">{(['auto',...modes,'solo'] as const).map(m=>
      <Button type="button" key={m} size="sm" variant={m===mode?'default':'outline'} aria-pressed={m===mode} onClick={()=>setMode(m)} className="capitalize">{m}</Button>)}</div>
    <p className="text-xs text-muted-foreground">{strategyHelp[mode]}</p>
    {mode!=='solo'&&<>
      {mode!=='debate'&&<div className="flex flex-wrap gap-3 text-xs">
        {mode!=='board'&&<label className="flex items-center gap-1.5"><input type="checkbox" checked={board} onChange={e=>setBoard(e.target.checked)}/>Shared board</label>}
        <label className="flex items-center gap-1.5"><input type="checkbox" checked={verify} onChange={e=>setVerify(e.target.checked)}/>Independent check</label>
      </div>}
      <label className="grid gap-1 text-xs">Worker token budget · optional
        <Input type="number" min={1000} max={10000000} step={1} placeholder="No stage limit" value={budget} onChange={e=>setBudget(e.target.value)}/>
      </label>
      <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={reviewPlacement} onChange={e=>setReviewPlacement(e.target.checked)}/>Review assignments before launch</label>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <strong>{modeLabels[policy?.mode??'inherit']}</strong> · {policy?.scope??'default'}
        {policy&&policy.mode!=='inherit'&&<span>{policy.order==='quota'?'Most quota left':'Round robin'}</span>}
        <span>Retries: {policy?.retryLimit??'Lead decides'}</span>
        <Button type="button" size="sm" variant="outline" onClick={()=>navigate.experimental_toSettings()}>Settings</Button>
      </div>
      <p className="text-xs text-muted-foreground">{reviewPlacement?'Overrides saved model rules for this run. Review machines, models and permissions before workers start.':'Starts automatically in this folder with Lead’s permissions. Workers share edits and incur usage.'} The token budget gates later stages and retries.</p>
    </>}
    <Button type="submit" disabled={pending||!goal.trim()}>{mode==='solo'?'Send to thread':'Send brief to Lead'}</Button>
    {notice&&<p role="status" className="text-xs">{notice}</p>}
  </form>;
}

function MapView({run,focus,select}:{run:Run;focus:string;select:(name:string)=>void}) {
  const uid=useId().replace(/[^a-z0-9]/gi,'');
  const {nodes,points,arrows,counts}=interactionMap(run,focus);
  return <div className="rounded-lg border bg-card p-2">
    <svg viewBox={mapViewBox} className="mx-auto block w-full max-w-lg" aria-label="Swarm interaction map" role="group">
      <defs>{Object.entries(edges).map(([kind,{stroke}])=>
        <marker key={kind} id={uid+kind} markerUnits="userSpaceOnUse" markerWidth="12" markerHeight="12" refX="11" refY="6" orient="auto">
          <path d="M1 1L11 6L1 11L3 6Z" fill={stroke} stroke="var(--card)" strokeLinejoin="round"/>
        </marker>)}</defs>
      {arrows.map(({key,a,b,kind,type,count,pinned,p,x,y,tipX,tipY})=>{
        const path=`M${p.x} ${p.y} Q${x} ${y} ${tipX} ${tipY}`;
        const width=kind==='assign'?1.7:Math.min(3.6,2+Math.log2(count)*0.55);
        return <g key={key} opacity={pinned?1:0.12} fill="none" strokeLinecap="round">
          <title>{a} → {b} · {kind} × {count}</title>
          {pinned&&<path d={path} stroke="var(--card)" strokeWidth={width+2.5}/>}
          <path d={path} {...edges[type]} strokeWidth={width} markerEnd={`url(#${uid+type})`}/>
        </g>;
      })}
      <g textAnchor="middle" stroke="var(--card)" strokeWidth="5" paintOrder="stroke" fontSize="13" fontWeight="600" pointerEvents="none">
        {counts.map(({key,type,x,y,count})=><text key={key} x={x} y={y+4} fill={edges[type].stroke}>{count}</text>)}
      </g>
      {nodes.map(n=>{
        const {x,y}=points.get(n)!;
        const selected=focus===n, worker=run.workers.find(w=>w.name===n);
        const title=worker?`${n} · ${workerStatus(worker)}`:n;
        return <g key={n} role="button" aria-label={title} aria-pressed={selected} tabIndex={0} style={{cursor:'pointer'}} transform={`translate(${x} ${y})`} onClick={()=>select(n)} onKeyDown={e=>{if (e.key==='Enter'||e.key===' ') {e.preventDefault();select(n);}}}>
          <title>{title}</title><rect x={-nodeWidth/2} y={-nodeHeight/2} width={nodeWidth} height={nodeHeight} rx="9" fill={selected||n===lead?'var(--foreground)':'var(--background)'} stroke={selected?edges.message.stroke:colors[worker?.state??'']??'var(--border)'} strokeWidth={selected?2.5:1.4}/>
          <text textAnchor="middle" y="4" fontSize="11" fontWeight="500" fill={selected||n===lead?'var(--background)':'var(--foreground)'}>{oneLine(n,10)}</text>
        </g>;
      })}
    </svg>
    <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 pb-1 text-xs text-muted-foreground">
      {Object.entries(edges).map(([kind,style])=><span key={kind} className="inline-flex items-center gap-1">
        <svg width="30" height="8" aria-hidden="true"><path d="M1 4H29" {...style} strokeWidth="2.2" strokeLinecap="round"/></svg>{kind}
      </span>)}
    </div>
  </div>;
}

function Dashboard({run,member}:{run:Run;member?:string}) {
  const navigate=useBbNavigate();
  const [focus,setFocus]=useState('');
  const [filter,setFilter]=useState('all');
  const s=stats(run);
  const total=s.workers.length,done=s.workers.filter(w=>w.state==='completed').length;
  const events=timeline(run).reverse().filter(e=>(!focus||e.from===focus||e.to===focus||focus==='Advisors'&&e.kind==='advice') &&
    (filter==='all'||e.kind===filter||filter==='board'&&['post','read'].includes(e.kind)));
  let targets:Target[]=[];
  if (run.placement) {
    try {targets=distribute(run.placement,total);}
    catch(err) {if (!(err instanceof PlacementError)) throw err;}
  }
  const hasOMP=!run.placement||run.placement.lead.providerId==='acp-omp'||targets.some(t=>t.providerId==='acp-omp');
  const metrics=[['Completed',`${done}/${total}`],['Peer messages',s.peer],['Via Lead',s.messages-s.peer],['Handoffs',s.handoffs],['Posts / reads',`${s.posts} / ${s.reads}`],['OMP notes',hasOMP?s.advice:'N/A']];
  const known=s.workers.filter(w=>w.tokens!==undefined).length;
  const pick=(n:string)=>{setFocus(n===focus?'':n);setFilter('all');};
  return <section className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <strong className="text-foreground">{run.source} · {runStatus(run)}</strong>{run.strategy}{run.board&&run.strategy!=='board'?' + board':''}{run.verify&&run.strategy!=='debate'?' + check':''}
      <span className="ml-auto tabular-nums">{clock(run.start)} · {Math.round(((run.end??Date.now())-run.start)/1000)}s</span>
    </div>
    <Markdown content={run.goal} className="@container min-w-0 [overflow-wrap:anywhere]"/>
    {run.stop&&<Markdown content={run.stop} className="@container min-w-0 rounded-md border p-2 text-destructive-text [overflow-wrap:anywhere]"/>}
    <div className="grid grid-cols-3 gap-px overflow-hidden rounded-md border bg-border">{metrics.map(([label,value])=><div className="bg-card p-2" key={label}><div className="text-base font-medium tabular-nums">{value}</div><div className="text-xs text-muted-foreground">{label}</div></div>)}</div>
    <MapView run={run} focus={focus} select={pick}/>
    {s.routes.length>0&&<div className="flex flex-wrap gap-1.5">{s.routes.map(r=><span key={`${r.from}:${r.to}`} className="rounded bg-muted px-2 py-1 text-xs tabular-nums">{r.from} → {r.to} · {r.count}</span>)}</div>}
    <div className="flex flex-wrap justify-between gap-2 text-xs text-muted-foreground">
      <span>{known?fmt.format(s.tokens):'–'}{run.tokenBudget?` / ${fmt.format(run.tokenBudget)}`:''} worker tokens · {known}/{total} reporting</span>
      {s.queued>0&&<span>{s.queued} queued</span>}{s.blockers>0&&<span style={{color:'var(--warning-text)'}}>{s.blockers} blocker {s.blockers===1?'note':'notes'}</span>}
    </div>
    <div className="flex flex-wrap gap-2 text-xs text-muted-foreground" aria-live="polite">
      {run.selection&&run.selection.scope!=='manual'?<span>{run.selection.scope} · {modeLabels[run.selection.mode]}</span>:run.placement&&<span>Placement · {run.placement.mode}</span>}
      {run.placement&&!targets.length&&<span>Incomplete saved assignments</span>}
      {!hasOMP&&<span>No OMP advisors on these providers</span>}
      {run.retryLimit!==undefined&&<span>Retries: {run.retryLimit??'Lead decides'}</span>}
      {run.workers.filter(w=>w.retryable||w.state==='retrying'||w.state==='queued'||w.state==='waiting'||w.statusUnverified).map(w=><span key={w.name}>{w.name} · {workerStatus(w)}</span>)}
    </div>
    <div className="min-w-0 divide-y rounded-md border [overflow-wrap:anywhere]">{s.workers.map((w,i)=><details key={w.name} className="p-2 text-xs">
      <summary className="cursor-pointer"><span className="ml-1 font-medium">{w.stage} · {w.name}{w.role&&` · ${w.role}`}</span> <span style={{color:colors[w.state]}}>{workerStatus(w)}</span><span className="float-right tabular-nums">↑{w.sent} ↓{w.received}</span>
        {w.name===member&&<span className="ml-2 rounded bg-muted px-1.5 py-0.5">This thread</span>}
        {(w.selection||targets[i])&&<span className="mt-1 block text-muted-foreground">Planned: {targets[i]?.hostName&&`${targets[i].hostName} · `}{w.selection?.providerId??targets[i]?.providerId} / {w.selection?.model??targets[i]?.model} · {w.selection?.reasoningLevel??targets[i]?.reasoningLevel}
          {w.selection&&` · ${w.selection.reason} · ${w.selection.remaining===null?'Quota unknown':`${Math.round(w.selection.remaining)}% left at launch`}`}</span>}
        {(w.actual||w.model)&&<span className="mt-1 block text-muted-foreground">Observed: {w.actual&&`${w.actual.hostName??w.actual.hostId??'Machine unverified'} · ${w.actual.providerId} / `}{w.model??'model unverified'}{w.nativeEffort&&` · ${w.nativeEffort}`}{w.nativeFallback?' · Provider fallback':''}</span>}
      </summary>
      <div className="mt-2 grid min-w-0 gap-2 [overflow-wrap:anywhere]">
        {w.actual&&<p>{[w.actual.path,w.actual.reasoningLevel,w.actual.serviceTier,w.actual.permission&&`Requested access: ${w.actual.permission}`].filter(Boolean).join(' · ')}</p>}
        <Markdown content={w.task} className="@container min-w-0"/>
        <p className="text-muted-foreground">{[w.model,w.tokens!==undefined?`${w.tokens} tokens`:null,w.tools!==undefined?`${w.tools} tools`:null,w.advised?'Advisor active':null,w.start?`${Math.round(((w.end??Date.now())-w.start)/1000)}s`:null].filter(Boolean).join(' · ')}</p>
        {w.result&&<Markdown content={w.result} className="@container min-w-0 border-l-2 pl-2"/>}
        <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={()=>pick(w.name)}>Filter activity</Button>
          {w.id&&w.name!==member&&(run.source==='BB'?<Button size="sm" variant="secondary" onClick={()=>navigate.toThread(w.id!)}>Open thread</Button>:<code>agent://{w.id}</code>)}
        </div>
      </div>
    </details>)}</div>
    <div className="flex flex-wrap items-center gap-1 text-xs"><strong>Activity · {events.length}</strong>
      {focus&&<Button size="sm" variant="outline" onClick={()=>pick(focus)}>{focus} ×</Button>}
      <select aria-label="Activity type" className="ml-auto rounded border bg-background p-1.5" value={filter} onChange={e=>setFilter(e.target.value)}>{['all','message','board','handoff','advice','result','error','retry'].map(f=><option key={f}>{f}</option>)}</select>
    </div>
    <ol className="grid min-w-0 gap-3 text-xs">{events.map((e:Activity,i)=><li key={`${e.at}-${events.length-i}`} className="min-w-0 border-l-2 pl-2 [overflow-wrap:anywhere]" style={{borderColor:e.kind==='advice'?'var(--warning-text)':undefined}}>
      <div className="flex flex-wrap gap-x-2"><strong>{e.from} → {e.to}</strong><span>{e.queue?'queued':e.severity??e.kind}{e.attempt&&` · Attempt ${e.attempt}`}</span><time className="ml-auto tabular-nums text-muted-foreground">{clock(e.at)}</time></div>
      {e.kind==='read'?<p className="mt-1 text-muted-foreground">Read through post #{e.text}</p>
        :<Markdown content={activityText(e,run.workers)} className="@container mt-1 min-w-0"/>}
    </li>)}</ol>
    {!events.length&&<p className="text-xs text-muted-foreground">No matching activity.</p>}
  </section>;
}

function Panel({threadId}:{threadId:string}) {
  const rpc=useRpc<typeof rpcContract>();
  const connection=useRealtimeConnectionState();
  const {thread}=experimental_useThread(threadId);
  const navigate=useBbNavigate();
  const [data,setData]=useState<PanelData>();
  const member=data?.member;
  const [chosen,setChosen]=useState('');
  const [error,setError]=useState('');
  const [confirm,setConfirm]=useState('');
  const seq=useRef(0);
  const refresh=useCallback(()=>{
    const n=++seq.current;
    rpc.call('view',{threadId}).then(v=>{if (seq.current===n) {setData(v);setError('');}},err=>{if(seq.current===n)setError(String(err));});
  },[rpc,threadId]);
  useEffect(()=>{refresh();return ()=>{seq.current++;};},[connection,refresh,thread?.status,thread?.parentThreadId]);
  const root=member?.root??(thread?.originPluginId==='swarm'?thread.parentThreadId:null);
  useRealtime('changed',id=>{if(id===threadId || id===root) refresh();});
  useRealtime('profileChanged',id=>{if(!member && (id===null || !thread || id===thread.projectId)) refresh();});
  const live=data?.runs.some(r=>!r.end);
  useEffect(()=>{
    if (!live && !(thread?.providerId==='acp-omp'&&thread.status==='active')) return;
    const timer=setInterval(()=>{if (document.visibilityState==='visible') refresh();},5000);
    return ()=>clearInterval(timer);
  },[live,thread?.providerId,thread?.status,refresh]);
  const run=data?.runs.find(r=>r.id===chosen)??data?.runs[0];
  return <div className="grid min-w-0 gap-4 pb-4 text-sm">
    <div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold">Swarm</h2>
      {data&&data.runs.length>1&&<select aria-label="Run history" className="min-w-0 max-w-full flex-1 rounded-md border bg-background p-1.5 text-xs" value={run?.id} onChange={e=>{setChosen(e.target.value);setConfirm('');}}>{data.runs.map(r=><option key={r.id} value={r.id}>{r.source} · {r.strategy} · {new Date(r.start).toLocaleString()}</option>)}</select>}
      <Button variant="ghost" size="sm" className="ml-auto" onClick={refresh}>Refresh</Button>
    </div>
    {(error||data?.warning)&&<p role="alert" className="text-xs text-destructive-text">{error||data?.warning}</p>}
    {!data&&!error&&<p>Loading team…</p>}
    {member&&<div className="flex flex-wrap items-center gap-2 text-xs">
      <span>Member · <strong>{member.name}</strong></span>
      <Button className="ml-auto" size="sm" variant="outline" onClick={()=>navigate.toThread(member.root)}>Open Lead</Button>
    </div>}
    {run&&!member&&(!run.end||run.source==='BB'&&!run.stop&&run.workers.some(w=>w.failureId&&w.state==='failed'))&&(run.source==='BB'?<div className="flex items-center gap-2 text-xs">
      <span>{run.workers.filter(isLive).length} active</span>
      <Button className="ml-auto" size="sm" variant={confirm===run.id?'destructive':'outline'} onClick={async()=>{
        if(confirm!==run.id) return setConfirm(run.id);
        try {await rpc.call('stop',{threadId,id:run.id}); refresh();} catch(err){setError(String(err));} finally {setConfirm('');}
      }}>{confirm===run.id?'Stop all workers':'Stop swarm'}</Button>
      {confirm&&<Button size="sm" variant="ghost" onClick={()=>setConfirm('')}>Cancel</Button>}
    </div>:<p className="text-xs text-muted-foreground">Control this native run with /swarm status or /swarm stop in OMP.</p>)}
    {data?.canStart&&(run?<details><summary className="mb-2 cursor-pointer font-medium">New swarm</summary><Launch threadId={threadId} policy={data.policy} onStart={()=>setChosen('')}/></details>:<Launch threadId={threadId} policy={data.policy} onStart={refresh}/>)}
    {run&&<Dashboard key={run.id} run={run} member={member?.name}/>}
    {data?.reviewing&&<p role="status">Review assignments in the thread composer. No workers have started.</p>}
    {data&&!run&&!data.canStart&&!data.reviewing&&!data.warning&&<p className="text-muted-foreground">Start a team in a coordinator thread with a workspace.</p>}
  </div>;
}
export default definePluginApp(app=>{
  app.slots.settingsSection({id:'routing',title:'Worker models and retries',component:ModelSettings});
  app.slots.pendingInteraction({id:'placement',component:props=><PlacementForm key={props.interaction.id} {...props}/>});
  app.slots.experimental_tab({context:{kind:'thread'},availability:'fixed',id:'swarm',title:'Swarm',icon:'Workflow',component:({threadId})=><Panel key={threadId} threadId={threadId}/>});
});
