import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {scholarlySearch,secEdgarSearch,wikiLookup,techRegistrySearch,discoverSite} from '../src/providers/verticals.js';
import {searchAndVerify} from '../src/research/orchestrate.js';
import {ResearchSessions,initializeResearch} from '../src/research/session.js';
import {classifyQuery,routeProviders} from '../src/core/provider-routing.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

test('scholarly_search queries OpenAlex, arXiv, and Europe PMC, reconstructs inverted abstracts, deduplicates DOI, and blocks XXE',async()=>{
 const arxivAtom=`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
   <id>http://arxiv.org/abs/2601.12345v1</id>
   <published>2026-01-15T12:00:00Z</published>
   <title>Shared DOI Paper</title>
   <summary>arXiv abstract summary.</summary>
   <author><name>Jane Doe</name></author>
   <arxiv:doi>10.1000/shared</arxiv:doi>
   <link title="pdf" href="http://arxiv.org/pdf/2601.12345v1" rel="related" type="application/pdf"/>
  </entry>
  <entry>
   <id>http://arxiv.org/abs/2602.99999v1</id>
   <published>2026-02-20T00:00:00Z</published>
   <title>Unique Preprint &#x2014; Fast Inference</title>
   <summary>Second abstract text.</summary>
   <author><name>Ali Researcher</name></author>
   <link title="pdf" href="https://arxiv.org/pdf/2602.99999v1.pdf"/>
  </entry>
 </feed>`;
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.hostname==='api.openalex.org'){
   return j({meta:{count:1},results:[{
    id:'https://openalex.org/W1',doi:'https://doi.org/10.1000/shared',display_name:'Shared DOI Paper',
    publication_date:'2026-01-15',publication_year:2026,cited_by_count:42,
    open_access:{is_oa:true,oa_url:'https://journal.example/paper.pdf'},
    primary_location:{landing_page_url:'https://journal.example/paper',source:{display_name:'Nature Tests'}},
    authorships:[{author:{display_name:'Jane Doe'}}],
    abstract_inverted_index:{Latency:[0],remained:[1],'12ms':[2]},
   }]});
  }
  if(u.hostname==='export.arxiv.org')return new Response(arxivAtom,{headers:{'content-type':'application/atom+xml'}});
  if(u.hostname==='www.ebi.ac.uk'){
   return j({hitCount:1,resultList:{result:[{pmid:'12345',pmcid:'PMC999',doi:'10.1000/med',title:'Clinical Study',pubYear:'2025',firstPublicationDate:'2025-09-10',citedByCount:7,isOpenAccess:'Y',journalTitle:'Lancet Tests',authorList:{author:[{fullName:'Dr. Sam'}]},abstractText:'<p>Clinical outcome abstract.</p>'}]}});
  }
  throw new Error('Unexpected '+url);
 },async()=>{
  const auto=await scholarlySearch({},{query:'latency',source:'auto',limit:10});
  assert.ok(TOOL_OUTPUT_SCHEMAS.scholarly_search.safeParse(auto).success);
  assert.equal(auto.results.length,2,'duplicate DOI across OpenAlex and arXiv must deduplicate');
  assert.equal(auto.results[0].abstract,'Latency remained 12ms');
  assert.equal(auto.results[0].cited_by_count,42);
  assert.equal(auto.results[1].arxiv_id,'2602.99999v1');
  assert.equal(auto.results[1].open_access_url,'https://arxiv.org/pdf/2602.99999v1.pdf');

  const pmc=await scholarlySearch({},{query:'clinical',source:'europe_pmc',open_access_only:true});
  assert.ok(TOOL_OUTPUT_SCHEMAS.scholarly_search.safeParse(pmc).success);
  assert.equal(pmc.results[0].pmcid,'PMC999');
  assert.equal(pmc.results[0].abstract,'Clinical outcome abstract.');
 });

 // Reject XXE in arXiv XML.
 await mockFetch(async()=>new Response('<!DOCTYPE feed [<!ENTITY xxe "bad">]><feed></feed>'),async()=>{
  await assert.rejects(scholarlySearch({},{query:'xxe',source:'arxiv'}),{code:'INVALID_RESPONSE'});
 });
});

