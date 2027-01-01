import {useEffect,useState} from 'react';
import type {PluginPendingInteractionProps} from '@get-bb/plugin-sdk';
import {experimental_PermissionModePicker as PermissionPicker,experimental_ProviderModelPicker as ModelPicker,Markdown,useRpc} from '@get-bb/plugin-sdk/app';
import {Button} from './components/ui/button';
import {distribute,permissions,review,type Catalog,type Placement,type Target} from './placement';
import type {rpcContract} from './server';

const modeHelp={
  inherit:'Share Lead’s folder and model. Workers see local edits immediately and can overwrite one another.',
  manual:'Choose a workspace and model for each role. Provider choices are fixed when each thread starts.',
  auto:'Workers take turns using only the destinations below, in order. No automatic fallback or cost optimization.',
};
const accessHelp={
  'accept-edits':'Workers can edit the workspace. Commands outside the sandbox may need your approval.',
  auto:'BB reviews permission requests automatically. Workers can edit workspace files.',
  full:'Full access: workers can run commands and change files outside the workspace on their machine.',
};
const labels={lead:'Lead folder',checkout:'Project folder',worktree:'New worktree'};
const selectStyle='w-full min-w-0 rounded-md border bg-background p-1.5 text-xs';

function Destination({places,value,permission,onChange}:{places:Catalog['places'];value:Target;permission:Placement['permission'];onChange:(patch:Partial<Target>)=>void}) {
  const {providerId,model,reasoningLevel,serviceTier}=value;
  const routing=value.environmentId?{kind:'environment' as const,environmentId:value.environmentId}:{kind:'host' as const,hostId:value.hostId};
  return <div className="grid min-w-0 gap-1.5">
    <select aria-label="Machine and workspace" className={selectStyle} value={places.findIndex(p=>p.kind===value.kind&&p.hostId===value.hostId&&p.path===value.path)}
      onChange={e=>onChange(places[Number(e.target.value)])}>
      {places.map((p,i)=><option key={i} value={i}>{p.hostName} · {labels[p.kind]}</option>)}
    </select>
    <span className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{value.kind==='worktree'?'Base: ':''}{value.path}</span>
    <ModelPicker key={value.environmentId??value.hostId} className="max-w-full flex-wrap" value={{providerId,model,reasoningLevel,serviceTier}}
      routing={routing} onChange={next=>onChange({...next,serviceTier:next.serviceTier??'default'})}/>
    <PermissionPicker routing={routing} providerId={providerId} value={value.access??permission} onChange={access=>onChange({access})} align="start"/>
  </div>;
}

