// D16 (spec §22) measurements of URL canonicalization and content deduplication on the
// labelled candidate lists in canonicalization-fixtures.json. Each case runs through the
// real merge (mergeEvidence) and the real merge plus deduplication
// (reconciledCandidates); nothing goes to the network.
//   node scripts/benchmarks/canonicalization.mjs [--check] [--report path]
// --check exits 1 when a metric misses the fixture file's acceptance block.
//
// Pairs are counted within a case and summed over cases (micro averages):
// - canonicalization precision and recall: candidate pairs in one mergeEvidence row
//   against pairs with the same gold source label.
// - duplicate-detection precision and recall: candidate pairs in one content family
//   after reconciledCandidates against pairs with the same gold family label.
// - false-merge rate: pairs with different gold families that share a content family,
//   over all pairs with different gold families.
// - unique relevant sources: content families holding a relevant candidate, against the
//   number of distinct gold families with a relevant candidate.
// - relevant candidates lost through deduplication: relevant candidates whose gold family
//   is not the family of any output row's primary URL, or that no output row lists.
// - citations retained: candidates whose safe citation URL appears in their row.
import {readFileSync} from 'node:fs';
import {withoutNetwork,round} from '../lib/paired-stats.mjs';
import {writeFileAtomic} from '../lib/atomic-write.mjs';

export const FIXTURES_PATH=new URL('canonicalization-fixtures.json',import.meta.url);
const FIELDS=['provider','url','title','text','source','family','relevant'];

export function validateFixtures(fixtures){
 if(fixtures?.benchmark!=='canonicalization'||!Array.isArray(fixtures.cases)||!fixtures.cases.length)throw new Error('Not a canonicalization fixture file');
 const ids=new Set();
 for(const c of fixtures.cases){
  if(typeof c.id!=='string'||ids.has(c.id))throw new Error('Duplicate or missing case id: '+c.id);
  ids.add(c.id);
  if(typeof c.query!=='string'||!c.query.trim()||!Array.isArray(c.candidates)||c.candidates.length<2)throw new Error('Invalid case '+c.id);
  const urls=new Set();
  for(const r of c.candidates){
   for(const k of Object.keys(r))if(!FIELDS.includes(k))throw new Error(c.id+': unknown field '+k);
   new URL(r.url);if(urls.has(r.url))throw new Error(c.id+': duplicate URL '+r.url);urls.add(r.url);
   if(typeof fixtures.texts?.[r.text]!=='string')throw new Error(c.id+': unknown text '+r.text);
   if(typeof r.provider!=='string'||typeof r.title!=='string'||typeof r.source!=='string'||typeof r.family!=='string'||typeof r.relevant!=='boolean')throw new Error(c.id+': invalid candidate '+r.url);
  }
 }
 return fixtures;
}

// Index of the row listing url, or -1.
const rowOf=(rows,url,urlsOf)=>rows.findIndex(r=>urlsOf(r).includes(url));
function pairCounts(candidates,predicted,gold){
 const n={tp:0,fp:0,fn:0,different:0,merged_different:0};
 for(let i=0;i<candidates.length;i++)for(let j=0;j<i;j++){
  const same=predicted[i]>=0&&predicted[i]===predicted[j],truth=gold(candidates[i])===gold(candidates[j]);
  if(same&&truth)n.tp++;else if(same)n.fp++;else if(truth)n.fn++;
  if(!truth){n.different++;if(same)n.merged_different++;}
 }
 return n;
}
const ratio=(a,b)=>b?a/b:1;

