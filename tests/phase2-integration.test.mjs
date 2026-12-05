import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {errorResult} from '../src/server.js';
import {ERROR_CATALOG,errorMetadata,countsAsToolHealthFailure} from '../src/core/error-catalog.js';
import {verifyPassages} from '../src/research/passages.js';
import {ResearchSessions,initializeResearch} from '../src/research/session.js';
import {DatabaseSync} from 'node:sqlite';

const schema=TOOL_OUTPUT_SCHEMAS.verify_passages;
const url='https://example.com/doc';
const base=()=>({url,requested_url:url,title:'T',retrieved_at:'2026-01-01T00:00:00.000Z',extraction:'direct',extracted_characters:42,source_truncated:false,extraction_sha256:'a'.repeat(64),passages:[{start:0,end:10,matched_terms:1,quote_match:false,flags:[],quarantined:false,untrusted_excerpt:'x'}],quote_status:'not_requested',quote_excerpt_status:'not_requested',source_flags:[],query_term_count:2,minimum_matching_terms:1,retrieval_method:'lexical',not_entailment_verification:true,semantic_rerank:{requested:false,applied:false},structured_rows:[],warning:'w'});
const provenance=()=>({selected_method:'jina_reader',selection:'reader_after_low_quality_direct',attempts:[{method:'direct',outcome:'low_quality',quality:{flags:['javascript_shell']}},{method:'direct',outcome:'failed',reason:'UPSTREAM_HTTP',status:503}],content_origin:'third_party_rendering',attributed_source_url:url,intermediary:{provider:'jina-reader',role:'rendering_proxy',attribution:'rendered'},fallback_policy:'quality_triggered'});
const truncation=()=>({source_truncated:true,extracted_characters:42,basis:'byte_limit',character_limit:50000,quote_absence_conclusive:false,note:'partial'});