test('sec_edgar_search retrieves EDGAR filings with compliant UA and GLEIF LEI records',async()=>{
 let sawSecUa='';
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='efts.sec.gov'){
   sawSecUa=new Headers(init.headers).get('user-agent')||'';
   return j({hits:{hits:[{_id:'0000320193-26-000010:aapl-20250927.htm',_source:{form:'10-K',file_date:'2025-11-01',period_ending:'2025-09-27',display_names:['Apple Inc. (AAPL)'],ciks:['0000320193'],adsh:'0000320193-26-000010',file_description:'Form 10-K Annual Report'}}]}});
  }
  if(u.hostname==='api.gleif.org'){
   return j({data:[{id:'HWUPKR0MPOU8FGXBT394',attributes:{lei:'HWUPKR0MPOU8FGXBT394',entity:{legalName:{name:'Apple Inc.'},jurisdiction:'US-CA',legalAddress:{country:'US'},status:'ACTIVE'},registration:{status:'ISSUED'}}}]});
  }
  throw new Error('Unexpected '+url);
 },async()=>{
  const res=await secEdgarSearch({SEC_CONTACT_EMAIL:'research@search-owner.dev'},{query:'Apple revenue',mode:'both',forms:['10-K'],start_date:'2025-01-01',end_date:'2026-01-01'});
  assert.ok(TOOL_OUTPUT_SCHEMAS.sec_edgar_search.safeParse(res).success);
  assert.match(sawSecUa,/^TareqSearchMCP\/\d+\.\d+\.\d+ research@search-owner\.dev$/,'SEC receives the configured contact');
  assert.equal(res.results.length,1);
  assert.equal(res.results[0].url,'https://www.sec.gov/Archives/edgar/data/320193/000032019326000010/aapl-20250927.htm');
  assert.equal(res.entities.length,1);
  assert.equal(res.entities[0].lei,'HWUPKR0MPOU8FGXBT394');
 });
});

test('wiki_lookup retrieves multilingual Wikipedia summaries, langlinks, and Wikidata QIDs',async()=>{
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.hostname==='ar.wikipedia.org'){
   return j({query:{pages:[{index:1,title:'الرياض',fullurl:'https://ar.wikipedia.org/wiki/%D8%A7%D9%84%D8%B1%D9%8A%D8%A7%D8%B6',extract:'الرياض هي عاصمة المملكة العربية السعودية.',pageprops:{wikibase_item:'Q3692'},langlinks:[{lang:'en',title:'Riyadh'},{lang:'fr',title:'Riyad'}]}]}});
  }
  if(u.hostname==='www.wikidata.org'){
   return j({search:[{id:'Q3692',label:'الرياض',description:'عاصمة المملكة العربية السعودية'}]});
  }
  throw new Error('Unexpected '+url);
 },async()=>{
  const res=await wikiLookup({},{query:'الرياض',language:'ar',include_wikidata:true,limit:3});
  assert.ok(TOOL_OUTPUT_SCHEMAS.wiki_lookup.safeParse(res).success);
  assert.equal(res.results[0].wikidata_id,'Q3692');
  assert.equal(res.results[0].langlinks.en,'Riyadh');
  assert.equal(res.wikidata[0].id,'Q3692');
 });
});

