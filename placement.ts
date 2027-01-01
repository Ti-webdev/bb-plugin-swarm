import {z} from 'zod';
import type {PluginBbSdk} from '@get-bb/plugin-sdk';

const id=z.string().min(1).max(512);
const path=z.string().min(1).max(2048);
export class PlacementError extends Error {}
export const permissions=['accept-edits','auto','full'] as const;
const permission=z.enum(permissions);
const place=z.strictObject({
  kind:z.enum(['lead','checkout','worktree']),hostId:id,hostName:id,path,
  environmentId:id.optional(),
});
export const execution=z.strictObject({providerId:id,model:id,reasoningLevel:id,serviceTier:id.optional()});
export const roles=['research','implementation','review','general'] as const;
export const role=z.enum(roles);
export type Role=z.infer<typeof role>;
const leader=place.extend(execution.shape);
const target=leader.extend({access:permission.optional()});
export type Target=z.infer<typeof target>;
export const catalog=z.object({projectId:id,lead:leader,permission,places:z.array(place),warnings:z.array(z.string())});
export type Catalog=z.infer<typeof catalog>;
export const placement=z.strictObject({
  mode:z.enum(['inherit','manual','auto']),permission,lead:leader,targets:z.array(target).max(7),
});
export type Placement=z.infer<typeof placement>;
export const review=z.object({
  goal:z.string(),strategy:z.string(),board:z.boolean(),tokenBudget:z.number().optional(),
  workers:z.array(z.object({name:id,task:z.string(),stage:z.number(),role:role.optional()})).min(2).max(7),
});
export const observed=z.object({
  providerId:id,hostId:id.optional(),hostName:id.optional(),path:path.optional(),
  reasoningLevel:id.optional(),serviceTier:id.optional(),permission:id.optional(),
});

// The preview and dispatch use the same order, including a generated Verify or Judge.
export function distribute(choice:Placement,count:number) {
  const {mode,targets,lead}=choice;
  if (mode==='inherit') {
    if (targets.length) throw new PlacementError('Inherited placement cannot override workers.');
    return Array<Target>(count).fill(lead);
  }
  if (!targets.length || targets.length>count || (mode==='manual' && targets.length!==count)) {
    throw new PlacementError('Select a destination for every worker, including the final review.');
  }
  return Array.from({length:count},(_,i)=>targets[i%targets.length]);
}

export async function destinations(sdk:PluginBbSdk,threadId:string,signal?:AbortSignal,includeAlternatives=true) {
  const thread=await sdk.threads.get({threadId,signal});
  const {projectId,environmentId}=thread;
  if (!environmentId || !thread.canSpawnChild || thread.archivedAt || thread.deletedAt) throw new PlacementError('A live coordinator with a workspace and room for child threads is required.');
  const [env,options,hosts,project]=await Promise.all([
    sdk.environments.get({environmentId,signal}),sdk.threads.defaultExecutionOptions({threadId,signal}),
    sdk.hosts.list({signal}),includeAlternatives?sdk.projects.get({projectId,signal}):undefined,
  ]);
  const current=hosts.find(h=>h.id===env.hostId && h.status==='connected');
  if (!current || !options || !env.path || env.status!=='ready' || env.projectId!==projectId) throw new PlacementError('Lead’s machine, workspace or execution settings are unavailable.');
  const home={kind:'lead' as const,hostId:current.id,hostName:current.name,path:env.path,environmentId};
  const lead:Target={...home,providerId:thread.providerId,model:options.model,reasoningLevel:options.reasoningLevel,serviceTier:options.serviceTier};
  const warnings:string[]=[];
  if (!project) return {projectId,lead,permission:options.permissionMode,places:[home],warnings};
  for (const host of hosts) {
    if (host.status==='connected' && host.id!==current.id && !project.sources.some(s=>s.hostId===host.id)) {
      warnings.push(`${host.name} is connected but has no folder registered for this project.`);
    }
  }
  const sources=await Promise.all(project.sources.map(async source=>{
    const {hostId,path}=source;
    const host=hosts.find(h=>h.id===hostId);
    if (!host || host.status!=='connected') {
      if (host) warnings.push(`${host.name} is offline.`);
      return [];
    }
    const base={hostId,hostName:host.name,path};
    const result:Catalog['places']=[];
    const providers=await sdk.environments.listProviders({projectId,hostId,signal}).catch(()=>null);
    if (!providers) warnings.push(`Could not check project folders on ${host.name}.`);
    for (const p of providers??[]) {
      if ((p.machineAvailability[hostId]??p.availability)?.status!=='available') continue;
      if (p.id==='project-checkout' && (hostId!==home.hostId || path!==home.path)) result.push({...base,kind:'checkout'});
      if (p.id==='git-worktree') result.push({...base,kind:'worktree'});
    }
    if (providers && !result.length && hostId!==home.hostId) warnings.push(`${host.name}: no usable project folder or worktree.`);
    return result;
  }));
  return {projectId,lead,permission:options.permissionMode,places:[home,...sources.flat()],warnings};
}

