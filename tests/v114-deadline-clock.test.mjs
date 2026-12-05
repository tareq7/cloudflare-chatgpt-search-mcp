// A forced nested run never outlives its parent, even when the clock moves
// between reading the parent's remaining time and setting the child deadline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {withDeadline,currentRun} from '../src/core/deadline.js';

test('a nested run deadline is computed from one clock reading and never exceeds the parent',async()=>{
 const real=Date.now;let t=1_000_000;
 Date.now=()=>t++;// every reading advances the clock by 1 ms
 try{
  await withDeadline(5000,async()=>{
   const parent=currentRun();
   for(const ms of [Infinity,10000,3000]){
    await withDeadline(ms,async()=>{
     const child=currentRun();
     assert.ok(child.deadlineAt<=parent.deadlineAt,'child '+child.deadlineAt+' outlives parent '+parent.deadlineAt+' for '+ms);
    },Infinity,{forceNew:true});
   }
  });
 }finally{Date.now=real;}
});
