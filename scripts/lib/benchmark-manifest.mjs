// D21 portable benchmark manifest: a fixed query set (10 English, 10 Arabic,
// 10 French; 5 development and 5 holdout per language) with stable IDs,
// per-query content hashes and declared provider budgets. Everything here is
// pure validation: nothing is fetched, read or written.
//
// Fail closed: a missing, unknown or unparseable usage, cost or plan field is
// an error, never zero. Budgets are hard limits, and the declared budgets can
// only be lower than the D21 ceilings.
import {normalizeQuery,splitContamination} from './judgments.mjs';
import {stableJson,sha256} from './replay.mjs';

export const D21_BENCHMARK='d21-portable';
// An approved version binds the ordered query set independently of budget edits.
const APPROVED_QUERY_SETS=Object.freeze({1:'5dd4de9f2581cf5774257e49ae3cc5799967a457f342a74d7000185190448650'});
export const D21_LANGUAGES=Object.freeze(['en','ar','fr']);
export const D21_SPLITS=Object.freeze(['dev','holdout']);
export const D21_PER_CELL=5;
export const D21_QUERY_COUNT=D21_LANGUAGES.length*D21_SPLITS.length*D21_PER_CELL;
export const D21_BUDGET_CEILINGS=Object.freeze({max_upstream_searches:100,max_tavily_credits:30,max_jina_reranks:30,max_cost_usd:0});
// Usage counters a replay record must state, and the budget each one draws on.
export const USAGE_FIELDS=Object.freeze(['upstream_searches','tavily_credits','jina_reranks','cost_usd']);
const BUDGET_OF=Object.freeze(Object.fromEntries(USAGE_FIELDS.map(k=>[k,'max_'+k])));
// Provider policy is fixed in code, not taken from the manifest: Brave is
// aggregate counts only, whatever a manifest or replay file says. Each counter
// may be non-zero only for the provider that spends it (cost for any).
export const PROVIDER_POLICY=Object.freeze({
 brave:Object.freeze({data:'aggregate_counts',counters:['upstream_searches','cost_usd']}),
 tavily:Object.freeze({data:'ranked_urls',counters:['upstream_searches','tavily_credits','cost_usd']}),
 jina:Object.freeze({data:'ranked_urls',counters:['jina_reranks','cost_usd']}),
});
// Plan states known to carry no charge. Anything else, including a paid or
// pay-as-you-go plan, is refused.
export const PLAN_STATES=Object.freeze(['free','free_trial','startup_grant']);

const MANIFEST_KEYS=['schema','benchmark','version','description','license','query_origin','limitations','languages','splits','per_cell','providers','budgets','queries','content_sha256'];
const QUERY_KEYS=['id','language','split','query','sha256'];
const HEX64=/^[0-9a-f]{64}$/;
const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
// Rejects keys outside the allowed list. Names only the key, never its value.
export function strictKeys(value,allowed,where,fail){
 if(!isObject(value))fail(where+' must be an object');
 for(const k of Object.keys(value))if(!allowed.includes(k))fail(where+' has an unknown key');
}
const text=(v,name,fail,max=4000)=>{if(typeof v!=='string'||!v.trim()||v.length>max)fail(name+' must be a non-empty string');return v;};

export const queryHash=q=>sha256(stableJson({id:q.id,language:q.language,split:q.split,query:q.query}));
export function manifestHash(m){const {content_sha256,...rest}=m;return sha256(stableJson(rest));}

