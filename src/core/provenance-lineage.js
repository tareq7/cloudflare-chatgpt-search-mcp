// Read-only lineage over evidence_ledger records. Pure: no storage, no network,
// and the input is never mutated. Not wired into the coordinator or any tool: its only intended consumer is
// external-evidence ingestion, whose unmet preconditions are listed in src/research/external-evidence.js.
export const LINEAGE_LIMITS=Object.freeze({max_records:256,max_sources_per_record:40,max_url_length:2048});
// Cost bound for URL parsing only; the stored/compared URL is limited by max_url_length after normalization.
const RAW_PARSE_CAP=LINEAGE_LIMITS.max_url_length*8;
// Same normalization as the ledger writer: http(s) only, no credentials, query and fragment dropped.
// The length bound applies to the normalized URL; a long query or fragment that normalization drops does not reject it.
export function normalizeSourceUrl(raw){
 if(typeof raw!=='string'||raw.length>RAW_PARSE_CAP)return null;
 try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return null;u.search='';u.hash='';return u.href.length>LINEAGE_LIMITS.max_url_length?null:u.href;}catch{return null;}
}
export function buildLineage(records,{source_url,evidence_id}={}){
 const limits=LINEAGE_LIMITS,wantUrl=source_url==null?null:normalizeSourceUrl(source_url);
 const empty={schema:1,records_considered:0,records_ignored:0,sources:[]};
 if(!Array.isArray(records)||source_url!=null&&!wantUrl)return empty;
 const valid=[];let ignored=0;
 records.slice(0,limits.max_records).forEach((r,order)=>{
  const at=typeof r?.created_at==='string'?Date.parse(r.created_at):NaN;
  if(!r||typeof r!=='object'||typeof r.id!=='string'||!r.id||typeof r.tool!=='string'||!Number.isFinite(at)||!Array.isArray(r.sources)){ignored++;return;}
  const urls=[...new Set(r.sources.slice(0,limits.max_sources_per_record).map(normalizeSourceUrl).filter(Boolean))];
  valid.push({r,at,order,urls});
 });
 const anchor=evidence_id==null?null:new Set(valid.filter(v=>v.r.id===evidence_id).flatMap(v=>v.urls));
 const bySource=new Map();
 for(const v of [...valid].sort((a,b)=>a.at-b.at||a.order-b.order)){
  for(const url of v.urls){
   if(wantUrl&&url!==wantUrl||anchor&&!anchor.has(url))continue;
   if(!bySource.has(url))bySource.set(url,[]);
   bySource.get(url).push({evidence_id:v.r.id,tool:v.r.tool,created_at:v.r.created_at,result_sha256:typeof v.r.result_sha256==='string'?v.r.result_sha256:null,partial:v.r.partial===true});
  }
 }
 return {schema:1,records_considered:valid.length,records_ignored:ignored,sources:[...bySource].map(([url,entries])=>({source_url:url,entries}))};
}
