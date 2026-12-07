import test from 'node:test';
import assert from 'node:assert/strict';
import {creditAccounting,TelemetryWriteBudget,TELEMETRY_DAILY_WRITE_CAPS,baseTraffic,requestTraffic,latencyBucket,histogramSummary,LATENCY_BOUNDS_MS,LATENCY_BUCKETS,BUCKET_COLUMNS,bucketLabels,classifyOutcome,classifyError,OUTCOME_CLASSES,extractionOutcomes,EXTRACTION_OUTCOMES,TRAFFIC_CLASSES} from '../src/core/telemetry.js';

test('deployment class: production only on a public origin, explicit binding limited to known classes',()=>{
 assert.equal(baseTraffic({PUBLIC_ORIGIN:'https://x.example.com'}),'production');
 assert.equal(baseTraffic({}),'test');
 assert.equal(baseTraffic({PUBLIC_ORIGIN:'https://staging.example.com',TELEMETRY_TRAFFIC_CLASS:'synthetic'}),'synthetic');
 assert.equal(baseTraffic({TELEMETRY_TRAFFIC_CLASS:'test'}),'test');
 assert.equal(baseTraffic({TELEMETRY_TRAFFIC_CLASS:'legacy_unclassified'}),'test','legacy is never a writable class');
 assert.equal(baseTraffic({TELEMETRY_TRAFFIC_CLASS:'bogus',PUBLIC_ORIGIN:'https://x.example.com'}),'production');
});
test('a request can only downgrade itself to synthetic, never claim production',()=>{
 assert.equal(requestTraffic('production','synthetic'),'synthetic');
 assert.equal(requestTraffic('production',' Synthetic '),'synthetic');
 assert.equal(requestTraffic('test','production'),'test','header cannot promote test traffic');
 assert.equal(requestTraffic('synthetic','production'),'synthetic');
 assert.equal(requestTraffic('production','test'),'production','unknown downgrade values are ignored, not trusted');
 assert.equal(requestTraffic('production',undefined),'production');
 for(const x of [null,'',{},['synthetic']])assert.ok(TRAFFIC_CLASSES.includes(requestTraffic('production',x)));
});
test('latency histogram is fixed-size, inclusive at bounds, overflow explicit',()=>{
 assert.equal(LATENCY_BUCKETS,12);assert.equal(BUCKET_COLUMNS.length,12);assert.equal(bucketLabels().length,12);
 assert.equal(latencyBucket(0),0);assert.equal(latencyBucket(100),0);assert.equal(latencyBucket(101),1);
 assert.equal(latencyBucket(120000),LATENCY_BOUNDS_MS.length-1);assert.equal(latencyBucket(120001),LATENCY_BOUNDS_MS.length);
 assert.equal(latencyBucket(1e12),LATENCY_BOUNDS_MS.length);
 for(const bad of [-5,NaN,undefined,Infinity*-1])assert.equal(latencyBucket(bad),0);
 for(let i=1;i<LATENCY_BOUNDS_MS.length;i++)assert.ok(LATENCY_BOUNDS_MS[i]>LATENCY_BOUNDS_MS[i-1]);
});
test('histogram quantiles are upper bounds and refuse to guess overflow values',()=>{
 const counts=new Array(12).fill(0);counts[0]=50;counts[3]=45;counts[5]=5;
 const s=histogramSummary(counts);
 assert.equal(s.count,100);assert.equal(s.p50_le_ms,100);assert.equal(s.p95_le_ms,1000);assert.equal(s.p99_le_ms,5000);assert.equal(s.quantile_exceeds_max_bound,false);
 const over=new Array(12).fill(0);over[0]=90;over[11]=10;
 const o=histogramSummary(over);assert.equal(o.p50_le_ms,100);assert.equal(o.p95_le_ms,null);assert.equal(o.p99_le_ms,null);assert.equal(o.overflow,10);assert.equal(o.quantile_exceeds_max_bound,true);
 assert.deepEqual(histogramSummary([]),{count:0,p50_le_ms:null,p95_le_ms:null,p99_le_ms:null,overflow:0,quantile_exceeds_max_bound:false,quantile_basis:'histogram_bucket_upper_bound',small_sample:true});
 // D20: bucket bounds are labelled as such, and small samples are flagged.
 assert.equal(s.quantile_basis,'histogram_bucket_upper_bound');assert.equal(s.small_sample,false);
 const few=new Array(12).fill(0);few[2]=99;assert.equal(histogramSummary(few).small_sample,true);
});
test('outcomes are classified from typed codes; uncoded failures are not guessed',()=>{
 assert.equal(classifyOutcome({results:[{url:'https://a.example.org/'}]}),'success');
 assert.equal(classifyOutcome({results:[]}),'empty');
 assert.equal(classifyOutcome({results:[{}],partial:true}),'partial');
 assert.equal(classifyOutcome({results:[{}],errors:[{code:'X'}]}),'partial');
 assert.equal(classifyOutcome({failed_results:[{}],results:[{}]}),'partial');
 assert.equal(classifyOutcome({results:[],cache:{status:'hit'}}),'cache_hit');
 assert.equal(classifyOutcome({content:'x'}),'success');
 assert.equal(classifyOutcome(undefined),'unclassified_error');
 const cases={PROVIDER_NOT_CONFIGURED:'skipped',PROVIDER_COOLDOWN:'skipped',INVALID_ARGUMENT:'invalid_request',URL_BLOCKED:'invalid_request',BUSY:'busy',ADMISSION_RETRY:'busy',DEADLINE_EXCEEDED:'timeout',ADMISSION_TIMEOUT:'busy',JINA_RATE_LIMITED:'rate_limited',JINA_CREDITS_EXHAUSTED:'auth_or_quota',JINA_UNAVAILABLE:'upstream_error',UPSTREAM_HTTP:'upstream_error',TOOL_FAILED:'unclassified_error'};
 for(const [code,expected] of Object.entries(cases))assert.equal(classifyOutcome(null,{code}),expected,code);
 assert.equal(classifyError({code:'UPSTREAM_HTTP',status:429}),'rate_limited');
 assert.equal(classifyError({code:'TAVILY_HTTP_403',status:403}),'auth_or_quota');
 assert.equal(classifyError(new Error('plain')),'unclassified_error');
 for(const v of Object.values(cases))assert.ok(OUTCOME_CLASSES.includes(v));
});
test('Tavily plan and pay-as-you-go limits (432/433) are quota, not upstream outages',()=>{
 assert.equal(classifyError({code:'TAVILY_HTTP_432',status:432}),'auth_or_quota');
 assert.equal(classifyError({code:'TAVILY_HTTP_433',status:433}),'auth_or_quota');
 assert.equal(classifyOutcome(null,{code:'TAVILY_HTTP_432',status:432}),'auth_or_quota');
 assert.equal(classifyError({code:'TAVILY_HTTP_432',http_status:432}),'auth_or_quota');
 assert.equal(classifyError({code:'UPSTREAM_HTTP',status:432}),'upstream_error','432 is Tavily-specific; other providers are unchanged');
 assert.equal(classifyError({code:'UPSTREAM_HTTP',status:433}),'upstream_error');
 assert.equal(classifyError({code:'TAVILY_HTTP_500',status:500}),'upstream_error');
 assert.equal(classifyError({code:'TAVILY_HTTP_429',status:429}),'rate_limited','rate limit still wins');
});
test('extraction outcomes count attempted pages only and never record URLs or content',()=>{
 const one=(tool,value,error)=>extractionOutcomes(tool,value,error);
 assert.deepEqual(one('fetch_page',{url:'https://secret.example.org/p',content:'private text',extraction:'main',truncated:true}),[{tool:'fetch_page',outcome:'main_content',pages:1,truncated:1}]);
 assert.equal(one('fetch_page',{content:'x',extraction:'body'})[0].outcome,'body_fallback');
 assert.equal(one('fetch_page',{content:'x',extraction:'text'})[0].outcome,'plain_text');
 assert.equal(one('jina_read',{content:'x',provider:'jina-reader'})[0].outcome,'provider_text');
 assert.equal(one('jina_read',{content:'   '})[0].outcome,'empty_text');
 assert.equal(one('fetch_page',null,{code:'PAGE_EMPTY'})[0].outcome,'no_readable_text');
 assert.equal(one('fetch_page',null,{code:'PDF_CONTENT'})[0].outcome,'unsupported_content');
 assert.equal(one('fetch_page',null,{code:'UPSTREAM_HTTP',status:404})[0].outcome,'http_error');
 assert.equal(one('fetch_page',null,{code:'URL_BLOCKED'})[0].outcome,'blocked_or_redirect');
 assert.equal(one('fetch_page',null,{code:'DEADLINE_EXCEEDED'})[0].outcome,'timeout');
 assert.equal(one('fetch_page',null,new Error('x'))[0].outcome,'fetch_failed');
 assert.deepEqual(one('fetch_page',null,{code:'PROVIDER_COOLDOWN'}),[],'skipped calls are not extraction attempts');
 assert.deepEqual(one('fetch_page',null,{code:'BUSY'}),[]);
 assert.deepEqual(one('fetch_page',{content:'x',extraction:'main',cache:{status:'hit'}}),[],'cache hits do not re-measure extraction');
 assert.deepEqual(one('web_search',{results:[]}),[]);
 const batch=one('batch_read',{results:[{content:'a',extraction:'main'},{content:'b',extraction:'main',truncated:true},{content:'c',extraction:'body'}],errors:[{url:'https://x.example.org',code:'PAGE_EMPTY'},{url:'https://y.example.org',code:'UPSTREAM_HTTP'}]});
 assert.deepEqual(batch.find(r=>r.outcome==='main_content'),{tool:'batch_read',outcome:'main_content',pages:2,truncated:1});
 assert.equal(batch.find(r=>r.outcome==='no_readable_text').pages,1);assert.equal(batch.find(r=>r.outcome==='http_error').pages,1);
 assert.deepEqual(one('batch_read',null,{code:'DEADLINE_EXCEEDED'}),[],'a whole-batch failure is not attributed to pages');
 const tav=one('tavily_extract',{results:[{raw_content:'x'},{raw_content:''}],failed_results:[{url:'u'}]});
 assert.deepEqual(tav.map(r=>[r.outcome,r.pages]).sort(),[['empty_text',1],['provider_failed',1],['provider_text',1]]);
 const all=[...batch,...tav,...one('fetch_page',{url:'https://secret.example.org/p',content:'private text',extraction:'main'})];
 for(const r of all)assert.ok(EXTRACTION_OUTCOMES.includes(r.outcome));
 assert.equal(JSON.stringify(all).includes('secret'),false);assert.equal(JSON.stringify(all).includes('private'),false);
 assert.ok(one('batch_read',{results:Array.from({length:500},()=>({content:'a',extraction:'main'}))})[0].pages<=100,'bounded per call');
});
test('batch_read deadline sentinel is a batch-level marker, not an attempted page',()=>{
 const page={url:'https://a.example/',content:'x',extraction:'main'};
 const rows=extractionOutcomes('batch_read',{provider:'direct',results:[page],errors:[{code:'DEADLINE_EXCEEDED'}],partial:true});
 assert.deepEqual(rows,[{tool:'batch_read',outcome:'main_content',pages:1,truncated:0}],'url-less deadline marker must not count as a timeout page');
 assert.deepEqual(extractionOutcomes('batch_read',{provider:'direct',results:[],errors:[{code:'DEADLINE_EXCEEDED'}],partial:true}),[],'marker alone attributes no pages');
 const withPageTimeout=extractionOutcomes('batch_read',{results:[page],errors:[{url:'https://b.example/',code:'DEADLINE_EXCEEDED'},{code:'DEADLINE_EXCEEDED'}],partial:true});
 assert.equal(withPageTimeout.find(r=>r.outcome==='timeout')?.pages,1,'a per-page timeout that identifies its url is still counted once');
 for(const url of ['',null,undefined,42])assert.equal(extractionOutcomes('batch_read',{results:[],errors:[{url,code:'UPSTREAM_HTTP'}]}).length,0,'errors without a usable url are not attributed to pages');
 assert.equal(extractionOutcomes('fetch_page',null,{code:'DEADLINE_EXCEEDED'})[0].outcome,'timeout','single-page tools are unchanged');
});
test('admission rejections never lower quality or extraction metrics; genuine failures still do',async()=>{
 const {directQuality,blankQuality,qualityRates,QUALITY_FIELDS}=await import('../src/core/search-quality.js');
 const now=Date.UTC(2026,0,15);
 const ok={results:[{url:'https://a.example.org/1',published_date:'2026-01-10'}]};
 const tally=(events)=>{
  const q=blankQuality(),extraction=new Map(),outcomes=new Map();
  for(const [tool,value,error] of events){
   for(const row of directQuality(tool,{},value,error,100,now))for(const k of QUALITY_FIELDS)q[k]+=row[k];
   const outcome=classifyOutcome(value,error);outcomes.set(outcome,(outcomes.get(outcome)||0)+1);
   for(const r of extractionOutcomes(tool==='tavily_search'?'fetch_page':tool,value,error))extraction.set(r.outcome,(extraction.get(r.outcome)||0)+r.pages);
  }
  return {q,rates:qualityRates(q),extraction,outcomes};
 };
 const page={content:'x',extraction:'main'};
 const baseline=[['tavily_search',ok],['tavily_search',ok],['fetch_page',page],['fetch_page',page]];
 const base=tally(baseline);
 const admission=[['tavily_search',null,{code:'ADMISSION_TIMEOUT'}],['tavily_search',null,{code:'ADMISSION_RETRY'}],['fetch_page',null,{code:'ADMISSION_TIMEOUT'}],['fetch_page',null,{code:'ADMISSION_RETRY'}]];
 const withAdmission=tally([...baseline,...admission]);
 // Quality: success/error counts, rates and latency are identical to baseline; rejections land only in `skipped`.
 const strip=({samples,skipped,...rest})=>rest;
 assert.deepEqual(strip(withAdmission.q),strip(base.q));
 assert.equal(withAdmission.q.errors,0);assert.equal(withAdmission.q.skipped,2);
 assert.equal(withAdmission.rates.success_rate_pct,base.rates.success_rate_pct);
 assert.equal(withAdmission.rates.success_rate_pct,100);
 assert.equal(withAdmission.rates.low_sample_warning,base.rates.low_sample_warning);
 assert.equal(withAdmission.rates.mean_latency_ms,base.rates.mean_latency_ms);
 // Extraction outcomes: rejections are not page attempts, so the distribution is unchanged.
 assert.deepEqual([...withAdmission.extraction],[...base.extraction]);
 assert.ok(!withAdmission.extraction.has('timeout'));
 // Tool outcomes: admission rejections sit in the separate `busy` bucket, never `timeout` or an error class.
 assert.equal(withAdmission.outcomes.get('busy'),4);assert.equal(withAdmission.outcomes.get('timeout'),undefined);
 // Genuine failures still lower the metrics.
 const genuine=tally([...baseline,['tavily_search',null,{code:'UPSTREAM_HTTP',status:500}],['fetch_page',null,{code:'DEADLINE_EXCEEDED'}]]);
 assert.equal(genuine.q.errors,1);assert.ok(genuine.rates.success_rate_pct<base.rates.success_rate_pct);
 assert.equal(genuine.extraction.get('timeout'),1);
 assert.equal(genuine.outcomes.get('timeout'),1);
});
test('Tavily 432/433 from the real client are quota end to end, with fetch stubbed (no network)',async()=>{
 const tv=await import('../src/tavily/client.js'),env={TAVILY_ENABLED:'1',TAVILY_API_KEY:'fixture-tavily'},orig=globalThis.fetch;
 try{
  for(const status of [432,433]){
   globalThis.fetch=async()=>Response.json({detail:'plan'},{status});
   const error=await tv.tavilySearch(env,{query:'x'}).then(()=>null,e=>e);
   assert.equal(error.code,'TAVILY_HTTP_'+status);
   assert.equal(classifyError(error),'auth_or_quota',String(status));assert.equal(classifyOutcome(null,error),'auth_or_quota');
  }
  globalThis.fetch=async()=>Response.json({},{status:434});
  assert.equal(classifyError(await tv.tavilySearch(env,{query:'x'}).then(()=>null,e=>e)),'upstream_error','other Tavily statuses are unchanged');
 }finally{globalThis.fetch=orig;}
});
test('origin refusals and PDF outcomes keep their bundle classification',()=>{
 for(const code of ['SOURCE_ACCESS_RESTRICTED','SOURCE_BLOCKED'])for(const status of [undefined,401,403]){
  assert.equal(classifyError({code,status}),'upstream_error',code+' '+status+': the origin refused, not our credentials');
  assert.equal(extractionOutcomes('fetch_page',null,{code,status})[0].outcome,'blocked_or_redirect',code);
 }
 const expected={PDF_NO_TEXT_LAYER:'no_readable_text',PDF_CONTENT:'unsupported_content',PDF_INVALID:'unsupported_content',PDF_PARSE_FAILED:'unsupported_content',PDF_UNSUPPORTED_ENCODING:'unsupported_content',PDF_AMBIGUOUS_STRUCTURE:'unsupported_content',PDF_TIME_LIMIT:'timeout',PDF_BYTE_LIMIT:'too_large',PDF_PAGE_LIMIT:'too_large'};
 for(const [code,outcome] of Object.entries(expected)){
  assert.equal(extractionOutcomes('fetch_page',null,{code})[0].outcome,outcome,code);
  assert.equal(extractionOutcomes('batch_read',{results:[],errors:[{url:'https://p.example/a.pdf',code}]})[0].outcome,outcome,'batch '+code);
 }
 assert.equal(OUTCOME_CLASSES.includes('origin_refused'),false,'outcome classes and stored columns are unchanged');
});
test('page failure codes are own-property lookups: prototype keys never select a mapping',()=>{
 for(const code of ['constructor','__proto__','toString','hasOwnProperty','valueOf']){
  assert.equal(extractionOutcomes('fetch_page',null,{code})[0].outcome,'fetch_failed',code);
  assert.deepEqual(extractionOutcomes('batch_read',{results:[],errors:[{url:'https://p.example/',code}]}),[{tool:'batch_read',outcome:'fetch_failed',pages:1,truncated:0}],code);
 }
});
test('the url-less batch deadline marker never reaches per-page rows, even beside real page errors and results',()=>{
 const marker={code:'DEADLINE_EXCEEDED'},page={url:'https://a.example/',content:'x',extraction:'main'};
 const value={provider:'direct',results:[page],errors:[{url:'https://b.example/',code:'PAGE_EMPTY'},marker,{...marker,url:''}],partial:true};
 const rows=extractionOutcomes('batch_read',value);
 assert.equal(rows.reduce((n,r)=>n+r.pages,0),2,'one success + one real page error; both url-less markers excluded');
 assert.equal(rows.some(r=>r.outcome==='timeout'),false);
 assert.equal(classifyOutcome(value,null),'partial','the marker still marks the whole call partial');
 assert.equal(JSON.stringify(rows).includes('example'),false,'no URLs in rows');
});
test('the checked-in placeholder origin is test traffic, never production',()=>{
 for(const origin of ['https://your-worker.your-subdomain.workers.dev','https://Your-Worker.Your-Subdomain.workers.dev/','  https://your-worker.your-subdomain.workers.dev  '])assert.equal(baseTraffic({PUBLIC_ORIGIN:origin}),'test',origin);
 for(const origin of ['https://search.example.com','https://your-worker.your-subdomain.workers.dev.evil.example','https://my-worker.my-subdomain.workers.dev'])assert.equal(baseTraffic({PUBLIC_ORIGIN:origin}),'production',origin);
 assert.equal(baseTraffic({PUBLIC_ORIGIN:'https://your-worker.your-subdomain.workers.dev',TELEMETRY_TRAFFIC_CLASS:'synthetic'}),'synthetic','an explicit class still wins');
 assert.equal(requestTraffic(baseTraffic({PUBLIC_ORIGIN:'https://your-worker.your-subdomain.workers.dev'}),'production'),'test','a header still cannot promote');
});
test('telemetry write budget: per-class daily caps, drops counted, bounded state, persisted in batches',()=>{
 assert.deepEqual(Object.keys(TELEMETRY_DAILY_WRITE_CAPS).sort(),['production','synthetic','test']);
 assert.ok(Object.isFrozen(TELEMETRY_DAILY_WRITE_CAPS));
 assert.ok(Object.values(TELEMETRY_DAILY_WRITE_CAPS).reduce((a,b)=>a+b,0)<=25000,'a quarter of the 100,000 daily rows at most');
 const saved=[],store=new Map(),b=new TelemetryWriteBudget({caps:{production:10,synthetic:3,test:3},flushEvery:4,load:(t,d)=>store.get(t+d)||0,save:(t,d,n)=>{store.set(t+d,n);saved.push([t,d,n]);}});
 assert.equal(b.take('production',1,6),true);assert.equal(b.take('production',1,5),false,'would exceed the cap');assert.equal(b.take('production',1,4),true);assert.equal(b.take('production',1),false);
 assert.deepEqual(b.snapshot('production',1),{traffic:'production',day:1,cap:10,used:10,dropped_since_restart:6});
 assert.equal(b.take('synthetic',1,3),true,'synthetic usage cannot consume production budget, nor vice versa');assert.equal(b.take('synthetic',1),false);
 assert.deepEqual(saved,[['production',1,6],['production',1,10],['synthetic',1,3]],'persisted once per 4 rows or at the cap, not per call');
 for(const bad of ['legacy_unclassified','__proto__','constructor','toString','bogus'])assert.equal(b.take(bad,1),false,bad+' has no budget');
 for(const rows of [0,-1,1.5,NaN,'2'])assert.equal(b.take('test',1,rows),false);
 assert.equal(b.take('production',2),true,'a new day resets usage');assert.equal(b.snapshot('production',2).used,1);assert.equal(b.snapshot('production',2).dropped_since_restart,0);
 assert.equal(b.state.size,1,'only the current day is held in memory');
 const restarted=new TelemetryWriteBudget({caps:{production:10,synthetic:3,test:3},flushEvery:4,load:(t,d)=>store.get(t+d)||0,save:()=>{}});
 assert.equal(restarted.take('synthetic',1),false,'persisted usage survives a restart');
 const broken=new TelemetryWriteBudget({caps:{production:2,synthetic:1,test:1},load:()=>{throw new Error('sql');},save:()=>{throw new Error('sql');}});
 assert.equal(broken.take('production',1,2),true,'storage failures never block or throw');assert.equal(broken.take('production',1),false);
});

