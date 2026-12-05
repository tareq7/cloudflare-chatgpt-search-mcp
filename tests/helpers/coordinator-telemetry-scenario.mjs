// Executed by tests/coordinator-telemetry.test.mjs in a child process with the
// stub loader registered. Real coordinator code, real SQLite, no network.
import assert from 'node:assert/strict';
import {sqlContext} from './sql-storage.mjs';
const {SearchCoordinator}=await import('../../src/coordinator.js');
const {LATENCY_BOUNDS_MS,TRAFFIC_CLASSES}=await import('../../src/core/telemetry.js');
globalThis.fetch=async()=>{throw new Error('Scenario must not reach the network');};
const ORIGIN='https://search.example.com';

// 1. Legacy rows are preserved, copied once and labelled legacy_unclassified.
{
 const {ctx}=sqlContext();
 ctx.storage.sql.exec(`CREATE TABLE search_quality(day INTEGER NOT NULL,provider TEXT NOT NULL,category TEXT NOT NULL,language TEXT NOT NULL,samples INTEGER NOT NULL,successes INTEGER NOT NULL,errors INTEGER NOT NULL,skipped INTEGER NOT NULL,partial INTEGER NOT NULL,empty INTEGER NOT NULL,latency_samples INTEGER NOT NULL,latency_ms INTEGER NOT NULL,returned INTEGER NOT NULL,valid_urls INTEGER NOT NULL,distinct_urls INTEGER NOT NULL,duplicates INTEGER NOT NULL,official_domain_urls INTEGER NOT NULL,dated_urls INTEGER NOT NULL,recent_urls INTEGER NOT NULL,comparable_urls INTEGER NOT NULL,exclusive_urls INTEGER NOT NULL,PRIMARY KEY(day,provider,category,language));
  CREATE TABLE tool_metrics(tool TEXT PRIMARY KEY,calls INTEGER NOT NULL,errors INTEGER NOT NULL,cache_hits INTEGER NOT NULL,total_ms INTEGER NOT NULL,max_ms INTEGER NOT NULL);`);
 const today=Math.floor(Date.now()/86400000);
 ctx.storage.sql.exec('INSERT INTO search_quality VALUES(?,?,?,?,7,6,1,0,0,0,7,700,10,10,10,0,0,0,0,0,0)',today,'jina','general','fr');
 ctx.storage.sql.exec("INSERT INTO tool_metrics VALUES('jina_search',9,1,2,900,300)");
 const first=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'}); // restart: migration must not repeat
 const v2=ctx.storage.sql.exec('SELECT traffic,samples FROM search_quality_v2').toArray();
 assert.deepEqual(v2,[{traffic:'legacy_unclassified',samples:7}],'legacy quality copied exactly once, never as production');
 assert.equal(ctx.storage.sql.exec('SELECT COUNT(*) n FROM search_quality').one().n,1,'legacy table left intact for rollback');
 const snap=first.snapshot();
 assert.deepEqual(snap.tool_metrics,[],'legacy tool metrics are not presented as production');
 assert.equal(snap.tool_metrics_legacy_unclassified[0].calls,9);
 const report=first.qualityReport({});
 assert.equal(report.schema,2);assert.equal(report.traffic,'production');
 assert.equal(report.rows[0].traffic,'legacy_unclassified','default view keeps legacy rows visibly labelled');
 assert.deepEqual(first.qualityReport({traffic:'production'}).rows,[],'strict production view excludes legacy');
}

