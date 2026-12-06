// Which sources does search_and_verify read first? Runs the hand-labeled
// candidate lists in source-choice-fixtures.json through the real
// searchAndVerify (search and reading are stubbed; nothing goes to the
// network) and scores the first three sources it chooses to read, against the
// order the search returned them in.
//   node source-choice.mjs [--check] [--write-baseline] [--report path]
//                          [--fixtures path] [--baseline path] [--holdout]
// --check compares with source-choice-baseline.json (scripts/lib/paired-stats.mjs).
// --fixtures and --baseline select another set, such as source-choice-real-dev.json
// and its baseline. A fixture file with a "reserved" field (the real holdout) is
// refused unless --holdout is given; see docs/benchmarks.md before using it.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {pairedDifference,compareWithBaseline,formatComparison,round,withoutNetwork} from '../lib/paired-stats.mjs';
import {writeFileAtomic} from '../lib/atomic-write.mjs';

const here=name=>new URL(name,import.meta.url);
export const FIXTURES_PATH=here('source-choice-fixtures.json'),BASELINE_PATH=here('source-choice-baseline.json');
export const LANGUAGES=Object.freeze(['en','ar','fr']);
export const LABELS=Object.freeze(['primary','secondary','copy']);
export const SOURCE_METRICS=Object.freeze([{name:'primary_at_1'},{name:'primary_in_top_2'},{name:'primary_in_top_3'},{name:'copy_at_1',higherIsBetter:false},{name:'copy_in_top_2',higherIsBetter:false}]);
const PICKS=3;

export function validateFixtures(fixtures){
 if(fixtures?.benchmark!=='source-choice'||!Array.isArray(fixtures.cases)||!fixtures.cases.length)throw new Error('Not a source-choice fixture file');
 const ids=new Set();
 for(const c of fixtures.cases){
  if(typeof c.id!=='string'||ids.has(c.id))throw new Error('Duplicate or missing case id: '+c.id);
  ids.add(c.id);
  if(!LANGUAGES.includes(c.language)||typeof c.query!=='string'||!c.query.trim())throw new Error('Invalid case '+c.id);
  if(!Array.isArray(c.candidates)||c.candidates.length<2)throw new Error(c.id+' needs at least two candidates');
  const urls=new Set();
  for(const r of c.candidates){
   if(!LABELS.includes(r.label))throw new Error(c.id+': unknown label '+r.label);
   new URL(r.url);if(urls.has(r.url))throw new Error(c.id+': duplicate URL '+r.url);urls.add(r.url);
   if(typeof r.title!=='string'||typeof r.content!=='string')throw new Error(c.id+': candidates need title and content');
  }
  if(!c.candidates.some(r=>r.label==='primary'))throw new Error(c.id+' has no primary source');
 }
 return fixtures;
}

function scores(picks){
 const at=i=>picks[i]?.label;
 return {primary_at_1:Number(at(0)==='primary'),primary_in_top_2:Number(picks.slice(0,2).some(p=>p.label==='primary')),primary_in_top_3:Number(picks.slice(0,3).some(p=>p.label==='primary')),copy_at_1:Number(at(0)==='copy'),copy_in_top_2:Number(picks.slice(0,2).some(p=>p.label==='copy'))};
}

// Cases about the same organisation (the real set has one per language) are not
// independent: bootstrap intervals resample whole entities when cases carry a QID.
export const clusterOfFixtures=fixtures=>{const qid=new Map(fixtures.cases.map(c=>[c.id,c.qid]));return fixtures.cases.every(c=>c.qid)?id=>qid.get(id)??id:undefined;};

