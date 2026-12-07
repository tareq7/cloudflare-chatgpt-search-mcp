import test from 'node:test';
import assert from 'node:assert/strict';
import {secEdgarSearch} from '../src/providers/verticals.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';
const doc=(adsh,name,file_type,root_form='10-K')=>({_id:adsh+':'+name,_source:{adsh,ciks:['0000320193'],form:root_form,root_form,file_type,file_date:'2025-11-01',display_names:['Example Company']}});
const a='0000320193-25-000001',b='0000320193-25-000002';
async function query(hits,limit){
 const old=globalThis.fetch;globalThis.fetch=async()=>new Response(JSON.stringify({hits:{hits}}),{headers:{'content-type':'application/json'}});
 try{return await secEdgarSearch({SEC_CONTACT_EMAIL:'research@search-owner.dev'},{query:'annual filing',limit});}finally{globalThis.fetch=old;}
}
test('D09: exhibit-first upstream hits do not hide the primary document under the result limit',async()=>{
 const r=await query([doc(a,'ex99.htm','EX-99.1'),doc(a,'form10k.htm','10-K'),doc(b,'form10k.htm','10-K')],1);
 assert.equal(r.results.length,1);assert.match(r.results[0].url,/form10k.htm$/);assert.equal(r.results[0].file_type,'10-K');assert.equal(r.results[0].document_role,'primary');
});
test('D09: groups preserve accession order and identify exhibits and unknown documents',async()=>{
 const r=await query([doc(a,'ex99.htm','EX-99.1'),doc(b,'report.htm','10-K'),doc(a,'unknown.htm',null),doc(a,'report.htm','10-K')],4);
 // Review follow-up: primaries of every accession precede exhibits; accession order holds within each role.
 assert.deepEqual(r.results.map(x=>x.accession_number),[a,b,a,a]);
 assert.deepEqual(r.results.map(x=>x.document_role),['primary','primary','exhibit','unknown']);
 assert.equal(r.results[2].file_type,'EX-99.1');
});
// Review follow-up (PR #91): amended forms, cross-accession ordering, primaries
// omitted by the upstream page, and the per-tool cache version.
const hitOf=(adsh,name,file_type,form,extra={})=>({_id:adsh+':'+name,_source:{adsh,ciks:['0000320193'],form,file_type,file_date:'2025-11-01',display_names:['Example Company'],...extra}});
const c='0000320193-25-000003';
async function counted(hits,limit){
 const old=globalThis.fetch;let calls=0;const urls=[];
 globalThis.fetch=async url=>{calls++;urls.push(String(url));return new Response(JSON.stringify({hits:{hits}}),{headers:{'content-type':'application/json'}});};
 try{return {r:await secEdgarSearch({SEC_CONTACT_EMAIL:'research@search-owner.dev'},{query:'annual filing',limit}),calls,urls};}finally{globalThis.fetch=old;}
}
test('D09 follow-up: a 10-K/A primary matches the actual amended form or its root form, ignoring case and spacing',async()=>{
 const {r}=await counted([
  hitOf(a,'ex31.htm','EX-31.1','10-K/A',{root_form:'10-K'}),
  hitOf(a,'form10ka.htm',' 10-k/a ','10-K/A',{root_form:'10-K'}),
  hitOf(b,'ex32.htm','EX-32','10-K/A',{root_forms:['10-K']}),
  hitOf(b,'amended.htm','10-K','10-K / A',{root_forms:['10-K']}),
  hitOf(c,'other.htm','10-Q','10-K/A',{root_forms:['10-K']}),
 ],5);
 const byUrl=Object.fromEntries(r.results.map(x=>[x.url.split('/').pop(),x]));
 assert.equal(byUrl['form10ka.htm'].document_role,'primary','file_type equal to the actual form (10-K/A)');
 assert.equal(byUrl['form10ka.htm'].file_type,'10-K/A');
 assert.equal(byUrl['amended.htm'].document_role,'primary','file_type equal to the root form (10-K)');
 assert.notEqual(byUrl['other.htm'].document_role,'primary','an unrelated form type is not primary');
 assert.equal(byUrl['ex31.htm'].document_role,'exhibit');
 assert.deepEqual(r.results.slice(0,2).map(x=>x.url.split('/').pop()),['form10ka.htm','amended.htm']);
});
test('D09 follow-up: primaries of every accession rank ahead of all exhibits, GRAPHIC and XML documents',async()=>{
 const hits=[
  hitOf(a,'ex99.htm','EX-99.1','10-K'),hitOf(a,'chart.jpg','GRAPHIC','10-K'),hitOf(a,'data.xml','XML','10-K'),hitOf(a,'form10k.htm','10-K','10-K'),
  hitOf(b,'ex21.htm','EX-21','10-K'),hitOf(b,'report.htm','10-K','10-K'),
  hitOf(c,'logo.gif','GRAPHIC','10-K'),hitOf(c,'annual.htm','10-K','10-K'),
 ];
 const limited=(await counted(hits,3)).r;
 assert.deepEqual(limited.results.map(x=>[x.accession_number,x.document_role]),[[a,'primary'],[b,'primary'],[c,'primary']],'earlier exhibits do not displace later primaries');
 const all=(await counted(hits,20)).r;
 const roles=all.results.map(x=>x.document_role);
 assert.deepEqual(roles.slice(0,3),['primary','primary','primary']);
 assert.ok(roles.slice(3).every(x=>x!=='primary'),'no primary follows an exhibit');
 assert.deepEqual(all.results.slice(3).map(x=>[x.accession_number,x.file_type,x.document_role]),[[a,'EX-99.1','exhibit'],[a,'GRAPHIC','exhibit'],[a,'XML','exhibit'],[b,'EX-21','exhibit'],[c,'GRAPHIC','exhibit']],'non-primary documents keep accession and page order');
 assert.equal(all.partial,false);assert.equal(all.primary_documents_missing,undefined);
});
test('D09 follow-up: a primary omitted by the upstream page is reported as partial with one bounded request',async()=>{
 const {r,calls,urls}=await counted([hitOf(a,'ex99.htm','EX-99.1','10-K'),hitOf(a,'ex31.htm','EX-31.1','10-K'),hitOf(b,'report.htm','10-K','10-K')],10);
 assert.equal(calls,1,'no unbounded scan: exactly one SEC request');
 assert.ok(urls.every(u=>new URL(u).hostname==='efts.sec.gov'));
 assert.equal(r.partial,true,'a filing without its primary document is not reported as complete');
 assert.equal(r.incomplete_reason,'primary_document_not_returned');
 assert.deepEqual(r.primary_documents_missing,[{accession_number:a,filing_index_url:'https://www.sec.gov/Archives/edgar/data/320193/000032019325000001/0000320193-25-000001-index.htm',reason:'not_returned_by_upstream'}]);
 assert.deepEqual(r.errors,[],'an omission is not a provider error');
 assert.deepEqual(r.results.map(x=>[x.accession_number,x.document_role]),[[b,'primary'],[a,'exhibit'],[a,'exhibit']]);
 assert.doesNotMatch(r.note,/\b(all|every|complete|exhaustive)\b/i);
 assert.match(r.note,/primary document/i);
 assert.ok(TOOL_OUTPUT_SCHEMAS.sec_edgar_search.safeParse(r).success);
});
test('D09 follow-up: a filing trimmed by the limit, or with untyped documents only, is not flagged as missing a primary',async()=>{
 const {r}=await counted([hitOf(a,'report.htm','10-K','10-K'),hitOf(b,'ex99.htm','EX-99.1','10-K'),hitOf(c,'doc.htm',null,'10-K')],1);
 assert.equal(r.partial,false);assert.equal(r.primary_documents_missing,undefined);assert.equal(r.incomplete_reason,undefined);
 const untyped=(await counted([hitOf(c,'doc.htm',null,'10-K')],5)).r;
 assert.equal(untyped.results[0].document_role,'unknown');assert.equal(untyped.partial,false);
});
test('D09 follow-up: sec_edgar_search has its own cache version and every other tool keeps its key',async()=>{
 const keys=await import('../src/core/cache-keys.js');
 assert.equal(typeof keys.cacheToolTag,'function','cacheToolTag is exported');
 assert.notEqual(keys.cacheToolTag('sec_edgar_search'),'sec_edgar_search','old-shape SEC entries are unreachable');
 assert.match(keys.cacheToolTag('sec_edgar_search'),/^sec_edgar_search#/);
 for(const tool of ['search','fetch','fetch_page','github_search','jina_read','jina_search','web_search','deep_search','batch_read','tavily_search','tavily_extract','tavily_usage','gdelt_news','archive_search','scholarly_search','wiki_lookup','tech_registry_search','discover_site','search_and_verify'])assert.equal(keys.cacheToolTag(tool),tool,tool+' cache keys are unchanged');
 const source=await (await import('node:fs/promises')).readFile(new URL('../src/coordinator.js',import.meta.url),'utf8');
 assert.match(source,/cacheToolTag\(tool\)/,'the coordinator keys results with the per-tool tag');
});

test('D09: root_forms independently identifies a primary when form cannot imply its type',async()=>{
 const {r}=await counted([hitOf(a,'root.htm','10-K',null,{root_forms:['10-K']}),hitOf(a,'ex.htm','EX-99','8-K')],2);
 assert.equal(r.results[0].document_role,'primary');
 assert.match(r.results[0].url,/root\.htm$/);
});

test('D09: scan the entire byte-bounded returned page before applying the result limit',async()=>{
 const hits=Array.from({length:100},(_,i)=>hitOf(a,'ex'+i+'.htm','EX-99.1','10-K'));
 hits.push(hitOf(a,'primary.htm','10-K','10-K'));
 const {r,calls}=await counted(hits,1);
 assert.equal(calls,1);assert.equal(r.results.length,1);
 assert.equal(r.results[0].document_role,'primary');
 assert.match(r.results[0].url,/primary\.htm$/);
 assert.equal(r.partial,false);
});
