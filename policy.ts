import {z} from 'zod';
import {execution, PlacementError, role, type Role} from './placement';

export const selector=z.string().max(512).regex(/^[^\s\/@,*?\[\]{}]+\/[^\s,*?{}]+$/).refine(s=>!/[\p{Cc}\p{Cf}]/u.test(s));
export const modelChoice=execution.extend({key:z.uuid(),ompModel:selector.optional()}).refine(
  m=>Object.values(m).every(v=>v===undefined||!/[\s\p{Cc}\p{Cf}]/u.test(v)),
  'Use exact identifiers without spaces or control characters.',
);
export type ModelChoice=z.infer<typeof modelChoice>;
const ref=z.union([z.literal('inherit'),z.literal('pool'),z.uuid()]);
export const profile=z.strictObject({
  version:z.literal(1),mode:z.enum(['inherit','fixed','pool','roles','lead']),
  models:z.array(modelChoice).max(12),order:z.enum(['roundRobin','quota']),
  roles:z.strictObject({research:ref,implementation:ref,review:ref,general:ref}),
  fallback:z.enum(['nextThenLead','strict']),ompUsage:z.boolean(),retryLimit:z.int().nonnegative().nullable(),
}).superRefine((p,ctx)=>{
  const keys=new Set<string>(),tuples=new Set<string>();
  for (const m of p.models) {
    const tuple=JSON.stringify([m.providerId,m.model,m.reasoningLevel,m.serviceTier??'default']);
    if (keys.has(m.key)||tuples.has(tuple)) ctx.addIssue({code:'custom',message:'Each model key and execution choice must be unique.'});
    keys.add(m.key); tuples.add(tuple);
  }
  if (!keys.size && (['fixed','pool','lead'].includes(p.mode)||Object.values(p.roles).includes('pool'))) {
    ctx.addIssue({code:'custom',message:'Add at least one model for this policy.'});
  }
  for (const r of role.options) {
    const key=p.roles[r];
    if (key!=='inherit' && key!=='pool' && !keys.has(key)) ctx.addIssue({code:'custom',message:`Missing model for ${r}.`});
  }
});
export type Profile=z.infer<typeof profile>;
export const defaults:Profile={version:1,mode:'inherit',models:[],order:'roundRobin',
  roles:{research:'inherit',implementation:'inherit',review:'inherit',general:'inherit'},
  fallback:'nextThenLead',ompUsage:false,retryLimit:null};
export const profileState=z.object({scope:z.enum(['default','global','project']),revision:z.uuid().nullable(),profile,invalid:z.boolean().optional()});
export type ProfileState=z.infer<typeof profileState>;
export const reason=z.enum(['inherit','fixed','role','rotation','quota','lead','fallback']);
export type Candidate={key:string;available:boolean;remaining:number|null};
export type Decision={key:string;reason:z.infer<typeof reason>;remaining:number|null};
export const modeLabels:Record<Profile['mode'],string>={inherit:'Same as Lead',fixed:'Fixed model',pool:'Model pool',roles:'By role',lead:'Lead chooses'};
export const nativeLevels=['off','minimal','low','medium','high','xhigh','max','persistent','auto'];

// A missing hint selects from the pool. A stale hint is a failed explicit choice, not permission to choose freely.
export function chooseModels(p:Profile,roster:readonly {name:string;role?:Role}[],picks:readonly {name:string;key:string}[],candidates:readonly Candidate[]):Decision[] {
  const hints=new Map(picks.map(x=>[x.name,x.key]));
  if (hints.size!==picks.length || picks.some(x=>!roster.some(w=>w.name===x.name))) throw new PlacementError('Use a worker name from this team at most once.');
  const quota=p.order==='quota';
  const byKey=new Map(candidates.map(c=>[c.key,c]));
  const eligible=(item:Candidate|undefined):item is Candidate=>!!item?.available && (!quota||item.remaining!==0);
  const pool=p.models.map(m=>byKey.get(m.key)).filter(eligible);
  const best=quota?Math.max(-1,...pool.map(c=>c.remaining??-1)):-1;
  const choices=best<0?pool:pool.filter(c=>c.remaining===best);
  let cursor=0;
  return roster.map(w=>{
    const key=p.mode==='roles'?p.roles[w.role??'general']:p.mode==='lead'?hints.get(w.name)??'pool':p.mode==='fixed'?p.models[0].key:p.mode;
    const exact=byKey.get(key);
    const native=byKey.get('inherit');
    const decision=(c:Candidate,reason:Decision['reason']):Decision=>({key:c.key,reason,remaining:quota?c.remaining:null});
    if (key==='inherit' && native?.available) return decision(native,'inherit');
    if (key!=='pool' && eligible(exact) && p.models.some(m=>m.key===key)) {
      return decision(exact,p.mode==='roles'?'role':p.mode==='lead'?'lead':'fixed');
    }
    if (p.fallback!=='strict' || key==='pool') {
      if (choices.length) return decision(choices[cursor++%choices.length],key!=='pool'?'fallback':best<0?'rotation':'quota');
      if (p.fallback!=='strict'&&eligible(native)) return decision(native,'fallback');
    }
    throw new PlacementError('No eligible model for '+w.name);
  });
}
