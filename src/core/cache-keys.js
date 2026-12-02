// Cache-key helpers shared by the coordinator and the search aggregate.
// Normalization applies to keys only; requests keep the caller's text.
export const normalizeQuery=q=>String(q).normalize('NFKC').replace(/\s+/gu,' ').trim().toLowerCase();
export async function sha256Hex(value){
 const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value)));
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
