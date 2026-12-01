// Numeric signals from ordinary traffic. These are reliability alerts, not relevance judgments.
const dimension=r=>JSON.stringify([r.provider,r.category,r.language]);
const rate=(n,d)=>d>0?n/d:0;
export function qualityAlerts(current=[],baseline=[],{min_samples=10}={}){
 const previous=new Map(baseline.map(r=>[dimension(r),r])),alerts=[],comparisons=[];
 for(const row of current){
  const prior=previous.get(dimension(row)),n=(row.successes||0)+(row.errors||0),pn=(prior?.successes||0)+(prior?.errors||0);
  if(!prior||n<min_samples||pn<min_samples)continue;
  const identity={provider:row.provider,category:row.category,language:row.language};
  const error=rate(row.errors,n),oldError=rate(prior.errors,pn),empty=rate(row.empty,row.successes),oldEmpty=rate(prior.empty,prior.successes);
  const latency=rate(row.latency_ms,row.latency_samples),oldLatency=rate(prior.latency_ms,prior.latency_samples);
  comparisons.push({...identity,current_samples:n,baseline_samples:pn});
  const add=(code,value,reference)=>alerts.push({...identity,code,severity:'error',current:Number(value.toFixed(4)),baseline:Number(reference.toFixed(4))});
  if(error>=0.25&&error-oldError>=0.20)add('ERROR_RATE_REGRESSION',error,oldError);
  if(row.successes>=min_samples&&prior.successes>=min_samples&&empty>=0.5&&empty-oldEmpty>=0.30)add('EMPTY_RATE_REGRESSION',empty,oldEmpty);
  if(row.latency_samples>=min_samples&&prior.latency_samples>=min_samples&&latency>=2000&&latency-oldLatency>=1000&&latency>=oldLatency*2)add('LATENCY_REGRESSION',latency,oldLatency);
 }
 return {status:alerts.length?'degraded':comparisons.length?'within_thresholds':'insufficient_data',minimum_samples:min_samples,comparisons,alerts,not_relevance_measurement:true};
}
export function providerHealthSignals(providers={},now=Date.now(),stale_ms=86400000){
 return Object.entries(providers).slice(0,40).map(([provider,p])=>{
  const o=p.last_observed,last=Number.isFinite(o?.last_attempt)?o.last_attempt:null;
  let status='unobserved';
  if(!p.configured)status='not_configured';
  else if(p.circuit?.blocked_until>now)status='degraded';
  else if(last!==null&&now-last>stale_ms)status='stale';
  else if(last!==null&&(!(o.last_status>=200&&o.last_status<300)))status='degraded';
  else if(last!==null)status='observed_healthy';
  return {provider,status,...(last!==null?{last_attempt_ms:last,observation_age_ms:Math.max(0,now-last),last_http_status:Number.isInteger(o.last_status)?o.last_status:null}:{}),...(p.circuit?.blocked_until>now?{blocked_until_ms:p.circuit.blocked_until}:{})};
 });
}
