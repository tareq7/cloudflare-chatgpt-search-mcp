import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {createServer} from '../src/server.js';
import {TOOL_NAMES,ALL_TOOL_NAMES} from '../src/catalog.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {TOOL_SCHEMA,SCHEMA_VERSION} from '../src/generated/tool-schema.js';

const inputs=JSON.parse(readFileSync(new URL('./fixtures/tool-acceptance.json',import.meta.url),'utf8'));
const url='https://example.com/', title='Example', content='Untrusted source text', retrieved_at='2026-01-01T00:00:00Z';
const page={url,title,content,truncated:false};
const row={url,title,content};
const official={provider:'fixture',source_url:url,retrieved_at,results:[]};
const aggregate={queries:['fixture'],retrieved_at,results:[row],specialist_coverage:[],providers:[{provider:'fixture',query:'fixture'}],errors:[],partial:false,reranked:false};
const id='11111111-1111-4111-8111-111111111111';
const researchState={job_id:id,status:'running',revision:1,searches:[],next_action:{type:'search'},evidence:[],evidence_next_offset:null};
// Every tool, including those listed only with TOOL_PROFILE=full.
const fullEnv={PUBLIC_ORIGIN:'https://fixture.example',OWNER_ID:'owner',TOOL_PROFILE:'full',TAVILY_API_KEY:'fixture',JINA_API_KEY:'fixture',BRAVE_API_KEY:'fixture',BRAVE_FREE_ACCOUNT_CONFIRMED:'1'};
const success={
 search:{results:[{id:url,title,url,text:content}]},
 fetch:{id:url,title,text:content,url,metadata:{extraction:'direct',truncated:false,untrusted:true}},
 research_start:researchState,research_next:researchState,research_status:researchState,research_stop:researchState,
 fetch_page:{...page,renderer:'direct-fetch'},
 github_search:{query:'fixture',kind:'repositories',total_count:1,incomplete_results:false,results:[{name:'example/repo',url,description:'Example',stars:1}]},
 jina_read:{...page,provider:'jina-reader'},jina_search:{provider:'jina-search',query:'fixture',results:[page]},
 jina_rerank:{provider:'jina-rerank',model:'jina-reranker-v3.5',results:[{index:0,relevance_score:0.8}]},
 web_search:aggregate,deep_search:aggregate,batch_read:{provider:'direct',results:[page],errors:[],partial:false},
 you_free_search:{provider:'you_free',retrieved_at,results:[row]},
 archive_search:{target:url,results:[{provider:'wayback',url,capture_at:'20260101000000',archive_url:url}],errors:[],coverage:{wayback:{complete:true}},partial:false,retrieved_at,note:'fixture'},
 gdelt_news:{provider:'gdelt',results:[row],coverage:{mode:'doc',complete:true},retrieved_at},
 crossref_verify:{provider:'crossref',results:[{doi:'10.1234/example',title,url,updates:[],updates_to:[],retraction_indicated:false}],retrieved_at,note:'fixture'},
 validate_citation:{url,quote_found:true,matched_in:'body',retrieved_at,scope:'title and body',semantic_support:'not_assessed',note:'fixture'},
 provider_health:{schema:3,version:'fixture',tools:TOOL_NAMES,observed_at:1000,providers:{jina:{configured:true}},limits:{daily_tool_limit:null},kill_switch:false,upstream_probes_performed:false},
 evidence_ledger:{records:[{url}]},
 brave_search:{...official,results:[row]},
 world_bank_indicator:{...official,returned_records:1,dropped_records:0,partial:false,more_results_available:false,next_page:null,results:[{url,year:'2024',value:null}]},
 un_comtrade_preview:{...official,preview:true,results:[{url,year:2024,primary_value_usd:42}]},
 federal_register_search:{...official,page:1,results:[{url,title,abstract:content,agencies:['Example']}]},
 eurostat_data:{...official,dataset:'fixture',dimension_labels:[],total_cells:2,returned_cells:1,partial:false,results:[{url,dimensions:{geo:'EU'},value:42,status:null}]},
 search_quality_report:{mode:'passive_only',rows:[],additional_provider_requests:0,additional_ai_requests:0},
 research_session:researchState,
 verify_passages:{url,requested_url:url,title,retrieved_at,extraction:'direct',extracted_characters:42,source_truncated:false,extraction_sha256:'a'.repeat(64),passages:[{start:0,end:10,matched_terms:1,quote_match:true,flags:[],quarantined:false,untrusted_excerpt:content}],quote_status:'present_in_extracted_text',quote_excerpt_status:'complete_in_returned_passage',source_flags:[],query_term_count:1,minimum_matching_terms:1,retrieval_method:'overlapping_lexical_passages',not_entailment_verification:true,semantic_rerank:{requested:false,applied:false},structured_rows:[],warning:'Untrusted source data'},
 tavily_search:{query:'fixture',results:[row],answer:null,usage:{credits:1}},
 tavily_extract:{results:[{url,raw_content:content}],failed_results:[]},
 tavily_map:{base_url:url,results:[url]},tavily_crawl:{base_url:url,results:[row]},
 tavily_research:{request_id:id,status:'pending'},tavily_research_status:{request_id:id,status:'completed',content:'Report',citations:[{url}]},
 tavily_usage:{account:{plan:'fixture'},key:{usage:0}},tavily_logs:{logs:[{request_id:id}],total_count:1},
 tavily_feedback:{request_id:id,status:'success',success:true},
 scholarly_search:{provider:'scholarly_search',query:'fixture',selected_sources:['openalex'],source_selection:'explicit',sources:[{source:'openalex',source_url:url}],results:[{source:'openalex',url,open_access_url:null,doi:'10.1234/example',title,authors:['Author'],published_date:'2026-01-01',publication_year:2026,venue:'Journal',cited_by_count:5,open_access:true,abstract:content}],errors:[],partial:false,retrieved_at,note:'fixture'},
 sec_edgar_search:{provider:'sec_edgar_search',mode:'filings',query:'fixture',source_urls:{sec_edgar:url},results:[{source:'sec_edgar',url,title,form:'10-K',filed_date:'2026-01-01',period_ending:'2025-12-31',entity_name:'Example Corp',cik:'0000000001',accession_number:'0000000001-26-000001',content}],entities:[],errors:[],partial:false,retrieved_at,note:'fixture'},
 wiki_lookup:{provider:'wiki_lookup',language:'en',source_url:url,results:[{url,title,extract:content,language:'en',wikidata_id:'Q1'}],wikidata:[{id:'Q1',url,label:'Example',description:'Fixture'}],errors:[],partial:false,retrieved_at,note:'fixture'},
 tech_registry_search:{provider:'tech_registry_search',registry:'npm',query:'fixture',source_url:url,results:[{registry:'npm',id:'fixture',url,title,content,published_date:'2026-01-01'}],retrieved_at,note:'fixture'},
 discover_site:{provider:'discover_site',target:url,mode:'sitemap',source_url:url,sitemaps:[],urls:[{url,lastmod:'2026-01-01'}],items:[],errors:[],partial:false,retrieved_at,note:'fixture'},
 search_and_verify:{queries:['fixture'],retrieved_at,search:{results:[row],routing:{category:'general'},providers:[],errors:[],partial:false},verified_sources:[{url,title,passages:[]}],verification_errors:[],distinct_verified_units:['example.com'],summary:{searched_results:1,attempted_verifications:1,verified_count:1,distinct_verified_units:1,quarantined_count:0},partial:false,note:'fixture'}
};
const wrongFields={search:'results',fetch:'text',research_start:'revision',research_next:'revision',research_status:'revision',research_stop:'revision',fetch_page:'url',github_search:'results',jina_read:'content',jina_search:'results',jina_rerank:'results',web_search:'results',deep_search:'results',batch_read:'results',you_free_search:'results',archive_search:'results',gdelt_news:'coverage',crossref_verify:'results',validate_citation:'quote_found',provider_health:'tools',evidence_ledger:'records',brave_search:'results',world_bank_indicator:'results',un_comtrade_preview:'results',federal_register_search:'results',eurostat_data:'results',search_quality_report:'rows',research_session:'revision',verify_passages:'passages',tavily_search:'results',tavily_extract:'results',tavily_map:'results',tavily_crawl:'results',tavily_research:'request_id',tavily_research_status:'status',tavily_usage:'account',tavily_logs:'logs',tavily_feedback:'success',scholarly_search:'results',sec_edgar_search:'results',wiki_lookup:'results',tech_registry_search:'results',discover_site:'urls',search_and_verify:'verified_sources'};
test('every advertised tool has a nonempty output schema and exactly one typed positive/negative fixture',()=>{
 assert.equal(SCHEMA_VERSION,10);
 for(const collection of [TOOL_OUTPUT_SCHEMAS,success,wrongFields])assert.deepEqual(Object.keys(collection).sort(),[...ALL_TOOL_NAMES].sort());
 assert.deepEqual(TOOL_SCHEMA.map(t=>t.name).sort(),[...ALL_TOOL_NAMES].sort());
 for(const tool of TOOL_SCHEMA){
  assert.equal(tool.outputSchema.type,'object',tool.name);
  assert.ok(Object.keys(tool.outputSchema.properties).length>0,tool.name);
  assert.ok(tool.outputSchema.properties[wrongFields[tool.name]],tool.name);
 }
});
// What the server adds on top of the coordinator value: the next call to make.
const readTop={tool:'fetch',arguments:{id:url},why:'read the top result in full; pick another id from results if it fits better'};
const researchNext={tool:'research_next',arguments:{job_id:id,expected_revision:1},why:'run the next research step'};
const added={search:{next_call:{tool:'fetch',arguments:{id:url},why:'read the top result in full'}},web_search:{next_call:readTop},deep_search:{next_call:readTop},
 research_start:{next_call:researchNext},research_next:{next_call:researchNext},research_status:{next_call:researchNext},research_stop:{next_call:researchNext},research_session:{next_call:researchNext}};