test('D20: credit accounting keeps admissions, responses and reported usage separate and never claims zero cost',()=>{
 // 7 attempts: 5 sent (network_ms recorded), 2 refused locally by a cooldown.
 const snap={since:1,providers:[{key:'tavily',count:7,outcomes:{ok:3,empty:1,partial:0,timeout:1,skipped:2},network_ms:{count:5}},{key:'not-a-credit-provider',count:9,outcomes:{ok:9}}]};
 const c=creditAccounting(snap);
 assert.deepEqual(c.providers.tavily,{attempts:7,requests_sent:5,refused_locally:2,upstream_responses:4,failed_after_sending:1,estimated_credits:null});
 assert.equal(c.providers.jina_rerank.attempts,0);
 assert.match(c.reported_usage.source,/60 seconds/);
 assert.ok(!('not-a-credit-provider' in c.providers));
 assert.equal(c.reported_usage.value,null);
 assert.ok(c.caveats.some(x=>/not proof/.test(x)));
 assert.equal(creditAccounting(undefined).providers.tavily.attempts,0);
});

test('D12: a search where every provider failed is an upstream error, not a partial success',()=>{
 assert.equal(classifyOutcome({results:[],errors:[{provider:'tavily',code:'UPSTREAM_HTTP'}],partial:true,no_results_reason:'sources_failed'}),'upstream_error');
 assert.equal(classifyOutcome({results:[{url:'https://a.example/'}],errors:[{provider:'jina',code:'UPSTREAM_HTTP'}],partial:true}),'partial');
 assert.equal(classifyOutcome({results:[],partial:true,no_results_reason:'no_matches'}),'partial');
});
