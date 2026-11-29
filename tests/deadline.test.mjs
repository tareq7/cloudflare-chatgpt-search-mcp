import test from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/core/deadline.js').catch(()=>({}));
test('tool deadline aborts stalled work and returns a typed error',async()=>{
  assert.equal(typeof api.withDeadline,'function');let signal;
  await assert.rejects(api.withDeadline(25,()=>{signal=api.currentRun().signal;return new Promise(()=>{});}),e=>e.code==='DEADLINE_EXCEEDED');assert.equal(signal.aborted,true);
});
test('queued callbacks retain their own operation context',async()=>{
  assert.equal(typeof api.bindRun,'function');let first,second;
  await Promise.all([api.withDeadline(500,async()=>{first=api.bindRun(()=>api.currentRun().maxAttempts);},3),api.withDeadline(500,async()=>{second=api.bindRun(()=>api.currentRun().maxAttempts);},6)]);
  assert.equal(first(),3);assert.equal(second(),6);
});
