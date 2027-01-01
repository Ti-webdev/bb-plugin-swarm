import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {homedir} from 'node:os';
import {delimiter,isAbsolute,relative,resolve} from 'node:path';
import {z} from 'zod';
import type {PluginBbSdk} from '@get-bb/plugin-sdk';
import {selector} from './policy';

const execute=promisify(execFile);
const routes=z.object({routing:z.object({claude:z.boolean(),codex:z.boolean()})});
const report=z.object({provider:z.string(),fetchedAt:z.number(),policy:z.object({state:z.string()}).nullish(),limits:z.array(z.unknown())});
const usage=z.object({reports:z.array(report),accountsWithoutUsage:z.array(z.object({provider:z.string()})).optional()});
const limit=z.object({
  scope:z.object({provider:z.string(),modelId:z.string().optional(),tier:z.string().optional(),shared:z.boolean().optional(),sharedGroup:z.string().optional(),windowId:z.string().optional()}),
  amount:z.object({unit:z.string().optional(),remainingFraction:z.number().min(0).max(1).optional(),usedFraction:z.number().min(0).max(1).optional()}).optional(),
  status:z.string().optional(),window:z.object({id:z.string().optional(),resetsAt:z.number().optional()}).optional(),
});
function family(model:string) {
  return model.toLowerCase().split(/[^a-z0-9]+/).find(t=>['opus','sonnet','haiku','fable'].includes(t));
}
export function parseOmpQuota(data:unknown,models:readonly string[],now:number):(number|null)[] {
  const parsed=usage.safeParse(data).data;
  return models.map(model=>{
    if (!parsed||!selector.safeParse(model).success||model.includes('@')) return null;
    const slash=model.indexOf('/'),provider=model.slice(0,slash),id=model.slice(slash+1);
    const reports=parsed.reports.filter(r=>r.provider===provider);
    if (reports.length!==1||parsed.accountsWithoutUsage?.some(a=>a.provider===provider)) return null;
    const r=reports[0];
    if (now<r.fetchedAt||now-r.fetchedAt>300000) return null;
    let best:number|null=null;
    for (const raw of r.limits) {
      const l=limit.safeParse(raw).data;
      if (!l || l.scope.provider!==provider || l.scope.sharedGroup!==undefined || l.scope.windowId==='extra' || l.window?.id==='extra' ||
          l.scope.tier==='credits'||l.amount?.unit==='usd'||l.window?.resetsAt!==undefined&&l.window.resetsAt<=now) continue;
      const specific=l.scope.modelId;
      const tier=provider==='anthropic'&&l.scope.tier?family(l.scope.tier):undefined;
      if (specific!==undefined?specific!==id:tier?tier!==family(id):!l.scope.shared) continue;
      if (!specific&&!tier&&l.scope.shared&&(r.policy?.state==='inside-reserve'||r.policy?.state==='exhausted')) return 0;
      if (l.status==='exhausted') return 0;
      const {remainingFraction,usedFraction}=l.amount??{};
      const remaining=remainingFraction??(usedFraction===undefined?undefined:1-usedFraction);
      if (remaining!==undefined) best=Math.min(best??100,remaining*100);
    }
    return best;
  });
}

// The command and options are fixed; no workspace binaries or ambient provider credentials.
export async function readOmpQuota(models:readonly string[],signal:AbortSignal):Promise<(number|null)[]> {
  signal.throwIfAborted();
  const env:NodeJS.ProcessEnv={};
  for (const key of ['HOME','TMPDIR','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME','XDG_CACHE_HOME','PI_CODING_AGENT_DIR','OMP_PROFILE','PI_PROFILE','PI_CONFIG_DIR']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  const paths=(process.env.PATH??'').split(delimiter).filter(dir=>{
    if (!isAbsolute(dir)) return false;
    const rel=relative(process.cwd(),resolve(dir));
    return isAbsolute(rel)||rel==='..'||rel.startsWith('../')||rel.startsWith('..\\');
  });
  if (!paths.length) return models.map(()=>null);
  env.PATH=paths.join(delimiter);
  try {
    const {stdout}=await execute('omp',['usage','--json','--redact','--no-extensions'],{
      cwd:homedir(),env,shell:false,timeout:4000,maxBuffer:2097152,signal,encoding:'utf8',
    });
    signal.throwIfAborted();
    return parseOmpQuota(JSON.parse(stdout),models,Date.now());
  } catch {
    signal.throwIfAborted();
    return models.map(()=>null);
  }
}

export async function readBBQuota(sdk:PluginBbSdk,hostId:string,models:readonly {providerId:string;model:string;usage:boolean}[],ompUsage:boolean,
  callOmp:(ids:string[],signal:AbortSignal)=>Promise<(number|null)[]>,signal:AbortSignal):Promise<(number|null)[]> {
  signal.throwIfAborted();
  const machine=AbortSignal.any([signal,AbortSignal.timeout(3000)]);
  const out:(number|null)[]=models.map(()=>null);
  const providers=new Set(models.filter(m=>m.usage&&m.providerId!=='acp-omp').map(m=>m.providerId));
  const pool=async()=>{
    const {plugins}=await sdk.plugins.list({signal:machine});
    if (!plugins.some(p=>p.id==='account-pool'&&p.enabled)) return {codex:false,claude:false};
    const status=await sdk.plugins.callRpc({pluginId:'account-pool',method:'status.get',signal:machine,outputSchema:routes});
    return status.routing;
  };
  const shared=providers.has('codex')||providers.has('claude-code')?pool().catch(()=>null):null;
  const jobs=[...providers].map(async providerId=>{
    if (providerId==='codex'||providerId==='claude-code') {
      const routing=await shared;
      if (!routing||routing[providerId==='codex'?'codex':'claude']!==false) return;
    }
    const result=(await sdk.system.usageLimits({hostId,providerId,refresh:false,signal:machine}))[providerId];
    if (result?.status!=='ok') return;
    for (const w of result.windows) {
      if (!Number.isFinite(w.usedPercent)||w.usedPercent<0||w.resetsAt!==null&&!(Date.parse(w.resetsAt)>Date.now())) continue;
      models.forEach((m,i)=>{
        if (m.providerId!==providerId||!m.usage) return;
        if (w.model!=null && w.model!==m.model && !(providerId==='claude-code' && typeof w.model==='string' && family(m.model)===w.model.toLowerCase())) return;
        out[i]=Math.min(out[i]??100,Math.max(0,100-w.usedPercent));
      });
    }
  });
  if (ompUsage) {
    const ids=[...new Set(models.filter(m=>m.providerId==='acp-omp'&&selector.safeParse(m.model).success).map(m=>m.model))];
    if (ids.length) jobs.push((async()=>{
      const values=await callOmp(ids,signal);
      if (values.length!==ids.length) return;
      models.forEach((m,i)=>{if (m.providerId==='acp-omp') out[i]=values[ids.indexOf(m.model)]??null;});
    })());
  }
  await Promise.allSettled(jobs);
  signal.throwIfAborted();
  return out;
}
