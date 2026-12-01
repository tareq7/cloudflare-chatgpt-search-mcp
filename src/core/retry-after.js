export const MAX_COOLDOWN_MS=86400000;
export function cooldownUntil(status,value,now=Date.now()){
 const fallback=status===429?900000:30000,min=status===429?60000:30000;
 let requested;
 if(typeof value==='string'&&value.trim()){
  requested=/^\d+(?:\.\d+)?$/u.test(value.trim())?Math.min(now+MAX_COOLDOWN_MS,now+Number(value.trim())*1000):Date.parse(value);
 }
 // Never dispatch before a valid server-requested date, but never pause longer than 24h.
 return Math.min(now+MAX_COOLDOWN_MS,Math.max(now+min,Number.isFinite(requested)?requested:now+fallback));
}
// Rows persisted before the clamp may hold far-future values; cap them relative to now.
export function clampBlockedUntil(value,now=Date.now()){return Math.min(Number(value)||0,now+MAX_COOLDOWN_MS);}