test('tech_registry_search supports OSV CVEs, npm, PyPI, and IETF RFCs',async()=>{
 await mockFetch(async(url,init)=>{
  const u=new URL(url);
  if(u.hostname==='api.osv.dev'&&u.pathname.includes('/vulns/'))return j({id:'CVE-2026-0001',summary:'Example advisory',details:'Details text',published:'2026-02-01T00:00:00Z',aliases:['GHSA-aaaa-bbbb-cccc']});
  if(u.hostname==='registry.npmjs.org')return j({objects:[{package:{name:'zod',version:'4.6.7',description:'Schema validation',date:'2026-03-01T00:00:00Z',links:{npm:'https://www.npmjs.com/package/zod'}}}]});
  if(u.hostname==='pypi.org')return j({info:{name:'httpx',version:'0.28.1',summary:'Async HTTP client',license:'BSD',requires_python:'>=3.8',package_url:'https://pypi.org/project/httpx/'},releases:{'0.28.1':[{upload_time_iso_8601:'2026-01-10T00:00:00Z'}]}});
  if(u.hostname==='datatracker.ietf.org')return j({objects:[{name:'rfc9110',title:'HTTP Semantics',abstract:'Defines HTTP semantics.',time:'2022-06-01T00:00:00Z',pages:194}]});
  throw new Error('Unexpected '+url+' '+init?.method);
 },async()=>{
  const osv=await techRegistrySearch({},{query:'CVE-2026-0001'});
  assert.ok(TOOL_OUTPUT_SCHEMAS.tech_registry_search.safeParse(osv).success);
  assert.equal(osv.registry,'osv');assert.equal(osv.results[0].id,'CVE-2026-0001');

  const npm=await techRegistrySearch({},{query:'zod',registry:'npm'});
  assert.equal(npm.results[0].id,'zod');assert.equal(npm.results[0].version,'4.6.7');

  const pypi=await techRegistrySearch({},{query:'httpx',registry:'pypi'});
  assert.equal(pypi.results[0].id,'httpx');assert.equal(pypi.results[0].published_date,'2026-01-10');

  const rfc=await techRegistrySearch({},{query:'RFC 9110'});
  assert.equal(rfc.registry,'rfc');assert.equal(rfc.results[0].url,'https://www.rfc-editor.org/rfc/rfc9110');
 });
});

test('discover_site parses robots.txt -> 1-level sitemap index, filters URLs, parses Atom/RSS, and blocks XXE',async()=>{
 await mockFetch(async url=>{
  const u=new URL(url);
  if(u.pathname==='/robots.txt')return new Response('User-agent: *\nDisallow: /admin\nSitemap: https://docs.example.com/sitemap-index.xml\n');
  if(u.pathname==='/sitemap-index.xml')return new Response('<sitemapindex><sitemap><loc>https://docs.example.com/sitemap-docs.xml</loc></sitemap></sitemapindex>');
  if(u.pathname==='/sitemap-docs.xml')return new Response('<urlset><url><loc>https://docs.example.com/workers/limits</loc><lastmod>2026-04-01</lastmod></url><url><loc>https://docs.example.com/blog/other</loc></url></urlset>');
  if(u.pathname==='/feed.xml')return new Response('<rss><channel><item><title>Workers CPU Update</title><link>https://docs.example.com/feed/cpu</link><pubDate>2026-05-01T00:00:00Z</pubDate><description>Free plan details.</description></item></channel></rss>');
  if(u.pathname==='/xxe.xml')return new Response('<!DOCTYPE urlset [<!ENTITY a "b">]><urlset></urlset>');
  throw new Error('Unexpected '+url);
 },async()=>{
  const auto=await discoverSite({},{url:'https://docs.example.com/',mode:'auto',query:'workers'});
  assert.ok(TOOL_OUTPUT_SCHEMAS.discover_site.safeParse(auto).success);
  assert.equal(auto.robots.sitemap_count,1);
  assert.deepEqual(auto.urls,[{url:'https://docs.example.com/workers/limits',lastmod:'2026-04-01'}]);

  const feed=await discoverSite({},{url:'https://docs.example.com/feed.xml',mode:'auto'});
  assert.equal(feed.mode,'rss');
  assert.equal(feed.items.length,1);
  assert.equal(feed.items[0].published_date,'2026-05-01');

  await assert.rejects(discoverSite({},{url:'https://docs.example.com/xxe.xml',mode:'sitemap'}),{code:'INVALID_RESPONSE'});
 });

 // Cross-site Sitemap directives in robots.txt must NOT be auto-fetched (prevents SSRF/third-party probing).
 const fetchedHosts=[];
 await mockFetch(async url=>{
  const u=new URL(url);fetchedHosts.push(u.hostname);
  if(u.pathname==='/robots.txt')return new Response('Sitemap: https://unrelated-third-party.example/sitemap.xml\n');
  if(u.hostname==='site-a.example'&&u.pathname==='/sitemap.xml')return new Response('<urlset><url><loc>https://site-a.example/home</loc></url></urlset>');
  throw new Error('Must not fetch cross-site sitemap '+url);
 },async()=>{
  const res=await discoverSite({},{url:'https://site-a.example/',mode:'auto'});
  assert.deepEqual(fetchedHosts,['site-a.example','site-a.example']);
  assert.deepEqual(res.urls,[{url:'https://site-a.example/home',lastmod:null}]);
 });
});

