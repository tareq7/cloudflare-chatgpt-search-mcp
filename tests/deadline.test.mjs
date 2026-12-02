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
test('legacy run.onDeadline property still supplies the partial result',async()=>{
  const r=await api.withDeadline(20,()=>{api.currentRun().onDeadline=()=>({partial:true,legacy:true});return new Promise(()=>{});});
  assert.deepEqual(r,{partial:true,legacy:true});
});
test('registered deadline callbacks compose: all run, outermost value wins',async()=>{
  const calls=[];
  const r=await api.withDeadline(20,()=>{
    api.onDeadline(()=>{calls.push('outer');return {layer:'outer'};});
    api.onDeadline(()=>{calls.push('inner');return {layer:'inner'};});
    return new Promise(()=>{});
  });
  assert.deepEqual(r,{layer:'outer'});assert.deepEqual(calls,['outer','inner']);
});
test('legacy property ranks ahead of registered callbacks and both run',async()=>{
  const calls=[];
  const r=await api.withDeadline(20,()=>{
    api.onDeadline(()=>{calls.push('registered');return {layer:'registered'};});
    api.currentRun().onDeadline=()=>{calls.push('legacy');return {layer:'legacy'};};
    return new Promise(()=>{});
  });
  assert.deepEqual(r,{layer:'legacy'});assert.deepEqual(calls.sort(),['legacy','registered']);
});
test('a throwing or undefined callback does not hide another snapshot',async()=>{
  const r=await api.withDeadline(20,()=>{
    api.onDeadline(()=>{throw Error('broken');});
    api.onDeadline(()=>undefined);
    api.onDeadline(()=>({ok:'third'}));
    return new Promise(()=>{});
  });
  assert.deepEqual(r,{ok:'third'});
});
test('unregistered callbacks do not run and all-undefined callbacks reject with DEADLINE_EXCEEDED',async()=>{
  let ran=false;
  await assert.rejects(api.withDeadline(20,()=>{const off=api.onDeadline(()=>{ran=true;return 1;});off();off();api.onDeadline(()=>undefined);return new Promise(()=>{});}),e=>e.code==='DEADLINE_EXCEEDED');
  assert.equal(ran,false);
});
test('callbacks run once and not at all when the task completes in time',async()=>{
  let n=0;
  assert.equal(await api.withDeadline(200,async()=>{api.onDeadline(()=>{n++;return 'late';});return 'done';}),'done');
  await new Promise(r=>setTimeout(r,250));assert.equal(n,0);
});
test('onDeadline outside a run is a safe no-op and validates input',()=>{
  assert.equal(api.currentRun(),undefined);
  const off=api.onDeadline(()=>1);assert.equal(typeof off,'function');off();
  assert.throws(()=>api.onDeadline('x'),TypeError);
  assert.equal(api.remainingMs(),Infinity);
});
test('nested calls without forceNew share the parent run and its callbacks',async()=>{
  const r=await api.withDeadline(30,()=>api.withDeadline(10000,()=>{api.onDeadline(()=>({from:'nested'}));return new Promise(()=>{});}));
  assert.deepEqual(r,{from:'nested'});
});
test('forceNew nested run is clamped to the parent deadline and parent abort propagates',async()=>{
  let innerSignal,innerBudget;const started=Date.now();
  await assert.rejects(api.withDeadline(40,()=>api.withDeadline(10000,()=>{innerSignal=api.currentRun().signal;innerBudget=api.currentRun().deadlineAt-Date.now();return new Promise(()=>{});},Infinity,{forceNew:true})),e=>e.code==='DEADLINE_EXCEEDED');
  assert.ok(innerBudget<=40);assert.ok(Date.now()-started<1000);
  assert.equal(innerSignal.aborted,true);assert.equal(innerSignal.reason.code,'DEADLINE_EXCEEDED');
});
test('forceNew with no parent keeps its own full budget (backward compatible)',async()=>{
  let budget;await api.withDeadline(5000,()=>{budget=api.currentRun().deadlineAt-Date.now();},Infinity,{forceNew:true});
  assert.ok(budget>4900);
});
test('composed snapshots remain isolated between concurrent runs',async()=>{
  const [a,b]=await Promise.all([
    api.withDeadline(20,()=>{api.onDeadline(()=>'A');return new Promise(()=>{});}),
    api.withDeadline(20,()=>{api.onDeadline(()=>'B');return new Promise(()=>{});})
  ]);
  assert.equal(a,'A');assert.equal(b,'B');
});
// ---- follow-up: receiver, snapshot ordering and idempotence ----
test('legacy run.onDeadline keeps its run receiver and registered callbacks get the run too',async()=>{
  let legacyThis,registeredThis,run;
  const r=await api.withDeadline(20,()=>{
    run=api.currentRun();
    run.marker='run-marker';
    run.onDeadline=function(){legacyThis=this;return {from:this.marker};};
    api.onDeadline(function(){registeredThis=this;});
    return new Promise(()=>{});
  });
  assert.deepEqual(r,{from:'run-marker'});assert.equal(legacyThis,run);assert.equal(registeredThis,run);
});
test('callbacks run in a deterministic order: legacy first, then registration order',async()=>{
  const calls=[];
  const r=await api.withDeadline(20,()=>{
    api.onDeadline(()=>{calls.push('a');return 'a';});
    api.currentRun().onDeadline=()=>{calls.push('legacy');};
    api.onDeadline(()=>{calls.push('b');return 'b';});
    api.onDeadline(()=>{calls.push('c');return 'c';});
    return new Promise(()=>{});
  });
  assert.deepEqual(calls,['legacy','a','b','c']);assert.equal(r,'a','earliest defined value wins even when the legacy callback returns undefined');
});
test('registering during the snapshot neither skips nor duplicates entries',async()=>{
  const calls=[];
  const r=await api.withDeadline(20,()=>{
    api.onDeadline(()=>{calls.push('a');api.onDeadline(()=>{calls.push('late');return 'late';});});
    api.onDeadline(()=>{calls.push('b');return 'b';});
    api.onDeadline(()=>{calls.push('c');});
    return new Promise(()=>{});
  });
  assert.deepEqual(calls,['a','b','c']);assert.equal(r,'b');
});
test('unregistering during the snapshot skips only the removed entry',async()=>{
  const calls=[];let offB,offA;
  const r=await api.withDeadline(20,()=>{
    offA=api.onDeadline(()=>{calls.push('a');offB();offA();});
    offB=api.onDeadline(()=>{calls.push('b');return 'b';});
    api.onDeadline(()=>{calls.push('c');return 'c';});
    return new Promise(()=>{});
  });
  assert.deepEqual(calls,['a','c']);assert.equal(r,'c');
});
test('a throwing callback is isolated and later callbacks still run',async()=>{
  const calls=[];
  const r=await api.withDeadline(20,()=>{
    api.currentRun().onDeadline=()=>{calls.push('legacy');throw Error('legacy broke');};
    api.onDeadline(()=>{calls.push('a');throw Error('broke');});
    api.onDeadline(()=>{calls.push('b');return {ok:true};});
    return new Promise(()=>{});
  });
  assert.deepEqual(calls,['legacy','a','b']);assert.deepEqual(r,{ok:true});
});
test('undefined partials never win and a falsy defined partial does',async()=>{
  assert.equal(await api.withDeadline(20,()=>{api.onDeadline(()=>undefined);api.onDeadline(()=>0);api.onDeadline(()=>'later');return new Promise(()=>{});}),0);
});
test('each callback runs at most once per expiry, including repeated snapshots and parent-abort propagation',async()=>{
  const counts={outer:0,inner:0};let run;
  const r=await api.withDeadline(30,()=>{
    api.onDeadline(()=>{counts.outer++;return 'outer';});
    return api.withDeadline(10000,()=>{
      run=api.currentRun();api.onDeadline(()=>{counts.inner++;return 'inner';});
      assert.equal(api.deadlineSnapshot(run),'inner');assert.equal(api.deadlineSnapshot(run),'inner');
      return new Promise(()=>{});
    },Infinity,{forceNew:true});
  });
  // The explicit snapshots above ran the inner callback once; expiry must not run it again.
  assert.deepEqual(counts.inner,1);assert.equal(counts.outer,1);assert.equal(r,'outer');
  await new Promise(r=>setTimeout(r,80));assert.deepEqual(counts,{outer:1,inner:1});
});
test('forced child run fires once when both its own timer and the parent abort apply',async()=>{
  let n=0;
  await assert.rejects(api.withDeadline(30,()=>api.withDeadline(30,()=>{api.onDeadline(()=>{n++;});return new Promise(()=>{});},Infinity,{forceNew:true})),e=>e.code==='DEADLINE_EXCEEDED');
  await new Promise(r=>setTimeout(r,60));assert.equal(n,1);
});
test('gdelt-ngrams style save/restore of run.onDeadline still composes with registered callbacks',async()=>{
  // Mirrors src/providers/gdelt-ngrams.js: own handler only when none is set, restored in finally.
  const r=await api.withDeadline(40,async()=>{
    const run=api.currentRun(),previous=run.onDeadline,own=()=>({layer:'own'});
    api.onDeadline(()=>({layer:'registered'}));
    if(!previous)run.onDeadline=own;
    try{await Promise.race([new Promise(()=>{}),new Promise((_,rej)=>setTimeout(rej,1000))]);}finally{if(run.onDeadline===own)run.onDeadline=previous;}
  });
  assert.deepEqual(r,{layer:'own'});
  // Finished inner call restores the property, so an outer (aggregate-style) handler stays first.
  const outer=await api.withDeadline(40,async()=>{
    const run=api.currentRun();run.onDeadline=()=>({layer:'aggregate'});
    const previous=run.onDeadline,own=()=>({layer:'own'});
    if(!previous)run.onDeadline=own;
    try{}finally{if(run.onDeadline===own)run.onDeadline=previous;}
    return new Promise(()=>{});
  });
  assert.deepEqual(outer,{layer:'aggregate'});
  const restored=await api.withDeadline(40,async()=>{
    const run=api.currentRun(),own=()=>({layer:'own'});run.onDeadline=own;
    try{}finally{if(run.onDeadline===own)run.onDeadline=undefined;}
    api.onDeadline(()=>({layer:'registered'}));
    return new Promise(()=>{});
  });
  assert.deepEqual(restored,{layer:'registered'});
});