export function validateManifest(m){
 const fail=message=>{throw new Error('Invalid D21 manifest: '+message);};
 strictKeys(m,MANIFEST_KEYS,'manifest',fail);
 if(m.schema!==1)fail('schema must be 1');
 if(m.benchmark!==D21_BENCHMARK)fail('benchmark must be '+D21_BENCHMARK);
 if(!Number.isInteger(m.version)||m.version<1)fail('version must be a positive integer');
 text(m.description,'description',fail);text(m.license,'license',fail,200);text(m.query_origin,'query_origin',fail);
 if(!Array.isArray(m.limitations)||!m.limitations.length||m.limitations.some(x=>typeof x!=='string'||!x.trim()))fail('limitations must list at least one explicit limitation');
 if(stableJson(m.languages)!==stableJson(D21_LANGUAGES))fail('languages must be '+D21_LANGUAGES.join(', '));
 if(stableJson(m.splits)!==stableJson(D21_SPLITS))fail('splits must be '+D21_SPLITS.join(', '));
 if(m.per_cell!==D21_PER_CELL)fail('per_cell must be '+D21_PER_CELL);
 if(!Array.isArray(m.providers)||!m.providers.length||new Set(m.providers).size!==m.providers.length||m.providers.some(p=>!Object.hasOwn(PROVIDER_POLICY,p)))fail('providers must be distinct names from '+Object.keys(PROVIDER_POLICY).join(', '));
 strictKeys(m.budgets,Object.keys(D21_BUDGET_CEILINGS),'budgets',fail);
 for(const [key,ceiling] of Object.entries(D21_BUDGET_CEILINGS)){
  const v=m.budgets[key];
  if(typeof v!=='number'||!Number.isFinite(v)||v<0||(key!=='max_cost_usd'&&!Number.isInteger(v)))fail('budget '+key+' must be declared as a non-negative number');
  if(v>ceiling)fail('budget '+key+' '+v+' exceeds the D21 ceiling '+ceiling);
 }
 if(!Array.isArray(m.queries)||m.queries.length!==D21_QUERY_COUNT)fail('exactly '+D21_QUERY_COUNT+' queries required');
 const queries=new Map();
 for(const [i,q] of m.queries.entries()){
  strictKeys(q,QUERY_KEYS,'query '+i,fail);
  text(q.id,'query id',fail,100);
  if(queries.has(q.id))fail('duplicate query id '+q.id);
  if(!D21_LANGUAGES.includes(q.language))fail('query '+q.id+' language must be one of '+D21_LANGUAGES.join(', '));
  if(!D21_SPLITS.includes(q.split))fail('query '+q.id+' split must be one of '+D21_SPLITS.join(', '));
  text(q.query,'query '+q.id+' text',fail,500);
  if(q.query!==q.query.normalize('NFC'))fail('query '+q.id+' text must be NFC-normalized');
  if(typeof q.sha256!=='string'||!HEX64.test(q.sha256)||q.sha256!==queryHash(q))fail('query '+q.id+' sha256 does not match its content hash');
  queries.set(q.id,q);
 }
 for(const l of D21_LANGUAGES)for(const s of D21_SPLITS){
  const n=m.queries.filter(q=>q.language===l&&q.split===s).length;
  if(n!==D21_PER_CELL)fail('language/split imbalance: '+l+' '+s+' has '+n+' queries, expected '+D21_PER_CELL);
 }
 const overlap=splitContamination(m.queries);
 if(overlap.length)fail('overlap between splits: '+overlap.map(o=>o.query_ids.join('/')).join(', '));
 const seen=new Map();
 for(const q of m.queries){
  const key=normalizeQuery(q.query);
  if(seen.has(key))fail('duplicate query text: '+seen.get(key)+' and '+q.id);
  seen.set(key,q.id);
 }
 // Stable IDs name their language and split, so a query cannot move between
 // splits and keep its ID.
 for(const q of m.queries){
  const id=/^d21-([a-z]{2})-([a-z]+)-\d{2}$/.exec(q.id);
  if(!id||id[1]!==q.language||id[2]!==q.split)fail('query id '+q.id+' must be d21-<language>-<split>-<nn> and match its language and split');
 }
 if(typeof m.content_sha256!=='string'||m.content_sha256!==manifestHash(m))fail('content_sha256 does not match the manifest content');
 if(!Object.hasOwn(APPROVED_QUERY_SETS,m.version)||sha256(stableJson(m.queries))!==APPROVED_QUERY_SETS[m.version])fail('version does not identify an approved query set');
 return {manifest:m,queries};
}

// Fail-closed usage parsing for one replay record. Every counter must be
// stated; integers for counts, a finite number for cost; nothing is defaulted.
export function validateUsage(usage,provider,where,fail){
 strictKeys(usage,USAGE_FIELDS,where+' usage',fail);
 const policy=PROVIDER_POLICY[provider];
 for(const k of USAGE_FIELDS){
  const v=usage[k];
  if(!Object.hasOwn(usage,k))fail(where+' usage is missing '+k+' (unknown usage is never treated as zero)');
  if(typeof v!=='number'||!Number.isFinite(v)||v<0||(k!=='cost_usd'&&!Number.isInteger(v)))fail(where+' usage '+k+' is unknown or unparseable (need a non-negative '+(k==='cost_usd'?'number':'integer')+')');
  if(v!==0&&!policy.counters.includes(k))fail(where+' usage '+k+' must be 0 for provider '+provider);
 }
 return usage;
}

// Account plan state for each provider: a known no-charge plan, and paygo
// stated as literally false.
export function validatePlans(plans,providers,fail){
 strictKeys(plans,providers,'plans',fail);
 for(const p of providers){
  if(!Object.hasOwn(plans,p))fail('plans is missing provider '+p+' (unknown plan state)');
  const s=plans[p];
  strictKeys(s,['plan','paygo'],'plans.'+p,fail);
  if(!PLAN_STATES.includes(s.plan))fail('plans.'+p+' plan state is unknown (need one of '+PLAN_STATES.join(', ')+')');
  if(s.paygo===true)fail('plans.'+p+' has pay-as-you-go enabled; paid usage is not allowed');
  if(s.paygo!==false)fail('plans.'+p+' paygo is unknown or unparseable (need false)');
 }
}

// Hard budget check on usage totals. A total that is missing or not a number is
// unknown and fails, as does any total above its budget.
export function checkBudgets(totals,budgets){
 const fail=message=>{throw new Error('D21 budget check failed: '+message);};
 for(const k of USAGE_FIELDS){
  const v=totals?.[k],limit=budgets?.[BUDGET_OF[k]];
  if(typeof v!=='number'||!Number.isFinite(v))fail(k+' total is unknown or missing');
  if(typeof limit!=='number'||!Number.isFinite(limit))fail(BUDGET_OF[k]+' budget is unknown or missing');
  if(v>limit)fail(k+' '+v+' exceeds budget '+BUDGET_OF[k]+' '+limit);
 }
 return totals;
}
