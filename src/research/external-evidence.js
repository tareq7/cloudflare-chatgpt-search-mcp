// Caller-provided evidence URL ingestion. Not wired into research_session or
// exposed as an MCP tool: the session owner binds `verify` to the coordinator's
// verify_passages and merges only records with counted===true.
// NOT REGISTERED (guarded by tests/integration-consolidation.test.mjs). Unmet wiring preconditions:
//  - Deadlines: ingestExternalEvidence verifies up to max_urls (8) URLs sequentially with no aggregate
//    deadline; verify_passages is budgeted 45s per call, so one research_session advance could run ~360s
//    against the 90s session lease, which a bounded one-step-per-advance session cannot absorb.
//  - Session caps/revisions: start identity (request hash) and nextAction/stopCriteria have no concept of
//    caller-supplied sources, so ingestion needs a new state/identity design that changes the behavior of
//    existing sessions and their idempotency hashes.
//  - Lineage: the coordinator ledger does not record verify_passages, so a refetch itself has no ledger entry.
import {publicUrl,failure} from '../core/http.js';
import {errorMetadata} from '../core/error-catalog.js';

export const EXTERNAL_EVIDENCE_LIMITS=Object.freeze({max_urls:8,max_url_length:2048,max_rejected_reported:32,max_hashes:512});
// Candidates examined per call (accepted, rejected or duplicate); entries beyond this are reported as omitted, never silently dropped.
export const EXTERNAL_EVIDENCE_MAX_CANDIDATES=EXTERNAL_EVIDENCE_LIMITS.max_urls*4;
export const EXTERNAL_EVIDENCE_CONTRACT=Object.freeze({
 schema:1,
 input:Object.freeze({query:'non-empty string',urls:'array of URL strings (or objects whose only honored field is `url`)',existing_hashes:'extraction_sha256 values already counted by the caller'}),
 limits:EXTERNAL_EVIDENCE_LIMITS,
 url_policy:'public http(s) only; credentials, private/reserved hosts and over-long URLs are rejected; fragments are dropped; duplicates are collapsed',
 trust:'Caller URLs are leads, never evidence. Caller-provided text, snippets, titles or hashes are ignored. A URL is counted only after it is independently refetched through verify and the result has a non-quarantined passage with matched_terms >= minimum_matching_terms, no source_flags, and an extraction_sha256 not seen before.',
 retries:'Each accepted URL is verified at most once; failures (including nonretryable SOURCE_ACCESS_RESTRICTED) are reported as not counted and never retried here.',
 output:'{schema:1, records:[{origin:"caller_provided",requested_url,verified_url,verified_domain,extraction_sha256,extraction_provenance,counted,reason?,error_code?,retryable?}], rejected:[{url,reason,omitted_count?}] (reason candidate_limit_exceeded reports candidates beyond max_urls*4 that were not examined), counted_domains:[]}',
});

