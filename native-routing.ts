import type {ExtensionAPI,ExtensionContext} from '@oh-my-pi/pi-coding-agent';
import {openSync,readSync,closeSync,fstatSync} from 'node:fs';
import {isAbsolute,join} from 'node:path';
import {z} from 'zod';
import {chooseModels,defaults,nativeLevels,profile,selector,type Profile,type ModelChoice} from './policy';
import {readOmpQuota} from './quota';
import type {Plan,Run} from './swarm';

export function loadProfile(pi:ExtensionAPI):Profile {
  const flag=pi.getFlag('swarm-profile');
  if (flag!==undefined && (typeof flag!=='string'||!isAbsolute(flag))) throw Error('Cannot load Swarm profile');
  let fd:number|undefined;
  try {
    fd=openSync(flag??join(pi.pi.getAgentDir(),'swarm-models.json'),'r');
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size>65536) throw Error();
    const bytes=Buffer.alloc(stat.size+1);
    if (readSync(fd,bytes)!==stat.size) throw Error();
    return profile.parse(JSON.parse(bytes.toString('utf8',0,stat.size)));
  } catch(err) {
    if (flag===undefined && (err as NodeJS.ErrnoException).code==='ENOENT') return defaults;
    throw Error('Cannot load Swarm profile');
  } finally {if (fd!==undefined) closeSync(fd);}
}

const taskSchema=z.object({properties:z.object({model:z.unknown().optional(),tasks:z.object({items:z.object({properties:z.record(z.string(),z.unknown())})}).optional()})});
export function acceptsModel(pi:ExtensionAPI) {
  type Wire={toJsonSchema?:(options:{target:string;fallback:(ctx:{base:unknown})=>unknown})=>unknown};
  const params=pi.getAllTools().find(t=>t.name==='task')?.parameters as (Wire&{in?:Wire})|undefined;
  for (const schema of [params,params?.in]) {
    if (!schema) continue;
    try {
      const doc=typeof schema.toJsonSchema==='function'?schema.toJsonSchema({target:'draft-2020-12',fallback:(ctx:{base:unknown})=>ctx.base}):schema;
      const p=taskSchema.safeParse(doc).data?.properties;
      if (p && (p.model!==undefined || p.tasks?.items.properties.model!==undefined)) return true;
    } catch { /* A transform may expose only its input schema. */ }
  }
  return false;
}

export function nativeModel(m:ModelChoice) {
  return m.providerId==='acp-omp'?m.model:m.ompModel;
}
function identity(model:{provider:string;id:string;compat?:unknown}) {
  let id=`${model.provider}/${model.id}`;
  if (model.compat && typeof model.compat==='object') {
    const routes=model.compat as Record<string,unknown>;
    for (const key of ['openRouterRouting','vercelGatewayRouting']) {
      if (routes[key]===undefined) continue;
      const pin=z.strictObject({only:z.tuple([z.string().min(1)])}).safeParse(routes[key]);
      if (!pin.success || id.includes('@')) return;
      id+='@'+pin.data.only[0];
    }
  }
  return selector.safeParse(id).data;
}

// The operator's grants stay in OMP. Only exact, available selectors reach its native preflight.
export async function applyNative(run:Run,p:Profile,picks:Plan['modelChoices'],ctx:ExtensionContext,signal:AbortSignal) {
  run.selection={scope:p===defaults?'default':'omp',mode:p.mode};
  run.retryLimit=p.retryLimit;
  if (p.mode==='inherit') return;
  if (ctx.modelRegistry?.isBackgroundRefreshPending?.()) await ctx.modelRegistry.awaitBackgroundRefresh();
  signal.throwIfAborted();
  const available=new Set(ctx.models.list().map(identity).filter((id):id is string=>!!id));
  const current=ctx.models.current();
  const lead=current&&identity(current);
  const entries=p.models.map(m=>({key:m.key,id:nativeModel(m),level:m.reasoningLevel}));
  entries.push({key:'inherit',id:lead,level:''});
  const ids=[...new Set(entries.flatMap(e=>e.id&&available.has(e.id)?[e.id]:[]))];
  const values=p.ompUsage && p.order==='quota' && !process.argv.includes('--offline') && ids.length?await readOmpQuota(ids,signal):[];
  signal.throwIfAborted();
  const candidates=entries.map(({key,id})=>({key,available:!!id&&available.has(id),remaining:id?values[ids.indexOf(id)]??null:null}));
  chooseModels(p,run.workers,picks??[],candidates).forEach(({key,remaining,reason},i)=>{
    const entry=entries.find(e=>e.key===key)!;
    const id=entry.id!;
    const level=nativeLevels.includes(entry.level)&&!available.has(id+':'+entry.level)?entry.level:undefined;
    const slash=id.indexOf('/');
    run.workers[i].selection={providerId:id.slice(0,slash),model:id.slice(slash+1),reasoningLevel:level,remaining,reason};
    run.workers[i].nativeSelector=level?id+':'+level:id;
  });
}
