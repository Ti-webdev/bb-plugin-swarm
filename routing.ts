import {experimental_PluginRpcRefusal,type BbPluginApi} from '@get-bb/plugin-sdk';
import {chooseModels,defaults,profile,type ProfileState,type Profile} from './policy';
import {destinations,placementChecks,PlacementError,validatePlacement,type Target} from './placement';
import {readBBQuota} from './quota';
import {hostContract} from './host-contract';
import type {Plan,Run} from './swarm';

export function routing(bb:BbPluginApi) {
  const db=bb.storage.database();
  const read=db.prepare<[string],{revision:string;data:string}>('SELECT revision,data FROM swarm_profiles WHERE scope=?');
  const write=db.prepare('INSERT INTO swarm_profiles VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,data=excluded.data');
  const remove=db.prepare('DELETE FROM swarm_profiles WHERE scope=?');
  const host=bb.hosts.experimental_client({contract:hostContract});

  function getProfile(projectId?:string):ProfileState {
    const own=projectId?read.get('project:'+projectId):undefined;
    const row=own??read.get('global');
    if (!row) return {scope:'default',revision:null,profile:defaults};
    const scope=own?'project':'global';
    const revision=own||!projectId?row.revision:null;
    try {
      return {scope,revision,profile:profile.parse(JSON.parse(row.data))};
    } catch {
      return {scope,revision,profile:defaults,invalid:true};
    }
  }
  const save=db.transaction((projectId:string|undefined,revision:string|null,value:Profile|null)=>{
    const key=projectId?'project:'+projectId:'global';
    const current=getProfile(projectId);
    if (current.revision!==revision) throw new experimental_PluginRpcRefusal({code:'conflict',message:'Settings changed. Reload before saving.'});
    if (current.invalid && (value || !current.revision)) throw new experimental_PluginRpcRefusal({code:'invalid',message:'Reset the invalid profile at its source first.'});
    if (!value) remove.run(key);
    else write.run(key,crypto.randomUUID(),JSON.stringify(value));
    return getProfile(projectId);
  });
  function startPolicy(projectId:string,run:Run,manual:boolean) {
    const {scope,profile:p,invalid}=getProfile(projectId);
    if (invalid) throw new PlacementError('Invalid Swarm profile. Reset it in Settings.');
    run.selection={scope:manual?'manual':scope,mode:manual?'inherit':p.mode};
    run.retryLimit=p.retryLimit;
    return p;
  }
  async function autoPlacement(root:string,projectId:string,run:Run,picks:Plan['modelChoices'],signal:AbortSignal) {
    const p=startPolicy(projectId,run,false);
    if (p.mode==='inherit') return validatePlacement(bb.sdk,root,'inherit',run.workers.length,signal);
    const catalog=await destinations(bb.sdk,root,signal,false);
    const {lead,permission}=catalog;
    if (catalog.projectId!==projectId) throw new PlacementError('Lead’s project changed during launch.');
    const check=placementChecks(bb.sdk,projectId,signal);
    const candidates=await Promise.all([...p.models.map(({key,providerId,model,reasoningLevel,serviceTier})=>({key,
      target:{...lead,providerId,model,reasoningLevel,serviceTier:serviceTier??'default'} as Target})),{key:'inherit',target:lead}].map(async ({key,target})=>{
      const row={key,target,usage:false,available:true,remaining:null as number|null};
      try { row.usage=await check(target,permission); }
      catch (err) { if (!(err instanceof PlacementError)) throw err; row.available=false; }
      return row;
    }));
    signal.throwIfAborted();
    if (p.order==='quota' && p.models.length) {
      const available=candidates.filter(c=>c.available);
      const values=await readBBQuota(bb.sdk,lead.hostId,available.map(({target:{providerId,model},usage})=>({providerId,model,usage})),p.ompUsage,
        (ids,signal)=>host.call('ompQuota',ids,{hostId:lead.hostId,signal,timeoutMs:5000}),signal);
      signal.throwIfAborted();
      available.forEach((c,i)=>{c.remaining=values[i];});
    }
    const targets=chooseModels(p,run.workers,picks??[],candidates).map(({key,reason,remaining},i)=>{
      const {target}=candidates.find(c=>c.key===key)!;
      const {providerId,model,reasoningLevel,serviceTier}=target;
      run.workers[i].selection={reason,remaining,providerId,model,reasoningLevel,serviceTier};
      return target;
    });
    return validatePlacement(bb.sdk,root,{mode:'manual',lead,permission,targets},targets.length,signal,undefined,catalog,check);
  }
  return {getProfile,save:save.immediate,startPolicy,autoPlacement};
}
