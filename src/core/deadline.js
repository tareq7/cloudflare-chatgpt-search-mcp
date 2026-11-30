import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export const currentRun = () => storage.getStore();
export function bindRun(task) { const run=currentRun(); return (...args)=>storage.run(run,()=>task(...args)); }
export async function withDeadline(milliseconds, task, maxAttempts = Infinity, options = {}) {
  if (currentRun() && !options.forceNew) return task();
  const controller = new AbortController(); let timer;
  const run = { signal: controller.signal, deadlineAt: Date.now()+milliseconds, maxAttempts, attempts:0, beforeFetch:options.beforeFetch, observeQuality:options.observeQuality,routingObservations:options.routingObservations };
  const expired = new Promise((resolve,reject)=>{timer=setTimeout(()=>{const error=Object.assign(new Error('Tool deadline exceeded.'),{code:'DEADLINE_EXCEEDED'});controller.abort(error);try{const partial=run.onDeadline?.();if(partial!==undefined)resolve(partial);else reject(error);}catch{reject(error);}},milliseconds);});
  return storage.run(run,async()=>{try{return await Promise.race([Promise.resolve().then(task),expired]);}finally{clearTimeout(timer);}});
}
