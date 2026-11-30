import test from 'node:test';
import assert from 'node:assert/strict';
import {AdaptiveGate,ProviderRecovery} from '../src/core/adaptive-provider.js';
import {routeProviders,classifyQuery} from '../src/core/provider-routing.js';
test('adaptive admission grows on successes, shrinks on rate limits and retains hard bounds',async()=>{
 const gate=new AdaptiveGate(2,2),signal=new AbortController().signal;
 for(let i=0;i<4;i++)gate.observe(200,100);
 assert.equal(gate.limit,2);
 const a=await gate.acquire(signal),b=await gate.acquire(signal);let started=false;
 const c=gate.acquire(signal).then(release=>{started=true;return release;});
 gate.observe(429,100);assert.equal(gate.limit,1);a();await Promise.resolve();assert.equal(started,false);
 b();const release=await c;assert.equal(started,true);release();release();assert.equal(gate.active,0);
 for(let i=0;i<100;i++)gate.observe(200,50);assert.equal(gate.limit,2);
});
test('queued requests abort without leaking admission',async()=>{
 const gate=new AdaptiveGate(1,1),a=await gate.acquire(new AbortController().signal),c=new AbortController();
 const queued=gate.acquire(c.signal);await assert.rejects(gate.acquire(new AbortController().signal),{code:'BUSY'});
 c.abort(new Error('cancelled'));await assert.rejects(queued,/cancelled/);a();assert.equal(gate.active,0);assert.equal(gate.queue.length,0);
});
test('provider recovery uses one traffic-driven probe and preserves Retry-After',()=>{
 let now=100000;const r=new ProviderRecovery({clock:()=>now});
 const first=r.observe('jina',429,now+3600000);
 assert.equal(first.until,now+3600000);
 assert.throws(()=>r.admit('jina',{blocked_until:first.until,reason:'rate_limited'}),e=>e.code==='PROVIDER_COOLDOWN'&&e.retryAfter==='3600');
 now=first.until+1;const ticket=r.admit('jina',{blocked_until:first.until});
 assert.throws(()=>r.admit('jina',{blocked_until:first.until}),{code:'PROVIDER_RECOVERING'});
 assert.equal(r.observe('jina',200,undefined,ticket).recovered,true);r.admit('jina',null);
});
test('network failures back off and cancelled probes can be retried',()=>{
 let now=1;const r=new ProviderRecovery({clock:()=>now});const a=r.observe('doc',undefined,0);now=a.until+1;
 const ticket=r.admit('doc',null);r.abandon('doc',ticket);r.admit('doc',null);
 const b=r.observe('doc',503,0);assert.ok(b.until>=now+60000);
});
test('routing retains explicit selection and standalone provider boundary',()=>{
 const env={JINA_API_KEY:'fixture',TAVILY_API_KEY:'fixture'};
 assert.equal(classifyQuery('GDELT latest news'),'news');
 assert.deepEqual(routeProviders(env,['latest news'],{}).providers,['tavily','jina','gdelt']);
 assert.deepEqual(routeProviders(env,['GitHub repository'],{providers:['jina']}).providers,['jina']);
 for(const q of ['crossref journal article','federal register proposed rule','API documentation','supplier price']){
  assert.ok(!routeProviders(env,[q],{}).providers.some(p=>['brave','serpapi','olostep','bright_data','groundcheck'].includes(p)));
 }
});

test('older successful requests cannot clear a newly opened provider circuit',()=>{
 let now=100000;const r=new ProviderRecovery({clock:()=>now});
 const a=r.admit('provider',null),b=r.admit('provider',null);
 const blocked=r.observe('provider',503,now+60000,a);
 assert.equal(r.observe('provider',200,undefined,b).retained,true);
 assert.throws(()=>r.admit('provider',null),{code:'PROVIDER_COOLDOWN'});
 now=blocked.until+1;const probe=r.admit('provider',null);
 assert.equal(r.observe('provider',200,undefined,probe).clear,true);
 assert.doesNotThrow(()=>r.admit('provider',null));
});
test('concurrent failures preserve longest Retry-After and invalidate older probes',()=>{
 let now=100000;const r=new ProviderRecovery({clock:()=>now});
 const a=r.admit('provider',null),b=r.admit('provider',null);
 r.observe('provider',429,now+120000,a);
 assert.equal(r.observe('provider',503,now+30000,b).until,now+120000);
 now+=120001;const probe=r.admit('provider',null);
 r.observe('provider',429,now+900000,b);
 assert.equal(r.observe('provider',200,undefined,probe).retained,true);
 assert.throws(()=>r.admit('provider',null),{code:'PROVIDER_COOLDOWN'});
});
