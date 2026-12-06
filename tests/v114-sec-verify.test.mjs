// v1.14.0 fixes from the live connector test: the SEC EDGAR contact, SEC server
// errors, and search_and_verify choosing primary sources with enough time to
// read them. All network calls are stubs.
import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {secEdgarSearch,secContactEmail,SEC_RETRY} from '../src/providers/verticals.js';
import {searchAndVerify,VERIFY_BUDGET} from '../src/research/orchestrate.js';
import {rankForVerification} from '../src/research/source-priority.js';
import {withDeadline,currentRun} from '../src/core/deadline.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
import {errorResult} from '../src/server.js';

const contact={SEC_CONTACT_EMAIL:'research@search-owner.dev'};
const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}
const hit={_id:'0000789019-25-000077:msft-10k_20250630.htm',_source:{form:'10-K',file_date:'2025-07-30',period_ending:'2025-06-30',display_names:['MICROSOFT CORP (MSFT)'],ciks:['0000789019'],adsh:'0000789019-25-000077'}};
const gleif={data:[{id:'INR2EJN1ERAN0W5ZP974',attributes:{entity:{legalName:{name:'MICROSOFT CORPORATION'},jurisdiction:'US-WA',legalAddress:{country:'US'},status:'ACTIVE'},registration:{status:'ISSUED'}}}]};
const live={query:'Microsoft',mode:'filings',forms:['10-K'],start_date:'2025-01-01',end_date:'2025-12-31',limit:2};
const noSleep=async()=>{};

test('SEC contact: a real address is required and placeholder or malformed values are refused',()=>{
 assert.equal(secContactEmail(contact),'research@search-owner.dev');
 assert.equal(secContactEmail({SEC_CONTACT_EMAIL:'  research@search-owner.dev '}),'research@search-owner.dev');
 for(const value of [undefined,'','contact@example.invalid','me@example.com','me@sub.example.org','a@localhost','no-at-sign.dev','a@b','a@b.dev\r\nX-Injected: 1','a b@c.dev','x'.repeat(250)+'@a.dev'])
  assert.equal(secContactEmail({SEC_CONTACT_EMAIL:value}),null,JSON.stringify(value));
});

test('SEC filings without a configured contact fail clearly; GLEIF still answers in mode "both"',async()=>{
 let secCalls=0;
 await mockFetch(async url=>{const u=new URL(url);if(u.hostname==='efts.sec.gov'){secCalls++;return j({hits:{hits:[hit]}});}if(u.hostname==='api.gleif.org')return j(gleif);throw Error('Unexpected '+url);},async()=>{
  await assert.rejects(secEdgarSearch({},live),e=>e.code==='PROVIDER_NOT_CONFIGURED'&&/SEC_CONTACT_EMAIL/.test(e.message)&&/entity/.test(e.hint));
  const both=await secEdgarSearch({SEC_CONTACT_EMAIL:'x@example.invalid'},{...live,mode:'both'});
  assert.equal(both.entities.length,1);assert.equal(both.partial,true);
  assert.deepEqual(both.errors.map(e=>[e.provider,e.code]),[['sec_edgar','PROVIDER_NOT_CONFIGURED']]);
  assert.ok(TOOL_OUTPUT_SCHEMAS.sec_edgar_search.safeParse(both).success);
 });
 assert.equal(secCalls,0,'nothing is sent to SEC without a real contact');
});

test('an SEC server error is retried once with the same request, then succeeds',async()=>{
 const seen=[];let paused=0;
 await mockFetch(async(url,init)=>{seen.push({url:String(url),ua:new Headers(init.headers).get('user-agent')});return seen.length===1?new Response('Internal Server Error',{status:500}):j({hits:{hits:[hit]}});},async()=>{
  const res=await secEdgarSearch(contact,live,{sleep:async ms=>{paused=ms;}});
  assert.equal(res.results.length,1);assert.equal(res.partial,false);
  assert.equal(res.results[0].url,'https://www.sec.gov/Archives/edgar/data/789019/000078901925000077/msft-10k_20250630.htm');
 });
 assert.equal(seen.length,2);assert.equal(seen[0].url,seen[1].url);assert.equal(paused,SEC_RETRY.delay_ms);
 const u=new URL(seen[0].url);
 assert.deepEqual([u.searchParams.get('q'),u.searchParams.get('forms'),u.searchParams.get('startdt'),u.searchParams.get('enddt')],['Microsoft','10-K','2025-01-01','2025-12-31']);
 assert.match(seen[0].ua,/^TareqSearchMCP\/\d+\.\d+\.\d+ research@search-owner\.dev$/);
});

