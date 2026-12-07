// D21 collection report: separate tables for authority, relevance, latency,
// reliability and resource usage, computed from a recorded (or synthetic)
// collection and, for relevance, the judged pool its export ingested into.
// The tables are never combined: there is no composite or weighted score.
// Anything the recorded data cannot support is listed as not measured.
import {validateManifest,PROVIDER_POLICY,USAGE_FIELDS,D21_LANGUAGES} from './benchmark-manifest.mjs';
import {evaluatePool} from './judgments.mjs';
import {ingestReplay} from './replay-ingest.mjs';
import {validateCollection,exportReplay} from './d21-collection.mjs';
import {stableJson,sha256} from './replay.mjs';
import {sourceKind,institutionalDomain} from '../../src/core/source-kind.js';

export const REPORT_TABLES=Object.freeze(['authority','relevance','latency','reliability','resource_usage']);
const TITLES={authority:'Authority',relevance:'Relevance',latency:'Latency',reliability:'Reliability',resource_usage:'Resource usage'};
const SOURCE_KINDS=['government_domain','intergovernmental_domain','academic_domain','scholarly_metadata_domain','repository_platform','other_domain'];
const fail=m=>{throw new Error('D21 report: '+m);};
const ratio=(a,b)=>b?a/b:null;
const table=(columns,rows,notes)=>({columns,rows:rows.map(r=>Object.fromEntries(columns.map(c=>[c,r[c]??null]))),notes});
const ranked=p=>PROVIDER_POLICY[p].data==='ranked_urls';

function authorityTable(c,providers){
 const rows=providers.filter(ranked).map(p=>{
  const urls=c.requests.filter(r=>r.provider===p&&r.status==='ok').flatMap(r=>r.ranking);
  const kinds=Object.fromEntries(SOURCE_KINDS.map(k=>[k,0]));
  let institutional=0;
  for(const u of urls){const host=new URL(u).hostname;kinds[sourceKind(host)]++;if(institutionalDomain(host))institutional++;}
  return {provider:p,results:urls.length,...kinds,institutional_share:ratio(institutional,urls.length)};
 });
 return table(['provider','results',...SOURCE_KINDS,'institutional_share'],rows,['Host categories of recorded ranked URLs (src/core/source-kind.js). They are host-category hints, not authentication or an assessment of accuracy. Brave keeps no URLs and is not in this table.']);
}

// The pool must be the one ingested from this collection's export: same
// manifest and recording, and the same recorded rankings.
function checkPool(manifest,c,pool,judgments){
 if(!judgments)fail('the original judgments source is required with a judged pool');
 const replay=exportReplay(manifest,c,{judgments,k:pool.k,rankingProvider:pool.ranking_provider,license:pool.license,allowPartial:true,holdout:c.splits.includes('holdout')});
 const expected=ingestReplay(manifest,replay,{splits:c.splits});
 const {replay_sha256,...actual}=pool;
 if(replay_sha256!==undefined&&replay_sha256!==sha256(JSON.stringify(replay,null,1)+'\n'))fail('the judged pool replay hash differs from the canonical collection export');
 if(stableJson(expected)!==stableJson(actual))fail('the judged pool differs from this collection export (labels, rankings, metadata or splits)');
}

async function relevanceTable(manifest,c,pool,providers,judgments){
 const columns=['provider','language','scored_queries','ndcg_at_k','mrr_at_k','precision_at_k','judged_coverage'];
 if(!pool)return table(columns,[],['No judged pool supplied: relevance is not measured.']);
 checkPool(manifest,c,pool,judgments);
 const rows=[];
 for(const p of providers.filter(p=>ranked(p)&&pool.rankings_by_provider?.[p])){
  const report=await evaluatePool(pool,q=>{const r=pool.rankings_by_provider[p][q.id];if(!Array.isArray(r))fail('missing ranking for '+q.id+' from '+p);return r;},{splits:pool.replay.splits});
  const row=(language,n,m)=>({provider:p,language,scored_queries:n,ndcg_at_k:m?.ndcg_at_k,mrr_at_k:m?.mrr_at_k,precision_at_k:m?.precision_at_k,judged_coverage:m?.judged_coverage});
  rows.push(row('all',report.counts.scored_queries,report.metrics));
  for(const l of D21_LANGUAGES)if(report.by_language[l])rows.push(row(l,report.by_language[l].queries,report.by_language[l].metrics));
 }
 return table(columns,rows,['Judged pool scoring (scripts/lib/judgments.mjs) at k='+pool.k+'. Labels are '+pool.judgment_origin+(pool.judgment_origin==='independent_human'?'.':', not independent human judgments; do not cite these numbers as human-judged relevance.'),'Queries without a relevant judgment are excluded, not scored as zero. Brave keeps no URLs and is not in this table.']);
}

