import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/providers/aggregate.js';
import {buildCases,runCase,checkCase} from '../scripts/lib/merge-workload.mjs';
import {guardSample} from './fixtures/merge-scenarios.mjs';

// CPU regression guard for the search merge step (docs/performance.md). It counts work
// instead of timing it, so it cannot be flaky: every text pass of the merge (injection
// scans, lexical scoring, deduplication, challenge-page checks) starts with an NFKC
// normalization, so the calls to String.prototype.normalize, by caller, measure the
// passes a request makes over its candidates.
async function countNormalizations(task){
 const original=String.prototype.normalize,calls={};let chars=0;
 String.prototype.normalize=function(form){
  const caller=(new Error().stack.split('\n')[2]||'').trim().split(' ')[1]||'unknown';
  calls[caller]=(calls[caller]||0)+1;chars+=this.length;
  return original.call(this,form);
 };
 try{await task();}finally{String.prototype.normalize=original;}
 return {calls,chars};
}

for(const c of buildCases(guardSample()).filter(c=>(c.fn==='web_search'||c.fn==='deep_search')&&c.text==='sample text')){
 test('one merge and one injection scan per candidate: '+c.label,async()=>{
  const rows=Object.values(c.providers).flatMap(p=>[...p.jina,...p.tavily]);
  const candidates=new Set(rows.map(r=>api.canonicalSource(r.url))).size,input=rows.reduce((n,r)=>n+r.title.length+r.content.length,0);
  const {calls,chars}=await countNormalizations(()=>runCase(api,c));
  // Before this guard (48926db): 112 scans for 16 candidates and 376 for 64, because both
  // reconciliations merged and protectEvidence scanned title, body and both joined.
  assert.equal(calls.injectionIndicators,candidates,JSON.stringify(calls));
  // Challenge-page checks normalize each provider title once while merging and once
  // when counting removed rows; bodies only behind a challenge-page title.
  assert.equal(calls.normalizeChallenge,2*rows.length,JSON.stringify(calls));
  // All normalization work, in characters per input character: 17 to 19 before, 5.0 now.
  // A second merge or a repeated scan of every row would exceed 6.
  assert.ok(chars<=6*input,'normalized '+chars+' characters for '+input+' input characters ('+(chars/input).toFixed(2)+'x): '+JSON.stringify(calls));
 });
}

// The benchmark checks each case before timing it, so a request whose providers
// failed (and so returned early) cannot be reported as a speedup.
test('merge-cpu workload: every case passes its pre-timing check, and a failing provider is caught',async()=>{
 const cases=buildCases(guardSample());
 for(const c of cases)await checkCase(api,c);
 const c=cases.find(x=>x.fn==='web_search');
 const [query]=Object.keys(c.providers);
 const noTavily={...c,providers:{[query]:{...c.providers[query],tavily:null}}};
 await assert.rejects(checkCase(api,noTavily),/provider errors|rows served/);
});
