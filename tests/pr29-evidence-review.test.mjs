import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {webSearch,reconciledCandidates} from '../src/providers/aggregate.js';
import {utcDay} from '../src/core/search-quality.js';
import {initialState,initializeResearch,ResearchSessions} from '../src/research/session.js';

test('final mirror families must still satisfy publication filters after date conflicts merge',async()=>{
 const old=globalThis.fetch,content=('Storage latency measurements are documented with independent observations and detailed methodology. ').repeat(5);
 globalThis.fetch=async()=>Response.json({code:200,data:[
  {url:'https://one.example/report',title:'Storage latency evidence',content,published_date:'2020-11-27'},
  {url:'https://two.example/copy',title:'Storage latency evidence',content,published_date:'2020-11-28'},
  {url:'https://three.example/independent',title:'Storage latency evidence',content:'A separately worded independent storage latency report.',published_date:'2020-11-28'}
 ]});
 try{
  for(const filter of [{require_published_date:true},{start_date:'2020-11-26'},{end_date:'2020-11-29'},{start_date:'2020-11-26',end_date:'2020-11-29'}]){
   const result=await webSearch({JINA_API_KEY:'fixture'},{query:'storage latency',providers:['jina'],limit:5,...filter});
   assert.deepEqual(result.results.map(r=>r.url),['https://three.example/independent'],JSON.stringify(filter));
   assert.equal(result.results[0].published_date,'2020-11-28');
   assert.equal(result.content_duplicates_removed,1);
  }
 }finally{globalThis.fetch=old;}
});
test('mirror dates on either side of requested bounds are reconciled before filtering',async()=>{
 const old=globalThis.fetch,content=('Storage latency measurements are documented with independent observations and detailed methodology. ').repeat(5);
 globalThis.fetch=async()=>Response.json({code:200,data:[
  {url:'https://one.example/report',title:'Storage latency evidence',content,published_date:'2020-11-27'},
  {url:'https://two.example/copy',title:'Storage latency evidence',content,published_date:'2020-11-28'},
  {url:'https://three.example/independent',title:'Storage latency independent',content:'Independent observations from an unrelated study.',published_date:'2020-11-27'}
 ]});
 try{
  const r=await webSearch({JINA_API_KEY:'fixture'},{query:'storage latency',providers:['jina'],limit:5,end_date:'2020-11-27'});
  assert.deepEqual(r.results.map(x=>x.url),['https://three.example/independent']);
  const other=await webSearch({JINA_API_KEY:'fixture'},{query:'storage latency',providers:['jina'],limit:5,start_date:'2020-11-28'});
  assert.deepEqual(other.results,[]);
 }finally{globalThis.fetch=old;}
});
test('RFC2822 named time zones convert near-midnight publication times to UTC',()=>{
 for(const zone of ['EST','EDT','CST','CDT','MST','MDT','PST','PDT']){
  assert.equal(utcDay('Sun, 01 Mar 2026 23:30:00 '+zone),'2026-03-02',zone);
 }
 assert.equal(utcDay('Sun, 01 Mar 2026 23:30:00 GMT'),'2026-03-01');
 assert.equal(utcDay('Sun, 01 Mar 2026 00:30:00 +0200'),'2026-02-28');
});
test('publication normalization rejects impossible and ambiguous dates and unsupported zones',()=>{
 for(const date of ['30 Feb 2026 12:00:00 EST','2026-02-30T12:00:00Z','03/04/2026','01 Mar 2026 25:00:00 EST','01 Mar 2026 23:70:00 EDT','01 Mar 2026 23:30:00 XYZ']){
  assert.equal(utcDay(date),null,date);
 }
 assert.equal(utcDay('March 1, 2026'),'2026-03-01');
});
function storage(t){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(query,...args){
  if(query.startsWith('CREATE TABLE')){db.exec(query);return {toArray:()=>[]};}
  const rows=db.prepare(query).all(...args);return {toArray:()=>rows,one:()=>rows[0]};
 }};
 const value={sql,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
 initializeResearch(sql);return value;
}
const stable=v=>Array.isArray(v)?v.map(stable):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])):v;
function seedLegacy(saved,args,{now=1000,id='00000000-0000-4000-8000-000000000001'}={}){
 const query=args.query,language='en',max_rounds=args.max_rounds||4,max_sources=8,min_domains=3;
 const provided=(args.angles||[]).map(a=>({query:typeof a==='string'?a:a.query,language:'en',method:'caller_supplied_angle'}));
 const rows=[{query,language,method:'original'},
  {query:query+' official primary source documentation',language,method:'primary_source'},
  {query:query+' limitations conflicting evidence independent assessment',language,method:'counter_evidence'},
  ...provided,{query:query+' updated data methodology',language,method:'methodology'}];
 const seen=new Set(),planned_queries=rows.filter(a=>{if(seen.has(a.query))return false;seen.add(a.query);return true;}).slice(0,max_rounds);
 const state={schema:2,query,language,max_rounds,max_sources,min_domains,planned_queries,searched:[],sources:[],errors:[],status:'ready',revision:0,created_at:now,updated_at:now,expires_at:now+7*86400000};
 const hash=createHash('sha256').update(JSON.stringify(stable({query,language,max_rounds,max_sources,min_domains,planned_queries}))).digest('hex');
 saved.sql.exec('INSERT INTO research_sessions(id,request_key,request_hash,state,revision,expires) VALUES(?,?,?,?,?,?)',id,args.request_key,hash,JSON.stringify(state),0,state.expires_at);
 return {id,state};
}
test('same complete legacy request survives changed caller-angle plan order',async t=>{
 const saved=storage(t),args={action:'start',request_key:'pr29-legacy-complete-01',query:'storage latency',angles:[{query:'battery endurance',language:'en'}],max_rounds:6};
 const {id}=seedLegacy(saved,args),sessions=new ResearchSessions(saved,async()=>assert.fail('retry must not dispatch'),()=>1000);
 assert.equal((await sessions.run(args)).job_id,id);
 await assert.rejects(sessions.run({...args,angles:[{query:'different actual request',language:'en'}]}),{code:'IDEMPOTENCY_CONFLICT'});
});
test('clipped legacy input is explicit while same-key replay recovers the stored job',async t=>{
 const saved=storage(t),args={action:'start',request_key:'pr29-legacy-clipped-01',query:'storage latency',angles:['angle one','angle two','angle three','angle four'],max_rounds:4};
 const {id}=seedLegacy(saved,args),sessions=new ResearchSessions(saved,async()=>({results:[]}),()=>1000);
 const original=await sessions.run(args);assert.equal(original.job_id,id);assert.equal(original.request_identity,'legacy_plan_match_only');
 const ambiguous=await sessions.run({...args,angles:['angle one','angle two','angle three','changed clipped angle']});assert.equal(ambiguous.job_id,id);assert.equal(ambiguous.request_identity,'legacy_plan_match_only');
 assert.equal((await sessions.run({action:'status',job_id:id})).job_id,id);
 const advanced=await sessions.run({action:'advance',job_id:id,expected_revision:0});
 assert.equal(advanced.revision,1);
});
test('four caller angles fit the default and an explicit insufficient budget is rejected',()=>{
 const args={query:'storage latency',angles:['one','two','three','four']};
 const state=initialState(args,1000);
 assert.equal(state.max_rounds,5);
 assert.deepEqual(state.planned_queries.map(x=>x.query),['storage latency','one','two','three','four']);
 assert.throws(()=>initialState({...args,max_rounds:4},1000),{code:'INVALID_ARGUMENT'});
 const duplicate=initialState({query:'storage latency',angles:['one','one','one','one'],max_rounds:2},1000);
 assert.equal(duplicate.planned_queries.length,2);assert.equal(duplicate.max_rounds,2);
});
test('new request fingerprints cannot alias a changed fourth angle',async t=>{
 const saved=storage(t),sessions=new ResearchSessions(saved,async()=>assert.fail('start must not dispatch'),()=>1000);
 const args={action:'start',request_key:'pr29-all-angles-hash-01',query:'storage latency',angles:['one','two','three','four']};
 const first=await sessions.run(args);assert.equal((await sessions.run(args)).job_id,first.job_id);
 await assert.rejects(sessions.run({...args,angles:['one','two','three','changed']}),{code:'IDEMPOTENCY_CONFLICT'});
});

