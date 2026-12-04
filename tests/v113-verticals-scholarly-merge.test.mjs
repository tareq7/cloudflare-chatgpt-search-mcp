// Regression: scholarly_search merges sources deterministically, independent of
// promise completion order, and merges DOI duplicates before applying the limit.
import test from 'node:test';
import assert from 'node:assert/strict';
import {scholarlySearch} from '../src/providers/verticals.js';
import {TOOL_OUTPUT_SCHEMAS} from '../src/output-schema.js';

const j=(value,status=200,headers={})=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json',...headers}});
async function mockFetch(fn,body){const old=globalThis.fetch;globalThis.fetch=fn;try{return await body();}finally{globalThis.fetch=old;}}

// Controlled completion order: each upstream response is held until the test releases it.
function deferredFetch(bodies){
 const pending=new Map();
 const fetcher=url=>new Promise(resolve=>pending.set(new URL(url).hostname,()=>resolve(bodies[new URL(url).hostname]())));
 const settle=async()=>{for(let i=0;i<5;i++)await new Promise(r=>setTimeout(r,5));};
 const release=async order=>{
  while(pending.size<order.length)await new Promise(r=>setTimeout(r,1));
  for(const host of order){pending.get(host)();await settle();}
 };
 return {fetcher,release};
}
const openalexWork=(i,extra={})=>({id:'https://openalex.org/W'+i,doi:null,display_name:'OpenAlex paper '+i,publication_date:'2025-01-0'+(i+1),publication_year:2025,cited_by_count:10+i,open_access:{is_oa:false},primary_location:{landing_page_url:'https://journal.example/oa'+i,source:{display_name:'Journal'}},authorships:[],...extra});
const arxivEntry=(i,extra='')=>`<entry><id>http://arxiv.org/abs/2601.0000${i}v1</id><published>2026-01-0${i+1}T00:00:00Z</published><title>arXiv paper ${i}</title><summary>arXiv abstract ${i}.</summary><author><name>Author ${i}</name></author>${extra}</entry>`;
async function runOrdered(order,bodies,args){
 const {fetcher,release}=deferredFetch(bodies);
 return mockFetch(fetcher,async()=>{
  const pending=scholarlySearch({},args);
  await release(order);
  const {retrieved_at,...rest}=await pending;
  return rest;
 });
}

test('scholarly_search output is independent of source completion order and shares the limit across sources',async()=>{
 const bodies={
  'api.openalex.org':()=>j({meta:{count:3},results:[0,1,2].map(i=>openalexWork(i))}),
  'export.arxiv.org':()=>new Response(`<feed>${[0,1,2].map(i=>arxivEntry(i)).join('')}</feed>`,{headers:{'content-type':'application/atom+xml'}}),
 };
 const args={query:'latency',source:'auto',limit:3};
 const openalexFirst=await runOrdered(['api.openalex.org','export.arxiv.org'],bodies,args);
 const arxivFirst=await runOrdered(['export.arxiv.org','api.openalex.org'],bodies,args);
 assert.deepEqual(arxivFirst,openalexFirst,'merge must not depend on promise completion order');
 assert.ok(TOOL_OUTPUT_SCHEMAS.scholarly_search.safeParse({...openalexFirst,retrieved_at:'x'}).success);
 assert.deepEqual(openalexFirst.results.map(r=>r.source),['openalex','arxiv','openalex'],'stable source interleave: one fast source cannot monopolize slots');
 assert.deepEqual(openalexFirst.sources.map(s=>s.source),['openalex','arxiv']);
});

test('scholarly_search merges DOI duplicates (normalized, case-insensitive) with enriched fields before applying the limit',async()=>{
 const bodies={
  'api.openalex.org':()=>j({meta:{count:2},results:[
   openalexWork(0,{doi:'https://doi.org/10.1000/ABC.Shared',abstract_inverted_index:null}),
   openalexWork(1),
  ]}),
  'export.arxiv.org':()=>new Response(`<feed>${arxivEntry(0,'<arxiv:doi>10.1000/abc.shared</arxiv:doi><link title="pdf" href="https://arxiv.org/pdf/2601.00000v1"/>')}${arxivEntry(1)}</feed>`,{headers:{'content-type':'application/atom+xml'}}),
 };
 const args={query:'latency',source:'auto',limit:2};
 const a=await runOrdered(['export.arxiv.org','api.openalex.org'],bodies,args);
 const b=await runOrdered(['api.openalex.org','export.arxiv.org'],bodies,args);
 assert.deepEqual(a,b);
 assert.equal(a.results.length,2);
 const [merged,second]=a.results;
 assert.equal(merged.source,'openalex');
 assert.equal(merged.doi,'10.1000/ABC.Shared');
 assert.equal(merged.cited_by_count,10,'primary OpenAlex citation metadata kept');
 assert.equal(merged.abstract,'arXiv abstract 0.','missing abstract enriched from the arXiv duplicate');
 assert.equal(merged.arxiv_id,'2601.00000v1');
 assert.equal(merged.open_access,true);
 assert.equal(merged.open_access_url,'https://arxiv.org/pdf/2601.00000v1');
 assert.deepEqual(merged.merged_sources,['openalex','arxiv']);
 assert.equal(second.title,'OpenAlex paper 1','the merged duplicate does not consume a slot; the next interleaved row fills it');
 assert.equal(a.results.filter(r=>r.doi&&r.doi.toLowerCase()==='10.1000/abc.shared').length,1);
});
