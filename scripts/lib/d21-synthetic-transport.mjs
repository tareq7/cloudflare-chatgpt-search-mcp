// Synthetic transport for mocked D21 collection runs. It implements both
// backend transport interfaces (send for direct adapters, callTool for the
// remote MCP backend), answers from generated data on reserved example.org
// hosts, meters the usage a real provider would charge for one request, and
// advances a fake clock by a deterministic latency. It makes no network
// request. Its responses carry raw titles and snippets, Brave included, so a
// mocked run exercises the same sanitizers a recorded run would.
import {sha256} from './replay.mjs';
import {REMOTE_MCP_TOOLS} from './d21-collection.mjs';

export const SYNTHETIC_RECORDED_AT='2000-01-01T00:00:00Z';
const ZERO={upstream_searches:0,tavily_credits:0,jina_reranks:0,cost_usd:0};
const METER={brave:{...ZERO,upstream_searches:1},tavily:{...ZERO,upstream_searches:1,tavily_credits:1},jina:{...ZERO,jina_reranks:1}};
// The first three paths match the documents judged in tests/fixtures/d21-replay.synthetic.json.
const PATHS=['good','partial','off','related','background','overview'];
const ORIGINS=['https://a.example.org','https://b.example.org','https://c.example.org','https://d.example.org','https://e.example.org','https://f.example.org'];

export function createFakeClock(start=0){let t=start;return Object.freeze({now:()=>t,advance(ms){t+=ms;}});}

export function createSyntheticTransport({manifest,clock}){
 const idOf=new Map(manifest.queries.map(q=>[q.query,q.id]));
 const toolProvider=new Map(Object.entries(REMOTE_MCP_TOOLS).map(([p,t])=>[t.tool,p]));
 let calls=0;
 function answer(provider,args){
  const id=idOf.get(args.query??args.q);
  if(!id)throw new Error('synthetic transport: unknown query');
  const h=parseInt(sha256(provider+'\u0000'+id).slice(0,8),16);
  calls++;clock?.advance(40+h%360);
  const usage={...METER[provider]};
  if(provider==='jina'){
   const docs=args.documents;
   const results=docs.map((_,i)=>({index:i,relevance_score:((h>>>(i%24))%97+(i===0?50:0))/150})).sort((a,b)=>b.relevance_score-a.relevance_score||a.index-b.index).slice(0,args.top_n);
   return {usage,rows:results};
  }
  const n=Math.min(args.count??args.max_results,4+h%3),start=h%2;
  const rows=Array.from({length:n},(_,i)=>{const j=(i+start)%PATHS.length;return {url:new URL('/'+id+'/'+PATHS[j],ORIGINS[j]).href,title:'Synthetic raw title '+provider+' '+id+' '+j,snippet:'Synthetic raw snippet '+provider+' '+id+' '+j};});
  return {usage,rows};
 }
 return {
  get calls(){return calls;},
  async send({provider,params}){
   const {usage,rows}=answer(provider,params);
   const body=provider==='brave'?{web:{results:rows.map(r=>({url:r.url,title:r.title,description:r.snippet,extra_snippets:[r.snippet+' extra']}))}}:provider==='tavily'?{results:rows.map(r=>({url:r.url,title:r.title,content:r.snippet}))}:{results:rows};
   return {status:200,body,usage};
  },
  async callTool({name,arguments:args}){
   const provider=toolProvider.get(name);
   if(!provider)throw new Error('synthetic transport: unknown tool');
   const {usage,rows}=answer(provider,args);
   return {result:{structuredContent:provider==='jina'?{provider:'jina',model:'synthetic',results:rows}:{results:rows.map(r=>({url:r.url,title:r.title,content:r.snippet}))}},usage};
  },
 };
}