test('legacy default round replay retains job even when generated methodology tail was clipped',async t=>{
 for(const [i,angles] of [[],['battery endurance']].entries()){
  const saved=storage(t),args={action:'start',request_key:'pr29-legacy-default-'+i,query:'storage latency',angles};
  const {id,state}=seedLegacy(saved,args),sessions=new ResearchSessions(saved,async()=>assert.fail('retry must not dispatch'),()=>1000);
  const r=await sessions.run(args);assert.equal(r.job_id,id);assert.equal(r.request_identity,'legacy_plan_match_only');
  assert.deepEqual(JSON.parse(saved.sql.exec('SELECT state FROM research_sessions WHERE id=?',id).one().state),state);
 }
});

test('qualifying dated hit below 100 ineligible hits survives bounded reconciliation',()=>{
 const hits=Array.from({length:120},(_,i)=>({url:'https://irrelevant.example/'+i,title:'storage latency report',content:'storage latency',published_date:'2019-01-01'}));
 hits.push({url:'https://qualifying.example/report',title:'storage latency',content:'independent record',published_date:'2020-11-27'});
 const r=reconciledCandidates([{provider:'fixture',query:'storage latency',results:hits}],{limit:20,start_date:'2020-11-26',end_date:'2020-11-29'},80);
 assert.deepEqual(r.results.map(x=>x.url),['https://qualifying.example/report']);assert.equal(r.truncated,true);assert.equal(r.compared,100);assert.equal(r.observed,121);
});
test('UTC offset rollover beyond a four digit year is never a valid publication date',()=>{
 assert.equal(utcDay('9999-12-31T23:00:00-05:00'),null);
 assert.equal(utcDay('0000-01-01T00:00:00+05:00'),null);
});
