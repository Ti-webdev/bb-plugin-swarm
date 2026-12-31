import {useCallback, useEffect, useId, useRef, useState} from 'react';
import {definePluginApp, experimental_useThread, Markdown, useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc, useSdk} from '@get-bb/plugin-sdk/app';
import type {PanelData,rpcContract} from './server';
import {PlacementForm} from './PlacementForm';
import {distribute,PlacementError,type Target} from './placement';
import {Button} from './components/ui/button';
import {Input} from './components/ui/input';
import {activityText,coordinator,isLive,lead,modes,oneLine,stats,type Run,type Activity} from './swarm';

const strategyHelp={
  auto:'Lead chooses the smallest useful team, or works alone for tightly coupled tasks.',
  solo:'Keep all work in this thread. No extra workers.',
  parallel:'Split independent scopes. Lead integrates once the workers return.',
  handoff:'One worker at a time. Each receives the previous report.',
  board:'Share findings asynchronously. Only actual reads count as interactions.',
  debate:'Independent read-only positions. A separate Judge tests the claims without a majority vote.',
};
const colors:Record<string,string>={running:'var(--timeline-accent)',completed:'var(--success)',failed:'var(--destructive-text)',waiting:'var(--warning-text)',starting:'var(--pr-merged)'};
const clock=(at:number)=>new Date(at).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});
const fmt=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1});

function Launch({threadId,onStart}:{threadId:string;onStart:()=>void}) {
  const sdk=useSdk();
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
      <p className="text-xs text-muted-foreground">{reviewPlacement?'Choose machines, models and permissions in the thread before workers start.':'Workers start automatically with this thread’s machine, folder, model and permissions. They share edits and incur usage.'} The token budget only gates later stages.</p>
    </>}
    <Button type="submit" disabled={pending||!goal.trim()}>{mode==='solo'?'Send to thread':'Send brief to Lead'}</Button>
    {notice&&<p role="status" className="text-xs">{notice}</p>}
  </form>;
}

function MapView({run,focus,select}:{run:Run;focus:string;select:(name:string)=>void}) {
  const uid=useId().replace(/[^a-z0-9]/gi,'');
  const nodes=[lead,...run.workers.map(w=>w.name),...(run.board?['Board']:[]),...(run.events.some(e=>e.kind==='advice')?['Advisors']:[])];
  const links=new Map<string,{a:string;b:string;kind:string;count:number}>();
  const points=new Map(nodes.map((n,i)=>{
    const angle=i*2*Math.PI/nodes.length-Math.PI/2;
    return [n,{x:185+130*Math.cos(angle),y:146+119*Math.sin(angle)}];
  }));
  for (const e of run.events) {
    if (e.queue || e.kind==='error'||e.kind==='result') continue;
    const a=e.kind==='advice'?'Advisors':e.from,b=e.to;
    if (!points.has(a)||!points.has(b)||a===b) continue;
    const k=`${a}:${b}:${e.kind}`;
    const old=links.get(k);
    if (old) old.count++; else links.set(k,{a,b,kind:e.kind,count:1});
  }
  const palette:Record<string,string>={assign:'var(--muted-foreground)',message:'var(--timeline-accent)',handoff:'var(--pr-merged)',read:'var(--success)',post:'var(--success)',advice:'var(--warning-text)'};
  return <div className="rounded-lg border bg-card p-2">
    <svg viewBox="0 0 370 292" className="mx-auto block w-full max-w-lg" aria-label="Swarm interaction map" role="group">
      <defs>{Object.entries(palette).map(([kind,color])=><marker key={kind} id={uid+kind} markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path fill={color} d="M0 0L8 4L0 8Z"/></marker>)}</defs>
      {[...links].sort(([,a],[,b])=>Number(b.kind==='assign')-Number(a.kind==='assign')).map(([key,{a,b,kind,count}])=>{
        const p=points.get(a)!,q=points.get(b)!;
        const dx=q.x-p.x,dy=q.y-p.y,len=Math.hypot(dx,dy);
        const offset=kind==='assign'?0:kind==='handoff'?-15:22;
        const x=(p.x+q.x)/2-dy/len*offset,y=(p.y+q.y)/2+dx/len*offset;
        const scale=1/Math.max(Math.abs(q.x-x)/39,Math.abs(q.y-y)/16);
        const pinned=!focus||focus===a||focus===b;
        return <g key={key} opacity={pinned?(kind==='assign'?0.75:1):0.1}>
          <title>{a} → {b} · {kind} × {count}</title>
          <path d={`M${p.x} ${p.y} Q${x} ${y} ${q.x-(q.x-x)*scale} ${q.y-(q.y-y)*scale}`} stroke={palette[kind]} strokeWidth={kind==='assign'?1:Math.min(5,1.5+Math.log2(count))} strokeDasharray={kind==='assign'?'3 4':kind==='handoff'?'6 3':undefined} markerEnd={`url(#${uid+kind})`} fill="none"/>
          {count>1&&<text x={(x+(p.x+q.x)/2)/2} y={(y+(p.y+q.y)/2)/2+4} textAnchor="middle" stroke="var(--card)" strokeWidth="6" paintOrder="stroke" fontSize="13" fontWeight="600" fill="currentColor">{count}</text>}
        </g>;
      })}
      {nodes.map(n=>{
        const {x,y}=points.get(n)!;
        const selected=focus===n, state=run.workers.find(w=>w.name===n)?.state;
        return <g key={n} role="button" aria-label={n} aria-pressed={selected} tabIndex={0} style={{cursor:'pointer'}} transform={`translate(${x} ${y})`} onClick={()=>select(n)} onKeyDown={e=>{if (e.key==='Enter'||e.key===' ') {e.preventDefault();select(n);}}}>
          <title>{n} {state}</title><rect x="-37" y="-14" width="74" height="28" rx="9" fill={selected||n===lead?'var(--foreground)':'var(--background)'} stroke={selected?palette.message:colors[state??'']??'var(--border)'} strokeWidth={selected?2.5:1.4}/>
          <text textAnchor="middle" y="4" fontSize="11" fontWeight="500" fill={selected||n===lead?'var(--background)':'var(--foreground)'}>{oneLine(n,10)}</text>
        </g>;
      })}
    </svg>
    <div className="flex flex-wrap justify-center gap-x-3 gap-y-1 pb-1 text-xs text-muted-foreground">{['assign','message','handoff','post','advice'].map(k=><span key={k}><span style={{color:palette[k]}}>{k==='assign'?'┄':k==='handoff'?'┅':'━'}</span> {k==='post'?'board':k}</span>)}</div>
  </div>;
}

