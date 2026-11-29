import test from 'node:test';import assert from 'node:assert/strict';
import {multiSearch} from '../src/search.js';import{withDeadline}from'../src/core/deadline.js';
test('aggregate deadline preserves finished results and explicitly labels stalled queries',async()=>{
 const original=globalThis.fetch;let aborted=false;
 globalThis.fetch=async(url,{signal}={})=>{if(new URL(url).searchParams.get('q').includes('stalled'))return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{aborted=true;reject(signal.reason);},{once:true}));return Response.json({organic_results:[{title:'CPU limits',link:'https://example.com/limits',snippet:'CPU time limits'}]});};
 try{const result=await withDeadline(80,()=>multiSearch({SERPAPI_ENABLED:'1',SERPAPI_API_KEY:'fixture'},{queries:['CPU limits','stalled query'],limit_per_query:3}),6);assert.equal(result.status,'partial');assert.equal(result.results.length,1);assert.equal(result.per_query.length,2);assert.equal(result.per_query[1].code,'DEADLINE_EXCEEDED');assert.equal(aborted,true);}finally{globalThis.fetch=original;}
});
