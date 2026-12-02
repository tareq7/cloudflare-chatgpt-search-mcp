import { AsyncLocalStorage } from 'node:async_hooks';
const storage = new AsyncLocalStorage();
export const currentRun = () => storage.getStore();
export function bindRun(task) { const run=currentRun(); return (...args)=>storage.run(run,()=>task(...args)); }
export const remainingMs = (run = currentRun()) => run ? Math.max(0, run.deadlineAt - Date.now()) : Infinity;
// Composable partial-result callbacks. Several layers (an aggregate tool and the
// providers it calls) can each register a snapshot without overwriting one
// another. On expiry every callback runs (side effects such as telemetry are
// preserved, and one throwing callback cannot suppress the others); the
// earliest-registered defined value wins, so the outermost tool's snapshot is
// returned. The legacy `run.onDeadline` property is still honoured and ranks
// ahead of registered callbacks, matching its previous outer-wins behaviour.
export function onDeadline(callback, run = currentRun()) {
  if (typeof callback !== 'function') throw new TypeError('Deadline callback must be a function.');
  if (!run) return () => {};
  const entry = { callback };
  run.deadlineCallbacks.push(entry);
  return () => { const i = run.deadlineCallbacks.indexOf(entry); if (i >= 0) run.deadlineCallbacks.splice(i, 1); };
}
export function deadlineSnapshot(run) {
  let value;
  for (const callback of [run.onDeadline, ...run.deadlineCallbacks.map(e => e.callback)]) {
    if (typeof callback !== 'function') continue;
    try { const partial = callback(); if (value === undefined && partial !== undefined) value = partial; } catch { /* One failed snapshot must not hide the others. */ }
  }
  return value;
}
export async function withDeadline(milliseconds, task, maxAttempts = Infinity, options = {}) {
  const parent = currentRun();
  if (parent && !options.forceNew) return task();
  const controller = new AbortController(); let timer, unlink = () => {};
  // A forced nested run never outlives, or ignores cancellation of, its parent.
  const budget = parent ? Math.min(milliseconds, remainingMs(parent)) : milliseconds;
  const run = { signal: controller.signal, deadlineAt: Date.now()+budget, maxAttempts, attempts:0, beforeFetch:options.beforeFetch, observeQuality:options.observeQuality,routingObservations:options.routingObservations, deadlineCallbacks:[] };
  const expired = new Promise((resolve,reject)=>{
    let fired = false;
    const fire = reason => { if (fired) return; fired = true; const error = reason?.code ? reason : Object.assign(new Error('Tool deadline exceeded.'),{code:'DEADLINE_EXCEEDED'}); if(!controller.signal.aborted)controller.abort(error); const partial = deadlineSnapshot(run); if (partial !== undefined) resolve(partial); else reject(error); };
    timer = setTimeout(() => fire(), budget);
    if (parent) { const onAbort = () => { clearTimeout(timer); fire(parent.signal.reason); }; if (parent.signal.aborted) queueMicrotask(onAbort); else { parent.signal.addEventListener('abort', onAbort, { once: true }); unlink = () => parent.signal.removeEventListener('abort', onAbort); } }
  });
  return storage.run(run,async()=>{try{return await Promise.race([Promise.resolve().then(task),expired]);}finally{clearTimeout(timer);unlink();}});
}