test('SEC errors: two server errors give a specific retryable error; 429, Retry-After and 403 are not retried',async()=>{
 const run=async(reply,args=live)=>{let calls=0;let error;await mockFetch(async()=>{calls++;return reply();},async()=>{try{await secEdgarSearch(contact,args,{sleep:noSleep});}catch(e){error=e;}});return {calls,error};};
 const twice=await run(()=>new Response('',{status:500}));
 assert.equal(twice.calls,SEC_RETRY.attempts);
 assert.equal(twice.error.code,'UPSTREAM_HTTP');assert.equal(twice.error.status,500);
 assert.match(twice.error.message,/SEC EDGAR full-text search returned HTTP 500 \(an SEC server error\) on both attempts/);
 assert.match(twice.error.hint,/mode "entity"/);
 // The MCP error keeps the specific message and hint and says it can be retried.
 const shown=errorResult(twice.error,{tool:'sec_edgar_search',args:live}).structuredContent;
 assert.deepEqual([shown.code,shown.http_status,shown.retryable],['UPSTREAM_HTTP',500,true]);
 assert.equal(shown.hint,twice.error.hint);
 assert.equal((await run(()=>new Response('',{status:429,headers:{'retry-after':'30'}}))).calls,1);
 assert.equal((await run(()=>new Response('',{status:503,headers:{'retry-after':'5'}}))).calls,1,'Retry-After is respected, not shortened');
 const refused=await run(()=>new Response('',{status:403}));
 assert.equal(refused.calls,1);assert.match(refused.error.hint,/SEC_CONTACT_EMAIL/);
 assert.equal(refused.error.retryable,false);
 assert.deepEqual([errorResult(refused.error,{tool:'sec_edgar_search'}).structuredContent.retryable,errorResult(refused.error).structuredContent.http_status],[false,403],'a refusal is not shown as retryable');
 // In mode "both" the GLEIF rows survive an SEC failure.
 let error,res;
 await mockFetch(async url=>new URL(url).hostname==='api.gleif.org'?j(gleif):new Response('',{status:500}),async()=>{try{res=await secEdgarSearch(contact,{...live,mode:'both'},{sleep:noSleep});}catch(e){error=e;}});
 assert.equal(error,undefined);assert.equal(res.entities.length,1);assert.equal(res.errors[0].http_status,500);
});

test('the SEC retry is skipped when the tool deadline has no room for it',async()=>{
 let calls=0,error;
 await mockFetch(async()=>{calls++;return new Response('',{status:502});},async()=>{
  await withDeadline(SEC_RETRY.min_remaining_ms,async()=>{try{await secEdgarSearch(contact,live,{sleep:noSleep});}catch(e){error=e;}});
 });
 assert.equal(calls,1);assert.equal(error.status,502);assert.match(error.message,/HTTP 502 \(an SEC server error\)\.$/);
});

// ---- search_and_verify ----
const passage={start:0,end:10,matched_terms:1,quote_match:false,flags:[],quarantined:false,untrusted_excerpt:'excerpt'};
const verified=url=>({url,title:'V '+url,extraction:'direct',source_flags:[],passages:[passage]});
const query='IANA reserved domains example.com documentation';
// The live result: an unrelated copy ranked first, the IANA page lower down.
const liveRows=[
 {url:'https://dev.universitario.pe/iana-example-com-reserved-domain-documentation-wek5.html',title:'IANA example.com reserved domain documentation',content:'example.com reserved by IANA for documentation'},
 {url:'https://en.wikipedia.org/wiki/Example.com',title:'example.com',content:'example.com is reserved for documentation by IANA'},
 {url:'https://www.iana.org/help/example-domains',title:'Example Domains',content:'As described in RFC 2606 and RFC 6761, domains such as example.com are reserved for documentation.'},
 {url:'https://www.rfc-editor.org/rfc/rfc2606',title:'RFC 2606: Reserved Top Level DNS Names',content:'reserved domain names for documentation, such as example.com'}
];
const searchResult=results=>({queries:[query],routing:{category:'technical'},providers:[{provider:'tavily',query}],errors:[],partial:false,results});