test('verify_passages schema accepts provenance and truncation, and older payloads without them',()=>{
 assert.ok(schema.safeParse({...base(),extraction_provenance:provenance(),truncation:truncation(),fallback_reason:'LOW_EXTRACTION_QUALITY'}).success);
 assert.ok(schema.safeParse(base()).success,'back-compat: fields are optional');
 const {intermediary,...direct}={...provenance(),content_origin:'origin_response'};
 assert.ok(schema.safeParse({...base(),extraction_provenance:direct,truncation:{...truncation(),basis:'none',character_limit:undefined}}).success);
});
test('verify_passages schema rejects malformed provenance, truncation and fallback_reason',()=>{
 const bad=[
  {truncation:{...truncation(),basis:'bogus'}},
  {truncation:{...truncation(),quote_absence_conclusive:'yes'}},
  {truncation:{...truncation(),source_truncated:'no'}},
  {extraction_provenance:{...provenance(),content_origin:'x'}},
  {extraction_provenance:{...provenance(),attempts:[{method:'direct'}]}},
  {extraction_provenance:{...provenance(),attempts:[{method:'direct',outcome:'failed',status:'503'}]}},
  {extraction_provenance:'direct'},{fallback_reason:7},
 ];
 for(const extra of bad)assert.equal(schema.safeParse({...base(),...extra}).success,false,JSON.stringify(extra));
});
const article='Storage latency is measured in milliseconds across the cluster. '.repeat(8);
test('real verifyPassages results validate against the published schema (direct and reader)',async()=>{
 const direct=await verifyPassages({}, {url,query:'storage latency'},{direct:async()=>({url,title:'Doc',content:article}),reader:async()=>assert.fail('no reader')});
 assert.equal(direct.extraction,'direct');
 const d=schema.safeParse(direct);assert.ok(d.success,JSON.stringify(d.error?.issues));
 assert.ok(d.data.extraction_provenance&&d.data.truncation,'loose parse preserves the fields');
 const reader=await verifyPassages({}, {url,query:'storage latency'},{direct:async()=>({url,content:'Please enable JavaScript to view this site.'}),reader:async()=>({url,title:'App',content:article})});
 assert.equal(reader.extraction,'jina_reader');
 const r=schema.safeParse(reader);assert.ok(r.success,JSON.stringify(r.error?.issues));
 assert.equal(r.data.extraction_provenance.content_origin,'third_party_rendering');assert.equal(r.data.fallback_reason,'LOW_EXTRACTION_QUALITY');
});
test('every errorResult has retryable and a hint; error_class only for catalogued codes',()=>{
 const restricted=errorResult(Object.assign(new Error('Origin refused access (HTTP 451)'),{code:'SOURCE_ACCESS_RESTRICTED',status:451}));
 assert.equal(restricted.isError,true);
 assert.deepEqual([restricted.structuredContent.code,restricted.structuredContent.http_status,restricted.structuredContent.retryable,restricted.structuredContent.error_class],['SOURCE_ACCESS_RESTRICTED',451,false,'origin_restriction']);
 assert.match(restricted.structuredContent.hint,/another source/);
 const busy=errorResult(Object.assign(new Error('busy'),{code:'BUSY'}));assert.equal(busy.structuredContent.retryable,true);
 // An uncatalogued code falls back to the generic guide: not retryable, since a deterministic failure would only repeat.
 const unknown=errorResult(Object.assign(new Error('x'),{code:'SOMETHING_ELSE',status:500}));
 assert.equal(unknown.structuredContent.code,'SOMETHING_ELSE');assert.equal(unknown.structuredContent.retryable,false);assert.equal('error_class' in unknown.structuredContent,false);
 assert.equal(typeof unknown.structuredContent.hint,'string');
 const plain=errorResult(new Error('plain')).structuredContent;
 assert.deepEqual([plain.code,plain.retryable,'error_class' in plain],['TOOL_FAILED',false,false]);
 // An explicit retryable on the error wins over the catalog and the guide.
 assert.equal(errorResult(Object.assign(new Error('busy'),{code:'BUSY',retryable:false})).structuredContent.retryable,false);
});
test('only catalogued non-provider codes are excluded from tool health failures',()=>{
 assert.equal(countsAsToolHealthFailure({code:'SOURCE_ACCESS_RESTRICTED'}),false);
 for(const code of ['UPSTREAM_HTTP','SOMETHING_ELSE','TOOL_FAILED',undefined])assert.equal(countsAsToolHealthFailure({code}),true,String(code));
 assert.equal(countsAsToolHealthFailure(undefined),true);assert.equal(countsAsToolHealthFailure(null),true);
 assert.equal(errorMetadata('NOPE'),undefined);assert.equal(errorMetadata('toString'),undefined);assert.equal(errorMetadata('SOURCE_ACCESS_RESTRICTED').cacheable,false);
 assert.ok(Object.isFrozen(ERROR_CATALOG)&&Object.values(ERROR_CATALOG).every(Object.isFrozen));
});
test('every ERROR_CATALOG code is referenced by source outside the catalog',()=>{
 const files=readdirSync('src',{recursive:true}).filter(f=>/\.m?js$/.test(f)&&!f.endsWith('error-catalog.js')&&!f.startsWith('generated'));
 const corpus=files.map(f=>readFileSync('src/'+f,'utf8')).join('\n');
 for(const code of Object.keys(ERROR_CATALOG))assert.ok(new RegExp('[\'"`]'+code+'[\'"`]').test(corpus),code+' is not used in src');
});
test('a research step refused by the origin is recorded as checked, not as retryable',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(q,...a){if(/^\s*CREATE/.test(q)){db.exec(q);return {toArray:()=>[]};}const rows=db.prepare(q).all(...a);return {toArray:()=>rows,one:()=>rows[0]};}};
 const storage={sql,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
 initializeResearch(sql);
 const calls=[];
 const sessions=new ResearchSessions(storage,async(tool,args)=>{
  calls.push(tool);
  if(tool==='web_search')return {results:[{url:'https://restricted.example.com/a',title:'Storage latency measurement',content:'storage latency measurements'}]};
  throw Object.assign(new Error('Origin refused access (HTTP 451)'),{code:'SOURCE_ACCESS_RESTRICTED',status:451});
 });
 const started=await sessions.run({action:'start',request_key:'restricted-source-0001',query:'storage latency',min_domains:1,max_rounds:1,max_sources:2});
 let v=await sessions.run({action:'advance',job_id:started.job_id,expected_revision:started.revision});
 assert.deepEqual(calls,['web_search']);
 v=await sessions.run({action:'advance',job_id:started.job_id,expected_revision:v.revision});
 assert.deepEqual(calls,['web_search','verify_passages']);
 assert.notEqual(v.retryable,true,'an origin restriction is not an admission retry');assert.equal(v.step_error,undefined);
 const raw=JSON.parse(db.prepare('SELECT state FROM research_sessions').get().state);
 const src=raw.sources.find(s=>s.url==='https://restricted.example.com/a');
 assert.equal(src.checked,true);assert.equal(src.error.code,'SOURCE_ACCESS_RESTRICTED');
 assert.equal(raw.errors.at(-1).code,'SOURCE_ACCESS_RESTRICTED');
 assert.equal(raw.sources.some(s=>s.verification),false,'no verification is recorded for a refused source');
});
