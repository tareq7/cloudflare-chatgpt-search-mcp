// Builds the real source-choice fixtures from recorded web search results.
//   node scripts/benchmarks/source-choice-real/build-fixtures.mjs
// Inputs: entities.json (Wikidata sample), queries.json (templates applied) and
// searches/*.json (results as the search tool returned them, recorded by hand
// from the agent environment's web search tool). Labels are mechanical: a
// result is "primary" when its registrable domain equals the registrable
// domain of one of the entity's P856 websites, otherwise "secondary"; "copy" is
// never assigned. Cases without a primary result are excluded and counted.
// Cases are split by SHA-256 of the entity's QID, so all languages of one
// organisation land in the same split, into a development set and a holdout;
// the holdout is reserved (see docs/benchmarks.md) and is never scored here.
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {writeFilesAtomic} from '../../lib/atomic-write.mjs';
import {LANGUAGES} from './queries.mjs';
import {loadPublicSuffixList,registrableDomainOfUrl,PSL_COMMIT} from './psl.mjs';

const here=name=>new URL(name,import.meta.url);
// Titles and snippets: at most 25 words, and at most 200 characters so that scripts
// written without spaces (Japanese, Chinese) cannot carry a long excerpt as one "word".
export const MAX_CANDIDATES=8,MAX_SNIPPET_WORDS=25,MAX_SNIPPET_CHARS=200,TARGET_PER_SPLIT=15;
export const DEV_PATH=new URL('../source-choice-real-dev.json',import.meta.url),HOLDOUT_PATH=new URL('../source-choice-real-holdout.json',import.meta.url);
export const PROVENANCE_PATH=here('provenance.json');

export const truncateWords=(text,limit=MAX_SNIPPET_WORDS,maxChars=MAX_SNIPPET_CHARS)=>[...String(text||'').trim().split(/\s+/).filter(Boolean).slice(0,limit).join(' ')].slice(0,maxChars).join('');
// Even first 32 bits of SHA-256(QID): development; odd: holdout. Splitting by
// entity keeps the same organisation (and often the same official site) out
// of both splits.
export const splitOf=qid=>{if(!/^Q[1-9]\d*$/.test(qid))throw new Error('splitOf needs a QID, got '+qid);return createHash('sha256').update(qid).digest().readUInt32BE(0)%2===0?'dev':'holdout';};

const JUDGMENT_ORIGIN='Mechanical, from Wikidata: a result is primary when its registrable domain (Public Suffix List, commit '+PSL_COMMIT+') equals the registrable domain of one of the entity\'s official websites (P856); every other result is secondary. No result is labeled copy. Candidate lists are real web search results in the order returned.';
const LIMITATIONS=[
 'Labels come from the registrable domain alone: a page on the official site counts as primary even when it does not answer the query, and an official source on another domain (for example a government portal) counts as secondary.',
 'Wikidata P856 values can be outdated or wrong; they were used as retrieved on the date in entities.json.',
 'Cases where the search returned no result on the official site are excluded, so the set only covers queries where a primary source was available.',
 'Titles and snippets are cut to at most 25 words, shorter than what a provider returns, which leaves less text for relevance signals.'
];

export function readSearches(dir=here('searches/')){
 const files=readdirSync(dir).filter(f=>f.endsWith('.json')).sort(),records=new Map(),meta=[];
 for(const f of files){
  const data=JSON.parse(readFileSync(new URL(f,dir),'utf8'));
  if(!data.search_date||!data.source||typeof data.results!=='object')throw new Error(f+': needs search_date, source and results');
  meta.push({file:f,search_date:data.search_date,source:data.source,cases:Object.keys(data.results).length});
  for(const [id,results] of Object.entries(data.results)){
   if(records.has(id))throw new Error('Case '+id+' recorded twice ('+f+')');
   if(!Array.isArray(results))throw new Error(f+': results for '+id+' must be a list');
   records.set(id,{results,search_date:data.search_date,file:f});
  }
 }
 return {records,meta};
}

// Pure: entities/queries as committed, records from readSearches, suffixList from psl.mjs.
export function buildCases({entities,queries,records,suffixList}){
 const byQid=new Map(entities.entities.map(e=>[e.qid,e])),byId=new Map(queries.queries.map(q=>[q.id,q]));
 const included=[],excluded=[],hosts={};
 const rd=url=>{const host=new URL(url).hostname.toLowerCase(),d=registrableDomainOfUrl(url,suffixList);hosts[host]=d;return d;};
 for(const [id,record] of [...records].sort(([a],[b])=>a.localeCompare(b))){
  const q=byId.get(id);
  if(!q)throw new Error('Recorded case '+id+' is not in queries.json');
  const entity=byQid.get(q.qid),official=new Set(entity.p856.map(rd));
  const seen=new Set(),candidates=[];
  for(const r of record.results.slice(0,MAX_CANDIDATES)){
   if(seen.has(r.url))continue;seen.add(r.url);
   candidates.push({url:r.url,title:truncateWords(r.title),content:truncateWords(r.snippet),label:official.has(rd(r.url))?'primary':'secondary'});
  }
  const row={id,language:q.language,category:q.class,qid:q.qid,query:q.query,candidates};
  if(candidates.length<2)excluded.push({id,language:q.language,category:q.class,reason:'fewer_than_two_results'});
  else if(!candidates.some(c=>c.label==='primary'))excluded.push({id,language:q.language,category:q.class,reason:'no_primary_result'});
  else included.push({...row,split:splitOf(q.qid)});
 }
 return {included,excluded,hosts};
}