test('search_and_verify orchestrates search + concurrent distinct-site passage verification in one call',async()=>{
 const verifiedCalls=[];
 const res=await searchAndVerify({},{queries:['cloudflare free cpu limit','durable objects sqlite storage'],verify_top:2,verify_claims:true},{
  search:async(_env,a)=>{
   assert.ok(a.latency_budget_ms<=25000,'search phase must leave budget for verification');
   return {
    queries:['cloudflare free cpu limit','durable objects sqlite storage'],
    routing:{category:'technical',providers:['tavily'],reason:'configured_broad_indexes',suggested_tools:['tech_registry_search','github_search']},
    providers:[{provider:'tavily',query:'cloudflare free cpu limit'}],
    errors:[],partial:false,
    results:[
     {url:'https://developers.cloudflare.com/workers/limits',title:'Limits',content:'Free plan CPU limit is 10 ms.',independence_unit:'cloudflare.com',published_date:'2026-01-10',queries:['cloudflare free cpu limit']},
     {url:'https://blog.cloudflare.com/workers-post',title:'Subdomain duplicate unit',content:'Same site.',independence_unit:'cloudflare.com',queries:['cloudflare free cpu limit']},
     {url:'https://independent.example/review',title:'Independent Review',content:'Confirmed Durable Objects SQLite storage.',independence_unit:'independent.example',published_date:'2026-02-01',queries:['durable objects sqlite storage']},
    ],
   };
  },
  verify:async(_env,a)=>{
   verifiedCalls.push({url:a.url,query:a.query});
   return {url:a.url,title:'Verified '+a.url,extraction:'main',source_flags:[],passages:[{start:0,end:40,matched_terms:3,quote_match:false,flags:[],quarantined:false,untrusted_excerpt:'Cloudflare Workers Free plan CPU limit is 10 ms per request.'}]};
  },
 });
 assert.ok(TOOL_OUTPUT_SCHEMAS.search_and_verify.safeParse(res).success);
 assert.deepEqual(verifiedCalls,[
  {url:'https://developers.cloudflare.com/workers/limits',query:'cloudflare free cpu limit'},
  {url:'https://independent.example/review',query:'durable objects sqlite storage'},
 ],'must pick distinct independence units and verify each hit with its matched query angle');
 assert.equal(res.summary.verified_count,2);
 assert.deepEqual(res.distinct_verified_units,['cloudflare.com','independent.example']);
 assert.ok(res.claim_verification);
 assert.equal(res.partial,false);
});