export function PlacementForm({interaction,submit,cancel}:PluginPendingInteractionProps) {
  const rpc=useRpc<typeof rpcContract>();
  const {threadId}=interaction;
  const [plan]=useState(()=>review.safeParse(interaction.payload).data);
  const [catalog,setCatalog]=useState<Catalog>();
  const [choice,setChoice]=useState<Placement>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const [validated,setValidated]=useState<Placement>();
  const checked=choice!==undefined&&choice===validated;
  useEffect(()=>{
    if (!plan) return;
    let stale=false;
    setError(''); setCatalog(undefined); setValidated(undefined);
    rpc.call('destinations',{threadId}).then(data=>{
      if (stale) return;
      setCatalog(data);
      setChoice({mode:'inherit',lead:data.lead,permission:data.permission,targets:[]});
    },err=>{if(!stale)setError(err instanceof Error?err.message:String(err));});
    return ()=>{stale=true;};
  },[rpc,threadId,refresh,plan]);
  if (!plan) return <div role="alert">Invalid review data. No workers started. <Button type="button" onClick={()=>void cancel()}>Cancel</Button></div>;
  const count=plan.workers.length;
  const assigned=choice?distribute(choice,count):[];
  const separate=assigned.some(t=>t.kind!=='lead');
  const worktrees=assigned.filter(t=>t.kind==='worktree').length;
  const accessLevels=choice?[...new Set(assigned.map(t=>t.access??choice.permission))]:[];
  const exceedsLead=catalog&&accessLevels.some(p=>permissions.indexOf(p)>permissions.indexOf(catalog.permission));
  const external=assigned.some(t=>t.hostId!==choice?.lead.hostId || t.providerId!==choice.lead.providerId || t.model!==choice.lead.model);
  function update(next:Placement) {
    setChoice(next); setError('');
  }
  async function proceed() {
    if (!choice || busy || exceedsLead) return;
    setBusy(true); setError('');
    try {
      if (checked) await submit(choice);
      else {await rpc.call('preflight',{threadId,choice,count});setValidated(choice);}
    } catch(err) {setValidated(undefined);setError(err instanceof Error?err.message:String(err));} finally {setBusy(false);}
  }
  return <section aria-label="Review swarm assignments" className="flex max-h-[72dvh] min-h-0 min-w-0 flex-col gap-2 p-2 text-sm [overflow-wrap:anywhere]">
    <header><strong>Review {count} workers</strong> · {plan.strategy}{plan.board&&plan.strategy!=='board'?' + board':''}</header>
    <div key={checked?'confirm':'choose'} tabIndex={0} aria-label="Assignments and consequences" className="grid min-h-0 min-w-0 gap-3 overflow-y-auto pr-1">
      <Markdown content={plan.goal} className="@container min-w-0"/>
      {!catalog&&!error&&<p role="status">Loading available machines…</p>}
      {choice&&catalog&&<>
        {!checked&&<fieldset disabled={busy} className="grid min-w-0 gap-2">
          <legend className="mb-1 text-xs font-medium">Placement</legend>
          <div className="flex flex-wrap gap-1">{(['inherit','manual','auto'] as const).map(mode=>
            <Button key={mode} type="button" size="sm" className="capitalize" aria-pressed={choice.mode===mode} variant={choice.mode===mode?'default':'outline'} onClick={()=>{
              if (mode!==choice.mode) update({...choice,mode,targets:mode==='inherit'?[]:mode==='manual'?assigned:[choice.lead]});
            }}>{mode}</Button>)}</div>
          <p className="text-xs text-muted-foreground">{modeHelp[choice.mode]}</p>
          {choice.mode!=='inherit'&&<p className="text-xs text-muted-foreground">After switching machines, check the model again. Only machine-based providers work here. Availability is verified before launch.</p>}
          {catalog.warnings.map(w=><p key={w} className="text-xs">{w}</p>)}
          {choice.targets.map((t,i)=><fieldset key={i} className="grid min-w-0 gap-2 rounded-md border p-2">
            <legend className="px-1 text-xs font-medium">{choice.mode==='auto'?`Destination ${i+1}`:plan.workers[i].name}</legend>
            {choice.mode==='manual'&&<Markdown content={plan.workers[i].task} className="@container min-w-0"/>}
            <Destination places={catalog.places} value={t} permission={choice.permission} onChange={patch=>{
              setChoice(current=>{
                const row=current?.targets[i];
                if (!current || !row || row.hostId!==t.hostId || row.kind!==t.kind) return current;
                const next={...row,...patch};
                if (patch.kind && !patch.environmentId) delete next.environmentId;
                return {...current,targets:current.targets.with(i,next)};
              });
              setError('');
            }}/>
            {choice.mode==='auto'&&choice.targets.length>1&&<Button type="button" size="sm" variant="ghost" onClick={()=>update({...choice,targets:choice.targets.filter((_,j)=>j!==i)})}>Remove destination</Button>}
          </fieldset>)}
          {choice.mode==='auto'&&choice.targets.length<count&&<Button type="button" size="sm" variant="outline" onClick={()=>update({...choice,targets:[...choice.targets,choice.lead]})}>Add destination</Button>}
          {choice.mode==='inherit'&&<div className="flex flex-wrap items-center gap-2 text-xs">Worker permissions
            <PermissionPicker providerId={choice.lead.providerId} routing={{kind:'environment',environmentId:catalog.lead.environmentId!}} value={choice.permission} onChange={permission=>update({...choice,permission})} align="start"/>
          </div>}
        </fieldset>}
        <div className="grid min-w-0 gap-2 text-xs">
          <strong>{checked?'Ready to launch':'Assignment preview'} · {choice.mode}</strong>
          {checked&&<p>Review permissions and costs before starting. BB may adjust reasoning or speed to provider settings.</p>}
          {assigned.map((t,i)=><div key={i} className="min-w-0 border-l-2 pl-2">
            <strong>{plan.workers[i].stage} · {plan.workers[i].name} → {t.hostName}</strong> · {labels[t.kind]}{plan.workers[i].role&&` · ${plan.workers[i].role}`}
            <p>{t.providerId} / {t.model} · {t.reasoningLevel}{t.serviceTier&&t.serviceTier!=='default'?` · ${t.serviceTier}`:''} · {t.access??choice.permission}</p>
            <p className="text-muted-foreground">{t.kind==='worktree'?'Default base in ':''}{t.path}</p>
            <details><summary className="cursor-pointer">Assignment</summary><Markdown content={plan.workers[i].task} className="@container mt-1 min-w-0"/></details>
          </div>)}
          <div className="grid gap-1.5 rounded-md bg-muted p-2">
            {accessLevels.map(p=><p key={p}>{accessHelp[p]}</p>)}
            {external&&<p>Assignments, messages and reports may reach other machines and model providers. Check each path and provider before sharing private code.</p>}
            {separate&&<p>Different folders can contain unrelated code. Files and edits do not sync. Handoffs and reviews receive reports, not patches.</p>}
            {worktrees>0&&<p>{worktrees} new worktree(s) from the default base. Setup hooks may run. Uncommitted edits are excluded; merge separately.</p>}
            {assigned.some((t,i)=>t.kind!=='worktree'&&assigned.slice(0,i).some(p=>p.hostId===t.hostId&&p.kind!=='worktree'&&p.path===t.path))&&<p>Workers sharing a folder can overwrite edits. Give each file one writer.</p>}
            {assigned.some(t=>t.providerId!=='acp-omp')&&<p>OMP Advisor notes apply only to OMP threads.</p>}
            <p>Up to {count} billable child threads. Models, effort and speed affect usage. {plan.tokenBudget?`${plan.tokenBudget} tokens checked between stages only, not a spending cap.`:'No worker token limit set.'}</p>
          </div>
        </div>
      </>}
    </div>
    {exceedsLead&&<p role="alert" className="text-xs text-destructive-text">A destination exceeds Lead’s permissions ({catalog.permission}). Reduce access or switch provider.</p>}
    {error&&<div role="alert" className="max-h-[14dvh] overflow-y-auto text-xs text-destructive-text">{error} {(!catalog||error.includes('Reload destinations'))&&<Button type="button" size="sm" variant="outline" onClick={()=>setRefresh(n=>n+1)}>Reload destinations</Button>}</div>}
    <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={()=>void cancel()}>Cancel</Button>
      {checked&&<Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>setValidated(undefined)}>Edit</Button>}
      <Button type="button" size="sm" disabled={!catalog||busy||exceedsLead} onClick={proceed}>{busy?'Working…':checked?`Start ${count} workers`:'Check assignments'}</Button>
    </footer>
  </section>;
}
