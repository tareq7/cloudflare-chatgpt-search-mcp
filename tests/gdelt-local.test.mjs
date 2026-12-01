import test from 'node:test';
import assert from 'node:assert/strict';
import {newsCollector,simpleRankingClauses,knownMissing,rememberMissing,forgetMissing} from '../src/providers/gdelt-local.js';
const row=(url,title,language='en',description='')=>({url,title,language,description});
test('title-clause relevance outranks description-only results; tied results keep input order',()=>{
 const c=newsCollector(simpleRankingClauses('"climate change" France'),2);
 c.add(row('https://a.example/1','News bulletin','en','Climate change in France'));
 c.add(row('https://a.example/2','Climate change in France'));
 c.add(row('https://b.example/3','France responds to climate change'));
 assert.deepEqual(c.results().map(r=>r.url),['https://a.example/2','https://b.example/3']);
 assert.equal(c.strongEnough,true);
});
test('Arabic diacritics and French phrase boundaries preserve deterministic title scoring',()=>{
 const c=newsCollector(simpleRankingClauses('الاقتصاد'),1);
 c.add(row('https://a.example/1','Other title','ar'));c.add(row('https://b.example/2','الْاِقْتِصَادُ اليوم','ar'));
 assert.equal(c.results()[0].url,'https://b.example/2');
 const fr=newsCollector(simpleRankingClauses('"climat france"'),1);
 fr.add(row('https://a.example/1','Climat et France','fr'));fr.add(row('https://b.example/2','Climat France aujourd’hui','fr'));
 assert.equal(fr.results()[0].url,'https://b.example/2');
});
test('dedup tracks known tracking parameters and long normalized headlines but preserves meaningful URL and language differences',()=>{
 const c=newsCollector([],10),title='International researchers report major new climate findings today';
 assert.equal(c.add(row('https://a.example/article?id=1&utm_source=x#top',title)),true);
 assert.equal(c.add(row('https://a.example/article?id=1&utm_source=y',title)),false);
 assert.equal(c.add(row('https://b.example/news',title.toUpperCase()+'!')),false);
 assert.equal(c.add(row('https://a.example/article?id=2','A different report')),true);
 assert.equal(c.add(row('https://c.example/report',title,'fr')),true);
 assert.equal(c.add(row('https://d.example/1','Breaking news')),true);
 assert.equal(c.add(row('https://e.example/1','Breaking news')),true);
 assert.equal(c.duplicates,2);
 assert.equal(c.size,5);
});
test('candidate storage is bounded; advanced DOC operators do not produce misleading scores',()=>{
 assert.deepEqual(simpleRankingClauses('climate OR weather'),[]);
 const c=newsCollector([],1);
 for(let i=0;i<100;i++)c.add(row('https://example.com/'+i,'News '+i));
 assert.equal(c.size,4);assert.equal(c.results().length,1);assert.equal(c.full,true);
});
test('missing cache uses exact file keys, expires in five minutes, and evicts oldest at 256 entries',()=>{
 const a='https://data.example/a.gz',b='https://data.example/b.gz';
 rememberMissing(a,1000);assert.equal(knownMissing(a,300999),true);assert.equal(knownMissing(b,2000),false);
 assert.equal(knownMissing(a,301000),false);
 rememberMissing(a,1000);forgetMissing(a);assert.equal(knownMissing(a,2000),false);
 rememberMissing(a,1000);for(let i=0;i<256;i++)rememberMissing(b+i,1000);
 assert.equal(knownMissing(a,2000),false);assert.equal(knownMissing(b+'255',2000),true);
 for(let i=0;i<256;i++)forgetMissing(b+i);
});
