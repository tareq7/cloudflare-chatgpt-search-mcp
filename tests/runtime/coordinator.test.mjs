import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare,convertV4MiniflareOptions } from 'miniflare';
import { mkdtemp,rm,readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {join} from 'node:path';
test('SQLite coordinator atomically reserves, persists, caps admission and bounds cache', {timeout:60000}, async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-quota-'));let mf,providerCalls=0,providerStatus=200;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  const options={modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},resourcePersistencePath:join(root,'state'),bindings:{OWNER_ID:'test-owner',JINA_API_KEY:'fixture-key'},outboundService:async request=>{const host=new URL(request.url).hostname;if(host==='bad.example.com')return new Response('down',{status:500});if(host==='good.example.com')return new Response('<main><h1>Healthy page</h1><p>Source text.</p></main>',{headers:{'content-type':'text/html'}});assert.equal(host,'s.jina.ai');assert.equal(request.headers.get('authorization'),'Bearer fixture-key');providerCalls++;await new Promise(r=>setTimeout(r,20));if(providerStatus!==200)return new Response('fixture throttle',{status:providerStatus,headers:{'retry-after':'3600'}});return Response.json({code:200,data:[{title:'Official documentation',url:'https://docs.example.com/api',content:'Raw source snippet'}]});}};
  mf=new Miniflare(convertV4MiniflareOptions(options));
  const call=async(method,args=[],owner='one')=>{const r=await mf.dispatchFetch('https://test.example/',{method:'POST',body:JSON.stringify({method,args,owner})});assert.equal(r.status,200);return r.json();};
  const pair=await Promise.all([call('execute',['jina_search',{query:'fixture',limit:3}],'execution'),call('execute',['jina_search',{query:'fixture',limit:3}],'execution')]);
  assert.ok(pair.every(r=>r.ok));assert.equal(providerCalls,1,'identical in-flight requests coalesce');
  const cached=await call('execute',['jina_search',{limit:3,query:'fixture'}],'execution');assert.equal(cached.value.cache.status,'hit');assert.equal(providerCalls,1,'cache prevents a second dispatch');
  const spaced=await call('execute',['jina_search',{limit:3,query:'  fixture \n'}],'execution');assert.equal(spaced.value.cache.status,'hit','whitespace-only query differences share one cache entry');assert.equal(providerCalls,1);
  for(const legacy of ['multi_search','gemini_free_research'])assert.equal((await call('execute',[legacy,{query:'fixture'}],'legacy')).code,'UNKNOWN_TOOL','removed legacy tools are rejected without a public origin');assert.equal(providerCalls,1);
  assert.equal((await call('execute',['fetch_page',{url:'https://bad.example.com/'}],'pages')).ok,false);
  const healthy=await call('execute',['fetch_page',{url:'https://good.example.com/'}],'pages');assert.equal(healthy.ok,true,'one failed page host cannot pause unrelated sites');assert.ok(healthy.value.content.includes('Healthy page'));
  providerStatus=429;const beforeThrottle=providerCalls;
  const throttled=await call('execute',['jina_search',{query:'throttle'}],'circuits');assert.equal(throttled.code,'JINA_RATE_LIMITED');assert.equal(throttled.status,429);
  assert.equal((await call('execute',['jina_search',{query:'different throttle'}],'circuits')).code,'PROVIDER_COOLDOWN');assert.equal(providerCalls,beforeThrottle+1,'cooldown prevents another external dispatch');providerStatus=200;
  assert.ok((await call('snapshot',[],'circuits')).providers.jina_search.circuit.blocked_until>=Date.now()+3599000,'one-hour Retry-After is not shortened to thirty minutes');
  await call('seedClaims',[[...Array.from({length:20},(_,i)=>['expired-'+i,Date.now()-1000]),['active-claim',Date.now()+45000]]],'orphan-claims');
  await call('execute',['jina_search',{query:'fixture'}],'orphan-claims');
  const remainingClaims=await call('claimKeys',[],'orphan-claims');assert.equal(remainingClaims.length,13,'each new operation prunes at most eight expired crash claims');assert.ok(remainingClaims.includes('active-claim'),'active uncertain work is never pruned');
  const now=Date.UTC(2026,9,21,12);
  const initial=await Promise.all(Array.from({length:105},(_,i)=>call('reserve',['page','g'+i,now,now+45000])));
  assert.equal(initial.filter(x=>x.ok).length,105,'former daily page ceiling removed');
  assert.equal((await call('reserve',['page','g0',now,now+45000])).code,'RESERVATION_EXISTS');
  await mf.dispose();mf=new Miniflare(convertV4MiniflareOptions(options));
  const durableHit=await call('execute',['jina_search',{query:'fixture',limit:3}],'execution');assert.equal(durableHit.value.cache.status,'hit');assert.equal(providerCalls,3,'cache survives coordinator restart');
  assert.equal((await call('execute',['jina_search',{query:'after throttle restart'}],'circuits')).code,'PROVIDER_COOLDOWN');assert.equal(providerCalls,3,'cooldown persists after restart');
  assert.equal((await call('snapshot',[],'execution')).today_tool_admissions,5,'cache hits (including the whitespace-variant hit) and restart cache reads count as tool admissions');
  assert.equal((await call('reserve',['page','after-restart',now,now+45000])).ok,true);
  assert.equal((await call('reserve',['page','next-utc-day',now+13*3600000,now+13*3600000+45000])).ok,true,'UTC day resets page quota');
  assert.equal((await call('reserve',['page','next-rolling-day',now+86400001,now+86445001])).ok,true);
  for(const provider of ['jina_search','jina_reader','github','tavily']){
   const count=provider==='github'?505:provider==='tavily'?205:105;
   for(let i=0;i<count;i++){assert.equal((await call('reserve',[provider,'unlimited-'+i,now,now+15000],'unlimited')).ok,true);await call('finish',[provider,'unlimited-'+i],'unlimited');}
  }
  for(let i=0;i<505;i++){assert.equal((await call('reserve',['tool','unlimited-'+i,now,now+15000],'unlimited')).ok,true);await call('finish',['tool','unlimited-'+i],'unlimited');}
  const unlimited=await call('snapshot',[],'unlimited');assert.equal(unlimited.limits.credit_limit,null);assert.equal(unlimited.limits.daily_tool_limit,null);
  const admissions=await Promise.all(Array.from({length:8},(_,i)=>call('reserve',['tool','t'+i,now,now+15000],'admission')));
  assert.equal(admissions.filter(x=>x.ok).length,4);
  assert.equal((await call('reserve',['tool','after-expiry',now+16000,now+31000],'admission')).ok,true,'expired leases release concurrency');
  for(let i=0;i<40;i++){assert.equal((await call('reserve',['jina_search','s'+i,now,now+15000],'hourly')).ok,true);await call('finish',['jina_search','s'+i],'hourly');}
  assert.equal((await call('reserve',['jina_search','over-hour',now,now+15000],'hourly')).ok,true);
  for(const removed of ['serpapi','browser'])assert.equal((await call('reserve',[removed,'legacy',now,now+15000],'hourly')).code,'INVALID_RESERVATION');
  for(let i=0;i<260;i++)await call('writeCache',['k'+i,{results:[{title:'fixture',url:'https://example.com/'+i}]},now,3600000],'cache');
  const state=await call('snapshot',[],'cache');assert.ok(state.cache.entries<=256);assert.ok(state.cache.bytes<=8*1024*1024);
  assert.equal(await call('readCache',['k259',now+3600001],'cache'),null);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
test('owner coordinator scopes cached tavily_search results by arguments and owner',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-cache-scope-'));let mf;const dispatched=[];
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'test-owner',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture'},outboundService:async request=>{
   const host=new URL(request.url).hostname;assert.equal(host,'api.tavily.com');const body=await request.json();dispatched.push(body.country||null);assert.deepEqual(body.include_domains,['docs.example.com']);assert.equal(request.headers.get('authorization'),'Bearer fixture');return Response.json({results:[{title:'Limits',url:'https://docs.example.com/limits',content:'CPU source '+dispatched.length}]});
  }}));
  const args={query:'CPU limits',include_domains:['docs.example.com'],max_results:3};
  const call=async(a,owner='owner')=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['tavily_search',a],owner})});assert.equal(r.status,200);return r.json();};
  const first=await call(args);assert.equal(first.ok,true);assert.equal(first.value.results.length,1);assert.equal(first.value.cache.status,'miss');assert.equal(dispatched.length,1);
  const repeat=await call(args);assert.equal(repeat.value.cache.status,'hit');assert.equal(dispatched.length,1);
  await call({...args,country:'saudi arabia'});assert.deepEqual(dispatched,[null,'saudi arabia'],'country is part of shared cache key');
  await call(args,'other-owner');assert.equal(dispatched.length,3,'different coordinator owners cannot share cache');
  const refreshed=await call({...args,fresh:true});assert.equal(refreshed.value.cache.status,'miss');assert.equal(dispatched.length,4);assert.equal(refreshed.value.results[0].content,'CPU source 4');
  const afterRefresh=await call(args);assert.equal(afterRefresh.value.cache.status,'hit');assert.equal(dispatched.length,4);assert.equal(afterRefresh.value.results[0].content,'CPU source 4','fresh refresh replaces the ordinary cache entry');
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('active providers share coordinator admission and cache, retain uncached mutations, expose metrics', {timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-v14-'));let mf;let calls=0;
 try{
 await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'owner',TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture',JINA_API_KEY:'fixture'},outboundService:async req=>{calls++;const u=new URL(req.url);if(u.hostname==='api.tavily.com'){assert.equal(req.headers.get('authorization'),'Bearer fixture');await new Promise(r=>setTimeout(r,30));return Response.json({results:[{url:'https://example.com/',title:'Fixture',content:'source'}]});}if(u.hostname==='s.jina.ai')return Response.json({code:200,data:[{url:'https://example.com/',title:'Fixture',content:'source'}]});return new Response('<main>Fixture</main>',{headers:{'content-type':'text/html'}})}}));
 const call=async(method,args=[],owner='v14')=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method,args,owner})});assert.equal(r.status,200);return r.json()};
 const args={query:'fixture'};
 const pair=await Promise.all([call('execute',['tavily_search',args]),call('execute',['tavily_search',args])]);assert.ok(pair.every(x=>x.ok));assert.equal(calls,1);
 assert.equal((await call('execute',['tavily_search',args])).value.cache.status,'hit');assert.equal(calls,1);
 assert.ok((await call('execute',['tavily_search',{...args,fresh:true}])).ok);assert.equal(calls,2);
 assert.ok((await call('execute',['tavily_search',{...args,fresh:true}])).ok);assert.equal(calls,3);
 const combined=await call('execute',['web_search',{query:'combined'}]);assert.equal(combined.ok,true);assert.equal(combined.value.results.length,1);assert.deepEqual(combined.value.results[0].providers,['jina','tavily']);assert.equal(calls,5);
 const report=await call('execute',['search_quality_report',{}]);assert.equal(report.ok,true);assert.equal(report.value.additional_provider_requests,0);assert.equal(report.value.additional_ai_requests,0);assert.equal(calls,5,'quality report performs no network requests');
 const t=report.value.rows.find(r=>r.provider==='tavily'),j=report.value.rows.find(r=>r.provider==='jina');assert.equal(t.samples,4,'coalesced/cache requests excluded');assert.equal(j.samples,1);assert.equal(t.comparable_urls,1);assert.equal(t.exclusive_urls,0);assert.equal(j.comparable_urls,1);assert.equal(j.exclusive_urls,0);assert.ok(!JSON.stringify(report.value.rows).includes('example.com'));
 assert.equal((await call('execute',['web_search',{query:'combined'}])).value.cache.status,'hit');assert.equal(calls,5);const daily=await call('execute',['search_quality_report',{view:'daily',provider:'tavily'}]);assert.equal(daily.value.rows[0].samples,4);assert.match(daily.value.rows[0].day,/^\d{4}-\d{2}-\d{2}$/);assert.equal(calls,5);assert.deepEqual((await call('execute',['search_quality_report',{}],'other-owner')).value.rows,[]);assert.equal(calls,5);
 await call('execute',['tavily_feedback',{request_id:'fixture'}]);await call('execute',['tavily_feedback',{request_id:'fixture'}]);assert.equal(calls,7);
 const telemetry=await call('execute',['search_quality_report',{traffic:'all'}]);assert.ok(telemetry.value.rows.every(r=>r.traffic==='test'),'Miniflare coordinator without PUBLIC_ORIGIN records test traffic only');
 const snapTelemetry=(await call('snapshot')).telemetry;assert.equal(snapTelemetry.traffic,'test');const ts=snapTelemetry.rows.find(r=>r.tool==='tavily_search');assert.ok(ts.outcomes.cache_hit>=1&&ts.outcomes.success>=1);assert.equal(ts.latency.count,ts.calls);assert.ok(calls===7,'telemetry reads perform no network requests');
 const snap=await call('snapshot');assert.equal(snap.providers.tavily.local_allowance_remaining,null);assert.ok(snap.tool_metrics.some(x=>x.tool==='tavily_search'&&x.cache_hits>=1));assert.ok(snap.tool_metrics.some(x=>x.tool==='web_search'));assert.equal(snap.providers.tavily.last_observed.reservations,6);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('Brave responses are ephemeral and never enter the provenance ledger',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-brave-'));let mf,calls=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'brave-test',BRAVE_FREE_ACCOUNT_CONFIRMED:'1',BRAVE_API_KEY:'fixture'},outboundService:async req=>{assert.equal(new URL(req.url).hostname,'api.search.brave.com');assert.equal(req.headers.get('X-Subscription-Token'),'fixture');calls++;return Response.json({type:'search',web:{results:[{url:'https://example.com/brave-fixture',title:'Fixture',description:'Transient content'}]}});}}));
  const call=async(tool,args={})=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:[tool,args],owner:'brave'})});assert.equal(r.status,200);return r.json();};
  const first=await call('brave_search',{query:'fixture'});assert.equal(first.ok,true);assert.equal(first.value.results.length,1);assert.equal(first.value.evidence_id,undefined);assert.equal(first.value.cache,undefined);
  const second=await call('brave_search',{query:'fixture'});assert.equal(second.ok,true);assert.equal(calls,2);assert.equal(second.value.evidence_id,undefined);
  const ledger=await call('evidence_ledger');assert.deepEqual(ledger.value.records,[]);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('archive and GDELT fallbacks work in the actual Worker runtime and respect DOC cooldown',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-public-fallbacks-'));let mf,docCalls=0,plainDoc=false;
 const {gzipSync}=await import('node:zlib');
 const collection='CC-MAIN-2026-47',capture={url:'https://example.com/',status:'200',digest:'fixture',filename:'crawl-data/'+collection+'/segments/test/warc/test.warc.gz',offset:'1',length:'10'};
 const block=gzipSync('com,example)/ 20261101000000 '+JSON.stringify(capture)+'\n');
 const cluster=Buffer.from('com,aaa)/ 20261101000000\tcdx-00000.gz\t0\t'+block.length+'\t1\ncom,zzz)/ 20261101000000\tcdx-00000.gz\t0\t'+block.length+'\t2\n');
 const stamp=new Date(Date.now()-60000);stamp.setUTCSeconds(0,0);
 const gal=gzipSync(JSON.stringify({url:'https://example.com/news',title:'Football report',lang:'en',date:stamp.toISOString()})+'\n');
 const ranged=(bytes,req)=>{const m=/^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range'));assert.ok(m);const start=+m[1],end=Math.min(+m[2],bytes.length-1);return new Response(bytes.subarray(start,end+1),{status:206,headers:{'content-range':'bytes '+start+'-'+end+'/'+bytes.length,'content-length':String(end-start+1)}})};
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'test-fallbacks'},outboundService:async req=>{
   const u=new URL(req.url);
   if(u.hostname==='web.archive.org')return new Response('CDX unavailable',{status:400});
   if(u.hostname==='archive.org')return Response.json({archived_snapshots:{closest:{available:true,status:'200',timestamp:'20261129000000',url:'https://web.archive.org/web/20261129000000/https://example.com/'}}});
   if(u.hostname==='index.commoncrawl.org')return new Response('index unavailable',{status:521});
   if(u.hostname==='data.commoncrawl.org'){if(u.pathname.endsWith('index.html'))return new Response(collection);return ranged(u.pathname.endsWith('cluster.idx')?cluster:block,req);}
   if(u.pathname.startsWith('/gdeltv5/'))return new Response('No sampled NGrams fixture',{status:404});
   if(u.hostname==='api.gdeltproject.org'){docCalls++;return plainDoc?new Response('Please limit requests to one every 120 seconds.',{headers:{'content-type':'text/plain'}}):new Response('Rate limited',{status:429,headers:{'retry-after':'120'}});}
   if(u.pathname.endsWith('feed.rss')){assert.equal(u.hostname,'data.gdeltproject.org');return new Response('<rss><channel><lastBuildDate>'+stamp.toUTCString()+'</lastBuildDate></channel></rss>');}assert.equal(u.hostname,'storage.googleapis.com');assert.ok(u.pathname.startsWith('/data.gdeltproject.org/gdeltv3/gal/'));return new Response(gal);
  }}));
  const call=async(tool,args={},owner='fallbacks')=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:[tool,args],owner})});assert.equal(r.status,200);return r.json()};
  const archive=await call('archive_search',{url:'https://example.com/',limit:2});assert.equal(archive.ok,true);assert.deepEqual(archive.value.results.map(x=>x.provider),['wayback','common_crawl']);assert.equal(archive.value.partial,true);
  const first=await call('gdelt_news',{query:'football',language:'english',limit:1});assert.equal(first.ok,true);assert.equal(first.value.results.length,1);assert.equal(first.value.coverage.mode,'gal_metadata');assert.equal(first.value.partial,true);
  const again=await call('gdelt_news',{query:'football',language:'english',limit:1});assert.equal(again.ok,true);assert.equal(again.value.results.length,1);assert.equal(docCalls,1,'primary DOC 429 circuit prevents another upstream DOC request');assert.equal(again.value.cache.status,'hit_partial');assert.deepEqual(again.value.errors[0],first.value.errors[0]);
  const health=(await call('provider_health')).value;assert.equal(health.providers.wayback_availability.last_observed.last_status,200);assert.equal(health.providers.common_crawl_data.last_observed.last_status,206);assert.equal(health.providers.gdelt_data.last_observed.last_status,200);assert.equal(health.providers.gdelt.circuit.active,true);
  plainDoc=true;const firstPlain=await call('gdelt_news',{query:'football',search_in:'doc'},'plain-throttle');assert.equal(firstPlain.code,'RATE_LIMITED');assert.equal(firstPlain.status,429);
  const secondPlain=await call('gdelt_news',{query:'different',search_in:'doc'},'plain-throttle');assert.equal(secondPlain.code,'PROVIDER_COOLDOWN');assert.equal(docCalls,2,'plain-text DOC throttle must block dispatch before the retry interval');
  const plainHealth=(await call('provider_health',{},'plain-throttle')).value;assert.equal(plainHealth.providers.gdelt.circuit.active,true);assert.ok(plainHealth.providers.gdelt.circuit.blocked_until>=Date.now()+115000);assert.equal(plainHealth.providers.gdelt.last_observed.last_status,429);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('production admission queues a 12-call burst without exceeding four execution leases or two page requests',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-tool-queue-'));let mf,active=0,peak=0,count=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'queue-test'},outboundService:async req=>{count++;active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,80));active--;return new Response('<main><h1>Fixture page</h1><p>Body.</p></main>',{headers:{'content-type':'text/html'}});}}));
  const call=async(i)=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['fetch_page',{url:'https://example.com/page-'+i,fresh:true}],owner:'queue'})});assert.equal(r.status,200);return r.json()};
  const results=await Promise.all(Array.from({length:12},(_,i)=>call(i)));assert.equal(results.filter(x=>x.ok).length,12,JSON.stringify(results.filter(x=>!x.ok)));assert.equal(count,12);assert.ok(peak<=2);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('GDELT DOC spacing begins after the preceding response completes',{timeout:20000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-gdelt-spacing-'));let mf;const ends=[],starts=[];
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'spacing'},outboundService:async req=>{assert.equal(new URL(req.url).hostname,'api.gdeltproject.org');starts.push(Date.now());await new Promise(r=>setTimeout(r,250));ends.push(Date.now());return Response.json({articles:[]});}}));
  const call=async()=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:['gdelt_news',{query:'football',search_in:'doc',fresh:true}],owner:'spacing'})});const data=await r.json();assert.equal(data.ok,true);};
  await call();await call();assert.ok(starts[1]-ends[0]>=4900,'second DOC dispatch honors a five-second completion gap');
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('GitHub primary limit 403 pauses coordinator dispatch until reset',{timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-github-limit-'));let mf,calls=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'github-throttle'},outboundService:async req=>{
    assert.equal(new URL(req.url).hostname,'api.github.com');calls++;
    return new Response('rate limited',{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':String(Math.ceil(Date.now()/1000)+120)}});
  }}));
  const call=async(method,args=[])=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method,args,owner:'github-throttle'})});return r.json()};
  const first=await call('execute',['github_search',{query:'first'}]);assert.equal(first.code,'UPSTREAM_HTTP');assert.equal(first.status,403);
  const second=await call('execute',['github_search',{query:'second'}]);assert.equal(second.code,'PROVIDER_COOLDOWN');assert.equal(calls,1);
  const snapshot=await call('snapshot');assert.ok(snapshot.providers.github.circuit.blocked_until>=Date.now()+115000&&snapshot.providers.github.circuit.blocked_until<=Date.now()+125000);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});