const safeText=(x,n)=>String(x??'').slice(0,n);
export function normalizeExternalEvidence(urls){
 const accepted=[],rejected=[],seen=new Set(),limits=EXTERNAL_EVIDENCE_LIMITS;
 const reject=(url,reason)=>{if(rejected.length<limits.max_rejected_reported)rejected.push({url:safeText(url,200),reason});};
 if(!Array.isArray(urls))return {accepted,rejected:[{url:'',reason:'urls_must_be_an_array'}]};
 // Only the url field of an entry is read; any other caller-provided field is dropped.
 for(const entry of urls.slice(0,EXTERNAL_EVIDENCE_MAX_CANDIDATES)){
  const raw=typeof entry==='string'?entry:entry&&typeof entry==='object'?entry.url:undefined;
  if(typeof raw!=='string'||!raw.trim()){reject('', 'not_a_url_string');continue;}
  const text=raw.trim();
  if(text.length>limits.max_url_length){reject(text,'url_too_long');continue;}
  let normalized;
  try{normalized=publicUrl(text);}catch(e){reject(text,e?.code==='URL_BLOCKED'?'url_blocked':'invalid_url');continue;}
  if(normalized.length>limits.max_url_length){reject(text,'url_too_long');continue;}
  if(seen.has(normalized)){reject(text,'duplicate_url');continue;}
  if(accepted.length>=limits.max_urls){reject(text,'over_limit');continue;}
  seen.add(normalized);accepted.push(normalized);
 }
 // The truncation notice always survives the rejected-list cap: it takes the last slot when the list is full.
 const candidates_omitted=Math.max(0,urls.length-EXTERNAL_EVIDENCE_MAX_CANDIDATES);
 if(candidates_omitted){if(rejected.length>=limits.max_rejected_reported)rejected.pop();rejected.push({url:'',reason:'candidate_limit_exceeded',omitted_count:candidates_omitted});}
 return {accepted,rejected,candidates_omitted};
}
const hostOf=url=>{try{return new URL(url).hostname.toLowerCase().replace(/\.$/,'').replace(/^www\./,'');}catch{return null;}};
const SHA256=/^[a-f0-9]{64}$/;
export async function ingestExternalEvidence({query,urls,existing_hashes=[]}={},{verify}={}){
 if(typeof query!=='string'||!query.trim())throw failure('INVALID_ARGUMENT','A non-empty query is required.');
 if(typeof verify!=='function')throw failure('INVALID_ARGUMENT','A verify function is required.');
 const {accepted,rejected}=normalizeExternalEvidence(urls);
 const seenHashes=new Set((Array.isArray(existing_hashes)?existing_hashes:[]).slice(0,EXTERNAL_EVIDENCE_LIMITS.max_hashes).filter(h=>typeof h==='string').map(h=>h.toLowerCase()));
 const records=[],domains=new Set();
 for(const requested_url of accepted){
  const base={origin:'caller_provided',requested_url};
  let result;
  try{result=await verify(requested_url,query);}
  catch(e){
   const code=safeText(e?.code||'VERIFY_FAILED',80),meta=errorMetadata(code);
   records.push({...base,verified_url:null,verified_domain:null,extraction_sha256:null,extraction_provenance:null,counted:false,reason:'verification_failed',error_code:code,...(meta?{retryable:meta.retryable}:{})});
   continue;
  }
  let verified_url=null;
  try{verified_url=typeof result?.url==='string'?publicUrl(result.url):null;}catch{/* Reported below. */}
  const hash=typeof result?.extraction_sha256==='string'?result.extraction_sha256.toLowerCase():null;
  const record={...base,verified_url,verified_domain:verified_url?hostOf(verified_url):null,extraction_sha256:hash&&SHA256.test(hash)?hash:null,extraction_provenance:result?.extraction_provenance&&typeof result.extraction_provenance==='object'?result.extraction_provenance:null};
  const min=Number.isInteger(result?.minimum_matching_terms)&&result.minimum_matching_terms>0?result.minimum_matching_terms:1;
  const supported=(Array.isArray(result?.passages)?result.passages:[]).some(p=>p&&p.quarantined!==true&&Number.isInteger(p.matched_terms)&&p.matched_terms>=min);
  let reason;
  if(!verified_url)reason='invalid_verified_url';
  else if(!record.extraction_sha256)reason='missing_extraction_hash';
  else if(Array.isArray(result?.source_flags)?result.source_flags.length>0:result?.source_flags!=null)reason='source_flagged';
  else if(!supported)reason='no_supporting_passage';
  else if(seenHashes.has(record.extraction_sha256))reason='duplicate_extraction';
  if(reason)records.push({...record,counted:false,reason});
  else{seenHashes.add(record.extraction_sha256);domains.add(record.verified_domain);records.push({...record,counted:true});}
 }
 return {schema:EXTERNAL_EVIDENCE_CONTRACT.schema,records,rejected,counted_domains:[...domains]};
}
