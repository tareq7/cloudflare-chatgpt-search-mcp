import { AsyncLocalStorage } from 'node:async_hooks';
import { abortError } from './cancellation.js';
export { abortError, isCancellation, throwIfAborted, endCode } from './cancellation.js';
const storage = new AsyncLocalStorage();
export const currentRun = () => storage.getStore();
export function bindRun(task) { const run=currentRun(); return (...args)=>storage.run(run,()=>task(...args)); }
export const remainingMs = (run = currentRun()) => run ? Math.max(0, run.deadlineAt - Date.now()) : Infinity;
// Composable partial-result callbacks. Several layers (an aggregate tool and the
// providers it calls) can each register a snapshot without overwriting one
// another. On expiry every callback runs (side effects such as telemetry are
// preserved, and one throwing callback cannot suppress the others); the
// earliest-defined value wins, so the outermost tool's snapshot is returned.
// Order is deterministic: the legacy `run.onDeadline` property first (it keeps
// `this === run`, as when it was invoked as `run.onDeadline()`), then
// registered callbacks in registration order, each called with `run` as `this`.
// The list is snapshotted before iterating: callbacks registered during the
// snapshot are not run for this expiry, and an entry unregistered before its
// turn is skipped. Each entry runs at most once, and repeating the snapshot
// for the same run returns the first result without re-running anything.
const snapshots = new WeakMap();
export function onDeadline(callback, run = currentRun()) {
  if (typeof callback !== 'function') throw new TypeError('Deadline callback must be a function.');
  if (!run) return () => {};
  const entry = { callback, removed: false };
  run.deadlineCallbacks.push(entry);
  return () => { entry.removed = true; const i = run.deadlineCallbacks.indexOf(entry); if (i >= 0) run.deadlineCallbacks.splice(i, 1); };
}
export function deadlineSnapshot(run) {
  if (snapshots.has(run)) return snapshots.get(run);
  const entries = [{ callback: run.onDeadline, removed: false }, ...run.deadlineCallbacks];
  let value;
  snapshots.set(run, value);
  for (const entry of entries) {
    if (entry.removed || typeof entry.callback !== 'function') continue;
    try { const partial = Reflect.apply(entry.callback, run, []); if (value === undefined && partial !== undefined) value = partial; } catch { /* One failed snapshot must not hide the others. */ }
  }
  snapshots.set(run, value);
  return value;
}
// options.signal is a caller's cancellation (client abort) for a new run: aborting it aborts
// the run like a parent abort, with the reason normalized by abortError.
const cancelled = signal => abortError(signal.reason);
export async function withDeadline(milliseconds, task, maxAttempts = Infinity, options = {}) {
  const parent = currentRun(), controller = new AbortController(), external = options.signal;
  if (external?.aborted && (!parent || options.forceNew)) { const reason = cancelled(external); controller.abort(reason); throw reason; }
  // A parent that is already aborted (or whose deadline has already passed) never
  // starts new work: the task is not invoked and the child rejects with the
  // parent's abort reason. A parent whose timer has not fired yet is treated as
  // expired with the standard deadline error. Applies to forced children and
  // to children sharing the parent run alike; live parents are unaffected.
  if (parent && (parent.signal.aborted || remainingMs(parent) <= 0)) {
    const reason = parent.signal.aborted ? parent.signal.reason : Object.assign(new Error('Tool deadline exceeded.'), { code: 'DEADLINE_EXCEEDED' });
    controller.abort(reason); // the child run never starts, so it is born aborted
    throw reason;
  }
  if (parent && !options.forceNew) return task();
  let timer, unlink = () => {}, unlinkExternal = () => {};
  // A forced nested run never outlives, or ignores cancellation of, its parent.
  // One clock reading: a tick between two readings would put the child 1 ms past the parent.
  const startedAt = Date.now();
  const parentRemaining = parent ? Math.max(0, parent.deadlineAt - startedAt) : Infinity;
  const budget = parent ? Math.min(milliseconds, parentRemaining) : milliseconds;
  const run = { signal: controller.signal, deadlineAt: startedAt+budget, maxAttempts, attempts:0, beforeFetch:options.beforeFetch, observeQuality:options.observeQuality,routingObservations:options.routingObservations, deadlineCallbacks:[] };
  const expired = new Promise((resolve,reject)=>{
    let fired = false;
    const fire = reason => { if (fired) return; fired = true; const error = reason?.code ? reason : Object.assign(new Error('Tool deadline exceeded.'),{code:'DEADLINE_EXCEEDED'}); if(!controller.signal.aborted)controller.abort(error); const partial = deadlineSnapshot(run); if (partial !== undefined) resolve(partial); else reject(error); };
    // Only arm a child timer when strictly shorter than the parent's remaining budget;
    // otherwise parent.signal abort drives expiry without racing ahead of outer callbacks.
    if (!parent || milliseconds < parentRemaining) timer = setTimeout(() => fire(), budget);
    if (parent) { const onAbort = () => { clearTimeout(timer); fire(parent.signal.reason); }; parent.signal.addEventListener('abort', onAbort, { once: true }); unlink = () => parent.signal.removeEventListener('abort', onAbort); }
    if (external) { const onCancel = () => { clearTimeout(timer); fire(cancelled(external)); }; external.addEventListener('abort', onCancel, { once: true }); unlinkExternal = () => external.removeEventListener('abort', onCancel); }
  });
  return storage.run(run,async()=>{try{return await Promise.race([Promise.resolve().then(task),expired]);}finally{clearTimeout(timer);unlink();unlinkExternal();}});
}
