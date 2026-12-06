// Strict offline ingest of recorded D21 replay files into a judged pool
// (scripts/lib/judgments.mjs format) that judged-pool.mjs scores and
// ranking-ablation's offlineEvaluate accepts. Consumes recorded data only; it
// never calls a provider and performs no I/O.
//
// Every record must name a manifest query by ID and content hash, a provider
// the manifest allows, and its full usage. Unknown keys are refused at every
// level. Brave records carry aggregate counts only: any URL, title, snippet or
// other result text is rejected, and error messages never echo record values.
import {validateManifest,validateUsage,validatePlans,checkBudgets,strictKeys,PROVIDER_POLICY,USAGE_FIELDS,D21_SPLITS} from './benchmark-manifest.mjs';
import {validatePool,qrels} from './judgments.mjs';

export const REPLAY_ORIGINS=Object.freeze(['synthetic_fixture','recorded']);
export const BRAVE_AGGREGATE_FIELDS=Object.freeze(['result_count','distinct_domain_count']);
const REPLAY_KEYS=['schema','kind','manifest','origin','license','recorded_at','plans','ranking_provider','k','judgment_origin','limitations','assessors','judgments','records'];
const RECORD_KEYS=['query_id','query_sha256','provider','usage'];
const MAX_RANKING=100,MAX_URL=2048;
const fail=message=>{throw new Error('Rejected D21 replay: '+message);};
// Only IDs that look like IDs are echoed; anything else is withheld.
const safeId=v=>typeof v==='string'&&/^[\w.-]{1,100}$/.test(v)?v:'(withheld)';

function validUrl(u){
 if(typeof u!=='string'||u.length>MAX_URL)return false;
 try{const p=new URL(u);return ['http:','https:'].includes(p.protocol)&&!p.username&&!p.password&&p.href===u;}catch{return false;}
}
function validateRanking(ranking,where){
 if(!Array.isArray(ranking)||ranking.length>MAX_RANKING)fail(where+' ranking must list 0..'+MAX_RANKING+' URLs');
 const seen=new Set();
 for(const [i,u] of ranking.entries()){
  if(!validUrl(u))fail(where+' ranking entry '+i+' is not a canonical http(s) URL');
  if(seen.has(u))fail(where+' ranking has a duplicate URL at '+i);
  seen.add(u);
 }
 return ranking;
}

function validateBraveAggregate(record,where){
 const braveFail=m=>fail(where+' (Brave, aggregate counts only): '+m);
 for(const k of Object.keys(record))if(!RECORD_KEYS.includes(k)&&k!=='aggregate')braveFail('unknown non-aggregate key; Brave records may not carry URLs, titles, snippets, descriptions or other result text');
 if(!Object.hasOwn(record,'aggregate'))braveFail('aggregate counts are required');
 strictKeys(record.aggregate,BRAVE_AGGREGATE_FIELDS,where+' Brave aggregate',fail);
 for(const k of BRAVE_AGGREGATE_FIELDS){
  const v=record.aggregate[k];
  if(!Number.isInteger(v)||v<0)braveFail('aggregate '+k+' must be a non-negative integer');
 }
 if(record.aggregate.distinct_domain_count>record.aggregate.result_count)braveFail('aggregate distinct_domain_count exceeds result_count');
 return {result_count:record.aggregate.result_count,distinct_domain_count:record.aggregate.distinct_domain_count};
}