test('primary sources are verified first; ranking only reorders and reports why',async()=>{
 const ranked=rankForVerification(liveRows,[query]);
 assert.equal(ranked[0].row.url,'https://www.iana.org/help/example-domains');assert.deepEqual(ranked[0].reasons,['domain_named_in_query']);
 assert.equal(ranked.at(-1).row.url,liveRows[0].url);assert.deepEqual(ranked.at(-1).reasons,['url_repeats_query','non_production_host']);
 assert.equal(ranked.length,liveRows.length,'nothing is dropped');
 // An official domain that is not about the query gets no bonus.
 assert.deepEqual(rankForVerification([{url:'https://www.nasa.gov/mars',title:'Mars rover',content:'rover'}],[query])[0].reasons,['primary_signal_without_query_terms']);
 // Organisations whose domain differs from their name.
 assert.deepEqual(rankForVerification([{url:'https://www.w3.org/TR/html/',title:'HTML spec',content:'W3C HTML specification'}],['W3C HTML specification'])[0].reasons,['domain_named_in_query']);
 let searched;const checked=[];
 const res=await searchAndVerify({},{query,providers:['tavily'],verify_top:1,limit:3,max_passages:1},{search:async(env,a)=>{searched=a;return searchResult(liveRows);},verify:async(env,a)=>{checked.push(a.url);return verified(a.url);}});
 assert.deepEqual(checked,['https://www.iana.org/help/example-domains']);
 assert.equal(searched.limit,VERIFY_BUDGET.candidate_pool,'more candidates than the displayed limit are searched');
 assert.equal(res.search.results.length,3,'the displayed limit is kept');
 assert.deepEqual(res.verified_sources[0].selection,{search_rank:3,reasons:['domain_named_in_query']});
 assert.ok(TOOL_OUTPUT_SCHEMAS.search_and_verify.safeParse(res).success);
});

test('a source that fails or is too slow is replaced by the next candidate',async()=>{
 // Fails outright.
 const checked=[];
 const res=await searchAndVerify({},{query,verify_top:1},{search:async()=>searchResult(liveRows),verify:async(env,a)=>{checked.push(a.url);if(a.url.includes('iana.org'))throw Object.assign(new Error('Origin refused access (HTTP 403)'),{code:'SOURCE_ACCESS_RESTRICTED',status:403});return verified(a.url);}});
 assert.equal(checked.length,2);assert.equal(res.verified_sources.length,1);
 assert.deepEqual(res.verification_errors.map(e=>e.code),['SOURCE_ACCESS_RESTRICTED']);
 assert.equal(res.summary.attempted_verifications,2);assert.equal(res.summary.replacement_verifications,1);
 // Too slow: its time slice ends while the tool still has time for the next one.
 mock.timers.enable({apis:['setTimeout','Date']});
 try{
  const order=[];
  const pending=withDeadline(30000,()=>searchAndVerify({},{query,verify_top:1},{search:async()=>searchResult(liveRows),verify:async(env,a)=>{
   order.push(a.url);
   if(order.length===1){
    const signal=currentRun().signal;
    // The first source hangs until its slice is aborted.
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
   }
   return verified(a.url);
  }}));
  for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));
  mock.timers.tick(30000-VERIFY_BUDGET.replacement_min_ms);
  const out=await pending;
  assert.equal(order.length,2,'the next candidate was read');
  assert.equal(out.verified_sources.length,1);
  assert.deepEqual(out.verification_errors.map(e=>[e.code,e.message]),[['DEADLINE_EXCEEDED','This source did not respond within its share of the time.']]);
  assert.equal(out.summary.deadline_exceeded,undefined,'the tool itself did not run out of time');
 }finally{mock.timers.reset();}
});

test('the search leaves time to read sources, and empty searches say why nothing was verified',async()=>{
 mock.timers.enable({apis:['setTimeout','Date']});
 try{
  let budget;
  const out=await withDeadline(30000,()=>searchAndVerify({},{query,latency_budget_ms:25000},{search:async(env,a)=>{budget=a.latency_budget_ms;return searchResult([]);},verify:async()=>assert.fail('nothing to verify')}));
  assert.equal(budget,30000-VERIFY_BUDGET.reserve_ms,'search budget shrinks to keep the verification reserve');
  assert.equal(out.summary.search_budget_ms,budget);
  assert.equal(out.summary.no_verification_reason,'no_search_results');
 }finally{mock.timers.reset();}
 // Without a tool deadline (local use) the requested budget is kept.
 let budget;
 const out=await searchAndVerify({},{query,latency_budget_ms:20000},{search:async(env,a)=>{budget=a.latency_budget_ms;return {...searchResult([]),errors:[{provider:'you_free',code:'UPSTREAM_HTTP'}],partial:true};}});
 assert.equal(budget,20000);
 assert.equal(out.summary.search_error_count,1);assert.equal(out.summary.no_verification_reason,'no_search_results');
});