export async function evaluateCanonicalization(fixtures){
 validateFixtures(fixtures);
 const {mergeEvidence,reconciledCandidates,canonicalSource}=await import('../../src/providers/aggregate.js');
 const {safeCitedUrl}=await import('../../src/core/source-url.js');
 return withoutNetwork(()=>{
  const totals={canon:{tp:0,fp:0,fn:0},dup:{tp:0,fp:0,fn:0,different:0,merged_different:0},relevantExpected:0,relevantObserved:0,lost:0,relevant:0,cited:0,candidates:0};
  const cases=[];
  for(const c of fixtures.cases){
   const rowsIn=c.candidates.map(r=>({url:r.url,title:r.title,content:fixtures.texts[r.text]}));
   const providers=[...new Set(c.candidates.map(r=>r.provider))];
   const groups=providers.map(provider=>({provider,query:c.query,results:rowsIn.filter((_,i)=>c.candidates[i].provider===provider)}));
   const fetchUrls=c.candidates.map(r=>canonicalSource(r.url));
   const merged=mergeEvidence(groups,100,100,20000);
   const mergedRow=fetchUrls.map(u=>rowOf(merged,u,r=>[r.url,...(r.alternate_urls||[])]));
   const {results:families}=reconciledCandidates(groups,{},100);
   const familyRow=fetchUrls.map(u=>rowOf(families,u,r=>r.source_urls));
   const canon=pairCounts(c.candidates,mergedRow,r=>r.source),dup=pairCounts(c.candidates,familyRow,r=>r.family);
   // The gold family each output row stands for: that of its primary URL.
   const represented=new Set(families.map(f=>c.candidates[fetchUrls.indexOf(f.url)]?.family));
   const relevantFamilies=new Set(c.candidates.filter(r=>r.relevant).map(r=>r.family));
   const relevantRows=new Set(familyRow.filter((row,i)=>row>=0&&c.candidates[i].relevant));
   const lost=c.candidates.filter((r,i)=>r.relevant&&(familyRow[i]<0||!represented.has(r.family))).map(r=>r.url);
   const uncited=c.candidates.filter((r,i)=>{const f=families[familyRow[i]];return !f||![f.url,...f.source_urls,...(f.original_urls||[])].includes(safeCitedUrl(r.url));}).map(r=>r.url);
   for(const k of ['tp','fp','fn'])totals.canon[k]+=canon[k];
   for(const k of Object.keys(totals.dup))totals.dup[k]+=dup[k];
   totals.relevantExpected+=relevantFamilies.size;totals.relevantObserved+=relevantRows.size;
   totals.lost+=lost.length;totals.relevant+=c.candidates.filter(r=>r.relevant).length;
   totals.cited+=c.candidates.length-uncited.length;totals.candidates+=c.candidates.length;
   cases.push({id:c.id,candidates:c.candidates.length,merged_rows:merged.length,expected_sources:new Set(c.candidates.map(r=>r.source)).size,
    families:families.length,expected_families:new Set(c.candidates.map(r=>r.family)).size,
    unique_relevant_sources:{observed:relevantRows.size,expected:relevantFamilies.size},
    canonicalization:canon,duplicates:dup,relevant_candidates_lost:lost,uncited});
  }
  const metrics={
   canonicalization_precision:ratio(totals.canon.tp,totals.canon.tp+totals.canon.fp),
   canonicalization_recall:ratio(totals.canon.tp,totals.canon.tp+totals.canon.fn),
   duplicate_precision:ratio(totals.dup.tp,totals.dup.tp+totals.dup.fp),
   duplicate_recall:ratio(totals.dup.tp,totals.dup.tp+totals.dup.fn),
   false_merge_rate:totals.dup.different?totals.dup.merged_different/totals.dup.different:0,
   unique_relevant_sources:{observed:totals.relevantObserved,expected:totals.relevantExpected},
   relevant_candidates_lost:totals.lost,relevant_candidates:totals.relevant,
   citations_retained:ratio(totals.cited,totals.candidates)
  };
  return {benchmark:'canonicalization',version:fixtures.version,judgment_origin:fixtures.judgment_origin,cases_count:cases.length,candidates:totals.candidates,metrics,cases};
 });
}

// Metric names that miss the acceptance block, with their values.
export function acceptanceFailures(report,acceptance){
 const m=report.metrics,failures=[];
 const check=(name,ok)=>{if(!ok)failures.push(name);};
 check('canonicalization_precision',m.canonicalization_precision>=acceptance.canonicalization_precision);
 check('canonicalization_recall',m.canonicalization_recall>=acceptance.canonicalization_recall_min);
 check('duplicate_precision',m.duplicate_precision>=acceptance.duplicate_precision);
 check('duplicate_recall',m.duplicate_recall>=acceptance.duplicate_recall_min);
 check('false_merge_rate',m.false_merge_rate<=acceptance.false_merge_rate);
 check('relevant_candidates_lost',m.relevant_candidates_lost<=acceptance.relevant_candidates_lost);
 check('citations_retained',m.citations_retained>=acceptance.citations_retained);
 // Fewer rows than relevant families means relevant content was merged away; more means
 // one source still occupies several rows (the signed-URL case is the known one).
 check('unique_relevant_sources',m.unique_relevant_sources.observed>=m.unique_relevant_sources.expected&&m.unique_relevant_sources.observed-m.unique_relevant_sources.expected<=acceptance.unique_relevant_sources_max_excess);
 return failures;
}

if(process.argv[1]?.endsWith('canonicalization.mjs')){
 const argv=process.argv.slice(2),at=argv.indexOf('--report');
 const fixtures=JSON.parse(readFileSync(FIXTURES_PATH,'utf8'));
 const report=await evaluateCanonicalization(fixtures);
 const m=report.metrics;
 console.log(report.cases_count+' cases, '+report.candidates+' candidates ('+fixtures.judgment_origin+')');
 for(const k of ['canonicalization_precision','canonicalization_recall','duplicate_precision','duplicate_recall','false_merge_rate','citations_retained'])console.log(k+': '+round(m[k]));
 console.log('unique relevant sources: '+m.unique_relevant_sources.observed+' (expected '+m.unique_relevant_sources.expected+')');
 console.log('relevant candidates lost through deduplication: '+m.relevant_candidates_lost+' of '+m.relevant_candidates);
 for(const c of report.cases)console.log('  '+c.id+': '+c.merged_rows+' rows (expected '+c.expected_sources+'), '+c.families+' families (expected '+c.expected_families+')');
 if(at>=0){if(!argv[at+1])throw new Error('--report requires a path');writeFileAtomic(argv[at+1],JSON.stringify(report,null,1)+'\n');}
 if(argv.includes('--check')){const failures=acceptanceFailures(report,fixtures.acceptance);if(failures.length){console.error('Canonicalization acceptance not met: '+failures.join(', '));process.exitCode=1;}}
}
