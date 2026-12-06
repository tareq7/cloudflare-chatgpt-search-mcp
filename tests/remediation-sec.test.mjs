import test from 'node:test';
import assert from 'node:assert/strict';
import {secEdgarSearch} from '../src/providers/verticals.js';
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
 assert.deepEqual(r.results.map(x=>x.accession_number),[a,a,a,b]);
 assert.deepEqual(r.results.map(x=>x.document_role),['primary','exhibit','unknown','primary']);
 assert.equal(r.results[1].file_type,'EX-99.1');
});
