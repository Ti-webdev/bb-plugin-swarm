import {useEffect,useState} from 'react';
import {experimental_ProviderModelPicker as ModelPicker,experimental_copyToClipboard,useRpc,useSdk} from '@get-bb/plugin-sdk/app';
import {Button} from './components/ui/button';
import {Input} from './components/ui/input';
import {defaults,modeLabels,modelChoice,nativeLevels,profile,selector,type ModelChoice,type Profile,type ProfileState} from './policy';
import {role} from './placement';
import type {rpcContract} from './server';

const help:Record<Profile['mode'],string>={
  inherit:'Use the current thread’s model for every worker. No quota lookups.',
  fixed:'Use the first model in the list for all workers. Lead stays on the current model.',
  pool:'Distribute work across the list, starting at the top on each run.',
  roles:'Pin a model for review and use the pool for other roles, or set each role separately.',
  lead:'Lead can choose from the list by task complexity. Unassigned workers use the pool.',
};
const selectStyle='w-full min-w-0 max-w-full rounded-md border border-input bg-background p-1.5 text-sm';
const hint='text-xs text-muted-foreground';
const row='flex min-w-0 flex-wrap items-center gap-2';
const group='grid min-w-0 gap-2 rounded-lg border p-3';

export function ModelSettings() {
  const sdk=useSdk(),rpc=useRpc<typeof rpcContract>();
  const [projects,setProjects]=useState<{id:string;name:string}[]>([]);
  const [hosts,setHosts]=useState<{id:string;name:string}[]>([]);
  const [scope,setScope]=useState(''),[machine,setMachine]=useState('');
  const [loaded,setLoaded]=useState<ProfileState>(),[draft,setDraft]=useState<Profile>(defaults);
  const [override,setOverride]=useState(false),[edit,setEdit]=useState<ModelChoice>();
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(true);
  const [copy,setCopy]=useState(''),[paste,setPaste]=useState(''),[reload,setReload]=useState(0);
  const [retryCatalog,setRetryCatalog]=useState(false);
  const inherited=!!scope&&loaded?.scope!=='project';
  const dirty=!!loaded&&(override||draft!==loaded.profile||!!edit||!!paste);
  const routing=machine?{kind:'host' as const,hostId:machine}:scope?{kind:'project' as const,projectId:scope}:undefined;
  const target=scope?{projectId:scope}:{};
  const errors=draft.models.length>0?draft.models.map((m,i)=>({m,i})).filter(({m})=>!selector.safeParse(m.providerId==='acp-omp'?m.model:m.ompModel).success):[];

  function reset(state:ProfileState) {
    setLoaded(state);setDraft(state.profile);setOverride(false);setEdit(undefined);setCopy('');setPaste('');setError('');setRetryCatalog(false);
  }
  useEffect(()=>{
    let stale=false;
    setBusy(true);setError('');setNotice('');setLoaded(undefined);
    Promise.all([rpc.call('profileGet',scope?{projectId:scope}:{}),sdk.projects.list({includePersonal:true}),sdk.hosts.list()]).then(([state,projects,hosts])=>{
      if (stale) return;
      reset(state);setProjects(projects);setHosts(hosts.filter(h=>h.status==='connected'));
    }).catch(err=>{if (!stale) setError(String(err));}).finally(()=>{if (!stale) setBusy(false);});
    return ()=>{stale=true;};
  },[scope,reload,rpc,sdk]);
  function patch(changes:Partial<Profile>) {
    setDraft({...draft,...changes});setCopy('');setError('');setNotice('');
  }
  async function save(value:Profile|null) {
    if (!loaded||busy) return;
    const parsed=profile.nullable().safeParse(value);
    if (!parsed.success) {setError(parsed.error.issues[0].message);return;}
    setBusy(true);setNotice('');
    try {
      reset(await rpc.call('profileSet',{...target,revision:loaded.revision,profile:parsed.data}));
      setNotice(value?'Saved for new swarms.':'Reset to inherited settings.');
    } catch (err) {setError(String(err));} finally {setBusy(false);}
  }
  async function add() {
    setBusy(true);setError('');setRetryCatalog(false);
    try {
      const project=!machine&&scope?await sdk.projects.newThreadExecution({projectId:scope}):undefined;
      const providerId=project?.providerId??(await sdk.providers.list(machine?{hostId:machine}:{})).find(p=>p.available&&p.placement!=='server')?.id;
      if (!providerId) throw Error('No available machine-based provider.');
      const {models,modelLoadError}=await sdk.providers.models({providerId,...(machine?{hostId:machine}:target)});
      const model=models.find(m=>m.model===project?.model)??models.find(m=>m.isDefault)??models[0];
      if (modelLoadError||!model) throw Error('The model catalog is unavailable or empty.');
      setEdit({key:crypto.randomUUID(),providerId,model:model.model,reasoningLevel:model.defaultReasoningEffort});
    } catch (err) {setError(String(err));setRetryCatalog(true);} finally {setBusy(false);}
  }
  function apply() {
    if (!edit) return;
    const result=modelChoice.safeParse(edit);
    if (!result.success) {setError(result.error.issues[0].message);return;}
    const i=draft.models.findIndex(m=>m.key===edit.key);
    const list=i<0?[...draft.models,edit]:draft.models.with(i,edit);
    if (list.some(m=>m.key!==edit.key&&m.providerId===edit.providerId&&m.model===edit.model&&m.reasoningLevel===edit.reasoningLevel&&
        (m.serviceTier??'default')===(edit.serviceTier??'default'))) {setError('Model already in the list.');return;}
    patch({models:list});setEdit(undefined);
  }
  function move(i:number,to:number) {
    const list=draft.models.slice();list.splice(to,0,...list.splice(i,1));patch({models:list});
  }
  async function copyProfile() {
    const parsed=profile.safeParse({...draft,ompUsage:false,...(draft.mode==='inherit'?{models:[],roles:defaults.roles}:{})});
    if (!parsed.success) {setError(parsed.error.issues[0].message);return;}
    if (draft.mode!=='inherit'&&errors.length) {setError('Set exact OMP IDs for rows: '+errors.map(x=>x.i+1).join(', '));return;}
    const text=JSON.stringify(parsed.data,null,2);
    const copied=await experimental_copyToClipboard({text}).catch(()=>false);
    setCopy(copied?'':text);setNotice(copied?'Profile copied.':'Clipboard unavailable. Copy the JSON below.');
  }
  function importProfile() {
    try {
      const p=profile.parse(JSON.parse(paste));
      patch({...p,ompUsage:false});setPaste('');setNotice('Imported into draft. Save to use these rules.');
    } catch {setError('Invalid profile JSON. Check version, model IDs, unique keys and role bindings.');}
  }
  const retry=draft.retryLimit===null?'lead':draft.retryLimit===0?'off':'limit';
  const editable=loaded&&!loaded.invalid&&(!inherited||override);
  return <section aria-label="Worker models and retries" className="grid min-w-0 max-w-2xl gap-3 text-sm [overflow-wrap:anywhere]">
    <label className="grid min-w-0 gap-1 font-medium">Settings scope
      <select className={selectStyle} disabled={busy||dirty} value={scope} onChange={e=>{setMachine('');setScope(e.target.value);}}>
        <option value="">BB defaults</option>
        {projects.map(p=><option key={p.id} value={p.id}>{p.name}{projects.some(q=>q.name===p.name&&q.id!==p.id)&&` · ${p.id}`}</option>)}
      </select>
    </label>
    {loaded&&<div className={row}>
      <span className="rounded bg-muted px-2 py-1 text-xs">{override?'Project draft':loaded.scope==='project'?'Project override':loaded.scope==='global'?'BB defaults':'Built-in defaults'}</span>
      {dirty&&<span className={hint}>Unsaved changes</span>}
      {inherited&&!override&&!loaded.invalid&&<Button type="button" size="sm" variant="outline" onClick={()=>setOverride(true)}>Override for project</Button>}
      {loaded.revision&&<Button type="button" size="sm" variant="outline" disabled={busy||dirty} onClick={()=>void save(null)}>{scope?'Use BB defaults':'Reset defaults'}</Button>}
    </div>}
    {loaded?.invalid&&<p role="alert">Invalid Swarm profile. {inherited?'Select BB defaults to reset it.':'Reset it before starting a swarm.'}</p>}
    {!loaded&&busy&&<p role="status">Loading settings…</p>}
    {loaded&&!loaded.invalid&&<>
      <fieldset className={group} disabled={!editable||busy||!!edit}>
        <legend className="px-1 font-medium">Model selection</legend>
        <select aria-label="Model selection" className={selectStyle} value={draft.mode} onChange={e=>patch({mode:e.target.value as Profile['mode']})}>
          {profile.shape.mode.options.map(id=><option value={id} key={id}>{modeLabels[id]}</option>)}
        </select>
        <p className={hint}>{help[draft.mode]}</p>
        {draft.mode==='roles'&&role.options.map(r=><label key={r} className="grid min-w-0 gap-1 text-xs capitalize">{r}
          <select className={selectStyle} aria-label={`${r} model`} value={draft.roles[r]} onChange={e=>patch({roles:{...draft.roles,[r]:e.target.value}})}>
            <option value="inherit">Same as Lead</option><option value="pool">Pool</option>
            {draft.models.map(m=><option key={m.key} value={m.key}>{m.providerId} / {m.model} · {m.reasoningLevel} · {m.serviceTier??'default'}</option>)}
          </select>
        </label>)}
        {draft.mode!=='inherit'&&<>
          <label>Pool order<select className={selectStyle} value={draft.order} onChange={e=>patch({order:e.target.value as Profile['order']})}><option value="roundRobin">Round robin</option><option value="quota">Most quota left</option></select></label>
          <label>When unavailable<select className={selectStyle} value={draft.fallback} onChange={e=>patch({fallback:e.target.value as Profile['fallback']})}><option value="nextThenLead">Next allowed model, then Lead</option><option value="strict">Stop instead of substituting</option></select></label>
          {draft.order==='quota'&&<>
            <p className={hint}>Known positive percentages rank first. Unknown quotas rotate when no positive quota is known. Zero is excluded. Estimates at launch are not billing limits.</p>
            <label className={row}><input type="checkbox" checked={draft.ompUsage} onChange={e=>patch({ompUsage:e.target.checked})}/>Read OMP usage on Lead’s machine</label>
            <p className={hint}>The installed OMP CLI may query configured providers. Enable only if it uses the same profile. Only remaining percentages are returned.</p>
          </>}
        </>}
      </fieldset>
      {draft.mode!=='inherit'&&<fieldset className={group} disabled={!editable||busy}>
        <legend className="px-1 font-medium">Allowed models · {draft.models.length}/12</legend>
        <label className="text-xs">Browse catalog<select className={selectStyle} value={machine} disabled={!!edit} onChange={e=>setMachine(e.target.value)}>
          <option value="">{scope?'Project default':'Primary machine'}</option>
          {hosts.map(h=><option key={h.id} value={h.id}>{h.name}</option>)}
        </select></label>
        <p className={hint}>Browsing does not move tasks. Availability and access are checked on Lead’s machine at launch.</p>
        {draft.models.map((m,i)=>{
          const bound=role.options.filter(r=>draft.roles[r]===m.key);
          return <div className="grid min-w-0 gap-1 border-t pt-2" key={m.key}>
            <strong>{i+1}. {m.providerId} / {m.model}</strong>
            <span className={hint}>{m.reasoningLevel} · {m.serviceTier??'default'}{m.ompModel&&` · OMP: ${m.ompModel}`}</span>
            <div className={row}>
              <Button type="button" variant="outline" size="sm" disabled={!!edit} onClick={()=>setEdit(m)}>Edit</Button>
              <Button type="button" variant="ghost" size="sm" disabled={!!edit||i===0} onClick={()=>move(i,i-1)}>Up</Button>
              <Button type="button" variant="ghost" size="sm" disabled={!!edit||i===draft.models.length-1} onClick={()=>move(i,i+1)}>Down</Button>
              <Button type="button" variant="ghost" size="sm" disabled={!!edit||!!bound.length} onClick={()=>patch({models:draft.models.filter(x=>x.key!==m.key)})}>Remove</Button>
            </div>
            {!!bound.length&&<p className={hint}>Unbind in By role before removing: {bound.join(', ')}.</p>}
          </div>;
        })}
        {edit?<div className="grid min-w-0 gap-2 rounded-md bg-muted p-2">
          <ModelPicker className="max-w-full flex-wrap" routing={routing} value={{providerId:edit.providerId,model:edit.model,reasoningLevel:edit.reasoningLevel,serviceTier:edit.serviceTier}}
            onChange={next=>setEdit(prev=>prev&&prev.key===edit.key?{...next,key:edit.key,...(prev.model===next.model&&prev.providerId===next.providerId&&prev.ompModel?{ompModel:prev.ompModel}:{})}:prev)}/>
          {edit.providerId!=='acp-omp'&&<label>OMP ID for export<Input placeholder="provider/model-id" value={edit.ompModel??''} onChange={e=>{const {ompModel,...rest}=edit;setEdit(e.target.value?{...rest,ompModel:e.target.value}:rest);}}/></label>}
          <div className={row}><Button type="button" size="sm" onClick={apply}>Apply</Button><Button type="button" size="sm" variant="outline" onClick={()=>{setEdit(undefined);setError('');}}>Cancel</Button></div>
        </div>:<Button type="button" size="sm" variant="secondary" disabled={draft.models.length>=12} onClick={()=>void add()}>{retryCatalog?'Retry':'Add model'}</Button>}
        <p className={hint}>Selected providers may receive code and bill for usage. Accounts are chosen by the provider or Account Pooler. Use separate configured providers for different subscriptions.</p>
      </fieldset>}
      <fieldset className={group} disabled={!editable||busy||!!edit}>
        <legend className="px-1 font-medium">Worker retries</legend>
        <select aria-label="Worker retries" className={selectStyle} value={retry} onChange={e=>patch({retryLimit:e.target.value==='off'?0:e.target.value==='limit'?1:null})}>
          <option value="lead">Lead decides</option><option value="limit">Limit per worker</option><option value="off">Off</option>
        </select>
        {retry==='limit'&&<Input aria-label="Additional attempts" type="number" min={1} step={1} value={Number.isNaN(draft.retryLimit)?'':draft.retryLimit??''} onChange={e=>patch({retryLimit:e.target.valueAsNumber>=1?e.target.valueAsNumber:NaN})}/>}
        <p className={hint}>Lead decides after every failure. The limit counts extra Swarm attempts, not provider retries. Unlimited retries may incur additional charges.</p>
      </fieldset>
      <details className="min-w-0 rounded-lg border p-3">
        <summary className="cursor-pointer font-medium">Native OMP profile</summary>
        <div className="mt-2 grid min-w-0 gap-2">
          <p className={hint}>Save JSON as swarm-models.json in the trusted OMP agent directory. Model overrides require task.perCallModel: on and OMP grants. Service tiers do not transfer. Usage permission is always reset.</p>
          {draft.models.some(m=>!nativeLevels.includes(m.reasoningLevel))&&<p className={hint}>Unsupported effort levels use OMP defaults.</p>}
          <Button type="button" size="sm" variant="outline" disabled={busy||!!edit} onClick={()=>void copyProfile()}>Copy OMP profile</Button>
          {copy&&<textarea className={selectStyle} rows={5} aria-label="Exported profile JSON" value={copy} readOnly/>}
          {editable&&<><textarea rows={3} className={selectStyle} aria-label="Import profile JSON" disabled={busy||!!edit} spellCheck={false} placeholder="Paste profile JSON" value={paste} onChange={e=>setPaste(e.target.value)}/>
            <Button type="button" size="sm" variant="outline" disabled={busy||!!edit||!paste.trim()} onClick={importProfile}>Import profile</Button></>}
        </div>
      </details>
    </>}
    {error&&<div role="alert" className="text-xs text-destructive-text">{error} <Button type="button" size="sm" variant="outline" disabled={busy} onClick={()=>setReload(n=>n+1)}>Reload</Button></div>}
    {notice&&<p role="status" className={hint}>{notice}</p>}
    {editable&&<div className={row}>
      <Button type="button" size="sm" disabled={!dirty||busy||!!edit||!!paste} onClick={()=>void save(draft)}>Save</Button>
      <Button type="button" size="sm" variant="outline" disabled={!dirty||busy} onClick={()=>{reset(loaded);setNotice('');}}>Discard</Button>
    </div>}
  </section>;
}
