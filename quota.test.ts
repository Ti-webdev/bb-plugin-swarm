import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,delimiter} from 'node:path';
import {createFakePluginHost} from '@get-bb/plugin-sdk/testing';
import {experimental_createHostEntryHarness} from '@get-bb/plugin-sdk/testing/host';
import {parseOmpQuota,readBBQuota,readOmpQuota} from './quota';
import host from './host';

const now=1700000000000;
const common={scope:{provider:'anthropic',shared:true},amount:{remainingFraction:0.8}};
const row={provider:'anthropic',fetchedAt:now,limits:[common]};
const ids=['anthropic/claude-opus-5','anthropic/org/sonnet','anthropic/notopus','other/m'];

test('OMP scopes: exact nested IDs, family tokens, reserve, stale or ambiguous accounts and windows',()=>{
  const report={...row,limits:[common,
    {scope:{provider:'anthropic',tier:'opus'},amount:{usedFraction:0.5}},
    {scope:{provider:'anthropic',modelId:'org/sonnet'},status:'exhausted'},
    {...common,window:{resetsAt:now},status:'exhausted'},
    {...common,scope:{...common.scope,sharedGroup:'x'},status:'exhausted'},
    {...common,scope:{...common.scope,tier:'credits'},status:'exhausted'},
    {...common,scope:{...common.scope,windowId:'extra'},status:'exhausted'},
    {...common,amount:{unit:'usd',remainingFraction:0}},
  ]};
  assert.deepEqual(parseOmpQuota({reports:[report]},ids,now),[50,0,80,null]);
  for (const state of ['inside-reserve','exhausted']) assert.deepEqual(parseOmpQuota({reports:[{...row,policy:{state}}]},ids,now),[0,0,0,null]);
  for(const data of [{reports:[row,row]},{reports:[row],accountsWithoutUsage:[{provider:'anthropic'}]},
    {reports:[{...row,fetchedAt:now-300001}]},{reports:[{...row,fetchedAt:now+1}]},{reports:[{...row,limits:[],policy:{state:'exhausted'}}]},{}]) {
    assert.deepEqual(parseOmpQuota(data,ids,now),[null,null,null,null]);
  }
  assert.deepEqual(parseOmpQuota({reports:[row]},['anthropic/model@another'],now),[null]);
});

test('BB quota is grouped by machine provider, respects Account Pooler, opt-in and unknown replies',async t=>{
  let mode='disabled';const calls:string[]=[];
  const {bb,harness}=createFakePluginHost({pluginId:'swarm',sdk:{
    plugins:{list:async()=>({plugins:[{id:'account-pool',enabled:mode!=='disabled'}]}),callRpc:async()=>{
      if (mode==='offline') throw Error('unavailable');
      return {routing:{codex:mode==='pool',claude:false}};
    }},
    system:{usageLimits:async({providerId,hostId,refresh}={})=>{
      assert.equal(hostId,'h');assert.equal(refresh,false);calls.push(providerId!);
      return {[providerId!]:{status:'ok',windows:[{usedPercent:30,resetsAt:null},{usedPercent:90,resetsAt:'expired'},
        {usedPercent:95,resetsAt:new Date(0).toISOString()},{model:'opus',usedPercent:60,resetsAt:null},{model:'x',usedPercent:100,resetsAt:null}]}};
    }},
  }});
  t.after(()=>harness.lifecycle.dispose());
  const choices=[['codex','x'],['codex','other'],['claude-code','claude-opus-5'],['claude-code','claude-notopus'],['acp-omp','fixture/A'],['acp-omp','fixture/B']].map(([providerId,model])=>({providerId,model,usage:true}));
  const signal=new AbortController();
  const omp:string[][]=[];
  const get=async (optIn:boolean)=>readBBQuota(bb.sdk,'h',choices,optIn,async values=>{omp.push(values);return [55,20];},signal.signal);
  assert.deepEqual(await get(false),[0,70,40,70,null,null]);assert.deepEqual(omp,[]);
  assert.deepEqual(calls.sort(),['claude-code','codex']);
  calls.length=0;mode='pool';assert.deepEqual(await get(true),[null,null,40,70,55,20]);
  assert.deepEqual(calls,['claude-code']);assert.deepEqual(omp,[['fixture/A','fixture/B']]);
  mode='offline';assert.deepEqual(await get(false),choices.map(()=>null));
  assert.deepEqual(await readBBQuota(bb.sdk,'h',choices,true,async()=>[12],signal.signal),choices.map(()=>null));
  signal.abort();await assert.rejects(get(true),{name:'AbortError'});
});

test('host calls only the trusted omp CLI with fixed arguments; no credentials, flags or raw usage escape',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'swarm-usage-')));
  const h=experimental_createHostEntryHarness(host);
  const env={PATH:[dir,'.',process.cwd()].join(delimiter),HOME:dir,BB_TOKEN:'forbidden',API_KEY:'forbidden',NODE_OPTIONS:'forbidden',PI_PROFILE:'demo'};
  for (const [key,value] of Object.entries(env)) {
    const previous=process.env[key];
    t.after(()=>{if (previous===undefined) delete process.env[key]; else process.env[key]=previous;});
    process.env[key]=value;
  }
  t.after(async()=>{await h.experimental_dispose();rmSync(dir,{recursive:true,force:true});});
  const call=()=>h.experimental_call('ompQuota',ids);
  assert.deepEqual(await call(),ids.map(()=>null));
  const file=join(dir,'omp');
  writeFileSync(file,`#!/bin/sh\n[ "$*" = 'usage --json --redact --no-extensions' ] && [ "$PI_PROFILE" = demo ] && [ "$PWD" = "$HOME" ] && [ "$PATH" = "$HOME" ] && [ -z "$BB_TOKEN$API_KEY$NODE_OPTIONS" ] || exit 1\necho '${JSON.stringify({reports:[{...row,fetchedAt:Date.now(),metadata:{email:'private'},accountId:'private'}]})}'\n`,{mode:0o700});
  assert.deepEqual(await call(),[80,80,80,null]);assert.deepEqual(h.experimental_getSignals(),[]);
  await assert.rejects(h.experimental_call('ompQuota',['*/model']));
  writeFileSync(file,'#!/bin/sh\necho invalid-json\n');assert.deepEqual(await call(),ids.map(()=>null));
  await assert.rejects(readOmpQuota(ids,AbortSignal.abort()),{name:'AbortError'});
});
