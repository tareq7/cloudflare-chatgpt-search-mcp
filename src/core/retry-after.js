export function cooldownUntil(status,value,now=Date.now()){
 const fallback=status===429?900000:30000,min=status===429?60000:30000;
 let requested;
 if(typeof value==='string'&&value.trim()){
  requested=/^\d+(?:\.\d+)?$/u.test(value.trim())?Math.min(8640000000000000,now+Number(value)*1000):Date.parse(value);
 }
 // Never dispatch before a valid server-requested date. Extreme values fail closed.
 return Math.min(8640000000000000,Math.max(now+min,Number.isFinite(requested)?requested:now+fallback));
}