export function ingestReplay(manifestInput,replay,{splits=['dev']}={}){
 const {manifest,queries}=validateManifest(manifestInput);
 if(!Array.isArray(splits)||!splits.length||splits.some(s=>!D21_SPLITS.includes(s)))fail('splits must be chosen from '+D21_SPLITS.join(', '));
 strictKeys(replay,REPLAY_KEYS,'replay',fail);
 if(replay.schema!==1)fail('schema must be 1');
 if(replay.kind!=='d21-replay')fail('kind must be d21-replay');
 strictKeys(replay.manifest,['benchmark','version','content_sha256'],'replay manifest',fail);
 if(replay.manifest.benchmark!==manifest.benchmark||replay.manifest.version!==manifest.version||replay.manifest.content_sha256!==manifest.content_sha256)fail('manifest identity does not match the D21 manifest (benchmark, version and content_sha256)');
 if(!REPLAY_ORIGINS.includes(replay.origin))fail('origin must be one of '+REPLAY_ORIGINS.join(', '));
 // Self-declared provenance is not an independent attestation.
 if(replay.judgment_origin==='independent_human')fail('human judgment provenance is unverified; import trusted independent labels through a separate reviewed pool');
 if(replay.origin==='synthetic_fixture'&&replay.judgment_origin!=='synthetic_fixture')fail('synthetic fixture judgment provenance is inconsistent');
 if(typeof replay.license!=='string'||!replay.license.trim()||replay.license.length>200)fail('license must be a non-empty string');
 if(typeof replay.recorded_at!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(replay.recorded_at)||!Number.isFinite(Date.parse(replay.recorded_at)))fail('recorded_at must be an ISO timestamp');
 const ranked=manifest.providers.filter(p=>PROVIDER_POLICY[p].data==='ranked_urls');
 if(!ranked.includes(replay.ranking_provider))fail('ranking_provider must be one of '+ranked.join(', '));
 if(!Number.isInteger(replay.k)||replay.k<1||replay.k>MAX_RANKING)fail('k must be an integer 1..'+MAX_RANKING);

 // Pick the queries in the requested splits; a reference to any other split is refused.
 const inScope=(id,where)=>{
  const q=queries.get(id);
  if(!q)fail(where+': unknown query id '+safeId(id));
  if(!splits.includes(q.split))fail(where+': query '+q.id+' is in the '+q.split+' split, which was not requested'+(q.split==='holdout'?' (holdout records need an explicit --holdout)':''));
  return q;
 };

 if(!Array.isArray(replay.records)||!replay.records.length)fail('records must be a non-empty array');
 const totals=Object.fromEntries(USAGE_FIELDS.map(k=>[k,0])),seen=new Set();
 const rankingsByProvider={},aggregates={};
 for(const [i,r] of replay.records.entries()){
  const where='record '+i;
  if(r===null||typeof r!=='object'||Array.isArray(r))fail(where+' must be an object');
  if(!manifest.providers.includes(r.provider))fail(where+': provider is not in the manifest allowlist ('+manifest.providers.join(', ')+')');
  const policy=PROVIDER_POLICY[r.provider];
  const aggregate=policy.data==='aggregate_counts'?validateBraveAggregate(r,where):null;
  if(!aggregate)strictKeys(r,[...RECORD_KEYS,'ranking'],where,fail);
  const q=inScope(r.query_id,where);
  if(r.query_sha256!==q.sha256)fail(where+': query_sha256 does not match the manifest hash for '+q.id);
  const key=q.id+'\u0000'+r.provider;
  if(seen.has(key))fail(where+': duplicate record for '+q.id+' and '+r.provider);
  seen.add(key);
  validateUsage(r.usage,r.provider,where,fail);
  for(const k of USAGE_FIELDS)totals[k]+=r.usage[k];
  if(aggregate)(aggregates[r.provider]??={})[q.id]=aggregate;
  else (rankingsByProvider[r.provider]??={})[q.id]=[...validateRanking(r.ranking,where)];
 }
 // Plan state is required for every allowed provider, used or not.
 validatePlans(replay.plans,manifest.providers,fail);
 checkBudgets(totals,manifest.budgets);

 if(!Array.isArray(replay.assessors))fail('assessors must be an array');
 for(const [i,a] of replay.assessors.entries())strictKeys(a,['id','kind','independent'],'assessor '+i,fail);
 if(!Array.isArray(replay.judgments))fail('judgments must be an array');
 for(const [i,j] of replay.judgments.entries()){strictKeys(j,['query_id','document','assessor','grade'],'judgment '+i,fail);inScope(j.query_id,'judgment '+i);if(!validUrl(j.document))fail('judgment '+i+' document must be a canonical http(s) URL');}

 const pool={schema:1,name:manifest.benchmark+'-v'+manifest.version+'-replay',license:replay.license,judgment_origin:replay.judgment_origin,
  description:'Judged pool built from a '+replay.origin+' D21 replay recorded '+replay.recorded_at+' for splits '+splits.join(', ')+'.',
  limitations:replay.limitations,k:replay.k,
  assessors:replay.assessors.map(a=>({...a})),
  queries:manifest.queries.filter(q=>splits.includes(q.split)).map(q=>({id:q.id,split:q.split,language:q.language,query:q.query})),
  judgments:replay.judgments.map(j=>({...j})),
  rankings:rankingsByProvider[replay.ranking_provider]||{},
  ranking_provider:replay.ranking_provider,
  rankings_by_provider:rankingsByProvider,
  provider_aggregates:aggregates,
  manifest:{benchmark:manifest.benchmark,version:manifest.version,content_sha256:manifest.content_sha256},
  replay:{origin:replay.origin,recorded_at:replay.recorded_at,splits:[...splits]},
  plans:Object.fromEntries(Object.entries(replay.plans).map(([p,s])=>[p,{plan:s.plan,paygo:s.paygo}])),
  usage:{totals,budgets:{...manifest.budgets}}};
 const {byQuery}=qrels(validatePool(pool));
 for(const q of pool.queries){
  if(Object.values(byQuery.get(q.id)||{}).some(g=>g>0)){
   for(const provider of new Set([pool.ranking_provider,...Object.keys(rankingsByProvider)]))if(!Array.isArray(rankingsByProvider[provider]?.[q.id]))fail('Missing ranking for query '+q.id+' from '+provider);
  }
 }
 return pool;
}

// Items for ranking-ablation's offlineEvaluate: one per query with a judged
// relevant document (the queries evaluatePool scores), grades from the pool's
// aggregated judgments, and the recorded ranking of each provider.
export function toAblationItems(pool){
 const {byQuery}=qrels(validatePool(pool));
 const items=[];
 for(const q of pool.queries){
  const grades=byQuery.get(q.id);
  if(!grades||!Object.values(grades).some(g=>g>0))continue;
  const rankings=Object.fromEntries(Object.entries(pool.rankings_by_provider||{}).filter(([,r])=>Array.isArray(r[q.id])).map(([p,r])=>[p,[...r[q.id]]]));
  items.push({id:q.id,k:pool.k,group:q.language,split:q.split,query:q.query,grades:{...grades},rankings});
 }
 return items;
}
