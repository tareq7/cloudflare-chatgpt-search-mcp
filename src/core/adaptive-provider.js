import {failure} from './http.js';
import {MAX_COOLDOWN_MS} from './retry-after.js';
// HTTP headers alone do not prove the response body was consumed. Preserve
// explicit upstream throttling/outages even if their error body was interrupted.
export function networkOutcome(status, metadata = {}) {
 if(status===429||status>=500)return {status,abandon:false};
 if(metadata.cancelled||metadata.dispatched===false)return {status:undefined,abandon:true};
 // The upstream answered; the client refused the body (size/type limits). Healthy, not an outage.
 if(status>=200&&status<400&&metadata.self_limited&&!metadata.timed_out)return {status,abandon:false,self_limited:true};
 if(status>=200&&status<400&&(metadata.timed_out||metadata.completed===false))return {status:undefined,abandon:false};
 return {status,abandon:false};
}

// Additive increase, multiplicative decrease within the existing hard ceiling.
// State is request-traffic driven: no polling or background probes.
export class AdaptiveGate {
 constructor(max=2,maxQueue=32,{clock=Date.now,initialLimit=1}={}){this.max=max;this.limit=Math.max(1,Math.min(max,initialLimit));this.maxQueue=maxQueue;this.clock=clock;this.active=0;this.queue=[];this.good=0;this.latency=0;this.failures=0;this.recovered=0;}
 acquire(signal){
  if(signal.aborted)return Promise.reject(signal.reason);
  if(this.active<this.limit){this.active++;return Promise.resolve(this.token());}
  if(this.queue.length>=this.maxQueue)return Promise.reject(failure('BUSY','Provider queue is full.'));
  return new Promise((resolve,reject)=>{const item={resolve,reject,signal};item.abort=()=>{const i=this.queue.indexOf(item);if(i>=0)this.queue.splice(i,1);reject(signal.reason);};signal.addEventListener('abort',item.abort,{once:true});this.queue.push(item);});
 }
 drain(){while(this.active<this.limit&&this.queue.length){const i=this.queue.shift();i.signal.removeEventListener('abort',i.abort);if(i.signal.aborted){i.reject(i.signal.reason);continue;}this.active++;i.resolve(this.token());}}
 token(){let done=false;return()=>{if(done)return;done=true;this.active--;this.drain();};}
 observe(status,elapsed){
  if(status>=200&&status<400){this.latency=this.latency?0.8*this.latency+0.2*elapsed:elapsed;this.good++;if(this.failures){this.recovered++;this.failures=0;}if(this.good>=4&&this.limit<this.max){this.limit++;this.good=0;this.drain();}}
  else if(!status||status===429||status>=500){this.failures++;this.good=0;this.limit=Math.max(1,Math.floor(this.limit/2));}
 }
 snapshot(){return {active:this.active,queued:this.queue.length,concurrency:this.limit,ceiling:this.max,latency_ewma_ms:Math.round(this.latency),consecutive_failures:this.failures,recoveries:this.recovered};}
}
export class ProviderRecovery {
 constructor({clock=Date.now}={}){this.clock=clock;this.states=new Map();this.generations=new Map();}
 admit(resource,persisted){
  const now=this.clock(),local=this.states.get(resource),until=Math.min(Math.max(persisted?.blocked_until||0,local?.until||0),now+MAX_COOLDOWN_MS),generation=this.generations.get(resource)||0;
  if(until>now)throw Object.assign(failure('PROVIDER_COOLDOWN','Upstream provider is temporarily paused.'),{retryAfter:String(Math.ceil((until-now)/1000)),cooldownReason:local?.reason||persisted?.reason});
  if(until&&local?.probing)throw failure('PROVIDER_RECOVERING','One request is checking provider recovery.');
  if(until){this.states.set(resource,{...local,until,generation,probing:true,reason:local?.reason||persisted?.reason});return {generation,probe:true};}
  return {generation,probe:false};
 }
 observe(resource,status,blockedUntil,admission){
  const old=this.states.get(resource);
  if(!status||status===429||status>=500){
   const failures=(old?.failures||0)+1,generation=(this.generations.get(resource)||0)+1;
   const now=this.clock(),proposed=Math.min(now+MAX_COOLDOWN_MS,Math.max(blockedUntil||0,now+Math.min(300000,30000*2**Math.min(3,failures-1))));
   const until=Math.min(now+MAX_COOLDOWN_MS,Math.max(old?.until||0,proposed));
   const next={until,failures,generation,probing:false,reason:old?.until>proposed?old.reason:status===429?'rate_limited':'unavailable'};
   this.generations.set(resource,generation);this.states.set(resource,next);return {until,reason:next.reason};
  }
  if(old?.until){
   if(admission?.probe&&admission.generation===old.generation&&old.probing){this.states.delete(resource);return {recovered:status>=200&&status<400,clear:true};}
   return {retained:true};
  }
  return {};
 }
 abandon(resource,admission){const s=this.states.get(resource);if(s&&admission?.probe&&admission.generation===s.generation)s.probing=false;}
}