// 2. Production vs synthetic vs test separation through the real execute path.
{
 const {ctx}=sqlContext();
 const c=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 assert.equal(c.trafficBase(),'production');
 const skipped=await c.execute('jina_search',{query:'private query text',language:'fr'});
 assert.equal(skipped.ok,false);assert.equal(skipped.code,'JINA_KEY_REQUIRED');
 const blocked=await c.execute('fetch_page',{url:'http://127.0.0.1/private-path'},{traffic:'synthetic'});
 assert.equal(blocked.ok,false);assert.equal(blocked.code,'URL_BLOCKED');
 const health=await c.execute('provider_health',{},{traffic:'production'});assert.equal(health.ok,true);
 const promoted=await c.execute('provider_health',{},{traffic:'synthetic'});assert.equal(promoted.ok,true);

 const prod=c.telemetryReport({});
 assert.equal(prod.traffic,'production');assert.equal(prod.additional_provider_requests,0);
 assert.deepEqual(prod.rows.map(r=>r.tool).sort(),['jina_search','provider_health']);
 assert.equal(prod.rows.find(r=>r.tool==='jina_search').outcomes.skipped,1);
 assert.equal(prod.rows.find(r=>r.tool==='provider_health').calls,1,'synthetic call not merged into production');
 assert.deepEqual(prod.extraction,[],'synthetic extraction attempt absent from production view');
 const syn=c.telemetryReport({traffic:'synthetic'});
 assert.deepEqual(syn.rows.map(r=>r.tool).sort(),['fetch_page','provider_health']);
 assert.equal(syn.rows.find(r=>r.tool==='fetch_page').outcomes.invalid_request,1);
 assert.deepEqual(syn.extraction.map(({tool,outcome,pages})=>({tool,outcome,pages})),[{tool:'fetch_page',outcome:'blocked_or_redirect',pages:1}]);
 const all=c.telemetryReport({traffic:'all'});
 assert.equal(all.rows.filter(r=>r.tool==='provider_health').length,2,'classes are reported as separate rows, never summed');
 const snap=c.snapshot();
 assert.deepEqual(snap.tool_metrics.map(r=>r.tool).sort(),['jina_search','provider_health']);
 assert.equal(snap.tool_metrics.find(r=>r.tool==='provider_health').calls,1);
 assert.equal(snap.telemetry.traffic,'production');
 const quality=c.qualityReport({});
 assert.equal(quality.rows.length,1);assert.equal(quality.rows[0].traffic,'production');assert.equal(quality.rows[0].skipped,1);
 const text=JSON.stringify([c.telemetryReport({traffic:'all'}),c.qualityReport({traffic:'all'}),snap.telemetry]);
 for(const secret of ['private query text','127.0.0.1','private-path'])assert.equal(text.includes(secret),false,'no raw request data: '+secret);
}

// 3. A non-deployed coordinator is test traffic and cannot be promoted.
{
 const {ctx}=sqlContext();const c=new SearchCoordinator(ctx,{OWNER_ID:'o'});
 await c.execute('provider_health',{},{traffic:'production'});
 assert.deepEqual(c.telemetryReport({traffic:'all'}).rows.map(r=>r.traffic),['test']);
 assert.equal(c.telemetryReport({}).traffic,'test');
}

// 4. MCP header downgrades the whole request, including nested tool calls.
{
 const {ctx}=sqlContext();const c=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 c.mcpHandler=async()=>{await c.execute('provider_health',{});return new Response('ok');};
 await c.handleMcp(new Request(ORIGIN+'/mcp',{method:'POST',headers:{'x-search-mcp-traffic':'synthetic'}}));
 await c.handleMcp(new Request(ORIGIN+'/mcp',{method:'POST',headers:{'x-search-mcp-traffic':'production'}}));
 await c.handleMcp(new Request(ORIGIN+'/mcp',{method:'POST'}));
 const rows=c.telemetryReport({traffic:'all'}).rows.map(r=>[r.traffic,r.calls]).sort();
 assert.deepEqual(rows,[['production',2],['synthetic',1]]);
}