// Nearest-rank percentile.
const percentile=(sorted,p)=>sorted.length?sorted[Math.max(0,Math.ceil(p*sorted.length)-1)]:null;
function latencyTable(c,providers){
 const rows=providers.map(p=>{
  const own=c.requests.filter(r=>r.provider===p),ms=own.filter(r=>r.latency_ms!==null).map(r=>r.latency_ms).sort((a,b)=>a-b);
  return {provider:p,backend:own[0]?.backend??null,samples:ms.length,min_ms:ms[0]??null,p50_ms:percentile(ms,0.5),p95_ms:percentile(ms,0.95),max_ms:ms.at(-1)??null,mean_ms:ms.length?ms.reduce((s,x)=>s+x,0)/ms.length:null};
 });
 return table(['provider','backend','samples','min_ms','p50_ms','p95_ms','max_ms','mean_ms'],rows,['Elapsed time of each dispatched request (ok, error or aborted), measured with the '+(c.origin==='synthetic_fixture'?'fake clock of a synthetic run; these are not live latencies':'injected clock of a recorded run')+'. Percentiles are nearest-rank.']);
}

function reliabilityTable(c,providers){
 const rows=providers.map(p=>{
  const own=c.requests.filter(r=>r.provider===p),n=s=>own.filter(r=>r.status===s).length;
  const ok=own.filter(r=>r.status==='ok'),classes={};
  for(const r of own.filter(r=>r.status==='error'))classes[r.reason]=(classes[r.reason]||0)+1;
  return {provider:p,planned:c.planned.by_provider[p],dispatched:n('ok')+n('error')+n('aborted'),ok:n('ok'),error:n('error'),refused:n('refused'),skipped:n('skipped'),aborted:n('aborted'),
   not_dispatched_after_halt:c.planned.by_provider[p]-own.length,
   zero_results:ok.filter(r=>r.aggregate?r.aggregate.result_count===0:r.ranking.length===0).length,
   dropped_results:ok.reduce((s,r)=>s+(r.dropped_results??0),0),
   error_classes:Object.keys(classes).sort().map(k=>k+'='+classes[k]).join('; ')};
 });
 return table(['provider','planned','dispatched','ok','error','refused','skipped','aborted','not_dispatched_after_halt','zero_results','dropped_results','error_classes'],rows,[
  'Collection status: '+c.status+(c.halt?' at request '+c.halt.seq+' ('+c.halt.reason+')':'')+'. Refused requests never reached a transport.',
  'skipped: a rerank with no candidates (the candidate request failed or returned nothing). dropped_results: rows without a canonical, distinct http(s) URL.']);
}

function resourceTable(c,providers){
 const row=(name,v)=>({row:name,...v});
 const remaining=Object.fromEntries(USAGE_FIELDS.map(k=>[k,c.budgets['max_'+k]-c.usage.prior[k]-c.usage.spent[k]]));
 const rows=[row('budget',Object.fromEntries(USAGE_FIELDS.map(k=>[k,c.budgets['max_'+k]]))),row('prior',c.usage.prior),row('planned',c.planned.usage),row('spent',c.usage.spent),row('remaining',remaining)];
 for(const p of providers){
  const s=Object.fromEntries(USAGE_FIELDS.map(k=>[k,0]));
  for(const r of c.requests)if(r.provider===p&&r.actual)for(const k of USAGE_FIELDS)s[k]+=r.actual[k];
  rows.push(row('spent ('+p+')',s));
 }
 const unmetered=c.requests.filter(r=>r.usage_basis==='reserved_unmetered').length;
 return table(['row',...USAGE_FIELDS],rows,['Usage counters against the manifest budgets. Spent is the transport-metered usage of each dispatched request'+(unmetered?'; '+unmetered+' unmetered requests are charged at their full reservation':'')+'. cost_usd is the declared and metered cost, not a verified billing statement.']);
}

