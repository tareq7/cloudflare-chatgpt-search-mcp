// Fixed CPU workload for the search merge step, built from BEIR fixed-candidate
// rows (scripts/benchmarks/beir.py). Pure ECMAScript with no Node imports, so the
// same cases run under Node and, bundled, inside workerd.
// - mergeEvidence and reconciledCandidates: the call shapes measured in
//   docs/ranking-ablation.md (one provider list of 16, or four lists of 16).
// - web_search and deep_search: a whole offline request (one query, or four) whose
//   Jina and Tavily calls are answered by a local stub, 5 + 11 rows per query.
export const OFFLINE_ENV=Object.freeze({TAVILY_API_KEY:'offline-benchmark',TAVILY_ENABLED:'1',JINA_API_KEY:'offline-benchmark'});
const beirRows=q=>q.documents.map(d=>({url:'https://benchmark.example.org/beir/'+q.dataset+'/'+encodeURIComponent(d.id),title:d.title||'',content:d.text,grade:d.grade}));
// Eight hosts, so the per-domain cap of the final selection does not hide the work.
const siteRows=q=>q.documents.map((d,j)=>({url:'https://site'+j%8+'.example.org/'+q.dataset+'/'+encodeURIComponent(d.id),title:d.title||'',content:d.text}));
const padded=list=>list.map((r,j)=>{let c=r.content;for(let n=1;c.length<3000&&n<list.length;n++)c+=' '+list[(j+n)%list.length].content;return {...r,content:c.slice(0,3000)};});
const asIs=list=>list;

export function buildCases(sample){
 if(!Array.isArray(sample?.queries)||sample.queries.length<4||sample.queries.slice(0,4).some(q=>q.documents?.length!==16))throw new Error('Need a BEIR fixed-candidate sample with at least four queries of 16 documents');
 const qs=sample.queries.slice(0,4),query=qs[0].query,cases=[];
 for(const [text,pad] of [['sample text',asIs],['3000-character content',padded]]){
  const g16=[{provider:'beir',query,results:pad(beirRows(qs[0]))}],g64=qs.map((q,i)=>({provider:'p'+i,query,results:pad(beirRows(q))}));
  const providers=list=>Object.fromEntries(list.map(q=>{const rows=pad(siteRows(q));return [q.query,{jina:rows.slice(0,5),tavily:rows.slice(5)}];}));
  cases.push(
   {fn:'mergeEvidence',candidates:16,text,groups:g16},{fn:'mergeEvidence',candidates:64,text,groups:g64},
   {fn:'reconciledCandidates',candidates:16,text,groups:g16},{fn:'reconciledCandidates',candidates:64,text,groups:g64},
   {fn:'web_search',candidates:16,text,providers:providers(qs.slice(0,1)),args:{query,limit:10,content_dedup:true}},
   {fn:'deep_search',candidates:64,text,providers:providers(qs),args:{queries:qs.map(q=>q.query),limit:10}});
 }
 return cases.map(c=>({...c,label:c.fn+', '+c.candidates+' candidates, '+c.text}));
}

// Answers only the two stubbed provider endpoints; anything else is a failure.
// served (optional) counts the rows handed out per provider.
function stubFetch(providers,served){
 return async(url,init={})=>{
  const u=new URL(String(url?.url||url));
  if(u.origin==='https://s.jina.ai'){const rows=providers[decodeURIComponent(u.pathname.slice(1))]?.jina;if(rows){if(served)served.jina+=rows.length;return Response.json({code:200,data:rows});}}
  if(u.origin==='https://api.tavily.com'&&u.pathname==='/search'){const q=JSON.parse(init.body).query,rows=providers[q]?.tavily;if(rows){if(served)served.tavily+=rows.length;return Response.json({query:q,results:rows.map((r,i)=>({...r,score:1-i/100})),response_time:0.01});}}
  throw new Error('Offline workload tried to reach '+u.origin);
 };
}
export async function withStubProviders(providers,task,served){
 const original=globalThis.fetch;globalThis.fetch=stubFetch(providers,served);
 try{return await task();}finally{globalThis.fetch=original;}
}

// Run once before timing: a request whose providers failed returns early and
// would look like a speedup. Every query must get all its Jina and Tavily rows,
// with no provider error and no partial result.
export async function checkCase(api,c){
 if(c.fn==='mergeEvidence'||c.fn==='reconciledCandidates'){
  const out=runCase(api,c),n=Array.isArray(out)?out.length:(out?.results||out?.candidates||[]).length;
  if(!n)throw new Error(c.label+': the merge returned no candidates');
  return;
 }
 const served={jina:0,tavily:0};
 const out=await withStubProviders(c.providers,()=>(c.fn==='web_search'?api.webSearch:api.deepSearch)(OFFLINE_ENV,c.args),served);
 const expected=Object.values(c.providers).reduce((t,p)=>({jina:t.jina+(p.jina?.length||0),tavily:t.tavily+(p.tavily?.length||0)}),{jina:0,tavily:0});
 const problems=[];
 if(out?.errors?.length)problems.push('provider errors '+JSON.stringify(out.errors).slice(0,300));
 if(out?.partial)problems.push('partial result');
 if(served.jina!==expected.jina||served.tavily!==expected.tavily)problems.push('rows served '+JSON.stringify(served)+', expected '+JSON.stringify(expected));
 if(!out?.results?.length)problems.push('no results');
 if(problems.length)throw new Error(c.label+': '+problems.join('; '));
}

// api: {mergeEvidence,reconciledCandidates,webSearch,deepSearch} from src/providers/aggregate.js.
// The merge functions run synchronously; requests return a promise.
export function runCase(api,c){
 if(c.fn==='mergeEvidence')return api.mergeEvidence(c.groups,80,80,1000,{retain_content_for_analysis:true});
 if(c.fn==='reconciledCandidates')return api.reconciledCandidates(c.groups,{},80);
 return withStubProviders(c.providers,()=>(c.fn==='web_search'?api.webSearch:api.deepSearch)(OFFLINE_ENV,c.args));
}
