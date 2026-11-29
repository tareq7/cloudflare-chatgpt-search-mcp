import test from 'node:test';import assert from 'node:assert/strict';import {NetworkGate}from '../src/core/network-gate.js';
test('network gate limits active work, bounds queue, and cancels pending work',async()=>{
 const gate=new NetworkGate(1,1),signal=new AbortController(),queued=new AbortController();const release=await gate.acquire(signal.signal);
 const pending=gate.acquire(queued.signal);await assert.rejects(gate.acquire(signal.signal),e=>e.code==='BUSY');queued.abort(new Error('cancelled'));await assert.rejects(pending,/cancelled/);assert.equal(gate.queue.length,0);release();release();assert.equal(gate.active,0);const next=await gate.acquire(signal.signal);assert.equal(gate.active,1);next();
});
