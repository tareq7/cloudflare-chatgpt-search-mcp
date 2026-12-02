import test from 'node:test';
import assert from 'node:assert/strict';
import {clipForCache} from '../src/providers/aggregate.js';

// Unit coverage for provider-cache clipping (adapted from PR69).
test('clipForCache marks every clip, keeps existing flags and never caches challenge rows',()=>{
 const long='x'.repeat(5000);
 const {results,truncated,omitted_results}=clipForCache([
  {url:'https://a.example/1',title:'A',content:long},
  {url:'https://a.example/2',title:'B',content:'short',source_truncated:true},
  {url:'https://a.example/3',title:'C',snippet:long},
  {url:'https://a.example/4',title:'D',content:'text',raw_content:long},
  {url:'https://a.example/5',title:'Just a moment...',content:'Checking your browser before accessing the site. Enable JavaScript and cookies to continue.'},
  {url:'https://a.example/6',title:'F',content:'complete'}
 ]);
 assert.equal(truncated,true);assert.equal(omitted_results,1);
 assert.equal(results[0].content.length,3000);assert.equal(results[0].content_truncated,true);assert.equal(results[0].truncated,true);
 assert.equal(results[1].source_truncated,true,'an existing flag is preserved');
 assert.equal(results[2].snippet.length,3000);assert.equal(results[2].snippet_truncated,true);
 assert.equal('raw_content' in results[3],false);assert.equal(results[3].raw_content_omitted,true);
 assert.equal(results.some(r=>/Just a moment/.test(r.title)),false);
 assert.equal(results.at(-1).truncated,undefined,'unclipped rows stay unmarked');
 const many=clipForCache(Array.from({length:40},(_,i)=>({url:'https://a.example/'+i,title:'t',content:'c'})));
 assert.equal(many.results.length,25);assert.equal(many.truncated,true);assert.equal(many.omitted_results,15);
 const small=clipForCache([{url:'https://a.example/1',title:'t',content:'c'}]);
 assert.equal(small.truncated,false);assert.equal(small.omitted_results,0);
 assert.deepEqual(clipForCache(undefined),{results:[],truncated:false,omitted_results:0});
});