export async function evaluateSourceChoice(fixtures,{fixturesSha256,split='fixtures',holdout=false}={}){
 // A reserved set is scored once, deliberately; never by default, whoever calls this.
 if(fixtures?.reserved&&!holdout)throw new Error('Fixture set '+(fixtures.split||'')+' is reserved: '+fixtures.reserved+' Pass --holdout (holdout: true) to score it.');
 validateFixtures(fixtures);
 const {searchAndVerify}=await import('../../src/research/orchestrate.js');
 const {independenceUnit}=await import('../../src/core/source-identity.js');
 return withoutNetwork(()=>score(fixtures,{fixturesSha256,split},searchAndVerify,independenceUnit));
}
async function score(fixtures,{fixturesSha256,split},searchAndVerify,independenceUnit){
 const rows=[],clusterOf=clusterOfFixtures(fixtures);
 for(const c of fixtures.cases){
  const byUrl=new Map(c.candidates.map(r=>[r.url,r]));
  // The order the search returned, one source per site (what verification read before v1.14).
  const seen=new Set(),searchOrder=[];
  for(const r of c.candidates){const unit=independenceUnit(r.url)||r.url;if(seen.has(unit))continue;seen.add(unit);searchOrder.push(r);}
  const read=[];
  const results=c.candidates.map(({label,...row})=>row);
  await searchAndVerify({},{query:c.query,verify_top:PICKS},{
   search:async()=>({queries:[c.query],results,routing:{category:'general'},providers:[{provider:'fixture',query:c.query}],errors:[],partial:false}),
   verify:async(env,a)=>{read.push(byUrl.get(a.url));return {url:a.url,title:'',extraction:'direct',source_flags:[],passages:[]};}
  });
  const picks=read.slice(0,PICKS);
  rows.push({id:c.id,language:c.language,category:c.category,search_order:scores(searchOrder),mcp:scores(picks),first_pick:picks[0]?{url:picks[0].url,label:picks[0].label}:null,primary_urls:c.candidates.filter(r=>r.label==='primary').map(r=>r.url)});
 }
 const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
 const groups=['all',...LANGUAGES],inGroup=g=>rows.filter(r=>g==='all'||r.language===g);
 const metrics={},mcpVsSearch={},perQuery={};
 for(const g of groups){
  const subset=inGroup(g);
  metrics[g]={cases:subset.length,search_order:{},mcp:{}};mcpVsSearch[g]={};
  for(const {name} of SOURCE_METRICS){
   for(const system of ['search_order','mcp'])metrics[g][system][name]=mean(subset.map(r=>r[system][name]));
   const c=pairedDifference(Object.fromEntries(subset.map(r=>[r.id,r.mcp[name]])),Object.fromEntries(subset.map(r=>[r.id,r.search_order[name]])),{label:'source-choice:'+g+':'+name+':mcp-vs-search',clusterOf});
   mcpVsSearch[g][name]={mean:c.mean,ci95:c.ci95};
  }
  perQuery[g]=Object.fromEntries(SOURCE_METRICS.map(({name})=>[name,Object.fromEntries(subset.map(r=>[r.id,r.mcp[name]]))]));
 }
 // Cases where the first source read is not a primary one, to guide future changes.
 const misses=rows.filter(r=>!r.mcp.primary_at_1).map(r=>({id:r.id,first_pick:r.first_pick,primary_urls:r.primary_urls}));
 return {schema:1,benchmark:'source-choice',split,sample_sha256:fixturesSha256,case_count:rows.length,bootstrap_unit:clusterOf?'entity (qid)':'case',judgment_origin:fixtures.judgment_origin,limitations:fixtures.limitations,metrics,mcp_vs_search_order:mcpVsSearch,misses,per_query:perQuery};
}

export async function runSourceChoice({check=false,writeBaseline=false,reportPath,fixturesPath,baselinePath,holdout=false}={}){
 // The hand-labeled baseline is the default only for the hand-labeled fixtures:
 // another fixture set must name its baseline, so it can never overwrite this one.
 if(fixturesPath!==undefined&&baselinePath===undefined&&(check||writeBaseline))throw new Error('--fixtures with --check or --write-baseline needs --baseline');
 if(writeBaseline&&holdout)throw new Error('A holdout is scored once and never gets a baseline: --write-baseline cannot be used with --holdout');
 fixturesPath??=FIXTURES_PATH;baselinePath??=BASELINE_PATH;
 // Writing a baseline and checking against it in one run would compare the report with itself.
 if(check&&writeBaseline)throw new Error('Use --check or --write-baseline, not both');
 const bytes=readFileSync(fixturesPath),fixtures=JSON.parse(bytes);
 const report=await evaluateSourceChoice(fixtures,{fixturesSha256:createHash('sha256').update(bytes).digest('hex'),split:fixtures.split??'fixtures',holdout});
 if(reportPath)writeFileAtomic(reportPath,JSON.stringify(report,null,1)+'\n');
 const comparison=check?compareWithBaseline(report,JSON.parse(readFileSync(baselinePath,'utf8')),SOURCE_METRICS,{clusterOf:clusterOfFixtures(fixtures)}):null;
 if(writeBaseline)writeFileAtomic(baselinePath,JSON.stringify(report,null,1)+'\n');
 return {report,comparison};
}

if(process.argv[1]?.endsWith('source-choice.mjs')){
 const argv=process.argv.slice(2);
 const option=name=>{const i=argv.indexOf(name);if(i<0)return undefined;if(!argv[i+1])throw new Error(name+' requires a path');return argv[i+1];};
 const {report,comparison}=await runSourceChoice({check:argv.includes('--check'),writeBaseline:argv.includes('--write-baseline'),reportPath:option('--report'),fixturesPath:option('--fixtures'),baselinePath:option('--baseline'),holdout:argv.includes('--holdout')});
 for(const g of Object.keys(report.metrics)){const m=report.metrics[g];console.log(g+' ('+m.cases+' cases): primary source read first '+round(m.search_order.primary_at_1)+' in search order -> '+round(m.mcp.primary_at_1)+'; copy read first '+round(m.search_order.copy_at_1)+' -> '+round(m.mcp.copy_at_1));}
 console.log('First source read is not primary: '+report.misses.map(m=>m.id).join(', '));
 if(comparison){console.log(formatComparison(comparison.rows));if(comparison.regressions.length){console.error('Source-choice regression: '+comparison.regressions.map(r=>r.group+' '+r.metric).join(', '));process.exitCode=1;}}
}
