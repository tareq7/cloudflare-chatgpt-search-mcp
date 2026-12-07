// One shared local-filesystem journal per budget scope. Exclusive ownership
// deliberately fails closed after a crash; do not remove an orphan lock until
// the upstream charge is reconciled. No query text or provider payloads.
//
// The lock is held for the whole run, so runs against the same budget are
// serialized: a second run is refused while the first holds the lock. Under
// the lock, before anything is recorded, the whole plan's declared cost is
// checked against the committed usage, and the caller's preflight (the
// entitlement check) runs. A refusal there leaves the journal unchanged.
import {openSync,closeSync,fsyncSync,writeFileSync,readFileSync,renameSync,unlinkSync,existsSync,realpathSync} from 'node:fs';
import {dirname,basename,join,resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import {stableJson} from './replay.mjs';
import {USAGE_FIELDS,checkBudgets} from './benchmark-manifest.mjs';
const add=(a,b)=>Object.fromEntries(USAGE_FIELDS.map(k=>[k,a[k]+b[k]]));
const refusal=(code,message)=>Object.assign(new Error(message),{code});
export function openBudgetJournal(path,plan,prior,{preflight}={}){
 const abs=resolve(path),dir=realpathSync(dirname(abs)),file=join(dir,basename(abs)),lock=file+'.lock';
 let fd;
 try{fd=openSync(lock,'wx',0o600);}
 catch(e){if(e.code==='EEXIST')throw refusal('journal_locked','D21 journal is locked by another run, or by an interrupted run awaiting reconciliation; nothing was dispatched');throw e;}
 const syncDir=()=>{const d=openSync(dir,'r');try{fsyncSync(d);}finally{closeSync(d);}};
 let state;
 function save(){
  const tmp=file+'.'+randomUUID()+'.tmp',f=openSync(tmp,'wx',0o600);
  try{writeFileSync(f,JSON.stringify(state)+'\n');fsyncSync(f);}finally{closeSync(f);}
  renameSync(tmp,file);syncDir();
 }
 try{
  writeFileSync(fd,JSON.stringify({pid:process.pid,plan:plan.plan_sha256}));fsyncSync(fd);syncDir();
  if(existsSync(file)){
   state=JSON.parse(readFileSync(file,'utf8'));
   if(state.schema!==1||stableJson(state.manifest)!==stableJson(plan.manifest)||state.pending||state.active||!Array.isArray(state.runs))throw refusal('journal_reconciliation','D21 journal requires reconciliation');
   if(stableJson(state.committed)!==stableJson(prior))throw refusal('journal_prior_mismatch','D21 journal prior usage does not match committed usage');
   if(state.runs.some(r=>r.plan===plan.plan_sha256))throw refusal('journal_replay','D21 journal refuses replay of an already dispatched plan');
  }else state={schema:1,manifest:plan.manifest,committed:{...prior},runs:[],active:null,pending:null,records:[]};
  // The whole plan must fit what is left, before its first request.
  try{checkBudgets(add(state.committed,plan.planned_totals),plan.budgets);}
  catch(e){throw refusal('budget_refused','D21 collect refused before dispatch: the plan does not fit the remaining budget ('+e.message+')');}
  preflight?.();
  state.active=plan.plan_sha256;state.runs.push({plan:plan.plan_sha256,collection:null});state.records=[];save();
 }catch(e){closeSync(fd);unlinkSync(lock);throw e;}
 let closed=false;
 return {
  reserve(e){
   if(state.pending)throw new Error('D21 journal pending reservation');
   const key=plan.plan_sha256+':'+e.seq;
   const next=add(state.committed,e.reserve);checkBudgets(next,plan.budgets);
   state.pending={key,seq:e.seq,reserved:{...e.reserve}};
   state.committed=next;save();return key;
  },
  record(r){
   if(r.actual){
    if(state.pending?.seq!==r.seq)throw new Error('D21 journal reservation mismatch');
    state.committed=add(state.committed,Object.fromEntries(USAGE_FIELDS.map(k=>[k,r.actual[k]-state.pending.reserved[k]])));
    state.pending=null;
   }
   state.records.push(r);save();
  },
  finish(collection){if(state.pending)throw new Error('D21 journal unresolved reservation');state.runs.at(-1).collection=collection;if(collection.status!=='aborted'&&collection.halt?.reason!=='request_timeout')state.active=null;save();},
  close(){if(!closed){closed=true;closeSync(fd);unlinkSync(lock);syncDir();}}
 };
}