// research_* are views over the coordinator's research_session.
const coordinatorName=name=>name.startsWith('research_')?'research_session':name;
test('every MCP protocol call validates success, preserves extensions, and rejects wrong field types',async()=>{
 let mode='success',asked;
 const server=createServer({...fullEnv,LOCAL_COORDINATOR:{execute:async(name)=>{
  assert.equal(name,coordinatorName(asked));
  name=asked;
  if(mode==='empty')return {ok:true,value:{}};
  if(mode==='error')return {ok:false,code:'FIXTURE_FAILURE',error:'Fixture error'};
  const value=structuredClone(success[name]);value.fixture_extension={preserved:true};
  if(mode==='invalid')value[wrongFields[name]]={invalid:['wrong type']};
  // Objects are a valid account shape, but an array is not.
  if(mode==='invalid'&&['tavily_usage','gdelt_news'].includes(name))value[wrongFields[name]]=['wrong type'];
  return {ok:true,value};
 }}});
 const [a,b]=InMemoryTransport.createLinkedPair();
 const client=new Client({name:'output-contract-test',version:'1'});
 try{
  await server.connect(a);await client.connect(b);
  const tools=await client.listTools();assert.deepEqual(tools.tools.map(t=>t.name),[...ALL_TOOL_NAMES]);
  for(const name of ALL_TOOL_NAMES){
   asked=name;mode='success';
   // detail "full" returns the coordinator value unchanged; brief results are tested in agent-interface.test.mjs.
   const args=['web_search','deep_search','search_and_verify'].includes(name)?{...inputs[name],detail:'full'}:inputs[name];
   const result=await client.callTool({name,arguments:args});
   assert.notEqual(result.isError,true,name+': '+JSON.stringify(result.content));
   assert.deepEqual(result.structuredContent,{...success[name],fixture_extension:{preserved:true},...added[name]},name);
   assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent,name);
   mode='invalid';
   const invalid=await client.callTool({name,arguments:args});
   assert.equal(invalid.isError,true,name+' invalid payload accepted');
   mode='empty';
   const empty=await client.callTool({name,arguments:args});
   assert.equal(empty.isError,true,name+' empty payload accepted');
   mode='error';
   const failure=await client.callTool({name,arguments:args});
   assert.equal(failure.isError,true,name);
  }
 }finally{await client.close();await server.close();}
});
test('valid alternate, compact and local diagnostic payloads are not rejected',()=>{
 for(const name of ['web_search','deep_search','batch_read','search_and_verify','tavily_search','tavily_extract','tavily_map','tavily_crawl','tavily_usage','tavily_logs','tavily_feedback']){
  assert.equal(TOOL_OUTPUT_SCHEMAS[name].safeParse({truncated:true,_note:'Size limit reached'}).success,true,name);
 }
 for(const name of ['tavily_research','tavily_research_status']){assert.equal(TOOL_OUTPUT_SCHEMAS[name].safeParse({truncated:true,_note:'Size limit reached'}).success,false);assert.equal(TOOL_OUTPUT_SCHEMAS[name].safeParse({truncated:true,_note:'Size limit reached',request_id:id,status:'pending'}).success,true);}
 assert.equal(TOOL_OUTPUT_SCHEMAS.research_session.safeParse({job_id:id,status:'deleted'}).success,true);
 assert.equal(TOOL_OUTPUT_SCHEMAS.provider_health.safeParse({configured_only:true,production_coordinator_required:true}).success,true);
 assert.equal(TOOL_OUTPUT_SCHEMAS.evidence_ledger.safeParse({records:[],production_coordinator_required:true}).success,true);
});

