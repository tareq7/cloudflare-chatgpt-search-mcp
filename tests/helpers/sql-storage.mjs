// Minimal Durable Object SqlStorage over node:sqlite for unit scenarios.
import {DatabaseSync} from 'node:sqlite';
export function sqlContext(db=new DatabaseSync(':memory:')){
 const exec=(query,...bindings)=>{
  let rows=[];
  if(!bindings.length&&query.trim().replace(/;\s*$/,'').includes(';'))db.exec(query);
  else rows=db.prepare(query).all(...bindings).map(r=>({...r}));
  return {toArray:()=>rows,one:()=>{if(rows.length!==1)throw new Error('Expected exactly one row');return rows[0];}};
 };
 // Durable Object transactionSync: commit on return, roll back on throw.
 const transactionSync=task=>{db.exec('BEGIN');try{const value=task();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}};
 return {db,ctx:{storage:{sql:{exec},transactionSync},blockConcurrencyWhile:async task=>task()}};
}
