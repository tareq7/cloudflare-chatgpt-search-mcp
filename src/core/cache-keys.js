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
export async function sha256Hex(value){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value)));
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}

// Namespace only changed response contracts; unrelated provider caches retain
// their previous keys when VERSION and RELEASE_COMMIT are unchanged.
export const cacheNamespace=tool=>['tech_registry_search','scholarly_search','fetch_page','fetch','batch_read','search_and_verify','deep_search'].includes(tool)?'search-cache-v15':'search-cache-v14';