function unsupported(c,pool){
 const list=[
  {metric:'Brave relevance',reason:'Brave is aggregate counts only: no URLs are kept, so its results cannot be matched to judgments.'},
  {metric:'Brave authority',reason:'Brave keeps no URLs or domains, only result and distinct-domain counts.'},
  {metric:'Human-judged relevance',reason:pool?'Labels are '+pool.judgment_origin+', not independent human judgments. Self-declared human provenance is refused at export and ingest.':'No judged pool supplied; self-declared human provenance is refused at export and ingest.'},
  {metric:'Composite or aggregate score',reason:'Deliberately not computed: the tables measure different things and are not combined or weighted.'},
  {metric:'Statistical significance',reason:'5 queries per language and split; no confidence intervals or tests are computed and differences are not evidence of a ranking difference.'},
  {metric:'Answer quality, citation accuracy and freshness',reason:'Not collected: records carry URLs and counts, no page content or dates.'},
  {metric:'Billed cost',reason:'Only declared and transport-metered usage counters are reported; no provider billing statement is verified.'},
 ];
 if(!pool)list.push({metric:'Relevance (no judged pool supplied)',reason:'Export the collection, ingest it with d21-replay-ingest.mjs and pass the pool to measure relevance.'});
 if(c.origin==='synthetic_fixture')list.push({metric:'Live latency and reliability',reason:'Synthetic collection: latencies come from a fake clock and failures from fake transports. No live collection was performed.'});
 if(!c.splits.includes('holdout'))list.push({metric:'Holdout split',reason:'Not collected or analysed; the holdout split needs an explicit opt-in at plan, collect, export, ingest and report.'});
 return list;
}

export async function buildReport(manifestInput,collectionInput,{pool,judgments,holdout=false}={}){
 const {manifest}=validateManifest(manifestInput);
 const c=validateCollection(manifest,collectionInput);
 if(c.splits.includes('holdout')&&!holdout)fail('the collection includes the holdout split; analyse it only with an explicit holdout opt-in');
 const providers=manifest.providers.filter(p=>c.planned.by_provider[p]>0);
 const tables={authority:authorityTable(c,providers),relevance:await relevanceTable(manifest,c,pool,providers,judgments),latency:latencyTable(c,providers),reliability:reliabilityTable(c,providers),resource_usage:resourceTable(c,providers)};
 return {schema:1,kind:'d21-report',manifest:{...c.manifest},origin:c.origin,recorded_at:c.recorded_at,plan_sha256:c.plan_sha256,splits:[...c.splits],status:c.status,halt:c.halt,
  judgment_origin:pool?pool.judgment_origin:null,tables,unsupported:unsupported(c,pool),
  notes:['Each table stands alone; no table is combined with another into a single number.',...(c.origin==='synthetic_fixture'?['Synthetic collection: every number here comes from fake transports and generated data, not from providers.']:[])]};
}

const cell=v=>v===null||v===undefined||v===''?'-':typeof v==='number'&&!Number.isInteger(v)?v.toFixed(3):String(v).replace(/\|/g,'\\|');
export function renderReportMarkdown(report){
 const out=['# D21 collection report','',
  '- Manifest: '+report.manifest.benchmark+' v'+report.manifest.version+' (content_sha256 '+report.manifest.content_sha256+')',
  '- Origin: '+report.origin+', recorded '+report.recorded_at+', plan '+report.plan_sha256,
  '- Splits: '+report.splits.join(', '),
  '- Status: '+report.status+(report.halt?' at request '+report.halt.seq+' ('+report.halt.reason+')':''),
  ...report.notes.map(n=>'- '+n),''];
 for(const name of REPORT_TABLES){
  const t=report.tables[name];
  out.push('## '+TITLES[name],'',...t.notes.map(n=>'> '+n),'');
  if(!t.rows.length){out.push('_No rows._','');continue;}
  out.push('| '+t.columns.join(' | ')+' |','|'+t.columns.map(()=>' --- ').join('|')+'|',...t.rows.map(r=>'| '+t.columns.map(col=>cell(r[col])).join(' | ')+' |'),'');
 }
 out.push('## Unsupported / not measured','',...report.unsupported.map(u=>'- **'+u.metric+'**: '+u.reason),'');
 return out.join('\n');
}