test('RFC metadata cooldown does not block normal RFC page reads or Datatracker',{timeout:60000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'search-rfc-circuit-'));let mf,metadataCalls=0,pageCalls=0,trackerCalls=0;
 try{
  await build({entryPoints:['tests/fixtures/coordinator-worker.js'],bundle:true,format:'esm',platform:'browser',target:'es2022',external:['cloudflare:*','node:*'],outfile:join(root,'worker.mjs'),logLevel:'silent'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:await readFile(join(root,'worker.mjs'),'utf8'),compatibilityDate:'2026-10-07',compatibilityFlags:['nodejs_compat'],durableObjects:{SEARCH_COORDINATOR:{className:'SearchCoordinator',useSQLite:true}},bindings:{OWNER_ID:'rfc-circuit-test'},outboundService:async req=>{
   const u=new URL(req.url);
   if(u.hostname==='datatracker.ietf.org'){trackerCalls++;return Response.json({objects:[{name:'rfc9110',title:'HTTP Semantics',time:'2026-05-20T09:10:00Z'}]});}
   assert.equal(u.hostname,'www.rfc-editor.org');
   if(u.pathname.endsWith('.json')){metadataCalls++;return new Response('temporarily unavailable',{status:503});}
   pageCalls++;return new Response('<html><title>HTTP Semantics</title><main><p>RFC 9110 describes HTTP semantics.</p></main></html>',{headers:{'content-type':'text/html'}});
  }}));
  const call=async(tool,args={})=>{const r=await mf.dispatchFetch('https://fixture.example/',{method:'POST',body:JSON.stringify({method:'execute',args:[tool,args],owner:'rfc-circuit'})});assert.equal(r.status,200);return r.json();};
  const first=await call('tech_registry_search',{query:'RFC 9110',registry:'rfc'});assert.equal(first.ok,true);assert.equal(first.value.partial,true);assert.equal(metadataCalls,1);
  const health=(await call('provider_health')).value;assert.equal(health.providers.rfc_editor.circuit.active,true);assert.notEqual(health.providers.ietf.circuit?.active,true);
  const page=await call('fetch_page',{url:'https://www.rfc-editor.org/rfc/rfc9110.html'});assert.equal(page.ok,true);assert.equal(pageCalls,1);
  const next=await call('tech_registry_search',{query:'RFC 9110',registry:'rfc'});assert.equal(next.ok,true);assert.equal(next.value.partial,true);assert.equal(trackerCalls,2);assert.equal(metadataCalls,1);
 }finally{await mf?.dispose();await rm(root,{recursive:true,force:true});}
});