function Dashboard({run,member}:{run:Run;member?:string}) {
  const navigate=useBbNavigate();
  const [focus,setFocus]=useState('');
  const [filter,setFilter]=useState('all');
  const s=stats(run);
  const total=s.workers.length,done=s.workers.filter(w=>w.state==='completed').length;
  const events=run.events.filter(e=>(!focus||e.from===focus||e.to===focus||focus==='Advisors'&&e.kind==='advice') &&
    (filter==='all'||e.kind===filter||filter==='board'&&['post','read'].includes(e.kind))).sort((a,b)=>b.at-a.at);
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
      <strong className="text-foreground">{run.source}</strong>{run.strategy}{run.board&&run.strategy!=='board'?' + board':''}{run.verify&&run.strategy!=='debate'?' + check':''}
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
    {run.placement&&<p className="text-xs text-muted-foreground">Placement · {run.placement.mode}{!targets.length?' · Incomplete saved assignments':!hasOMP?' · No OMP advisors on these providers':''}</p>}
    <div className="min-w-0 divide-y rounded-md border [overflow-wrap:anywhere]">{s.workers.map((w,i)=><details key={w.name} className="p-2 text-xs">
      <summary className="cursor-pointer"><span className="ml-1 font-medium">{w.stage} · {w.name}</span> <span style={{color:colors[w.state]}}>{w.state}</span><span className="float-right tabular-nums">↑{w.sent} ↓{w.received}</span>
        {w.name===member&&<span className="ml-2 rounded bg-muted px-1.5 py-0.5">This thread</span>}
        {w.actual?<span className="mt-1 block text-muted-foreground">{w.actual.hostName??w.actual.hostId??'Machine unverified'} · {w.actual.providerId} / {w.model??'model unverified'}</span>
          :targets[i]&&<span className="mt-1 block text-muted-foreground">Planned: {targets[i].hostName} · {targets[i].providerId} / {targets[i].model}</span>}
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
      <select aria-label="Activity type" className="ml-auto rounded border bg-background p-1.5" value={filter} onChange={e=>setFilter(e.target.value)}>{['all','message','board','handoff','advice','result','error'].map(f=><option key={f}>{f}</option>)}</select>
    </div>
    <ol className="grid min-w-0 gap-3 text-xs">{events.map((e:Activity,i)=><li key={`${e.at}-${events.length-i}`} className="min-w-0 border-l-2 pl-2 [overflow-wrap:anywhere]" style={{borderColor:e.kind==='advice'?'var(--warning-text)':undefined}}>
      <div className="flex flex-wrap gap-x-2"><strong>{e.from} → {e.to}</strong><span>{e.queue?'queued':e.severity??e.kind}</span><time className="ml-auto tabular-nums text-muted-foreground">{clock(e.at)}</time></div>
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
  useRealtime('changed',id=>{if(id===threadId || (id===root&&!data?.runs[0]?.end)) refresh();});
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
    {run&&!run.end&&!member&&(run.source==='BB'?<div className="flex items-center gap-2 text-xs">
      <span>{run.workers.filter(isLive).length} active</span>
      <Button className="ml-auto" size="sm" variant={confirm===run.id?'destructive':'outline'} onClick={async()=>{
        if(confirm!==run.id) return setConfirm(run.id);
        try {await rpc.call('stop',{threadId,id:run.id}); refresh();} catch(err){setError(String(err));} finally {setConfirm('');}
      }}>{confirm===run.id?'Stop all workers':'Stop swarm'}</Button>
      {confirm&&<Button size="sm" variant="ghost" onClick={()=>setConfirm('')}>Cancel</Button>}
    </div>:<p className="text-xs text-muted-foreground">Control this native run with /swarm status or /swarm stop in OMP.</p>)}
    {data?.canStart&&(run?<details><summary className="mb-2 cursor-pointer font-medium">New swarm</summary><Launch threadId={threadId} onStart={()=>setChosen('')}/></details>:<Launch threadId={threadId} onStart={refresh}/>)}
    {run&&<Dashboard key={run.id} run={run} member={member?.name}/>}
    {data?.reviewing&&<p role="status">Review assignments in the thread composer. No workers have started.</p>}
    {data&&!run&&!data.canStart&&!data.reviewing&&!data.warning&&<p className="text-muted-foreground">Start a team in a coordinator thread with a workspace.</p>}
  </div>;
}
export default definePluginApp(app=>{
  app.slots.pendingInteraction({id:'placement',component:props=><PlacementForm key={props.interaction.id} {...props}/>});
  app.slots.experimental_tab({context:{kind:'thread'},availability:'fixed',id:'swarm',title:'Swarm',icon:'Workflow',component:({threadId})=><Panel key={threadId} threadId={threadId}/>});
});