test('httpText tells the admission hook when a failure will be retried at once',async()=>{
 const {httpText}=await import('../src/core/http.js');
 const seen=[];
 const hook=async()=>(status,headers,outcome)=>{seen.push({status,retry_pending:!!outcome?.retry_pending});};
 const run=async(response,opts)=>{await mockFetch(async()=>response(),()=>withDeadline(5000,()=>httpText('https://efts.sec.gov/LATEST/search-index?q=x',{pinnedOrigin:'https://efts.sec.gov',...opts}).catch(()=>{}),Infinity,{forceNew:true,beforeFetch:hook}));};
 await run(()=>new Response('',{status:500}),{retryOnStatus:[500]});
 await run(()=>new Response('',{status:500}),{});
 await run(()=>new Response('',{status:503,headers:{'retry-after':'5'}}),{retryOnStatus:[503]});
 await run(()=>new Response('',{status:404}),{retryOnStatus:[500]});
 assert.deepEqual(seen,[{status:500,retry_pending:true},{status:500,retry_pending:false},{status:503,retry_pending:false},{status:404,retry_pending:false}]);
});

// ---- review fixes: lookalike domains, request reserve, replacement rules ----
test('only known authority domains earn the named-domain bonus; lookalikes do not',()=>{
 const rows=[
  {url:'https://iana-support.com/reserved-domains',title:'IANA reserved domains documentation',content:'example.com is reserved for documentation'},
  {url:'https://iana.net/reserved',title:'IANA reserved domains',content:'example.com documentation'},
  {url:'https://www.iana.org/help/example-domains',title:'Example Domains',content:'reserved for documentation'},
  {url:'https://www.iana.org/domains/reserved'}
 ];
 const ranked=rankForVerification(rows,[query]).map(r=>[r.row.url,r.score,r.reasons]);
 assert.deepEqual(ranked,[
  ['https://www.iana.org/help/example-domains',3,['domain_named_in_query']],
  ['https://iana.net/reserved',1,['domain_label_matches_query']],
  ['https://iana-support.com/reserved-domains',0,[]],
  // A missing snippet is no evidence of relevance: the named domain earns nothing.
  ['https://www.iana.org/domains/reserved',0,['primary_signal_without_query_terms','snippet_empty']]
 ]);
});

const okPage=()=>new Response('ok',{headers:{'content-type':'text/plain'}});
test('a search that fans out cannot spend the requests kept for verification',async()=>{
 const {httpText}=await import('../src/core/http.js');
 let searchRequests=0;
 const out=await mockFetch(async()=>okPage(),()=>withDeadline(30000,()=>searchAndVerify({},{query,verify_top:3},{
  // Like a 4-angle, 7-provider search: requests until the budget refuses.
  search:async()=>{try{for(;;){await httpText('https://search.example/?q='+searchRequests);searchRequests++;}}catch(e){assert.equal(e.code,'BUDGET_EXHAUSTED');}return searchResult(liveRows);},
  verify:async(env,a)=>{await httpText(a.url);return verified(a.url);}
 }),24,{forceNew:true}));
 assert.equal(searchRequests,24-3*VERIFY_BUDGET.reserved_requests_per_source);
 assert.equal(out.verified_sources.length,3,JSON.stringify(out.verification_errors));
});

test('a source that used its own request share is replaced while the call has requests left',async()=>{
 const {httpText}=await import('../src/core/http.js');
 const checked=[];
 const out=await mockFetch(async()=>okPage(),()=>withDeadline(30000,()=>searchAndVerify({},{query,verify_top:1},{
  search:async()=>searchResult(liveRows),
  verify:async(env,a)=>{checked.push(a.url);if(checked.length===1)for(;;)await httpText(a.url+'?r='+Math.random());await httpText(a.url);return verified(a.url);}
 }),24,{forceNew:true}));
 assert.equal(checked.length,2);
 assert.deepEqual(out.verification_errors.map(e=>e.code),['BUDGET_EXHAUSTED']);
 assert.equal(out.verified_sources.length,1);assert.equal(out.summary.replacement_verifications,1);
});

test('with little time left, the first source gets half and a replacement can still run',async()=>{
 mock.timers.enable({apis:['setTimeout','Date']});
 try{
  const order=[];
  const pending=withDeadline(18000,()=>searchAndVerify({},{query,verify_top:1},{search:async()=>searchResult(liveRows),verify:async(env,a)=>{
   order.push(a.url);
   if(order.length===1){const signal=currentRun().signal;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));}
   return verified(a.url);
  }}));
  for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));
  mock.timers.tick(9000);
  const out=await pending;
  assert.equal(order.length,2,'the next candidate was read');
  assert.equal(out.verified_sources.length,1);
  assert.equal(out.verification_errors[0].code,'DEADLINE_EXCEEDED');
 }finally{mock.timers.reset();}
});