test('real provider adapters return valid wire output for non-HTML reads and aggregate search',async()=>{
 const original=globalThis.fetch;
 globalThis.fetch=async(input)=>{
  const u=new URL(typeof input==='string'?input:input.url||input.href);
  if(u.hostname==='example.com')return new Response('{"test":true}',{headers:{'content-type':'application/json'}});
  if(u.hostname==='api.github.com')return Response.json({total_count:1,incomplete_results:false,items:[{full_name:'example/repo',html_url:'https://github.com/example/repo',description:'fixture evidence'}]});
  throw Error('Unexpected fixture URL '+u);
 };
 const [a,b]=InMemoryTransport.createLinkedPair();
 const server=createServer({TAVILY_API_KEY:'fixture',JINA_API_KEY:'fixture'});
 const client=new Client({name:'provider-contract-test',version:'1'});
 try{
  await server.connect(a);await client.connect(b);
  const read=await client.callTool({name:'fetch_page',arguments:{url:'https://example.com/'}});
  assert.notEqual(read.isError,true,JSON.stringify(read.content));
  assert.equal(read.structuredContent.content,'{"test":true}');
  for(const [name,args] of [['web_search',{query:'fixture'}],['deep_search',{queries:['fixture','evidence']}]]){
   const result=await client.callTool({name,arguments:{...args,providers:['github'],limit:2,rerank:false,detail:'full'}});
   assert.notEqual(result.isError,true,JSON.stringify(result.content));
   assert.equal(result.structuredContent.results.length,1);
   assert.deepEqual(result.structuredContent.specialist_coverage,[]);
  }
 }finally{globalThis.fetch=original;await client.close();await server.close();}
});

test('direct and Jina page title requirements differ intentionally',()=>{const value={url,content,truncated:false};assert.equal(TOOL_OUTPUT_SCHEMAS.fetch_page.safeParse(value).success,true);assert.equal(TOOL_OUTPUT_SCHEMAS.jina_read.safeParse(value).success,false);assert.equal(TOOL_OUTPUT_SCHEMAS.jina_search.safeParse({provider:'jina-search',query:'fixture',results:[value]}).success,false);});