function samePlace(a:Target,b:Catalog['places'][number]) {
  if (a.hostId!==b.hostId || a.hostName!==b.hostName) return false;
  return a.kind===b.kind && a.path===b.path && a.environmentId===b.environmentId;
}

// A cache belongs to one preflight only. Later waves must revalidate the saved tuple.
function cached<T>(load:(t:Target)=>Promise<T>) {
  const entries=new Map<string,Promise<T>>();
  return (key:string,t:Target)=>{
    let value=entries.get(key);
    if (!value) {value=load(t);entries.set(key,value);}
    return value;
  };
}
export function placementChecks(sdk:PluginBbSdk,projectId:string,signal?:AbortSignal) {
  const list=cached(t=>sdk.providers.list(t.environmentId?{environmentId:t.environmentId,signal}:{hostId:t.hostId,signal}));
  const options=cached(t=>sdk.providers.models({
    ...(t.environmentId?{environmentId:t.environmentId}:{hostId:t.hostId,projectId}),
    providerId:t.providerId,selectedModel:t.model,signal,
  }));
  const fast=cached(async()=> (await sdk.system.config({signal})).generalSettings.allowFastServiceTier);
  return async (t:Target,access:Placement['permission'])=>{
    const route=t.environmentId?'env:'+t.environmentId:'host:'+t.hostId;
    const label=`${t.hostName} · ${t.providerId}`;
    const accelerated=t.serviceTier && t.serviceTier!=='default';
    if (accelerated && !await fast('fast',t)) throw new PlacementError('Fast service is disabled in BB. Choose the default tier.');
    const provider=(await list(route,t)).find(p=>p.id===t.providerId&&p.available&&p.placement!=='server');
    if (!provider) throw new PlacementError(`${label}: pick an available machine-based provider.`);
    const {models,modelLoadError,permissionCeiling}=await options(JSON.stringify([route,t.providerId,t.model]),t);
    if (modelLoadError) throw new PlacementError(`${label}: cannot verify the catalog (${modelLoadError.code}).`);
    const model=models.find(m=>m.model===t.model);
    if (!model) throw new PlacementError(`${label}: ${t.model} is not available. Select another model.`);
    const allowed=provider.capabilities.permissionModes.filter(p=>permissions.indexOf(p)<=permissions.indexOf(permissionCeiling));
    if (!allowed.includes(access)) throw new PlacementError(`${label}: ${access} is unavailable. Supported here: ${allowed.join(', ')||'none'}. Choose compatible permissions or another provider.`);
    const efforts=model.supportedReasoningEfforts;
    if (efforts.length && !efforts.some(e=>e.reasoningEffort===t.reasoningLevel) ||
        provider.reasoningLevels?.length && ['none','low','medium','high','xhigh','ultracode','max','ultra'].includes(t.reasoningLevel) && !provider.reasoningLevels.some(e=>e.id===t.reasoningLevel)) {
      throw new PlacementError(`${label}: choose a supported reasoning level for ${t.model}.`);
    }
    if (accelerated && !model.supportedServiceTiers?.some(s=>s.id===t.serviceTier)) throw new PlacementError(`${label}: unsupported service tier.`);
    return provider.maintenance?.usage===true;
  };
}

export async function validatePlacement(sdk:PluginBbSdk,threadId:string,requested:Placement|'inherit',count:number,signal?:AbortSignal,wave?:number[],current?:Catalog,checks?:(t:Target,access:Placement['permission'])=>Promise<boolean>) {
  const {projectId,lead,places,permission:limit}=current??await destinations(sdk,threadId,signal,requested!=='inherit'&&requested.targets.some(t=>t.kind!=='lead'));
  const choice:Placement=requested==='inherit'?{mode:'inherit',lead,permission:limit,targets:[]}:requested;
  const selected=distribute(choice,count);
  if (!samePlace(choice.lead,lead) || choice.lead.providerId!==lead.providerId || choice.lead.model!==lead.model ||
      choice.lead.reasoningLevel!==lead.reasoningLevel || choice.lead.serviceTier!==lead.serviceTier) throw new PlacementError('Lead’s settings changed. Reload destinations and review again.');
  const unique=new Map<string,Target>();
  for (const t of wave?wave.map(i=>selected[i]):selected) {
    if (permissions.indexOf(t.access??choice.permission)>permissions.indexOf(limit)) throw new PlacementError(`${t.hostName}: worker permissions cannot exceed Lead’s.`);
    if (!places.some(p=>samePlace(t,p))) throw new PlacementError(`${t.hostName}: workspace changed or unavailable. Reload destinations.`);
    unique.set(JSON.stringify(t),t);
  }
  const check=checks??placementChecks(sdk,projectId,signal);
  await Promise.all([...unique.values()].map(t=>check(t,t.access??choice.permission)));
  signal?.throwIfAborted();
  return {choice,selected};
}
