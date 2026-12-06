import test from 'node:test';
import assert from 'node:assert/strict';
import {techRegistrySearch,scholarlySearch,VERTICAL_HOSTS} from '../src/providers/verticals.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {TOOL_SCHEMA} from '../src/generated/tool-schema.js';
const json=(v,status=200)=>new Response(JSON.stringify(v),{status,headers:{'content-type':'application/json'}});
const record={name:'rfc9110',title:'HTTP Semantics',abstract:'HTTP',time:'2026-05-20T09:10:00Z',pages:194};
async function mock(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}
test('D05: exact RFC lookup separates Datatracker timestamp from actual month-precision publication',async()=>{
 const calls=[];
 await mock(async url=>{const u=new URL(url);calls.push(u.href);if(u.hostname==='datatracker.ietf.org')return json({objects:[record]});assert.equal(u.href,'https://www.rfc-editor.org/rfc/rfc9110.json');return json({doc_id:'RFC9110',pub_date:'June 2022'});},async()=>{
  const out=await techRegistrySearch({},{query:'RFC 9110',registry:'rfc'});
  const row=out.results[0];assert.equal(row.published_date,null);
  assert.equal(row.publication_year,2022);assert.equal(row.publication_month,6);assert.equal(row.publication_date_precision,'month');
  assert.equal(row.datatracker_time,'2026-05-20T09:10:00Z');assert.equal(row.publication_date_status,'verified_metadata');
  assert.equal(row.publication_date_source_url,'https://www.rfc-editor.org/rfc/rfc9110.json');assert.ok(TOOL_OUTPUT_SCHEMAS.tech_registry_search.safeParse(out).success);
  assert.equal(calls.length,2);
 });
});
test('D05: missing RFC metadata does not turn the Datatracker timestamp into publication',async()=>{
 await mock(async url=>new URL(url).hostname==='datatracker.ietf.org'?json({objects:[record]}):json({},503),async()=>{
  const out=await techRegistrySearch({},{query:'RFC 9110',registry:'rfc'});assert.equal(out.partial,true);const row=out.results[0];assert.equal(row.published_date,null);assert.equal(row.publication_date_status,'metadata_unavailable');assert.equal(row.publication_year,undefined);
 });
});
test('D05: broad RFC lookup does not fan out per result or invent dates',async()=>{
 let calls=0;
 await mock(async()=>{calls++;return json({objects:[record,{...record,name:'rfc9111',title:'HTTP Caching'}]});},async()=>{
  const out=await techRegistrySearch({},{query:'HTTP',registry:'rfc',limit:2});assert.equal(calls,1);assert.equal(out.results.length,2);
  for(const row of out.results){assert.equal(row.published_date,null);assert.equal(row.publication_date_status,'not_requested_for_broad_search');}
 });
});
test('D18: automatic scholarly source selection is visible and truthful',async()=>{
 await mock(async url=>new URL(url).hostname==='api.openalex.org'?json({meta:{count:0},results:[]}):new Response('<feed/>',{headers:{'content-type':'application/atom+xml'}}),async()=>{
  const out=await scholarlySearch({},{query:'latency',source:'auto'});assert.deepEqual(out.selected_sources,['openalex','arxiv']);assert.ok(TOOL_OUTPUT_SCHEMAS.scholarly_search.safeParse(out).success);for(const key of ['selected_sources','source_selection']){const incomplete={...out};delete incomplete[key];assert.equal(TOOL_OUTPUT_SCHEMAS.scholarly_search.safeParse(incomplete).success,false);}assert.equal(out.source_selection,'auto');assert.deepEqual(out.sources.map(s=>s.source),out.selected_sources);
 });
});
test('D17/D18: published MCP descriptions identify current Eurostat dataset and actual auto routing',()=>{
 const euro=TOOL_SCHEMA.find(t=>t.name==='eurostat_data');
 assert.match(euro.description,/prc_hicp_minr/);assert.doesNotMatch(euro.description,/prc_hicp_manr/);
 const scholarly=TOOL_SCHEMA.find(t=>t.name==='scholarly_search');
 assert.match(scholarly.inputSchema.properties.source.description,/auto.*OpenAlex.*arXiv/i);
 assert.match(scholarly.inputSchema.properties.source.description,/Europe PMC.*explicit/i);
});

test('D05: RFC Editor has a separate resource circuit from Datatracker',()=>{assert.equal(VERTICAL_HOSTS['datatracker.ietf.org'],'ietf');assert.equal(VERTICAL_HOSTS['www.rfc-editor.org'],'rfc_editor');});