export function countBy(included,excluded,searchedIds){
 const counts={};
 for(const language of [...LANGUAGES,'all']){
  const inLang=x=>language==='all'||x.language===language;
  const ex=excluded.filter(inLang);
  counts[language]={searched:searchedIds.filter(id=>language==='all'||id.endsWith('-'+language)).length,
   excluded:{no_primary_result:ex.filter(x=>x.reason==='no_primary_result').length,fewer_than_two_results:ex.filter(x=>x.reason==='fewer_than_two_results').length},
   included:included.filter(inLang).length,dev:included.filter(x=>inLang(x)&&x.split==='dev').length,holdout:included.filter(x=>inLang(x)&&x.split==='holdout').length};
 }
 return counts;
}

function fixtureFile(split,cases,{searchDates}){
 return {benchmark:'source-choice',split:'real-'+split,
  ...(split==='holdout'?{reserved:'Holdout: score it once, to confirm a finished source-selection change (docs/benchmarks.md). Do not tune against it.'}:{}),
  judgment_origin:JUDGMENT_ORIGIN,limitations:LIMITATIONS,
  source:{search:'agent environment web search tool',search_dates:searchDates,entities:'Wikidata (scripts/benchmarks/source-choice-real/entities.json)',provenance:'scripts/benchmarks/source-choice-real/provenance.json'},
  cases:cases.map(({split:_,...c})=>c)};
}

if(process.argv[1]?.endsWith('build-fixtures.mjs')){
 const entities=JSON.parse(readFileSync(here('entities.json'),'utf8')),queries=JSON.parse(readFileSync(here('queries.json'),'utf8'));
 const {records,meta}=readSearches();
 const suffixList=await loadPublicSuffixList();
 const {included,excluded,hosts}=buildCases({entities,queries,records,suffixList});
 const searchedIds=[...records.keys()].sort(),searchDates=[...new Set(meta.map(m=>m.search_date))].sort();
 const counts=countBy(included,excluded,searchedIds);
 const done=LANGUAGES.filter(l=>counts[l].dev>=TARGET_PER_SPLIT&&counts[l].holdout>=TARGET_PER_SPLIT);
 const lastRound=Object.fromEntries(LANGUAGES.map(l=>[l,Math.max(0,...queries.queries.filter(q=>q.language===l&&records.has(q.id)).map(q=>q.round))]));
 // Pilot (protocol v1) Arabic and French searches: counted, never used as cases.
 const pilot=readSearches(here('searches/pilot/'));
 const byQid=new Map(entities.entities.map(e=>[e.qid,e])),pilotCounts={};
 for(const [id,record] of pilot.records){
  const [qid,language]=id.split('-'),official=new Set(byQid.get(qid).p856.map(u=>registrableDomainOfUrl(u,suffixList)));
  pilotCounts[language]??={searched:0,with_primary_result:0};pilotCounts[language].searched++;
  if(record.results.slice(0,MAX_CANDIDATES).some(r=>official.has(registrableDomainOfUrl(r.url,suffixList))))pilotCounts[language].with_primary_result++;
 }
 const provenance={schema:1,
  search:{tool:'agent environment web search tool (remote_web_search), one call per query',search_dates:searchDates,files:meta,kept:'first '+MAX_CANDIDATES+' results in the order returned; snippets cut to '+MAX_SNIPPET_WORDS+' words; exact duplicate URLs dropped'},
  entities:{source:entities.source,retrieved:entities.retrieved,pool_sha256:entities.pool_sha256,sampled:entities.entities.length},
  public_suffix_list_commit:PSL_COMMIT,
  split_rule:'SHA-256 of the QID (all languages of an organisation share a split); first 32 bits even: development, odd: holdout',
  split_amendment:'The first build split by SHA-256 of the case id, which put 5 organisations in both splits. After review the split became by QID and no searched case was dropped. Under the QID split English had 14 development cases after round 6, below the target of 15, so English round 7 was searched (searches/en-07.json) as the stopping rule requires. Under the QID split Arabic would have stopped after round 15 and French after round 6; their later rounds were already searched and are kept. The holdout has never been scored.',
  stopping:{rule:JSON.parse(readFileSync(here('templates.json'),'utf8')).search_protocol.stopping_rule,last_round_searched:lastRound,languages_at_target:done,queries_not_searched:queries.queries.length-searchedIds.length},
  pilot_v1:{note:'Arabic and French pilot searches under protocol v1, not used as cases (templates.json protocol_amendment)',counts:pilotCounts},
  counts,
  excluded,
  host_registrable_domains:Object.fromEntries(Object.entries(hosts).sort(([a],[b])=>a.localeCompare(b)))};
 writeFilesAtomic([
  [DEV_PATH,JSON.stringify(fixtureFile('dev',included.filter(c=>c.split==='dev'),{searchDates}),null,1)+'\n'],
  [HOLDOUT_PATH,JSON.stringify(fixtureFile('holdout',included.filter(c=>c.split==='holdout'),{searchDates}),null,1)+'\n'],
  [PROVENANCE_PATH,JSON.stringify(provenance,null,1)+'\n']]);
 for(const l of [...LANGUAGES,'all'])console.log(l+': '+JSON.stringify(counts[l]));
 console.log('Last round searched: '+JSON.stringify(lastRound)+'; languages at target: '+(done.join(', ')||'none')+'; pilot: '+JSON.stringify(pilotCounts));
}