// 5. Histogram buckets, bounded rows and retention.
{
 const {ctx}=sqlContext();const c=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 const now=Date.UTC(2026,11,1,12);
 for(const ms of [50,100,101,999,4000,200000])c.recordOutcome('fetch_page','production','success',ms,[],now);
 c.recordOutcome('fetch_page','production','success',10,[],now-40*86400000);
 c.recordOutcome('fetch_page','production','success',10,[],now); // triggers no prune: same day memo
 c.outcomePrunedDay=undefined;c.recordOutcome('fetch_page','production','timeout',70000,[],now);
 const r=c.telemetryReport({days:30},now).rows[0];
 assert.equal(r.calls,8,'40-day-old row pruned by 30-day retention');
 assert.deepEqual(Object.values(r.latency_histogram),[3,1,0,1,0,1,0,0,0,0,1,1]);
 assert.equal(r.latency.p50_le_ms,250,'4th of 8 samples falls in the 101..250 bucket');assert.equal(r.latency.p95_le_ms,null);assert.equal(r.latency.p99_le_ms,null);assert.equal(r.latency.overflow,1);
 assert.equal(Object.keys(r.latency_histogram).length,LATENCY_BOUNDS_MS.length+1);
 c.recordOutcome('not_a_tool','production','success',1,[],now);
 c.recordOutcome('fetch_page','legacy_unclassified','success',1,[],now);
 c.recordOutcome('fetch_page','production','made_up_outcome',1,[],now);
 c.recordOutcome('fetch_page','production','success',1,[{tool:'fetch_page',outcome:'made_up',pages:1,truncated:0}],now);
 const rows=ctx.storage.sql.exec('SELECT traffic,tool,outcome FROM tool_latency').toArray();
 assert.ok(rows.every(x=>x.tool==='fetch_page'&&x.traffic==='production'&&['success','timeout'].includes(x.outcome)),'only enumerated dimension values are stored');
 assert.equal(ctx.storage.sql.exec('SELECT COUNT(*) n FROM extraction_outcomes').one().n,0);
}
// 6. Telemetry writes are capped per traffic class per day; drops are counted and tools keep working.
{
 const {ctx}=sqlContext();const c=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 c.telemetryBudget.caps={production:6,synthetic:2,test:2};
 for(let i=0;i<5;i++)assert.equal((await c.execute('provider_health',{},{traffic:'production'})).ok,true,'telemetry caps never fail a tool call');
 assert.equal((await c.execute('provider_health',{},{traffic:'synthetic'})).ok,true);
 assert.equal((await c.execute('provider_health',{},{traffic:'synthetic'})).ok,true);
 const rows=c.telemetryReport({traffic:'all'}).rows.map(r=>[r.traffic,r.tool,r.calls]).sort();
 assert.deepEqual(rows,[['production','provider_health',3],['synthetic','provider_health',1]],'3 production calls fit 6 rows; synthetic has its own cap and cannot use production share');
 assert.equal(ctx.storage.sql.exec("SELECT calls FROM tool_metrics_v2 WHERE traffic='production'").one().calls,3,'counter and histogram tables are admitted together');
 const budget=Object.fromEntries(c.telemetryReport({}).write_budget.map(b=>[b.traffic,b]));
 assert.deepEqual([budget.production.cap,budget.production.used,budget.production.dropped_since_restart],[6,6,4]);
 assert.deepEqual([budget.synthetic.used,budget.synthetic.dropped_since_restart],[2,2]);
 c.snapshotMemo=null;
 assert.deepEqual(c.snapshot().telemetry.write_budget,c.telemetryReport({}).write_budget);
 assert.deepEqual(c.qualityReport({}).write_budget,c.telemetryReport({}).write_budget);
 // The cap is persisted, so a Durable Object restart does not reset it.
 const restarted=new SearchCoordinator(ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 restarted.telemetryBudget.caps={production:6,synthetic:2,test:2};
 await restarted.execute('provider_health',{},{traffic:'production'});
 assert.equal(restarted.telemetryReport({}).rows[0].calls,3,'persisted usage keeps the restarted coordinator at its cap');
 assert.ok(ctx.storage.sql.exec("SELECT COUNT(*) n FROM counters WHERE id LIKE 'telemetry_writes:%'").one().n<=TRAFFIC_CLASSES.length,'budget state is bounded to one row per class per day');
 // Quality rows are admitted through the same budget.
 const {blankQuality}=await import('../../src/core/search-quality.js');
 const q=new SearchCoordinator(sqlContext().ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});q.telemetryBudget.caps={production:2,synthetic:1,test:1};
 const mk=provider=>({provider,category:'general',language:'en',...blankQuality(),samples:1,successes:1});
 const count=()=>q.ctx.storage.sql.exec('SELECT COUNT(*) n FROM search_quality_v2').one().n;
 q.recordQuality([mk('jina'),mk('tavily')],Date.now());assert.equal(count(),2,'within the cap');
 q.recordQuality([mk('github')],Date.now());assert.equal(count(),2,'over-cap quality rows are dropped');
}
// Arguments rejected at the MCP boundary are counted as invalid_request for the tool.
{
 const c=new SearchCoordinator(sqlContext().ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 assert.equal(c.recordInputRejection('web_search'),true);
 assert.equal(c.recordInputRejection('research_start'),true);
 assert.equal(c.recordInputRejection('not_a_tool'),false,'unknown names are not recorded');
 assert.equal(c.recordInputRejection({}),false);
 const rows=c.telemetryReport({}).rows;
 assert.equal(rows.find(r=>r.tool==='web_search').outcomes.invalid_request,1);
 assert.equal(rows.find(r=>r.tool==='research_start').outcomes.invalid_request,1);
 assert.equal(rows.some(r=>r.tool==='not_a_tool'),false);
 // Rejections use the daily telemetry write budget: past the cap nothing more is written.
 const capped=new SearchCoordinator(sqlContext().ctx,{PUBLIC_ORIGIN:ORIGIN,OWNER_ID:'o'});
 capped.telemetryBudget.caps={production:2,synthetic:1,test:1};
 const written=Array.from({length:5},()=>capped.recordInputRejection('web_search'));
 assert.deepEqual(written,[true,true,false,false,false]);
 assert.equal(capped.telemetryReport({}).rows.find(r=>r.tool==='web_search').outcomes.invalid_request,2);
}
console.log('COORDINATOR_TELEMETRY_OK');