test('research_session opt-in batch_reads verifies 2 distinct-site candidates in one advance step without changing default mode',async t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const sql={exec(q,...a){if(/^\s*CREATE/.test(q)){db.exec(q);return {toArray:()=>[]};}const rows=db.prepare(q).all(...a);return {toArray:()=>rows,one:()=>rows[0]};}};
 const storage={sql,transactionSync(fn){db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}};
 initializeResearch(sql);

 let concurrent=0,peak=0;
 const sessions=new ResearchSessions(storage,async(tool,args)=>{
  if(tool==='web_search'){
   return {results:[
    {url:'https://a.example/p1',title:'Site A'},
    {url:'https://sub.a.example/p2',title:'Same site A subdomain'},
    {url:'https://b.example/p1',title:'Site B'},
   ]};
  }
  if(tool==='verify_passages'){
   concurrent++;peak=Math.max(peak,concurrent);
   await new Promise(r=>setTimeout(r,30));
   concurrent--;
   return {url:args.url,title:'Doc',extraction_sha256:args.url,source_flags:[],minimum_matching_terms:1,passages:[{matched_terms:2,untrusted_excerpt:'storage latency verified'}]};
  }
  throw new Error('Unexpected '+tool);
 },()=>1000,{rerankAvailable:()=>false});

 let v=await sessions.run({action:'start',request_key:'batch-reads-test-001',query:'storage latency',min_domains:2,max_rounds:2,max_sources:4,stop_when_sufficient:true,batch_reads:true});
 // Step 1: initial search
 v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
 // Step 2: counter-evidence search (required by stop_when_sufficient)
 v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
 assert.equal(v.next_action.type,'batch_read');
 assert.deepEqual(v.next_action.targets.map(x=>x.url),['https://a.example/p1','https://b.example/p1'],'batch_read pairs distinct independence units');
 // Step 3: concurrent batch_read checks both sources in ONE single advance call!
 v=await sessions.run({action:'advance',job_id:v.job_id,expected_revision:v.revision});
 assert.equal(peak,2,'both verify_passages calls must run concurrently');
 assert.equal(v.checked_sources,2);
 assert.equal(v.status,'complete');
});

test('multilingual provider routing classifies AR/FR/finance/CVE queries and emits suggested_tools',()=>{
 assert.equal(classifyQuery('Apple 10-K SEC filing 2025'),'finance');
 assert.equal(classifyQuery('دراسة علمية حول الطاقة الشمسية'),'scholarly');
 assert.equal(classifyQuery('CVE-2026-1234 mitigation'),'technical');
 assert.equal(classifyQuery('RFC 9110 caching'),'technical');
 const r=routeProviders({TAVILY_API_KEY:'k'},['Apple 10-K SEC filing']);
 assert.deepEqual(r.suggested_tools,['sec_edgar_search','world_bank_indicator']);
 const s=routeProviders({TAVILY_API_KEY:'k'},['arxiv transformer paper']);
 assert.ok(s.suggested_tools.includes('scholarly_search'));
});

test('SearchCoordinator caches new verticals and records them in evidence_ledger in real Miniflare runtime',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-v113-rt-'));let mf,calls=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'v113-owner'},outboundService:async req=>{
   calls++;
   const u=new URL(req.url);
   if(u.hostname==='registry.npmjs.org')return Response.json({objects:[{package:{name:'cheerio',version:'1.2.0',description:'HTML parser',date:'2026-01-01T00:00:00Z',links:{npm:'https://www.npmjs.com/package/cheerio'}}}]});
   throw new Error('Unexpected '+u.href);
  }}));
  const call=async(method,args=[])=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method,args,owner:'v113'})});assert.equal(r.status,200);return r.json();};
  const first=await call('execute',['tech_registry_search',{query:'cheerio',registry:'npm',limit:1}]);
  assert.equal(first.ok,true);assert.equal(first.value.cache.status,'miss');assert.ok(first.value.evidence_id);assert.equal(calls,1);
  const second=await call('execute',['tech_registry_search',{query:'cheerio',registry:'npm',limit:1}]);
  assert.equal(second.ok,true);assert.equal(second.value.cache.status,'hit');assert.equal(calls,1,'vertical cache prevents second upstream call');
  const ledger=await call('execute',['evidence_ledger',{limit:5}]);
  assert.equal(ledger.value.records.length,2);
  assert.ok(ledger.value.records[0].sources.includes('https://www.npmjs.com/package/cheerio'));
  const snap=await call('snapshot');
  assert.equal(snap.version,'1.14.0');
  assert.equal(snap.tools.length,25);
  assert.ok(snap.providers.npm_registry&&snap.providers.openalex&&snap.providers.sec_edgar&&snap.providers.wikipedia);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
