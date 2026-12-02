import test from 'node:test';
import assert from 'node:assert/strict';
import {buildLineage,normalizeSourceUrl,LINEAGE_LIMITS} from '../src/core/provenance-lineage.js';

const rec=(id,created_at,sources,extra={})=>({id,tool:'web_search',created_at,sources,partial:false,result_sha256:id.padEnd(64,'0'),errors:[],...extra});
const A='https://example.com/a',B='https://other.example.org/b';

test('groups by normalized URL (query and fragment stripped) in created_at order',()=>{
 const r=buildLineage([
  rec('r2','2026-01-02T00:00:00.000Z',[A+'?utm=1#x',B],{tool:'deep_search',partial:true}),
  rec('r1','2026-01-01T00:00:00.000Z',[A]),
  rec('r3','2026-01-03T00:00:00.000Z',[A+'#y']),
 ]);
 assert.equal(r.schema,1);assert.deepEqual(r.sources.map(s=>s.source_url),[A,B]);
 assert.deepEqual(r.sources[0].entries.map(e=>e.evidence_id),['r1','r2','r3']);
 assert.deepEqual(r.sources[0].entries[1],{evidence_id:'r2',tool:'deep_search',created_at:'2026-01-02T00:00:00.000Z',result_sha256:'r2'.padEnd(64,'0'),partial:true});
 assert.deepEqual(r.sources[1].entries.map(e=>e.evidence_id),['r2']);
});
test('source_url and evidence_id filter the lineage',()=>{
 const records=[rec('r1','2026-01-01T00:00:00Z',[A]),rec('r2','2026-01-02T00:00:00Z',[A,B]),rec('r3','2026-01-03T00:00:00Z',[B])];
 assert.deepEqual(buildLineage(records,{source_url:A+'?q=1'}).sources.map(s=>s.entries.length),[2]);
 const byEvidence=buildLineage(records,{evidence_id:'r1'});assert.deepEqual(byEvidence.sources.map(s=>s.source_url),[A]);
 assert.deepEqual(byEvidence.sources[0].entries.map(e=>e.evidence_id),['r1','r2'],'full history of the sources in the anchor record');
 assert.deepEqual(buildLineage(records,{evidence_id:'missing'}).sources,[]);
 assert.deepEqual(buildLineage(records,{source_url:'not a url'}).sources,[]);
 assert.deepEqual(buildLineage(records,{source_url:'https://nowhere.example.net/'}).sources,[]);
 assert.deepEqual(buildLineage(records,{source_url:B,evidence_id:'r1'}).sources,[]);
});
test('malformed records and sources are ignored and counted',()=>{
 const r=buildLineage([null,'x',42,{},rec('','2026-01-01T00:00:00Z',[A]),rec('bad-date','not a date',[A]),{...rec('nosrc','2026-01-01T00:00:00Z',[A]),sources:'x'},
  rec('ok','2026-01-01T00:00:00Z',[A,'ftp://x.example.com/f','https://u:p@example.com/c','nope',7,null,'https://example.com/'+'a'.repeat(2100)],{result_sha256:undefined,partial:'yes'})]);
 assert.equal(r.records_considered,1);assert.equal(r.records_ignored,7);
 assert.deepEqual(r.sources.map(s=>s.source_url),[A]);
 assert.deepEqual([r.sources[0].entries[0].result_sha256,r.sources[0].entries[0].partial],[null,false]);
 assert.deepEqual(buildLineage('nope'),{schema:1,records_considered:0,records_ignored:0,sources:[]});
});
test('record, per-record source and URL-length bounds hold',()=>{
 assert.deepEqual([LINEAGE_LIMITS.max_records,LINEAGE_LIMITS.max_sources_per_record],[256,40]);
 const many=Array.from({length:400},(_,i)=>rec('id'+i,new Date(Date.UTC(2026,0,1,0,0,i)).toISOString(),[A]));
 const r=buildLineage(many);assert.equal(r.records_considered,256);assert.equal(r.sources[0].entries.length,256);
 const wide=Array.from({length:100},(_,i)=>'https://example.com/p'+i);
 const w=buildLineage([rec('w','2026-01-01T00:00:00Z',wide)]);assert.equal(w.sources.length,40);
 assert.equal(normalizeSourceUrl('https://example.com/'+'a'.repeat(2100)),null);
});
test('ties keep input order, duplicate sources in one record count once, and input is not mutated',()=>{
 const records=[rec('t2','2026-01-01T00:00:00Z',[A,A+'?x=1',A+'#h']),rec('t1','2026-01-01T00:00:00Z',[A])];
 const before=structuredClone(records);Object.freeze(records);records.forEach(r=>{Object.freeze(r);Object.freeze(r.sources);});
 const r=buildLineage(records,{source_url:A,evidence_id:'t1'});
 assert.deepEqual(r.sources[0].entries.map(e=>e.evidence_id),['t2','t1']);
 assert.deepEqual(records,before);
});
test('URL length is bounded on the normalized URL, not only the raw URL',()=>{
 // Raw is short, but percent-encoding expands it past the limit.
 const expanding='https://example.com/'+'\u00e9'.repeat(1000);
 assert.ok(expanding.length<LINEAGE_LIMITS.max_url_length);
 assert.equal(normalizeSourceUrl(expanding),null);
 assert.deepEqual(buildLineage([rec('e','2026-01-01T00:00:00Z',[expanding,A])]).sources.map(s=>s.source_url),[A]);
 // Raw is long, but the dropped query and fragment leave a short normalized URL.
 const shrinking='https://example.com/a?q='+'x'.repeat(3000)+'#'+'y'.repeat(500);
 assert.ok(shrinking.length>LINEAGE_LIMITS.max_url_length);
 assert.equal(normalizeSourceUrl(shrinking),A);
 assert.deepEqual(buildLineage([rec('s','2026-01-01T00:00:00Z',[shrinking])],{source_url:A}).sources.map(s=>s.source_url),[A]);
 // A normalized URL exactly at the limit passes; one character more does not. Absurdly long raw input is not parsed.
 const atLimit='https://example.com/'+'a'.repeat(LINEAGE_LIMITS.max_url_length-'https://example.com/'.length);
 assert.equal(normalizeSourceUrl(atLimit),atLimit);assert.equal(normalizeSourceUrl(atLimit+'a'),null);
 assert.equal(normalizeSourceUrl('https://example.com/a?q='+'x'.repeat(LINEAGE_LIMITS.max_url_length*8)),null);
});
