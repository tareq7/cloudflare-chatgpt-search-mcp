// Cache-key helpers for the coordinator. Normalization applies to keys only;
// requests keep the caller's text. Adapted from PR69: only whitespace is folded.
// Case and Unicode forms are preserved because providers may rank "US"/"us" or
// "x²"/"x2" differently, and a shared cache entry must never change a result.
export const normalizeQueryForKey=q=>String(q).replace(/\s+/gu,' ').trim();
const QUERY_KEYS=Object.freeze(['query','queries']);
// Order-independent canonical form of tool arguments for hashing.
export function canonicalCacheArgs(value,key){
 if(Array.isArray(value))return value.map(v=>canonicalCacheArgs(v,key));
 if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonicalCacheArgs(value[k],k)]));
 return typeof value==='string'&&QUERY_KEYS.includes(key)?normalizeQueryForKey(value):value;
}
// Per-tool result-shape versions. The shared namespace in the coordinator
// ('search-cache-vN') invalidates every tool at once; a tool whose cached result
// shape changes on its own gets an entry here instead, so its old entries become
// unreachable while every other tool keeps a byte-identical key. The tag composes
// with the shared namespace: a later shared bump (e.g. v14 -> v15) still applies.
// sec_edgar_search 'results-v2': document_role, primary-first ordering and
// primary_documents_missing (PR #91 follow-up).
export const TOOL_CACHE_VERSIONS=Object.freeze({sec_edgar_search:'results-v2',world_bank_indicator:'results-v2',federal_register_search:'relevance-v2'});
export const cacheToolTag=tool=>Object.hasOwn(TOOL_CACHE_VERSIONS,tool)?tool+'#'+TOOL_CACHE_VERSIONS[tool]:tool;
export async function sha256Hex(value){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value)));
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

// Namespace only changed response contracts; unrelated provider caches retain
// their previous keys when VERSION and RELEASE_COMMIT are unchanged.
export const cacheNamespace=tool=>['tech_registry_search','scholarly_search','fetch_page','fetch','batch_read','search_and_verify','deep_search'].includes(tool)?'search-cache-v15':'search-cache-v14';
