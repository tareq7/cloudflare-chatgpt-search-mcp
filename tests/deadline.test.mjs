import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
const api=await import('../src/core/deadline.js').catch(()=>({}));
// Deterministic clock for tests whose nested runs must start inside the parent's budget: a real 30-40 ms budget can
// elapse between two synchronous statements on a starved runner, so the parent expires before the child is created.
// Date and setTimeout are mocked together; time moves only through advance(), after the promise chain has settled.
const settle=()=>new Promise(r=>setImmediate(r));
async function withFakeClock(body){
  mock.timers.enable({apis:['setTimeout','Date']});
  try{await body({settle,advance:async ms=>{await settle();mock.timers.tick(ms);await settle();}});}finally{mock.timers.reset();}
}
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
test('nested calls without forceNew share the parent run and its callbacks',()=>withFakeClock(async({advance})=>{
  const pending=api.withDeadline(30,()=>api.withDeadline(10000,()=>{api.onDeadline(()=>({from:'nested'}));return new Promise(()=>{});}));
  await advance(30);
  assert.deepEqual(await pending,{from:'nested'});
}));
test('forceNew nested run is clamped to the parent deadline and parent abort propagates',()=>withFakeClock(async({advance})=>{
  let innerSignal,innerBudget;const started=Date.now();
  const pending=api.withDeadline(40,()=>api.withDeadline(10000,()=>{innerSignal=api.currentRun().signal;innerBudget=api.currentRun().deadlineAt-Date.now();return new Promise(()=>{});},Infinity,{forceNew:true}));
  const rejected=assert.rejects(pending,e=>e.code==='DEADLINE_EXCEEDED');
  await advance(40);await rejected;
  assert.equal(innerBudget,40,'child budget is the parent remainder, not its own 10000 ms');assert.equal(Date.now()-started,40);
  assert.equal(innerSignal.aborted,true);assert.equal(innerSignal.reason.code,'DEADLINE_EXCEEDED');
}));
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
test('each callback runs at most once per expiry, including repeated snapshots and parent-abort propagation',()=>withFakeClock(async({advance})=>{
  const counts={outer:0,inner:0};let run;
  const pending=api.withDeadline(30,()=>{
    api.onDeadline(()=>{counts.outer++;return 'outer';});
    return api.withDeadline(10000,()=>{
      run=api.currentRun();api.onDeadline(()=>{counts.inner++;return 'inner';});
      assert.equal(api.deadlineSnapshot(run),'inner');assert.equal(api.deadlineSnapshot(run),'inner');
      return new Promise(()=>{});
    },Infinity,{forceNew:true});
  });
  await advance(30);const r=await pending;
  // The explicit snapshots above ran the inner callback once; expiry must not run it again.
  assert.deepEqual(counts.inner,1);assert.equal(counts.outer,1);assert.equal(r,'outer');
  await advance(80);assert.deepEqual(counts,{outer:1,inner:1});
}));
test('forced child run fires once when both its own timer and the parent abort apply',()=>withFakeClock(async({advance})=>{
  let n=0;
  const rejected=assert.rejects(api.withDeadline(30,()=>api.withDeadline(30,()=>{api.onDeadline(()=>{n++;});return new Promise(()=>{});},Infinity,{forceNew:true})),e=>e.code==='DEADLINE_EXCEEDED');
  await advance(30);await rejected;
  await advance(60);assert.equal(n,1);
}));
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
// ---- PR52 P1: a child created under an already-aborted parent never starts ----
const timeouts=()=>process.getActiveResourcesInfo().filter(x=>x==='Timeout').length;
// Runs `child(parentRun)` after the parent run has been aborted by its own deadline.
async function underAbortedParent(child){
  let outcome;
  const inner=new Promise(resolve=>{
    api.withDeadline(20,async()=>{
      const run=api.currentRun();
      await new Promise(r=>run.signal.addEventListener('abort',r,{once:true}));
      resolve(await child(run).then(value=>({value}),error=>({error})));
    }).catch(()=>{});
  });
  outcome=await inner;return outcome;
}
test('aborted parent: forceNew child never invokes the task and rejects with the parent reason',async()=>{
  let called=0,parentSignal;const created=[],Original=globalThis.AbortController;
  globalThis.AbortController=class extends Original{constructor(){super();created.push(this);}};
  let outcome;
  try{outcome=await underAbortedParent(run=>{parentSignal=run.signal;return api.withDeadline(5000,()=>{called++;return 'ran';},Infinity,{forceNew:true});});}
  finally{globalThis.AbortController=Original;}
  assert.equal(called,0);
  assert.ok(outcome.error,'child must reject');assert.equal(outcome.error,parentSignal.reason);assert.equal(outcome.error.code,'DEADLINE_EXCEEDED');
  const child=created.find(c=>c.signal!==parentSignal);
  assert.ok(child,'a child controller was created');assert.equal(child.signal.aborted,true);assert.equal(child.signal.reason,parentSignal.reason);
});
test('aborted parent: nested child sharing the parent run also never invokes the task',async()=>{
  let called=0,parentSignal;
  const outcome=await underAbortedParent(run=>{parentSignal=run.signal;return api.withDeadline(5000,()=>{called++;});});
  assert.equal(called,0);assert.equal(outcome.error,parentSignal.reason);
});
test('aborted parent: a child never leaves timers or listeners behind',async()=>{
  const before=timeouts();let calls={add:0,remove:0};
  const outcome=await underAbortedParent(run=>{
    const add=run.signal.addEventListener.bind(run.signal),remove=run.signal.removeEventListener.bind(run.signal);
    run.signal.addEventListener=(...a)=>{calls.add++;return add(...a);};run.signal.removeEventListener=(...a)=>{calls.remove++;return remove(...a);};
    return api.withDeadline(60000,()=>1,Infinity,{forceNew:true});
  });
  assert.ok(outcome.error);assert.equal(calls.add,0,'no listener registered on an aborted parent');
  await new Promise(r=>setTimeout(r,10));assert.ok(timeouts()<=before,'no dangling timer');
});
test('parent whose deadline has passed but whose timer has not fired yet does not start the child task',async()=>{
  let called=0;
  const outcome=await new Promise(resolve=>api.withDeadline(5,()=>{
    const end=Date.now()+30;while(Date.now()<end);// timers cannot fire during this synchronous wait
    return api.withDeadline(5000,()=>{called++;},Infinity,{forceNew:true}).then(value=>resolve({value}),error=>resolve({error}));
  }).catch(()=>{}));
  assert.equal(called,0);assert.equal(outcome.error.code,'DEADLINE_EXCEEDED');
});
test('live parent: child with a shorter timeout expires alone and the parent stays unaborted',async()=>{
  let parentSignal;const started=Date.now();
  const r=await api.withDeadline(2000,async()=>{
    parentSignal=api.currentRun().signal;let childSignal;
    const err=await api.withDeadline(30,()=>{childSignal=api.currentRun().signal;return new Promise(()=>{});},Infinity,{forceNew:true}).catch(e=>e);
    assert.equal(err.code,'DEADLINE_EXCEEDED');assert.equal(childSignal.aborted,true);
    return 'parent-continued';
  });
  assert.equal(r,'parent-continued');assert.equal(parentSignal.aborted,false);assert.ok(Date.now()-started<1000);
});
test('live parent: composed children remove their parent listener and timer on every exit path',async()=>{
  const before=timeouts();
  await api.withDeadline(5000,async()=>{
    const signal=api.currentRun().signal,add=signal.addEventListener.bind(signal),remove=signal.removeEventListener.bind(signal),listeners=new Set();
    signal.addEventListener=(t,fn,o)=>{listeners.add(fn);return add(t,fn,o);};signal.removeEventListener=(t,fn,o)=>{listeners.delete(fn);return remove(t,fn,o);};
    const opts={forceNew:true};
    assert.equal(await api.withDeadline(60000,()=>'ok',Infinity,opts),'ok');
    await assert.rejects(api.withDeadline(60000,()=>{throw Error('boom');},Infinity,opts),/boom/);
    await assert.rejects(api.withDeadline(20,()=>new Promise(()=>{}),Infinity,opts),e=>e.code==='DEADLINE_EXCEEDED');
    assert.equal(listeners.size,0,'every parent abort listener was removed');
  });
  await new Promise(r=>setTimeout(r,10));assert.ok(timeouts()<=before,'no dangling timers');
});
test('live parent aborting mid-flight aborts the child once and cleans up',async()=>{
  const before=timeouts();let childSignal,calls=0;
  await assert.rejects(api.withDeadline(40,()=>api.withDeadline(60000,()=>{calls++;childSignal=api.currentRun().signal;return new Promise(()=>{});},Infinity,{forceNew:true})),e=>e.code==='DEADLINE_EXCEEDED');
  assert.equal(calls,1);assert.equal(childSignal.aborted,true);assert.equal(childSignal.reason.code,'DEADLINE_EXCEEDED');
  await new Promise(r=>setTimeout(r,10));assert.ok(timeouts()<=before,'no dangling timers');
});
