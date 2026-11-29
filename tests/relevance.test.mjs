import test from 'node:test';
import assert from 'node:assert/strict';
import {filterRelevant} from '../src/search/relevance.js';
const row=(title,snippet='',url='https://example.com/Product')=>({title,snippet,url});
test('general relevance rejects the observed Between app UTC mismatch',()=>{
 const output=filterRelevant([row('Between - Private Couples App','Chat and share photos'),row('UTC and local time differences','Convert UTC to local time')],{query:'What is the difference between UTC and local time?'});
 assert.deepEqual(output.results.map(x=>x.title),['UTC and local time differences']);
});
test('technical context alone cannot replace a requested identifier or CPU topic',()=>{
 assert.equal(filterRelevant([row('Cloudflare Workers download','Cloudflare One applications')],{query:'Cloudflare Workers CPU time limits',mode:'technical'}).results.length,0);
 assert.equal(filterRelevant([row('Cloudflare Workers changelog','Outbound connections')],{query:'Cloudflare Workers global_fetch_strictly_public',mode:'technical'}).results.length,0);
 assert.equal(filterRelevant([row('Cloudflare Workers compatibility','global_fetch_strictly_public protects public fetch')],{query:'Cloudflare Workers global_fetch_strictly_public',mode:'technical'}).results.length,1);
 assert.equal(filterRelevant([row('Cloudflare Workers SQL storage','Overview')],{query:'Cloudflare Workers SQL storage transactionSync',mode:'technical'}).results.length,0);
});
test('commerce preserves exact model and no-drill evidence across languages',()=>{
 assert.equal(filterRelevant([row('Mac mini M4 dock','M.2 SSD enclosure')],{query:'Mac mini M2 dock UAE',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('Mac mini M2 dock','M.2 SSD enclosure')],{query:'Mac mini M2 dock UAE',mode:'commerce'}).results.length,1);
 assert.equal(filterRelevant([row('TV anti tip straps','You will need a drill')],{query:'no drill TV anti tip straps Saudi Arabia',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('No drill TV anti tip straps')],{query:'no drill TV anti tip straps Saudi Arabia',mode:'commerce'}).results.length,1);
 assert.equal(filterRelevant([row('حزام تثبيت أثاث','مثبت على الجدار بالمسامير')],{query:'حزام تثبيت أثاث بدون حفر الإمارات',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('家具固定带 免打孔 防倾倒')],{query:'家具防倾倒固定带 免打孔',mode:'commerce'}).results.length,1);
});
test('commerce size and material constraints reject substitutes but allow explicit size ranges',()=>{
 assert.equal(filterRelevant([row('Outdoor waterproof TV cover 24 inch')],{query:'98 inch outdoor TV cover UAE',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('Outdoor TV cover 95-100 inch','Fits 98 inch TVs')],{query:'98 inch outdoor TV cover UAE',mode:'commerce'}).results.length,1);
 assert.equal(filterRelevant([row('98英寸 电视机')],{query:'98英寸 电视机 户外 防水罩',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('stainless steel vacuum flask','316 steel')],{query:'stainless steel 304 vacuum flask UAE',mode:'commerce'}).results.length,0);
});
test('dedup preserves case-sensitive paths and functional parameters, removes fragments',()=>{
 const rows=[row('CPU limits','','https://example.com/API?a=1#x'),row('CPU limits','','https://example.com/api?a=1'),row('CPU limits','','https://example.com/API?a=2'),row('CPU limits','','https://example.com/API?a=1#y')];
 assert.equal(filterRelevant(rows,{query:'CPU limits'}).results.length,3);
});
test('standard aliases do not reject MCP authorization or SS304 material sources',()=>{
 assert.equal(filterRelevant([row('Authorization','MCP servers validate access token intended audience')],{query:'Model Context Protocol OAuth resource audience validation',mode:'technical'}).results.length,1);
 assert.equal(filterRelevant([row('Vacuum flasks','SS304 stainless steel vacuum flask')],{query:'stainless steel 304 vacuum flask UAE',mode:'commerce'}).results.length,1);
 assert.equal(filterRelevant([row('حامل تلفزيون جداري 98 بوصة'),row('حامل شاشة 98 بوصة','حامل متحرك')],{query:'حامل تلفزيون متحرك 98 بوصة السعودية',mode:'commerce'}).results.length,1);
});
test('current news excludes stale, undated, and future-dated source claims',()=>{const now=Date.UTC(2026,9,22);const rows=[{...row('Gemini model announcement'),published_at:'2026-10-21'},{...row('Gemini model announcement'),published_at:'2025-01-01'},row('Gemini model announcement'),{...row('Gemini model announcement'),published_at:'2027-01-01'}].map((row,i)=>({...row,url:'https://example.com/news/'+i}));assert.equal(filterRelevant(rows,{query:'Gemini model announcements',mode:'news'},now).results.length,1);});
test('explicit product context and primary title constraints cannot be satisfied by unrelated sidebar or variant text',()=>{
 assert.equal(filterRelevant([row('استقدام عاملة منزلية','الضمان والاستبدال ضمن عقد الاستقدام')],{query:'ما الفرق بين الضمان والاستبدال للمنتجات؟'}).results.length,0);
 assert.equal(filterRelevant([row('غطاء تلفزيون خارجي 22-24 بوصة','متوفر ايضا مقاس65 ومقاس 65')],{query:'غطاء تلفزيون خارجي 65 بوصة السعودية',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('غطاء تلفزيون خارجي','65 إعجاب')],{query:'غطاء تلفزيون خارجي 65 بوصة السعودية',mode:'commerce'}).results.length,0);
 assert.equal(filterRelevant([row('Mac mini M4 dock','M2 SSD enclosure')],{query:'Mac mini M2 dock UAE',mode:'commerce'}).results.length,0);
 const now=Date.UTC(2026,9,22);assert.equal(filterRelevant([{...row('Ecommerce logistics news India','Flipkart expands warehouses nationwide'),published_at:'2026-10-21'}],{query:'UAE ecommerce logistics news',market:'AE',mode:'news'},now).results.length,0);
});
